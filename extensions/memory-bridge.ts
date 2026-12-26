/**
 * tinymemory bridge (v5.4).
 *
 * In-process read/verify/write access to the shared tinymemory store
 * (arkrtm/tinymemory, ~/.tinymemory). The binary stays the cross-harness CLI
 * for Claude Code / Codex / humans; this module gives pi-sawtooth
 * sub-millisecond reads (the binary re-resolves project identity via git
 * spawns on every call — measured 36-57 ms/call) and writes repo-verified
 * `prov:` frontmatter the binary's CLI cannot express. Unknown frontmatter
 * keys are ignored by the binary's parser ("forward compatibility", verified
 * against src/memory.rs v0.3.0), so Claude Code / Codex readers are unaffected.
 *
 * Principles: 0 net startup prompt bloat (fault-in via tail notes only),
 * prefix-cache monotonicity (never mutates the prompt mid-session),
 * 3-tier staleness firewall (VERIFIED-CURRENT / MODIFIED-SYMBOL-PRESENT / STALE,
 * LF-normalized + repo-relative POSIX paths for multi-machine portability),
 * multi-machine split-slug union + mtimeMs-gated live reload,
 * write safety without locks (O_EXCL create-new, same as the binary).
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	accessSync,
	closeSync,
	constants,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, join } from "node:path";
import {
	lfNormalizeBuffer,
	normalizeRepoRelPath,
	type LedgerEntry,
	type LedgerEntryInput,
	type LedgerKind,
} from "./project-ledger.ts";

// ---- Store location, binary probe & project identity (mirrors tinymemory src/store.rs + project.rs) ---- //

export function tinyMemoryHome(): string {
	const env = process.env.TINYMEMORY_HOME;
	if (env && env.trim()) return env.trim();
	// Hermetic test/harness isolation: never leak test writes into real ~/.tinymemory
	// when PI_SAWTOOTH_PROJECT_DIR or a non-default PI_CODING_AGENT_DIR is active.
	const projOverride = process.env.PI_SAWTOOTH_PROJECT_DIR;
	if (projOverride && projOverride.trim()) {
		return join(projOverride.trim(), "_tinymemory");
	}
	const agentOverride = process.env.PI_CODING_AGENT_DIR;
	if (agentOverride && agentOverride.trim()) {
		const trimmed = agentOverride.trim();
		if (trimmed !== join(homedir(), ".pi", "agent")) {
			return join(trimmed, "_tinymemory");
		}
	}
	return join(homedir(), ".tinymemory");
}

let cachedBinaryCheck: boolean | null = null;

/**
 * Zero-spawn PATH + common user bin probe (<0.05 ms) so fresh installs where the
 * `tinymemory` binary is installed — before `~/.tinymemory` has been created by
 * a first save — still enable the bridge instead of deadlocking at startup.
 */
export function hasTinyMemoryBinary(): boolean {
	if (process.env.PI_SAWTOOTH_FORCE_NO_TINYMEMORY_BIN === "1") return false;
	if (cachedBinaryCheck !== null) return cachedBinaryCheck;
	const exe = process.platform === "win32" ? "tinymemory.exe" : "tinymemory";
	const home = homedir();
	const dirs = [
		...(process.env.PATH ?? "").split(delimiter).filter(Boolean),
		join(home, ".cargo", "bin"),
		join(home, ".local", "share", "mise", "shims"),
		join(home, ".local", "bin"),
	];
	for (const d of dirs) {
		try {
			accessSync(join(d, exe), constants.X_OK);
			cachedBinaryCheck = true;
			return true;
		} catch {
			/* try next */
		}
	}
	cachedBinaryCheck = false;
	return false;
}

/** Whether the tinymemory bridge can operate (explicit TINYMEMORY_HOME, existing store, or installed binary). */
export function isTinyMemoryAvailable(home = tinyMemoryHome()): boolean {
	if (process.env.TINYMEMORY_HOME && process.env.TINYMEMORY_HOME.trim()) {
		if (process.env.PI_SAWTOOTH_FORCE_NO_TINYMEMORY_BIN === "1") return existsSync(home);
		return true;
	}
	return existsSync(home) || hasTinyMemoryBinary();
}

/** tinymemory sanitize(): unicode alphanumerics + `-`/`_`, lowercased, collapsed. */
function tinySanitize(s: string): string {
	let out = "";
	let lastDash = false;
	for (const c of s) {
		if (/[\p{L}\p{N}_]/u.test(c)) {
			out += c.toLowerCase();
			lastDash = false;
		} else if (!lastDash && out.length > 0) {
			out += "-";
			lastDash = true;
		}
	}
	out = out.replace(/-+$/, "");
	return out || "project";
}

/**
 * FNV-1a 64-bit XOR-folded to 32-bit hex (8 chars) — exact match to
 * tinymemory `src/project.rs::fnv8` (UTF-8 bytes, 0xcbf29ce484222325 offset basis,
 * `((h >> 32) as u32) ^ (h as u32)`).
 */
export function fnv8(s: string): string {
	let h = 0xcbf29ce484222325n;
	for (const b of Buffer.from(s, "utf8")) {
		h ^= BigInt(b);
		h = (h * 0x00000100000001b3n) & 0xffffffffffffffffn;
	}
	const hi = Number((h >> 32n) & 0xffffffffn) >>> 0;
	const lo = Number(h & 0xffffffffn) >>> 0;
	return ((hi ^ lo) >>> 0).toString(16).padStart(8, "0");
}

/** Canonicalize without ever throwing (session_start must stay non-fatal). */
function realpathOrSelf(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}

function git(cwd: string, args: string[]): string | null {
	try {
		const out = execFileSync("git", ["-C", cwd, ...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5000,
		}).trim();
		return out.length > 0 ? out : null;
	} catch {
		return null;
	}
}

/** All root-commit SHA8 prefixes, sorted + deduped (identity is checkout-independent). */
function rootCommitSha8s(root: string): string[] {
	const out = git(root, ["rev-list", "--max-parents=0", "--all"]);
	if (!out) return [];
	const roots = [...new Set(out.split("\n").map((l) => l.trim().slice(0, 8)).filter(Boolean))];
	roots.sort();
	return roots;
}

/**
 * Find ALL existing `memories/*-<sha8>` directories sorted lexicographically.
 * If two machines cloned a repo under different folder names offline before first
 * sync, sorting guarantees deterministic write target selection while `loadTinySlug`
 * unions reads across all sibling `*-<sha8>` dirs.
 */
export function findSlugsBySuffix(sha8: string, home = tinyMemoryHome()): string[] {
	const dir = join(home, "memories");
	if (!existsSync(dir)) return [];
	try {
		const matches: string[] = [];
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.isDirectory() && entry.name.endsWith("-" + sha8)) matches.push(entry.name);
		}
		matches.sort();
		return matches;
	} catch {
		return [];
	}
}

export interface TinySlug {
	slug: string;
	name: string;
	how: string;
	sha8?: string;
}

interface CachedGitIdentity {
	top: string;
	name: string;
	roots: string[];
}

const gitIdentityCache = new Map<string, CachedGitIdentity>();

export function resolveTinySlug(cwd: string): TinySlug | null {
	let gitInfo = gitIdentityCache.get(cwd);
	if (!gitInfo) {
		let top = git(cwd, ["rev-parse", "--show-toplevel"]);
		if (top) {
			for (let i = 0; i < 10; i++) {
				const sup = git(top, ["rev-parse", "--show-superproject-working-tree"]);
				if (!sup) break;
				top = sup;
			}
			const name = basename(top);
			const roots = rootCommitSha8s(top);
			gitInfo = { top, name, roots };
			if (roots.length > 0) gitIdentityCache.set(cwd, gitInfo);
		}
	}
	if (gitInfo) {
		if (gitInfo.roots.length > 0) {
			const home = tinyMemoryHome();
			for (const sha8 of gitInfo.roots) {
				const existing = findSlugsBySuffix(sha8, home);
				if (existing.length > 0) {
					return { slug: existing[0]!, name: gitInfo.name, how: "git root-commit", sha8 };
				}
			}
			const sha8 = gitInfo.roots[0]!;
			return { slug: `${tinySanitize(gitInfo.name)}-${sha8}`, name: gitInfo.name, how: "git root-commit", sha8 };
		}
		const canon = realpathOrSelf(gitInfo.top);
		return { slug: `${tinySanitize(gitInfo.name)}-${fnv8(canon)}`, name: gitInfo.name, how: "path hash (empty git repo)" };
	}
	const canon = realpathOrSelf(cwd);
	const name = basename(canon);
	return { slug: `${tinySanitize(name)}-${fnv8(canon)}`, name, how: "path hash (not a git repo)" };
}

// ---- Memory file format (mirrors tinymemory src/memory.rs, + prov extension key) ---- //

export type TinyType = "session" | "fact" | "card";

export interface TinyMemory {
	id: string;
	type: TinyType;
	title: string;
	project?: string;
	tags: string[];
	created: number;
	createdRaw: string;
	source?: string;
	session?: string;
	transcript?: string;
	branch?: string;
	/** pi-sawtooth extension: "path[#symbol]@sha256_12:size" repo provenance (binary ignores). */
	prov?: string[];
	body: string;
	/** File the memory was loaded from. */
	path?: string;
}

function yamlScalar(s: string): string {
	const needsQuote =
		s.length === 0 ||
		/[:#"\n\r\t]/.test(s) ||
		/^[-?!|>%@`'{},\[\s&*]/.test(s) ||
		/\s$/.test(s);
	return needsQuote ? JSON.stringify(s) : s;
}

function unquote(v: string): string {
	const t = v.trim();
	if (t.startsWith('"')) {
		try {
			return JSON.parse(t) as string;
		} catch {
			return t;
		}
	}
	return t;
}

function parseTags(v: string): string[] {
	const inner = v.trim().replace(/^\[/, "").replace(/\]$/, "");
	return inner
		.split(",")
		.map((t) => unquote(t))
		.filter((t) => t.length > 0);
}

export function serializeTinyMemory(mem: TinyMemory): string {
	const lines = ["---", `id: ${mem.id}`, `type: ${mem.type}`, `title: ${yamlScalar(mem.title)}`];
	if (mem.project) lines.push(`project: ${yamlScalar(mem.project)}`);
	if (mem.tags.length > 0) lines.push(`tags: [${mem.tags.map(yamlScalar).join(", ")}]`);
	lines.push(`created: ${mem.createdRaw}`);
	if (mem.source) lines.push(`source: ${yamlScalar(mem.source)}`);
	if (mem.session) lines.push(`session: ${yamlScalar(mem.session)}`);
	if (mem.transcript) lines.push(`transcript: ${yamlScalar(mem.transcript)}`);
	if (mem.branch) lines.push(`branch: ${yamlScalar(mem.branch)}`);
	if (mem.prov && mem.prov.length > 0) lines.push(`prov: [${mem.prov.map(yamlScalar).join(", ")}]`);
	lines.push("---", "", mem.body.endsWith("\n") ? mem.body : mem.body + "\n");
	return lines.join("\n");
}

export function parseTinyMemory(text: string, fallbackCreated: number): TinyMemory | null {
	const t = text.startsWith("\uFEFF") ? text.slice(1) : text;
	if (!t.startsWith("---")) return null;
	let rest = t.slice(3);
	if (rest.startsWith("\r\n")) rest = rest.slice(2);
	else if (rest.startsWith("\n")) rest = rest.slice(1);
	else return null;
	const lines = rest.split("\n");
	let bodyStart = -1;
	for (let i = 0; i < lines.length; i++) {
		if (lines[i]!.replace(/[\r\n]+$/, "") === "---") {
			bodyStart = i + 1;
			break;
		}
	}
	if (bodyStart < 0) return null;
	let body = lines.slice(bodyStart).join("\n");
	if (body.startsWith("\r\n")) body = body.slice(2);
	else if (body.startsWith("\n")) body = body.slice(1);
	const mem: TinyMemory = {
		id: "",
		type: "fact",
		title: "",
		tags: [],
		created: fallbackCreated,
		createdRaw: "",
		body,
	};
	for (const line of lines.slice(0, bodyStart - 1)) {
		const idx = line.indexOf(":");
		if (idx < 0) continue;
		const key = line.slice(0, idx).trim();
		const value = line.slice(idx + 1).trim();
		switch (key) {
			case "id":
				mem.id = unquote(value);
				break;
			case "type": {
				const uv = unquote(value);
				if (uv === "session" || uv === "fact" || uv === "card") mem.type = uv;
				break;
			}
			case "title":
				mem.title = unquote(value);
				break;
			case "project":
				if (value) mem.project = unquote(value);
				break;
			case "tags":
				mem.tags = parseTags(value);
				break;
			case "created":
				mem.createdRaw = value;
				{
					const ts = Date.parse(value);
					if (!Number.isNaN(ts)) mem.created = ts;
				}
				break;
			case "source":
				if (value) mem.source = unquote(value);
				break;
			case "session":
				if (value) mem.session = unquote(value);
				break;
			case "transcript":
				if (value) mem.transcript = unquote(value);
				break;
			case "branch":
				if (value) mem.branch = unquote(value);
				break;
			case "prov":
				mem.prov = parseTags(value);
				break;
			default:
				break;
		}
	}
	if (mem.title.length === 0) mem.title = "(untitled)";
	return mem;
}

// ---- Load (newest-per-slot recall collapse + multi-machine split-slug union) ---- //

export function sameSlot(a: TinyMemory, b: TinyMemory): boolean {
	if (a.type !== b.type || a.title !== b.title) return false;
	if (a.type !== "session") return true;
	return a.branch == null || b.branch == null || a.branch === b.branch;
}

export function collapseSuperseded(mems: TinyMemory[]): TinyMemory[] {
	const sorted = [...mems].sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
	const byTitle = new Map<string, TinyMemory[]>();
	const current: TinyMemory[] = [];
	for (const m of sorted) {
		const newer = byTitle.get(m.title) ?? [];
		if (!newer.some((n) => sameSlot(n, m))) {
			newer.push(m);
			byTitle.set(m.title, newer);
			current.push(m);
		}
	}
	return current;
}

function resolveMatchingSlugDirs(slug: string, home = tinyMemoryHome()): string[] {
	const memRoot = join(home, "memories");
	if (slug !== "_global") {
		const m = /-([0-9a-f]{8})$/.exec(slug);
		if (m) {
			const siblings = findSlugsBySuffix(m[1]!, home);
			if (siblings.length > 0) return siblings.map((s) => join(memRoot, s));
		}
	}
	const single = join(memRoot, slug);
	return existsSync(single) ? [single] : [];
}

function readRawSlugDir(dir: string): TinyMemory[] {
	if (!existsSync(dir)) return [];
	const out: TinyMemory[] = [];
	try {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
			const path = join(dir, entry.name);
			let fallback = 0;
			try {
				fallback = Math.round(statSync(path).mtimeMs);
			} catch {
				/* keep 0 */
			}
			let text: string;
			try {
				text = readFileSync(path, "utf8");
			} catch {
				continue;
			}
			const mem = parseTinyMemory(text, fallback);
			if (mem) {
				if (mem.id.length === 0) mem.id = entry.name.replace(/\.md$/, "");
				mem.path = path;
				out.push(mem);
			}
		}
	} catch {
		return [];
	}
	return out;
}

export function loadTinySlug(slug: string): TinyMemory[] {
	const dirs = resolveMatchingSlugDirs(slug);
	if (dirs.length === 0) return [];
	const raw: TinyMemory[] = [];
	for (const d of dirs) raw.push(...readRawSlugDir(d));
	return collapseSuperseded(raw);
}

export function loadProjectAndGlobal(slug: string): TinyMemory[] {
	const mems = loadTinySlug(slug);
	if (slug !== "_global") mems.push(...loadTinySlug("_global"));
	return mems;
}

export function computeTinyStoreStamp(slug: string, home = tinyMemoryHome()): string {
	const memRoot = join(home, "memories");
	const statMtime = (p: string): string => {
		try {
			const st = statSync(p);
			return `${Math.round(st.mtimeMs)}:${st.size}`;
		} catch {
			return "0";
		}
	};
	const dirs = resolveMatchingSlugDirs(slug, home);
	const parts = [statMtime(memRoot), ...dirs.map((d) => `${basename(d)}=${statMtime(d)}`)];
	if (slug !== "_global") parts.push(`_global=${statMtime(join(memRoot, "_global"))}`);
	return parts.join("|");
}

// ---- 3-tier Staleness Firewall (LF-normalized + #symbol survival) ---- //

export type TinyVerifyStatus = "VERIFIED-CURRENT" | "MODIFIED-SYMBOL-PRESENT" | "STALE" | "UNVERIFIED";

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractBodyFileSymbols(body: string, cwd: string): Map<string, string> {
	const map = new Map<string, string>();
	for (const line of body.split("\n")) {
		const m = /^files:\s*(.+)$/.exec(line.trim());
		if (!m) continue;
		for (const item of m[1]!.split(",")) {
			const spec = item.trim();
			const hashIdx = spec.indexOf("#");
			if (hashIdx > 0 && hashIdx < spec.length - 1) {
				const rel = normalizeRepoRelPath(cwd, spec.slice(0, hashIdx));
				if (rel) map.set(rel, spec.slice(hashIdx + 1).trim());
			}
		}
	}
	return map;
}

export function verifyTinyMemory(mem: TinyMemory, cwd: string): TinyVerifyStatus {
	if (!mem.prov || mem.prov.length === 0) return "UNVERIFIED";
	const bodySymbols = extractBodyFileSymbols(mem.body, cwd);
	let worst: TinyVerifyStatus = "VERIFIED-CURRENT";
	for (const p of mem.prov) {
		const at = p.lastIndexOf("@");
		if (at < 0) return "UNVERIFIED";
		const rawSpec = p.slice(0, at);
		const tail = p.slice(at + 1);
		if (tail === "missing") return "STALE";
		const colon = tail.indexOf(":");
		if (colon < 0) return "UNVERIFIED";
		const sha12 = tail.slice(0, colon);
		const size = tail.slice(colon + 1);
		const hashIdx = rawSpec.indexOf("#");
		const rawPath = hashIdx >= 0 ? rawSpec.slice(0, hashIdx) : rawSpec;
		const relPath = normalizeRepoRelPath(cwd, rawPath);
		const symbol = (hashIdx >= 0 ? rawSpec.slice(hashIdx + 1).trim() : "") || bodySymbols.get(relPath);
		const abs = isAbsolute(relPath) ? relPath : join(cwd, relPath);
		let buf: Buffer;
		try {
			buf = lfNormalizeBuffer(readFileSync(abs));
		} catch {
			return "STALE";
		}
		const curSha = createHash("sha256").update(buf).digest("hex").slice(0, 12);
		if (String(buf.length) === size && curSha === sha12) {
			continue;
		}
		if (symbol) {
			const text = buf.toString("utf8");
			if (new RegExp(`\\b${escapeRegex(symbol)}\\b`).test(text)) {
				worst = "MODIFIED-SYMBOL-PRESENT";
				continue;
			}
		}
		return "STALE";
	}
	return worst;
}

// ---- Untrusted-memory sanitization (OWASP ASI06:2026 + [m] telemetry protection) ---- //

const FAKE_ROLE_TAG_RE = /<\/?\s*(?:system|instructions?|developer|tool_call|tool_result|transcript|project_instructions)\b[^>]*>/gi;

export function sanitizeMemoryLine(text: string, maxChars = 140): string {
	const cleaned = text
		.replace(/[\x00-\x1f\x7f]+/g, " ")
		.replace(FAKE_ROLE_TAG_RE, "")
		.replace(/\[m\]/g, "[mem]")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned.length > maxChars ? cleaned.slice(0, maxChars - 1) + "…" : cleaned;
}

export function sanitizeMemorySnippet(body: string, maxLines = 4): string {
	return body
		.split("\n")
		.map((l) =>
			l
				.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, "")
				.replace(FAKE_ROLE_TAG_RE, "")
				.replace(/^(\s*)\[m\]/, "$1[mem]")
				.trim(),
		)
		.filter((l) => l.length > 0)
		.slice(0, maxLines)
		.join("\n");
}

// ---- Save (O_EXCL create-new, duplicate guard, supersession — no locks) ---- //

export interface TinySaveResult {
	outcome: "saved" | "duplicate";
	id: string;
	superseded: string[];
}

function generateId(): string {
	const now = new Date();
	const p = (n: number): string => String(n).padStart(2, "0");
	const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
	return `${stamp}-${((Math.random() * 0xffff) | 0).toString(16).padStart(4, "0")}`;
}

export function saveTinyMemory(mem: TinyMemory, slug: string): TinySaveResult {
	const dir = join(tinyMemoryHome(), "memories", slug);
	mkdirSync(dir, { recursive: true });
	if (!mem.body.endsWith("\n")) mem.body += "\n";
	const existing = loadTinySlug(slug);
	for (const e of existing) {
		if (e.type !== mem.type) continue;
		const retry =
			mem.type === "fact"
				? true
				: mem.type === "session"
					? e.branch == null || mem.branch == null || e.branch === mem.branch
					: sameSlot(e, mem);
		if (retry && e.body === mem.body) return { outcome: "duplicate", id: e.id, superseded: [] };
	}
	const superseded = existing.filter((e) => sameSlot(e, mem)).map((e) => e.id).sort();
	let lastErr: unknown = null;
	for (let attempt = 0; attempt < 5; attempt++) {
		mem.id = generateId();
		const path = join(dir, `${mem.id}.md`);
		let fd: number | undefined;
		try {
			fd = openSync(path, "wx");
			writeSync(fd, serializeTinyMemory(mem));
			return { outcome: "saved", id: mem.id, superseded };
		} catch (err) {
			lastErr = err;
			if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
			try {
				if (fd !== undefined) closeSync(fd);
			} catch {
				/* already closed */
			}
			try {
				unlinkSync(path);
			} catch {
				/* best effort */
			}
			throw err;
		} finally {
			if (fd !== undefined) {
				try {
					closeSync(fd);
				} catch {
					/* double-close guard */
				}
			}
		}
	}
	throw new Error(`tinymemory: could not allocate a unique memory id after 5 attempts: ${String(lastErr)}`);
}

// ---- Ledger <-> tinymemory conversion & cross-store deduplication ---- //

export interface TinySessionMeta {
	project: string;
	session?: string;
	transcript?: string;
	branch?: string;
}

export function ledgerEntryToFact(entry: LedgerEntry, meta: TinySessionMeta): TinyMemory {
	const head =
		entry.kind === "DECISION"
			? entry.choice ?? entry.id
			: entry.kind === "DEAD_END"
				? entry.tried ?? entry.id
				: entry.quote ?? entry.id;
	const title = `${entry.kind}: ${head}`.slice(0, 100);
	const bodyLines: string[] = [];
	if (entry.kind === "DECISION") {
		bodyLines.push(`choice: ${entry.choice ?? ""}`);
		bodyLines.push(`why: ${entry.why ?? ""}`);
	} else if (entry.kind === "DEAD_END") {
		bodyLines.push(`tried: ${entry.tried ?? ""}`);
		bodyLines.push(`failed_because: ${entry.failedBecause ?? ""}`);
		if (entry.revisitOnlyIf) bodyLines.push(`revisit_only_if: ${entry.revisitOnlyIf}`);
	} else {
		bodyLines.push(`quote: ${entry.quote ?? ""}`);
	}
	if (entry.files && entry.files.length > 0) bodyLines.push(`files: ${entry.files.join(", ")}`);

	let prov = entry.prov;
	if (entry.prov && entry.files && entry.files.length > 0) {
		const symByPath = new Map<string, string>();
		for (const f of entry.files) {
			const i = f.indexOf("#");
			if (i > 0) symByPath.set(f.slice(0, i), f.slice(i + 1));
		}
		prov = entry.prov.map((p) => {
			const at = p.lastIndexOf("@");
			if (at < 0) return p;
			const spec = p.slice(0, at);
			if (spec.includes("#")) return p;
			const sym = symByPath.get(spec);
			return sym ? `${spec}#${sym}${p.slice(at)}` : p;
		});
	}

	const now = new Date();
	return {
		id: "",
		type: "fact",
		title,
		project: meta.project,
		tags: ["sawtooth", entry.kind.toLowerCase()],
		created: now.getTime(),
		createdRaw: now.toISOString(),
		source: "pi-sawtooth",
		session: meta.session,
		transcript: meta.transcript,
		branch: meta.branch,
		prov,
		body: bodyLines.join("\n") + "\n",
	};
}

export function factToLedgerEntry(mem: TinyMemory): LedgerEntry | null {
	if (mem.type !== "fact") return null;
	const isSawtooth = mem.source === "pi-sawtooth" || mem.tags.includes("sawtooth");
	if (!isSawtooth) return null;
	const fields = new Map<string, string>();
	for (const line of mem.body.split("\n")) {
		const idx = line.indexOf(":");
		if (idx > 0) fields.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
	}
	let kind: LedgerKind | null = null;
	if (fields.has("choice") || mem.title.startsWith("DECISION:")) kind = "DECISION";
	else if (fields.has("tried") || mem.title.startsWith("DEAD_END:")) kind = "DEAD_END";
	else if (fields.has("quote") || mem.title.startsWith("MUST:")) kind = "MUST";
	if (!kind) return null;

	const files = (fields.get("files") ?? "")
		.split(",")
		.map((f) => f.trim())
		.filter(Boolean);
	const prov = mem.prov?.map((p) => {
		const at = p.lastIndexOf("@");
		if (at < 0) return p;
		const spec = p.slice(0, at);
		const h = spec.indexOf("#");
		return (h >= 0 ? spec.slice(0, h) : spec) + p.slice(at);
	});
	const ts = (mem.createdRaw || new Date(mem.created).toISOString()).slice(0, 10);
	const keyText =
		kind === "MUST"
			? fields.get("quote") ?? ""
			: kind === "DECISION"
				? `${files.join(",")}|${fields.get("choice") ?? ""}`
				: `${files.join(",")}|${fields.get("tried") ?? ""}`;
	const prefix = kind === "MUST" ? "m" : kind === "DECISION" ? "d" : "x";
	const sha6 = createHash("sha256").update(`${kind}|${keyText.toLowerCase()}`).digest("hex").slice(0, 6);
	return {
		kind,
		id: `${prefix}_${sha6}`,
		src: `tm:${mem.id}`,
		ts,
		quote: fields.get("quote"),
		files: files.length > 0 ? files : undefined,
		prov,
		choice: fields.get("choice"),
		why: fields.get("why"),
		tried: fields.get("tried"),
		failedBecause: fields.get("failed_because"),
		revisitOnlyIf: fields.get("revisit_only_if"),
	};
}

function normKey(s: string): string {
	return s.replace(/\s+/g, " ").trim().toLowerCase();
}

export function canonicalLedgerKey(entry: LedgerEntry): string {
	if (entry.kind === "MUST") return `MUST|${normKey(entry.quote ?? "")}`;
	if (entry.kind === "DECISION") return `DECISION|${normKey(entry.choice ?? "")}`;
	return `DEAD_END|${normKey(entry.tried ?? "")}`;
}

export function canonicalTinyMemoryKey(mem: TinyMemory): string | null {
	const asEntry = factToLedgerEntry(mem);
	if (asEntry) return canonicalLedgerKey(asEntry);
	return null;
}

export function strictAnchorHarvest(summary: string): LedgerEntryInput[] {
	const out: LedgerEntryInput[] = [];
	for (const line of summary.split("\n")) {
		const m = /^- LEDGER (MUST|DECISION|DEAD_END):\s*(.+)$/.exec(line.trim());
		if (!m) continue;
		const kind = m[1] as LedgerKind;
		const rest = m[2]!.trim();
		if (!rest) continue;
		if (kind === "MUST") {
			out.push({ kind, quote: rest.slice(0, 360), sourceText: summary });
			continue;
		}
		const parts = rest.split(" | ");
		const head = (parts[0] ?? "").trim();
		if (!head) continue;
		const fields = new Map<string, string>();
		for (const part of parts.slice(1)) {
			const idx = part.indexOf(":");
			if (idx > 0) fields.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
		}
		const files = (fields.get("files") ?? "")
			.split(",")
			.map((f) => f.trim())
			.filter(Boolean)
			.slice(0, 4);
		if (kind === "DECISION") {
			const why = (fields.get("why") ?? "").trim();
			if (!why) continue;
			out.push({ kind, choice: head.slice(0, 200), why: why.slice(0, 200), files });
		} else {
			const failedBecause = (fields.get("failed_because") ?? fields.get("failedBecause") ?? "").trim();
			if (!failedBecause) continue;
			out.push({
				kind,
				tried: head.slice(0, 200),
				failedBecause: failedBecause.slice(0, 200),
				revisitOnlyIf: (fields.get("revisit_only_if") ?? "").trim().slice(0, 140) || undefined,
				files,
			});
		}
	}
	return out;
}

// ---- Search (staleness firewall: STALE entries never surface) ---- //

export interface TinySearchHit {
	mem: TinyMemory;
	score: number;
	status: TinyVerifyStatus;
}

export function searchTinyMemories(mems: TinyMemory[], cwd: string, query: string, limit: number): TinySearchHit[] {
	const tokens = query
		.toLowerCase()
		.split(/[^a-z0-9_]+/)
		.filter((t) => t.length > 1);
	if (tokens.length === 0) return [];
	const hits: TinySearchHit[] = [];
	for (const mem of mems) {
		const status = verifyTinyMemory(mem, cwd);
		if (status === "STALE") continue;
		const hay = (mem.title + "\n" + mem.body).toLowerCase();
		let score = 0;
		for (const t of tokens) if (hay.includes(t)) score += 1;
		if (score > 0) {
			const boost = status === "VERIFIED-CURRENT" ? 0.25 : status === "MODIFIED-SYMBOL-PRESENT" ? 0.15 : 0;
			hits.push({ mem, score: score / tokens.length + boost, status });
		}
	}
	hits.sort((a, b) => b.score - a.score || (a.mem.created < b.mem.created ? 1 : -1));
	return hits.slice(0, limit);
}

// ---- Tool-call path extraction & 0-turn fault-in ---- //

export function extractTouchedPathsFromToolCall(toolName: string, input: unknown): string[] {
	const inp = input as { path?: unknown; code?: unknown } | null | undefined;
	if ((toolName === "read" || toolName === "edit" || toolName === "write") && typeof inp?.path === "string") {
		const p = inp.path.trim();
		return p ? [p] : [];
	}
	if (toolName !== "codemode" || typeof inp?.code !== "string") return [];
	const code = inp.code;
	const seen = new Set<string>();
	const callRe = /\btools\.(?:read|edit|write)\s*\(/g;
	let cm: RegExpExecArray | null;
	while ((cm = callRe.exec(code)) !== null) {
		const openIdx = cm.index + cm[0].length - 1;
		let depth = 0;
		let quote: string | null = null;
		let esc = false;
		let endIdx = Math.min(code.length, openIdx + 8192);
		for (let i = openIdx; i < endIdx; i++) {
			const ch = code[i]!;
			if (quote) {
				if (esc) {
					esc = false;
				} else if (ch === "\\") {
					esc = true;
				} else if (ch === quote) {
					quote = null;
				}
				continue;
			}
			if (ch === '"' || ch === "'" || ch === "`") {
				quote = ch;
				continue;
			}
			if (ch === "(") depth++;
			else if (ch === ")") {
				depth--;
				if (depth === 0) {
					endIdx = i + 1;
					break;
				}
			}
		}
		const argSlice = code.slice(openIdx, endIdx);
		for (const pm of argSlice.matchAll(/\bpath\s*:\s*(?:"([^"\\\n]+)"|'([^'\\\n]+)'|`([^`$\\\n]+)`)/g)) {
			const val = (pm[1] ?? pm[2] ?? pm[3] ?? "").trim();
			if (val) seen.add(val);
		}
	}
	return [...seen];
}

function mentionsRepoPath(text: string, relPath: string): boolean {
	if (!relPath || relPath.length < 3) return false;
	const re = new RegExp(`(^|[\\s"'\`(\\[,:])${escapeRegex(relPath)}($|[\\s"'\`)\\],:;#])`);
	return re.test(text);
}

export function tinyMemoryFaultIn(
	mems: TinyMemory[],
	cwd: string,
	filePaths: string[],
	shownIds: Set<string>,
	maxNotes = 2,
): string[] {
	const wanted = new Set(filePaths.map((f) => normalizeRepoRelPath(cwd, f)).filter(Boolean));
	if (wanted.size === 0) return [];
	const notes: string[] = [];
	const unverifiedCandidates: TinyMemory[] = [];

	for (const mem of mems) {
		if (notes.length >= maxNotes) break;
		if (shownIds.has(mem.id)) continue;
		if (!mem.prov || mem.prov.length === 0) {
			unverifiedCandidates.push(mem);
			continue;
		}
		const status = verifyTinyMemory(mem, cwd);
		if (status !== "VERIFIED-CURRENT" && status !== "MODIFIED-SYMBOL-PRESENT") continue;
		const hit = mem.prov.some((p) => {
			const at = p.lastIndexOf("@");
			const rawSpec = at >= 0 ? p.slice(0, at) : p;
			return wanted.has(normalizeRepoRelPath(cwd, rawSpec));
		});
		if (!hit) continue;
		shownIds.add(mem.id);
		const first = mem.body.split("\n").find((l) => l.trim().length > 0) ?? "";
		const tag = status === "MODIFIED-SYMBOL-PRESENT" ? "[tm ~sym]" : "[tm]";
		notes.push(`${tag} ${sanitizeMemoryLine(mem.title, 100)} — ${sanitizeMemoryLine(first, 140)} (id ${sanitizeMemoryLine(mem.id, 32)})`);
	}

	if (notes.length < maxNotes && unverifiedCandidates.length > 0) {
		const existingWanted = [...wanted].filter((w) => existsSync(isAbsolute(w) ? w : join(cwd, w)));
		if (existingWanted.length > 0) {
			for (const mem of unverifiedCandidates) {
				if (notes.length >= maxNotes) break;
				if (shownIds.has(mem.id) || mem.type === "card") continue;
				const hay = `${mem.title}\n${mem.body}`;
				if (!existingWanted.some((w) => mentionsRepoPath(hay, w))) continue;
				shownIds.add(mem.id);
				const first = mem.body.split("\n").find((l) => l.trim().length > 0) ?? "";
				notes.push(`[tm unverified] ${sanitizeMemoryLine(mem.title, 100)} — ${sanitizeMemoryLine(first, 140)} (id ${sanitizeMemoryLine(mem.id, 32)})`);
			}
		}
	}

	return notes;
}

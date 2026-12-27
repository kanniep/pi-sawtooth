/**
 * Unified tinymemory Continuity Bridge for pi-sawtooth (v5.5).
 *
 * Single writable cross-session, cross-harness (Claude Code / Codex / Pi), and
 * multi-machine continuity store built directly on ~/.tinymemory:
 *  - Durable facts (MUST / DECISION / DEAD_END) -> type: fact, tags: [sawtooth, <kind>]
 *  - Session handoffs (/handoff & shutdown)     -> type: session, title: "handoff", tags: [sawtooth, handoff]
 *  - Archive-on-supersede                       -> moves superseded local sawtooth files to archive/ (0 dream debt)
 *  - Zero-loss legacy auto-migration            -> LEDGER.md / HANDOFF.md imported once on session_start
 *  - Explicit session migrator                  -> migrateSessionToTinyMemory() / /memory migrate [sessionId]
 *  - Fast mtimeNs-cached computeTinyStoreStamp  -> 0 readdirSync calls warm (<10 us)
 *  - CJK + substring-aware searchTinyMemories   -> matches tinymemory/src/search.rs, 100% STALE suppression
 *  - 0-turn path-first fault-in + OWASP ASI06 prompt-injection sanitization
 *
 * Byte-exact parity with tinymemory v0.3.0 (src/project.rs, src/memory.rs, src/store.rs, src/recall.rs).
 */

import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import {
	compileHandoffPacket,
	parseHandoffPacketText,
	parseLedger,
	type HandoffInput,
	type HandoffReadResult,
	type LedgerEntry,
	type LedgerEntryInput,
	type LedgerKind,
	validateAndNormalizeLedgerEntries,
} from "./project-ledger.ts";
import {
	computeFileProvenance,
	normalizeRepoRelPath,
	readGitHeadFast,
	resolveWorkspaceIdentity,
	verifyProvenanceSpecs,
	type VerifyStatus,
} from "./repo-identity.ts";

// ---- Home & binary availability (zero-spawn PATH check) ---- //

export function tinyMemoryHome(): string {
	const env = process.env.TINYMEMORY_HOME?.trim();
	if (env && env.length > 0) return env;
	// Hermetic test/harness isolation: never leak test writes into real ~/.tinymemory
	// when PI_SAWTOOTH_PROJECT_DIR or a non-default PI_CODING_AGENT_DIR is active.
	const projOverride = process.env.PI_SAWTOOTH_PROJECT_DIR?.trim();
	if (projOverride) return join(projOverride, "_tinymemory");
	const agentOverride = process.env.PI_CODING_AGENT_DIR?.trim();
	if (agentOverride && agentOverride !== join(homedir(), ".pi", "agent")) {
		return join(agentOverride, "_tinymemory");
	}
	return join(homedir(), ".tinymemory");
}

function isExecutableFile(p: string): boolean {
	try {
		const st = statSync(p);
		if (!st.isFile()) return false;
		if (process.platform === "win32") return true;
		return (st.mode & 0o111) !== 0;
	} catch {
		return false;
	}
}

export function hasTinyMemoryBinary(): boolean {
	if (process.env.PI_SAWTOOTH_FORCE_NO_TINYMEMORY_BIN === "1") return false;
	const names = process.platform === "win32" ? ["tinymemory.exe", "tinymemory"] : ["tinymemory"];
	const dirs = (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":").filter(Boolean);
	const home = homedir();
	for (const extra of [
		join(home, ".cargo", "bin"),
		join(home, ".local", "bin"),
		join(home, ".local", "share", "mise", "shims"),
		"/usr/local/bin",
		"/opt/homebrew/bin",
	]) {
		if (!dirs.includes(extra)) dirs.push(extra);
	}
	for (const d of dirs) {
		for (const n of names) {
			if (isExecutableFile(join(d, n))) return true;
		}
	}
	return false;
}

export function isTinyMemoryAvailable(home = tinyMemoryHome()): boolean {
	if (process.env.PI_SAWTOOTH_DISABLE_TINYMEMORY === "1") return false;
	if (process.env.TINYMEMORY_HOME?.trim()) {
		if (process.env.PI_SAWTOOTH_FORCE_NO_TINYMEMORY_BIN === "1") return existsSync(home);
		return true;
	}
	return existsSync(home) || hasTinyMemoryBinary();
}

/** Detect conflicting stock tinymemory Pi extension (which injects into system prompt on every turn). */
export function detectStockTinyMemoryExtension(agentDir?: string): string | null {
	const dir = agentDir ?? join(homedir(), ".pi", "agent");
	const extDir = join(dir, "extensions");
	if (!existsSync(extDir)) return null;
	for (const name of ["tinymemory.ts", "tinymemory.js", "tinymemory/index.ts", "tinymemory/index.js"]) {
		const p = join(extDir, name);
		if (existsSync(p)) return p;
	}
	return null;
}

// ---- Exact project.rs slug identity (UTF-8 FNV-1a 64->32 XOR fold + root-commit SHA8) ---- //

function sanitizeSlugName(name: string): string {
	let out = "";
	let prevDash = false;
	for (const ch of name) {
		if (/[\p{L}\p{N}_]/u.test(ch)) {
			out += ch.toLowerCase();
			prevDash = false;
		} else if (!prevDash && out.length > 0) {
			out += "-";
			prevDash = true;
		}
	}
	const trimmed = out.replace(/-+$/g, "");
	return trimmed.length === 0 ? "project" : trimmed;
}

export function fnv8(s: string): string {
	const bytes = Buffer.from(s, "utf8");
	let hash = 0xcbf29ce484222325n;
	const prime = 0x100000001b3n;
	const mask64 = 0xffffffffffffffffn;
	for (let i = 0; i < bytes.length; i++) {
		hash ^= BigInt(bytes[i]!);
		hash = (hash * prime) & mask64;
	}
	const folded = Number(((hash >> 32n) ^ (hash & 0xffffffffn)) & 0xffffffffn) >>> 0;
	return folded.toString(16).padStart(8, "0");
}

function listProjectDirs(home: string): string[] {
	const memDir = join(home, "memories");
	if (!existsSync(memDir)) return [];
	try {
		return readdirSync(memDir, { withFileTypes: true })
			.filter((d) => d.isDirectory())
			.map((d) => d.name)
			.sort();
	} catch {
		return [];
	}
}

export function findSlugsBySuffix(sha8: string, home = tinyMemoryHome()): string[] {
	const suffix = `-${sha8}`;
	return listProjectDirs(home).filter((n) => n !== "_global" && n.endsWith(suffix));
}

export interface TinySlug {
	slug: string;
	name: string;
	how: "git root-commit" | "path hash (not a git repo)";
}

export function resolveTinySlug(cwd: string, home = tinyMemoryHome()): TinySlug | null {
	const ws = resolveWorkspaceIdentity(cwd, home);
	if (ws.isGit && ws.rootSha8s.length > 0) {
		for (const r of ws.rootSha8s) {
			const matches = findSlugsBySuffix(r, home);
			if (matches.length > 0) return { slug: matches[0]!, name: ws.name, how: "git root-commit" };
		}
		return { slug: `${sanitizeSlugName(ws.name)}-${ws.rootSha8s[0]!}`, name: ws.name, how: "git root-commit" };
	}
	let canon = cwd;
	try {
		canon = realpathSync(cwd);
	} catch {
		/* keep cwd */
	}
	const name = basename(canon) || "project";
	return { slug: `${sanitizeSlugName(name)}-${fnv8(canon)}`, name, how: "path hash (not a git repo)" };
}

// ---- Exact memory.rs frontmatter parser & serializer ---- //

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
	gitHead?: string;
	/** Portable repo-relative LF-normalized provenance anchors: `path[#symbol]@sha256_12:bytes`. */
	prov?: string[];
	body: string;
	path?: string;
}

function unquote(s: string): string {
	const t = s.trim();
	if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
		return t.slice(1, -1).replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
	}
	if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1);
	return t;
}

function yamlStr(s: string): string {
	const clean = s.replace(/[\r\n]+/g, " ");
	const needsQuotes =
		clean.length === 0 ||
		/[:#\x5b\x5d{},&*?!|>'"%@`]/.test(clean) ||
		/^\s|\s$/.test(clean) ||
		/^(true|false|null|~|yes|no)$/i.test(clean);
	if (!needsQuotes) return clean;
	return `"${clean.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function parseTags(s: string): string[] {
	const t = s.trim();
	if (!t.startsWith("[") || !t.endsWith("]")) return [];
	const inner = t.slice(1, -1).trim();
	if (!inner) return [];
	return inner.split(",").map((p) => unquote(p)).filter((p) => p.length > 0);
}

export function serializeTinyMemory(mem: TinyMemory): string {
	const lines: string[] = ["---", `id: ${mem.id}`, `type: ${mem.type}`, `title: ${yamlStr(mem.title)}`];
	if (mem.project) lines.push(`project: ${yamlStr(mem.project)}`);
	if (mem.tags.length > 0) lines.push(`tags: [${mem.tags.map(yamlStr).join(", ")}]`);
	lines.push(`created: ${mem.createdRaw || new Date(mem.created).toISOString()}`);
	if (mem.source) lines.push(`source: ${yamlStr(mem.source)}`);
	if (mem.session) lines.push(`session: ${yamlStr(mem.session)}`);
	if (mem.transcript) lines.push(`transcript: ${yamlStr(mem.transcript)}`);
	if (mem.branch) lines.push(`branch: ${yamlStr(mem.branch)}`);
	if (mem.gitHead) lines.push(`git_head: ${yamlStr(mem.gitHead)}`);
	if (mem.prov && mem.prov.length > 0) lines.push(`prov: [${mem.prov.map(yamlStr).join(", ")}]`);
	lines.push("---", "");
	const body = mem.body.endsWith("\n") ? mem.body : `${mem.body}\n`;
	return lines.join("\n") + body;
}

export function parseTinyMemory(text: string, fallbackCreated: number): TinyMemory | null {
	const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
	const rest = normalized.startsWith("---\n") ? normalized.slice(4) : null;
	if (rest === null) return null;
	const lines = rest.split("\n");
	let bodyStart = -1;
	for (let i = 0; i < lines.length; i++) {
		if (lines[i]!.trim() === "---") {
			bodyStart = i + 1;
			break;
		}
	}
	if (bodyStart < 0) return null;
	const body = lines.slice(bodyStart).join("\n").replace(/^\n+/, "");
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
			case "id": mem.id = unquote(value); break;
			case "type": {
				const uv = unquote(value);
				if (uv === "session" || uv === "fact" || uv === "card") mem.type = uv;
				break;
			}
			case "title": mem.title = unquote(value); break;
			case "project": if (value) mem.project = unquote(value); break;
			case "tags": mem.tags = parseTags(value); break;
			case "created": {
				mem.createdRaw = value;
				const ts = Date.parse(value);
				if (!Number.isNaN(ts)) mem.created = ts;
				break;
			}
			case "source": if (value) mem.source = unquote(value); break;
			case "session": if (value) mem.session = unquote(value); break;
			case "transcript": if (value) mem.transcript = unquote(value); break;
			case "branch": if (value) mem.branch = unquote(value); break;
			case "git_head": if (value) mem.gitHead = unquote(value); break;
			case "prov": mem.prov = parseTags(value); break;
			default: break;
		}
	}
	if (mem.title.length === 0) mem.title = "(untitled)";
	return mem;
}

// ---- Load (newest-per-slot collapse + split-slug union + mtimeNs-cached store stamp) ---- //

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

const slugDirCache = new Map<string, { rootMtimeNs: bigint; dirs: string[] }>();

function resolveMatchingSlugDirs(slug: string, home = tinyMemoryHome()): string[] {
	const memRoot = join(home, "memories");
	let rootMtimeNs = -1n;
	try {
		rootMtimeNs = statSync(memRoot, { bigint: true }).mtimeNs;
	} catch {
		return [];
	}
	const cacheKey = `${home}::${slug}`;
	const cached = slugDirCache.get(cacheKey);
	if (cached && cached.rootMtimeNs === rootMtimeNs) return cached.dirs;

	let dirs: string[];
	if (slug !== "_global") {
		const m = /-([0-9a-f]{8})$/.exec(slug);
		if (m) {
			const siblings = findSlugsBySuffix(m[1]!, home);
			dirs = siblings.length > 0 ? siblings.map((s) => join(memRoot, s)) : [];
		} else {
			const single = join(memRoot, slug);
			dirs = existsSync(single) ? [single] : [];
		}
	} else {
		const single = join(memRoot, slug);
		dirs = existsSync(single) ? [single] : [];
	}
	if (dirs.length === 0) {
		const single = join(memRoot, slug);
		if (existsSync(single)) dirs = [single];
	}
	if (slugDirCache.size > 64) slugDirCache.clear();
	slugDirCache.set(cacheKey, { rootMtimeNs, dirs });
	return dirs;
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

export function loadTinySlug(slug: string, home = tinyMemoryHome()): TinyMemory[] {
	const dirs = resolveMatchingSlugDirs(slug, home);
	if (dirs.length === 0) return [];
	const raw: TinyMemory[] = [];
	for (const d of dirs) raw.push(...readRawSlugDir(d));
	return collapseSuperseded(raw);
}

export function loadProjectAndGlobal(slug: string, home = tinyMemoryHome()): TinyMemory[] {
	const mems = loadTinySlug(slug, home);
	if (slug !== "_global") mems.push(...loadTinySlug("_global", home));
	return mems;
}

/** Sub-10us mtimeNs-gated live reload stamp (0 readdirSync calls when memRoot is unchanged). */
export function computeTinyStoreStamp(slug: string, home = tinyMemoryHome()): string {
	const memRoot = join(home, "memories");
	const statKey = (p: string): string => {
		try {
			const st = statSync(p, { bigint: true });
			return `${st.mtimeNs}:${st.size}`;
		} catch {
			return "0";
		}
	};
	const dirs = resolveMatchingSlugDirs(slug, home);
	const parts = [statKey(memRoot), ...dirs.map((d) => `${basename(d)}=${statKey(d)}`)];
	if (slug !== "_global") parts.push(`_global=${statKey(join(memRoot, "_global"))}`);
	return parts.join("|");
}

// ---- 3-tier stat-cached staleness verifier & OWASP ASI06 sanitization ---- //

export type TinyVerifyStatus = VerifyStatus;

export function verifyTinyMemory(mem: TinyMemory, cwd: string): TinyVerifyStatus {
	if (!mem.prov || mem.prov.length === 0) return "UNVERIFIED";
	return verifyProvenanceSpecs(mem.prov, cwd).status;
}

const FAKE_ROLE_TAG_RE = /<\/?\s*(?:system|instructions?|developer|tool_call|tool_result|transcript|project_instructions|assistant|user|prompt)\b[^>]*>/gi;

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

// ---- Exact O_EXCL writer + archive-on-supersede (0 tinymemory dream debt) ---- //

export interface TinySaveResult {
	outcome: "saved" | "duplicate";
	id: string;
	superseded: string[];
	archived: string[];
}

export interface TinySaveOptions {
	home?: string;
	/** Move superseded local sawtooth-managed files into memories/<slug>/archive/ (default: true for sawtooth entries). */
	archiveSuperseded?: boolean;
}

function generateId(): string {
	const now = new Date();
	const p = (n: number): string => String(n).padStart(2, "0");
	const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
	return `${stamp}-${((Math.random() * 0xffff) | 0).toString(16).padStart(4, "0")}`;
}

/** Move a local memory file into `memories/<slug>/archive/` (mirrors `tinymemory dream` archive layout). */
export function archiveTinyMemory(memPath: string): boolean {
	try {
		if (!existsSync(memPath)) return false;
		const archiveDir = join(dirname(memPath), "archive");
		mkdirSync(archiveDir, { recursive: true });
		const dest = join(archiveDir, basename(memPath));
		if (existsSync(dest)) return false;
		renameSync(memPath, dest);
		return true;
	} catch {
		return false;
	}
}

export function saveTinyMemory(mem: TinyMemory, slug: string, opts?: TinySaveOptions): TinySaveResult {
	const home = opts?.home ?? tinyMemoryHome();
	const dir = join(home, "memories", slug);
	mkdirSync(dir, { recursive: true });
	if (!mem.body.endsWith("\n")) mem.body += "\n";
	const existing = loadTinySlug(slug, home);
	for (const e of existing) {
		if (e.type !== mem.type) continue;
		const retry =
			mem.type === "fact"
				? true
				: mem.type === "session"
					? e.branch == null || mem.branch == null || e.branch === mem.branch
					: sameSlot(e, mem);
		if (retry && e.body === mem.body) return { outcome: "duplicate", id: e.id, superseded: [], archived: [] };
	}
	const supersededMems = existing.filter((e) => sameSlot(e, mem));
	const superseded = supersededMems.map((e) => e.id).sort();

	let lastErr: unknown = null;
	for (let attempt = 0; attempt < 5; attempt++) {
		mem.id = generateId();
		const path = join(dir, `${mem.id}.md`);
		let fd: number | undefined;
		try {
			fd = openSync(path, "wx");
			writeSync(fd, serializeTinyMemory(mem));
			slugDirCache.delete(`${home}::${slug}`);

			const shouldArchive =
				opts?.archiveSuperseded ?? (mem.source === "pi-sawtooth" || mem.tags.includes("sawtooth"));
			const archived: string[] = [];
			if (shouldArchive && supersededMems.length > 0) {
				for (const old of supersededMems) {
					if (!old.path || dirname(old.path) !== dir) continue;
					if (archiveTinyMemory(old.path)) archived.push(old.id);
				}
			}
			return { outcome: "saved", id: mem.id, superseded, archived };
		} catch (err) {
			lastErr = err;
			if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
			try { if (fd !== undefined) closeSync(fd); } catch { /* ignore */ }
			try { unlinkSync(path); } catch { /* ignore */ }
			throw err;
		} finally {
			if (fd !== undefined) {
				try { closeSync(fd); } catch { /* ignore */ }
			}
		}
	}
	throw new Error(`tinymemory: could not allocate a unique memory id after 5 attempts: ${String(lastErr)}`);
}

// ---- Unified Handoff Baton as tinymemory type: session ---- //

export interface SaveTinyHandoffResult {
	outcome: "saved" | "duplicate";
	id: string;
	path: string;
	archived: string[];
}

export function saveTinyHandoff(
	slug: string,
	projectName: string,
	input: HandoffInput,
	cwd: string,
	home = tinyMemoryHome(),
): SaveTinyHandoffResult {
	const body = compileHandoffPacket(input);
	const nowIso = input.createdAt ?? new Date().toISOString();
	const createdMs = Number.isNaN(Date.parse(nowIso)) ? Date.now() : Date.parse(nowIso);
	const branch = input.repo?.branch ?? readGitHeadFast(cwd, home).branch;
	const gitHead = input.repo?.head ?? readGitHeadFast(cwd, home).head;

	// Attach up to 4 lightweight provenance anchors from dirty files or MUSTs if they exist on disk.
	const candidatePaths: string[] = [];
	for (const d of input.repo?.dirtyFiles ?? []) {
		const m = /^\S+\s+(.+)$/.exec(d.trim());
		if (m?.[1]) candidatePaths.push(m[1].trim());
	}
	for (const must of input.musts ?? []) {
		for (const f of must.files ?? []) candidatePaths.push(f);
	}
	const prov: string[] = [];
	const seenP = new Set<string>();
	for (const p of candidatePaths) {
		if (prov.length >= 4) break;
		const rel = normalizeRepoRelPath(cwd, p);
		if (!rel || seenP.has(rel)) continue;
		seenP.add(rel);
		const fp = computeFileProvenance(cwd, rel);
		if (fp.exists) prov.push(fp.prov);
	}

	const mem: TinyMemory = {
		id: "",
		type: "session",
		title: "handoff",
		project: projectName,
		tags: ["sawtooth", "handoff"],
		created: createdMs,
		createdRaw: nowIso,
		source: "pi-sawtooth",
		session: input.previousSessionId ?? input.sessionId,
		branch,
		gitHead,
		...(prov.length > 0 ? { prov } : {}),
		body,
	};
	const res = saveTinyMemory(mem, slug, { home, archiveSuperseded: true });
	return {
		outcome: res.outcome,
		id: res.id,
		path: join(home, "memories", slug, `${res.id}.md`),
		archived: res.archived,
	};
}

/**
 * Read the freshest handoff baton directly from already-loaded `tinyBridge.mems` (0 disk reads
 * and 0 git spawns via `readGitHeadFast`). Prefers current-branch handoffs when available.
 */
export function readTinyHandoff(mems: readonly TinyMemory[], cwd: string, branch?: string): HandoffReadResult {
	const handoffs = mems
		.filter((m) => m.type === "session" && (m.tags.includes("handoff") || m.title.toLowerCase() === "handoff"))
		.sort((a, b) => b.created - a.created);
	if (handoffs.length === 0) return { found: false, text: "" };
	const curBranch = branch ?? readGitHeadFast(cwd).branch;
	const picked = (curBranch ? handoffs.find((h) => !h.branch || h.branch === curBranch) : undefined) ?? handoffs[0]!;
	const ageMs = Math.max(0, Date.now() - picked.created);
	const parsed = parseHandoffPacketText(picked.body, ageMs, cwd);
	return {
		...parsed,
		previousSessionId: parsed.previousSessionId ?? picked.session,
		gitBranch: parsed.gitBranch ?? picked.branch,
		gitHead: parsed.gitHead ?? picked.gitHead,
		source: "tinymemory",
		memoryId: picked.id,
	};
}

// ---- Zero-Loss Legacy Auto-Migration & Explicit Session Migrator ---- //

export interface LegacyMigrationResult {
	ledgerMigrated: number;
	handoffMigrated: boolean;
}

/**
 * One-time idempotent migration of legacy `<projectDir>/LEDGER.md` and `HANDOFF.md`
 * into `~/.tinymemory`, renaming migrated source files to `*.migrated.md` so they
 * are never lost and never re-imported.
 */
export function migrateLegacyProjectContinuity(
	projectDir: string,
	slug: TinySlug,
	cwd: string,
	home = tinyMemoryHome(),
): LegacyMigrationResult {
	let ledgerMigrated = 0;
	let handoffMigrated = false;

	const legacyLedger = join(projectDir, "LEDGER.md");
	if (existsSync(legacyLedger)) {
		try {
			const entries = parseLedger(readFileSync(legacyLedger, "utf8"));
			for (const entry of entries) {
				const fact = ledgerEntryToFact(entry, { project: slug.name, session: entry.src });
				const r = saveTinyMemory(fact, slug.slug, { home, archiveSuperseded: true });
				if (r.outcome === "saved") ledgerMigrated++;
			}
			renameSync(legacyLedger, join(projectDir, "LEDGER.migrated.md"));
			const legacyArchive = join(projectDir, "LEDGER.archive.md");
			if (existsSync(legacyArchive)) {
				try { renameSync(legacyArchive, join(projectDir, "LEDGER.archive.migrated.md")); } catch { /* ignore */ }
			}
		} catch {
			/* best-effort; keep source untouched on error */
		}
	}

	const legacyHandoff = join(projectDir, "HANDOFF.md");
	if (existsSync(legacyHandoff)) {
		try {
			const text = readFileSync(legacyHandoff, "utf8");
			const mtime = Math.round(statSync(legacyHandoff).mtimeMs);
			const parsed = parseHandoffPacketText(text, Math.max(0, Date.now() - mtime), cwd);
			const mem: TinyMemory = {
				id: "",
				type: "session",
				title: "handoff",
				project: slug.name,
				tags: ["sawtooth", "handoff", "migrated"],
				created: mtime,
				createdRaw: new Date(mtime).toISOString(),
				source: "pi-sawtooth",
				session: parsed.previousSessionId,
				branch: parsed.gitBranch,
				gitHead: parsed.gitHead,
				body: text,
			};
			saveTinyMemory(mem, slug.slug, { home, archiveSuperseded: true });
			renameSync(legacyHandoff, join(projectDir, "HANDOFF.migrated.md"));
			handoffMigrated = true;
		} catch {
			/* best-effort; keep source untouched on error */
		}
	}

	return { ledgerMigrated, handoffMigrated };
}

export interface MigrateSessionOptions {
	sessionId: string;
	agentDir?: string;
	cwd?: string;
	home?: string;
	/** Do not rename legacy LEDGER.md/HANDOFF.md when false (default: false for targeted session migration). */
	renameLegacyFiles?: boolean;
}

export interface MigrateSessionResult {
	ok: boolean;
	sessionId: string;
	cwd?: string;
	slug?: string;
	projectDir?: string;
	handoffSaved: number;
	factsSaved: number;
	milestonesSaved: number;
	duplicatesSkipped: number;
	message: string;
}

interface ShardDocLike {
	docId?: string;
	sessionId?: string;
	sessionPath?: string;
	entryId?: number;
	kind?: string;
	timestamp?: number;
	files?: string[];
	snippet?: string;
}

function readSessionCwdFromJsonl(sessionPath?: string): string | undefined {
	if (!sessionPath || !existsSync(sessionPath)) return undefined;
	try {
		const fd = openSync(sessionPath, "r");
		try {
			const buf = Buffer.alloc(2048);
			const n = readSyncSafe(fd, buf);
			const firstLine = buf.subarray(0, n).toString("utf8").split("\n")[0] ?? "";
			const parsed = JSON.parse(firstLine) as { cwd?: unknown };
			return typeof parsed.cwd === "string" && parsed.cwd.trim() ? parsed.cwd.trim() : undefined;
		} finally {
			closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

function readSyncSafe(fd: number, buf: Buffer): number {
	try {
		return readSync(fd, buf, 0, buf.length, 0);
	} catch {
		return 0;
	}
}

/**
 * Migrate a specific historical Pi / pi-sawtooth session (e.g. `01a27c6b-bbd8-7556-995c-ecb7647d80d2`)
 * from legacy `pi-sawtooth/projects/<key>/{HANDOFF.md,LEDGER.md,shards/<sessionId>.json}`
 * into unified `~/.tinymemory/memories/<slug>/` idempotently with 0 dream debt.
 */
export function migrateSessionToTinyMemory(opts: MigrateSessionOptions): MigrateSessionResult {
	const home = opts.home ?? tinyMemoryHome();
	const agentDir = opts.agentDir ?? join(homedir(), ".pi", "agent");
	const projectsRoot = join(agentDir, "pi-sawtooth", "projects");

	let projectDir: string | undefined;
	let shardPath: string | undefined;
	if (existsSync(projectsRoot)) {
		for (const ent of readdirSync(projectsRoot, { withFileTypes: true })) {
			if (!ent.isDirectory()) continue;
			const cand = join(projectsRoot, ent.name, "shards", `${opts.sessionId}.json`);
			if (existsSync(cand)) {
				projectDir = join(projectsRoot, ent.name);
				shardPath = cand;
				break;
			}
		}
	}

	let docs: ShardDocLike[] = [];
	if (shardPath) {
		try {
			const raw = JSON.parse(readFileSync(shardPath, "utf8")) as { docs?: ShardDocLike[] };
			if (Array.isArray(raw.docs)) docs = raw.docs;
		} catch {
			docs = [];
		}
	}

	// Resolve cwd from explicit option -> HANDOFF.md -> shard sessionPath JSONL header
	let cwd = opts.cwd;
	if (!cwd && projectDir) {
		for (const hName of ["HANDOFF.md", "HANDOFF.migrated.md"]) {
			const hp = join(projectDir, hName);
			if (existsSync(hp)) {
				const m = /^cwd:\s*(.+)$/m.exec(readFileSync(hp, "utf8"));
				if (m?.[1]) { cwd = m[1].trim(); break; }
			}
		}
	}
	if (!cwd) {
		const sp = docs.find((d) => typeof d.sessionPath === "string")?.sessionPath;
		cwd = readSessionCwdFromJsonl(sp);
	}
	if (!cwd) {
		return {
			ok: false,
			sessionId: opts.sessionId,
			projectDir,
			handoffSaved: 0,
			factsSaved: 0,
			milestonesSaved: 0,
			duplicatesSkipped: 0,
			message: `Could not locate shard or workspace cwd for session ${opts.sessionId}.`,
		};
	}

	const slug = resolveTinySlug(cwd, home);
	if (!slug) {
		return {
			ok: false,
			sessionId: opts.sessionId,
			cwd,
			projectDir,
			handoffSaved: 0,
			factsSaved: 0,
			milestonesSaved: 0,
			duplicatesSkipped: 0,
			message: `Could not resolve tinymemory slug for ${cwd}.`,
		};
	}

	let handoffSaved = 0;
	let factsSaved = 0;
	let milestonesSaved = 0;
	let duplicatesSkipped = 0;

	// 1. Migrate HANDOFF.md (or HANDOFF.migrated.md) if belonging to this session or project
	if (projectDir) {
		const hp = existsSync(join(projectDir, "HANDOFF.md"))
			? join(projectDir, "HANDOFF.md")
			: existsSync(join(projectDir, "HANDOFF.migrated.md"))
				? join(projectDir, "HANDOFF.migrated.md")
				: null;
		if (hp) {
			const text = readFileSync(hp, "utf8");
			const parsed = parseHandoffPacketText(text, 0, cwd);
			if (!parsed.previousSessionId || parsed.previousSessionId === opts.sessionId) {
				const mtime = Math.round(statSync(hp).mtimeMs);
				const mem: TinyMemory = {
					id: "",
					type: "session",
					title: "handoff",
					project: slug.name,
					tags: ["sawtooth", "handoff", "migrated"],
					created: mtime,
					createdRaw: new Date(mtime).toISOString(),
					source: "pi-sawtooth",
					session: parsed.previousSessionId ?? opts.sessionId,
					branch: parsed.gitBranch,
					gitHead: parsed.gitHead,
					body: text,
				};
				const r = saveTinyMemory(mem, slug.slug, { home, archiveSuperseded: true });
				if (r.outcome === "saved") handoffSaved++;
				else duplicatesSkipped++;
				if (opts.renameLegacyFiles && hp.endsWith("HANDOFF.md")) {
					try { renameSync(hp, join(projectDir, "HANDOFF.migrated.md")); } catch { /* ignore */ }
				}
			}
		}

		// 2. Migrate legacy LEDGER.md entries if present
		const lp = existsSync(join(projectDir, "LEDGER.md")) ? join(projectDir, "LEDGER.md") : null;
		if (lp) {
			for (const entry of parseLedger(readFileSync(lp, "utf8"))) {
				const fact = ledgerEntryToFact(entry, { project: slug.name, session: opts.sessionId });
				const r = saveTinyMemory(fact, slug.slug, { home, archiveSuperseded: true });
				if (r.outcome === "saved") factsSaved++;
				else duplicatesSkipped++;
			}
			if (opts.renameLegacyFiles) {
				try { renameSync(lp, join(projectDir, "LEDGER.migrated.md")); } catch { /* ignore */ }
			}
		}
	}

	// 3. Migrate high-signal non-auto-frame fold summaries & explicit - LEDGER anchors from shard
	const folds = docs
		.filter((d) => d.kind === "fold_summary" && typeof d.snippet === "string" && d.snippet.trim().length > 0)
		.filter((d) => !d.snippet!.trim().startsWith("[Auto-frame]"));

	// Dedupe by docId/entryId keeping latest timestamp
	const byKey = new Map<string, ShardDocLike>();
	for (const f of folds) {
		const k = f.docId ?? `${f.entryId ?? 0}:${f.snippet!.slice(0, 60)}`;
		const prev = byKey.get(k);
		if (!prev || (f.timestamp ?? 0) >= (prev.timestamp ?? 0)) byKey.set(k, f);
	}
	const uniqueFolds = [...byKey.values()].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));

	// 3a. Extract any explicit "- LEDGER ..." anchors inside fold summaries -> type: fact
	for (const f of uniqueFolds) {
		const anchors = strictAnchorHarvest(f.snippet!);
		for (const anchor of anchors) {
			try {
				const [norm] = validateAndNormalizeLedgerEntries(cwd, [anchor]);
				if (!norm) continue;
				const fact = ledgerEntryToFact(norm, { project: slug.name, session: opts.sessionId });
				const r = saveTinyMemory(fact, slug.slug, { home, archiveSuperseded: true });
				if (r.outcome === "saved") factsSaved++;
				else duplicatesSkipped++;
			} catch {
				/* skip malformed anchor */
			}
		}
	}

	// 3b. Save the final milestone fold summary as a compact migrated session record (with live prov anchors)
	if (uniqueFolds.length > 0) {
		const latest = uniqueFolds[uniqueFolds.length - 1]!;
		const ts = latest.timestamp ?? Date.now();
		const prov: string[] = [];
		const seenF = new Set<string>();
		for (const f of latest.files ?? []) {
			if (prov.length >= 6) break;
			const rel = normalizeRepoRelPath(cwd, f);
			if (!rel || seenF.has(rel)) continue;
			seenF.add(rel);
			const fp = computeFileProvenance(cwd, rel);
			if (fp.exists) prov.push(fp.prov);
		}
		const shortSid = opts.sessionId.slice(0, 8);
		const bodyLines = latest.snippet!.trim().split("\n").slice(0, 48).join("\n");
		const milestoneMem: TinyMemory = {
			id: "",
			type: "session",
			title: `migrated-session-${shortSid}`,
			project: slug.name,
			tags: ["sawtooth", "migrated", "milestone"],
			created: ts,
			createdRaw: new Date(ts).toISOString(),
			source: "pi-sawtooth",
			session: opts.sessionId,
			branch: readGitHeadFast(cwd, home).branch,
			...(prov.length > 0 ? { prov } : {}),
			body: `Migrated milestone from session ${opts.sessionId} (${uniqueFolds.length} fold milestones indexed):\n\n${bodyLines}\n`,
		};
		const r = saveTinyMemory(milestoneMem, slug.slug, { home, archiveSuperseded: true });
		if (r.outcome === "saved") milestonesSaved++;
		else duplicatesSkipped++;
	}

	return {
		ok: true,
		sessionId: opts.sessionId,
		cwd,
		slug: slug.slug,
		projectDir,
		handoffSaved,
		factsSaved,
		milestonesSaved,
		duplicatesSkipped,
		message: `Migrated session ${opts.sessionId.slice(0, 8)} -> ${slug.slug} (handoff=${handoffSaved}, facts=${factsSaved}, milestones=${milestonesSaved}, skipped_dups=${duplicatesSkipped}).`,
	};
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

	const files = (fields.get("files") ?? "").split(",").map((f) => f.trim()).filter(Boolean);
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
	return asEntry ? canonicalLedgerKey(asEntry) : null;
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
		const files = (fields.get("files") ?? "").split(",").map((f) => f.trim()).filter(Boolean).slice(0, 4);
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

// ---- Search (CJK + upstream field weights + recency decay + 100% STALE suppression) ---- //

export interface TinySearchHit {
	mem: TinyMemory;
	score: number;
	status: TinyVerifyStatus;
}

function tokenizeSearchTerms(query: string): string[] {
	const rawTerms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
	const out: string[] = [];
	for (const term of rawTerms) {
		const cleaned = term.replace(/^[.,;:!?()\[\]{}"'`]+|[.,;:!?()\[\]{}"'`]+$/g, "");
		if (!cleaned) continue;
		// Keep non-ASCII / CJK terms of length >= 1; require ASCII terms length >= 2.
		const hasNonAscii = /[^\x00-\x7f]/.test(cleaned);
		if (hasNonAscii || cleaned.length >= 2) out.push(cleaned);
	}
	return out;
}

export function searchTinyMemories(mems: TinyMemory[], cwd: string, query: string, limit: number): TinySearchHit[] {
	const terms = tokenizeSearchTerms(query);
	if (terms.length === 0) return [];
	const nowMs = Date.now();
	const hits: TinySearchHit[] = [];

	for (const mem of mems) {
		const status = verifyTinyMemory(mem, cwd);
		if (status === "STALE") continue;
		const titleL = mem.title.toLowerCase();
		const tagsL = mem.tags.map((t) => t.toLowerCase());
		const bodyL = mem.body.toLowerCase();

		let rawScore = 0;
		for (const term of terms) {
			if (tagsL.some((t) => t === term || t.includes(term))) rawScore += 5.0;
			if (titleL.includes(term)) rawScore += 3.0;
			let count = 0;
			let pos = 0;
			while ((pos = bodyL.indexOf(term, pos)) !== -1) {
				count++;
				pos += term.length;
				if (count >= 16) break;
			}
			if (count > 0) rawScore += Math.sqrt(count);
		}
		if (rawScore <= 0) continue;

		const ageDays = Math.max(0, (nowMs - mem.created) / 86_400_000);
		const recency = 1.0 / (1.0 + ageDays / 90.0);
		const provBoost = status === "VERIFIED-CURRENT" ? 1.25 : status === "MODIFIED-SYMBOL-PRESENT" ? 1.15 : 1.0;
		hits.push({ mem, score: rawScore * recency * provBoost, status });
	}
	hits.sort((a, b) => b.score - a.score || (a.mem.created < b.mem.created ? 1 : -1));
	return hits.slice(0, Math.max(1, limit));
}

// ---- Tool-call path extraction & path-first 0-turn fault-in ---- //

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
				if (esc) esc = false;
				else if (ch === "\\") esc = true;
				else if (ch === quote) quote = null;
				continue;
			}
			if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
			if (ch === "(") depth++;
			else if (ch === ")") {
				depth--;
				if (depth === 0) { endIdx = i + 1; break; }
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

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mentionsRepoPath(text: string, relPath: string): boolean {
	if (!relPath || relPath.length < 3) return false;
	const re = new RegExp("(^|[\\s\"'`(\\[,:])" + escapeRegex(relPath) + "($|[\\s\"'`)\\],:;#])");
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
		if (mem.type === "session" && mem.tags.includes("handoff")) continue;
		if (!mem.prov || mem.prov.length === 0) {
			unverifiedCandidates.push(mem);
			continue;
		}
		// Path-first filter BEFORE stat/verify: 0 stat calls for unrelated memories!
		const hit = mem.prov.some((p) => {
			const at = p.lastIndexOf("@");
			const rawSpec = at >= 0 ? p.slice(0, at) : p;
			return wanted.has(normalizeRepoRelPath(cwd, rawSpec));
		});
		if (!hit) continue;
		const status = verifyTinyMemory(mem, cwd);
		if (status !== "VERIFIED-CURRENT" && status !== "MODIFIED-SYMBOL-PRESENT") continue;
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

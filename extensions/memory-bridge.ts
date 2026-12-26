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
 * Principles: 0 startup prompt bloat (fault-in via tail notes only),
 * prefix-cache monotonicity (never mutates the prompt mid-session),
 * staleness firewall (prov hash verification before any memory surfaces),
 * write safety without locks (O_EXCL create-new, same as the binary).
 */

import { createHash } from "node:crypto";
import {
	closeSync,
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
import { basename, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import type { LedgerEntry, LedgerEntryInput, LedgerKind } from "./project-ledger.ts";

// ---- Store location & project identity (mirrors tinymemory src/store.rs + project.rs) ---- //

export function tinyMemoryHome(): string {
	const env = process.env.TINYMEMORY_HOME;
	if (env && env.trim()) return env;
	return join(homedir(), ".tinymemory");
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

/** FNV-1a 64-bit hex (8 chars) — tinymemory's non-git path hash. */
function fnv8(s: string): string {
	let h = 0xcbf29ce484222335n;
	for (let i = 0; i < s.length; i++) {
		h ^= BigInt(s.charCodeAt(i));
		h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
	}
	return h.toString(16).padStart(16, "0").slice(0, 8);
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

/** Reuse an existing memories/<dir> whose name ends with `-<sha8>` (repo renamed/moved). */
function findSlugBySuffix(sha8: string): string | null {
	const dir = join(tinyMemoryHome(), "memories");
	if (!existsSync(dir)) return null;
	try {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.isDirectory() && entry.name.endsWith("-" + sha8)) return entry.name;
		}
	} catch {
		/* unreadable store dir -> fall through to fresh slug */
	}
	return null;
}

export interface TinySlug {
	slug: string;
	name: string;
	how: string;
}

const slugCache = new Map<string, TinySlug>();

/**
 * Resolve the tinymemory project slug for cwd, mirroring tinymemory's own
 * identity scheme: git root-commit SHA8 (stable across clones, moves, renames,
 * worktrees, branch checkouts), else FNV-1a path hash. Cached per cwd.
 */
export function resolveTinySlug(cwd: string): TinySlug | null {
	const cached = slugCache.get(cwd);
	if (cached) return cached;
	let result: TinySlug | null;
	let top = git(cwd, ["rev-parse", "--show-toplevel"]);
	if (top) {
		for (let i = 0; i < 10; i++) {
			const sup = git(top, ["rev-parse", "--show-superproject-working-tree"]);
			if (!sup) break;
			top = sup;
		}
		const name = basename(top);
		const roots = rootCommitSha8s(top);
		if (roots.length > 0) {
			const reuse = roots.map((s) => findSlugBySuffix(s)).find(Boolean);
			result = { slug: reuse ?? `${tinySanitize(name)}-${roots[0]}`, name, how: "git root-commit" };
		} else {
			const canon = realpathOrSelf(top);
			result = { slug: `${tinySanitize(name)}-${fnv8(canon)}`, name, how: "path hash (empty git repo)" };
		}
	} else {
		const canon = realpathOrSelf(cwd);
		const name = basename(canon);
		result = { slug: `${tinySanitize(name)}-${fnv8(canon)}`, name, how: "path hash (not a git repo)" };
	}
	slugCache.set(cwd, result);
	return result;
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
	/** pi-sawtooth extension: "path@sha256_12:size" repo provenance (binary ignores). */
	prov?: string[];
	body: string;
	/** File the memory was loaded from. */
	path?: string;
}

/** YAML scalar: plain when safe, JSON-quoted otherwise (same rules as memory.rs). */
function yamlScalar(s: string): string {
	const needsQuote =
		s.length === 0 ||
		/[:#"\n\r\t]/.test(s) ||
		/^[-?!|>%@`'{},\[\s]/.test(s) ||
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

/** Lenient parse mirroring Memory::parse — unknown keys ignored, never fatal. */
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
			case "type":
				if (value === "session" || value === "fact" || value === "card") mem.type = value;
				break;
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
				break; // unknown keys: forward compatibility
		}
	}
	if (mem.title.length === 0) mem.title = "(untitled)";
	return mem;
}

// ---- Load (newest-per-slot recall collapse, same semantics as the binary) ---- //

function sameSlot(a: TinyMemory, b: TinyMemory): boolean {
	if (a.type !== b.type || a.title !== b.title) return false;
	if (a.type !== "session") return true;
	return a.branch == null || b.branch == null || a.branch === b.branch;
}

/** Load one slug dir; unparseable files skipped, newest entry per slot wins. */
export function loadTinySlug(slug: string): TinyMemory[] {
	const dir = join(tinyMemoryHome(), "memories", slug);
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
	// Recall collapse: newest per slot (created desc, then id desc for determinism).
	out.sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
	const newest = new Map<string, TinyMemory>();
	for (const mem of out) {
		const key = `${mem.type}|\u0000|${mem.title}`;
		if (!newest.has(key)) newest.set(key, mem);
	}
	return [...newest.values()].sort((a, b) => b.created - a.created);
}

/** Project memories plus the global store (mirrors load_project_and_global). */
export function loadProjectAndGlobal(slug: string): TinyMemory[] {
	const mems = loadTinySlug(slug);
	if (slug !== "_global") mems.push(...loadTinySlug("_global"));
	return mems;
}

// ---- Staleness firewall ---- //

export type TinyVerifyStatus = "VERIFIED-CURRENT" | "STALE" | "UNVERIFIED";

/** Verify every prov anchor ("path@sha256_12:size") against the working tree. */
export function verifyTinyMemory(mem: TinyMemory, cwd: string): TinyVerifyStatus {
	if (!mem.prov || mem.prov.length === 0) return "UNVERIFIED";
	for (const p of mem.prov) {
		const at = p.lastIndexOf("@");
		if (at < 0) return "UNVERIFIED";
		const path = p.slice(0, at);
		const tail = p.slice(at + 1);
		const colon = tail.indexOf(":");
		if (colon < 0) return "UNVERIFIED";
		const sha12 = tail.slice(0, colon);
		const size = tail.slice(colon + 1);
		const abs = isAbsolute(path) ? path : join(cwd, path);
		let st;
		try {
			st = statSync(abs);
		} catch {
			return "STALE";
		}
		if (String(st.size) !== size) return "STALE";
		let cur = "";
		try {
			cur = createHash("sha256").update(readFileSync(abs)).digest("hex").slice(0, 12);
		} catch {
			return "STALE";
		}
		if (cur !== sha12) return "STALE";
	}
	return "VERIFIED-CURRENT";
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

/**
 * Save a memory into memories/<slug>/<id>.md. Concurrency safety without locks:
 * whole file buffered, written with O_EXCL ("wx"); on collision a new id is
 * generated. Duplicate guard: same type + identical body => duplicate.
 * Superseded same-slot entries remain on disk (hidden by recall collapse).
 */
export function saveTinyMemory(mem: TinyMemory, slug: string): TinySaveResult {
	const dir = join(tinyMemoryHome(), "memories", slug);
	mkdirSync(dir, { recursive: true });
	if (!mem.body.endsWith("\n")) mem.body += "\n";
	const existing = loadTinySlug(slug);
	for (const e of existing) {
		if (e.type !== mem.type) continue;
		const retry = mem.type === "fact" ? true : mem.type === "session" ? e.branch == null || mem.branch == null || e.branch === mem.branch : sameSlot(e, mem);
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
			// Never leave a partial file behind (create-new guarantees we own the path).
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

// ---- Ledger <-> tinymemory conversion ---- //

export interface TinySessionMeta {
	project: string;
	session?: string;
	transcript?: string;
	branch?: string;
}

/** Convert a repo-verified LEDGER entry into a prov-anchored tinymemory fact. */
export function ledgerEntryToFact(entry: LedgerEntry, meta: TinySessionMeta): TinyMemory {
	const head = entry.kind === "DECISION" ? entry.choice ?? entry.id : entry.tried ?? entry.id;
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
		prov: entry.prov,
		body: bodyLines.join("\n") + "\n",
	};
}

/**
 * Strict deterministic harvest channel from fold summaries. Only lines of the
 * exact form are harvested (anything else is a no-op — never best-effort
 * extraction from free prose):
 *   - LEDGER DECISION: <choice> | why: <why> | files: a.ts, b.ts
 *   - LEDGER DEAD_END: <tried> | failed_because: <reason> | files: c.ts
 *   - LEDGER MUST: <verbatim rule>   (verbatim guard passes: line is in the summary)
 */
export function strictAnchorHarvest(summary: string): LedgerEntryInput[] {
	const out: LedgerEntryInput[] = [];
	for (const line of summary.split("\n")) {
		const m = /^- LEDGER (MUST|DECISION|DEAD_END):\s*(.+)$/.exec(line.trim());
		if (!m) continue;
		const kind = m[1] as LedgerKind;
		const rest = m[2]!;
		if (kind === "MUST") {
			out.push({ kind, quote: rest.slice(0, 400), sourceText: summary });
			continue;
		}
		const parts = rest.split(" | ");
		const head = (parts[0] ?? "").trim();
		const fields = new Map<string, string>();
		for (const part of parts.slice(1)) {
			const idx = part.indexOf(":");
			if (idx > 0) fields.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
		}
		const files = (fields.get("files") ?? "").split(",").map((f) => f.trim()).filter(Boolean);
		if (kind === "DECISION") {
			out.push({ kind, choice: head.slice(0, 300), why: (fields.get("why") ?? "").slice(0, 300), files });
		} else {
			out.push({
				kind,
				tried: head.slice(0, 300),
				failedBecause: (fields.get("failed_because") ?? fields.get("failedBecause") ?? "").slice(0, 300),
				revisitOnlyIf: (fields.get("revisit_only_if") ?? "").slice(0, 200) || undefined,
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

/** Token search over title+body; STALE entries are skipped, verified ones boosted. */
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
			hits.push({ mem, score: score / tokens.length + (status === "VERIFIED-CURRENT" ? 0.25 : 0), status });
		}
	}
	hits.sort((a, b) => b.score - a.score || (a.mem.created < b.mem.created ? 1 : -1));
	return hits.slice(0, limit);
}

// ---- Fault-in (0-turn, tail-note delivery; caller caps + dedupes) ---- //

/**
 * Verified memories whose prov anchors match the files being touched.
 * Returns short one-line hints for queueNote trailers; caller is responsible
 * for per-session dedupe and count caps.
 */
export function tinyMemoryFaultIn(
	mems: TinyMemory[],
	cwd: string,
	filePaths: string[],
	shownIds: Set<string>,
	maxNotes = 2,
): string[] {
	const wanted = new Set(filePaths.map((f) => f.replace(/^[.\/]+/, "")));
	const notes: string[] = [];
	for (const mem of mems) {
		if (notes.length >= maxNotes) break;
		if (shownIds.has(mem.id) || !mem.prov) continue;
		if (verifyTinyMemory(mem, cwd) !== "VERIFIED-CURRENT") continue;
		const hit = mem.prov.some((p) => wanted.has(p.slice(0, p.lastIndexOf("@")).replace(/^[.\/]+/, "")));
		if (!hit) continue;
		shownIds.add(mem.id);
		const first = mem.body.split("\n").find((l) => l.trim().length > 0) ?? "";
		notes.push(`[tm] ${mem.title} — ${first.slice(0, 140)} (id ${mem.id})`);
	}
	return notes;
}

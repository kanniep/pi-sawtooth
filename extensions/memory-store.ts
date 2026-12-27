/**
 * Native pi-sawtooth cross-session & multi-machine memory store (v6.0).
 *
 * Self-contained plain-Markdown + YAML-frontmatter engine — zero external binaries,
 * zero daemons, zero MCP servers, zero SQLite/vector DBs, zero startup prompt tokens.
 *
 * Store layout (default ~/.pi/agent/memory, override PI_SAWTOOTH_MEMORY_DIR):
 *   memories/<slug>/YYYYMMDD-HHMMSS-<4hex>.md     (O_EXCL write-once, 0 git conflicts)
 *   memories/<slug>/archive/                      (reversible archive on supersede/prune)
 *   memories/_global/                             (cross-repo global preferences & rules)
 *   state/repo-roots.json                         (gitignored immutable root-SHA cache)
 *   state/usage.json                              (gitignored local hit counts for ranking)
 *
 * Security & quality guarantees:
 * - Fail-closed 12-rule pre-write secret scanner (zero secret echo) + <private> redaction.
 * - Live 3-tier SHA-256 + #symbol provenance verification (100% STALE suppression).
 * - Automatic contradiction/slot supersession into archive/ with supersedes: lineage.
 * - 3-layer progressive disclosure: L1 fault-in/search -> L2 read_ref({id:"mem:<id>"}) -> L3 transcript.
 * - IDF-weighted BM25 + CJK/substring + path/symbol + recency + utility ranking.
 */

import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	cpSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
	appendLedgerEntries,
	compileHandoffPacket,
	parseHandoffPacketText,
	parseLedger,
	type HandoffInput,
	type HandoffReadResult,
	type LedgerEntry,
	type LedgerEntryInput,
	type LedgerKind,
} from "./project-ledger.ts";
import { ProjectRecordStore, resolveProjectStorageDir } from "./project-record.ts";
import {
	computeFileProvenance,
	normalizeRepoRelPath,
	readGitHeadFast,
	resolveWorkspaceIdentity,
	verifyProvenanceSpecs,
	type VerifyStatus,
} from "./repo-identity.ts";

// ---- Store Home & Environment ---- //

function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

/**
 * Resolve the native memory store root directory.
 * Precedence:
 *   1. PI_SAWTOOTH_MEMORY_DIR (primary native override)
 *   2. TINYMEMORY_HOME (silent legacy compatibility env)
 *   3. ~/.pi/agent/memory (native default; falls back to ~/.tinymemory only if
 *      native dir does not exist yet and legacy ~/.tinymemory already exists)
 */
export function memoryStoreHome(): string {
	const memDir = process.env.PI_SAWTOOTH_MEMORY_DIR?.trim();
	if (memDir) return memDir;
	const legacyEnv = process.env.TINYMEMORY_HOME?.trim();
	if (legacyEnv) return legacyEnv;
	// Hermetic test/harness isolation: never leak test writes into live user memory store.
	const projOverride = process.env.PI_SAWTOOTH_PROJECT_DIR?.trim();
	if (projOverride) return join(projOverride, "_memory");
	const agentOverride = process.env.PI_CODING_AGENT_DIR?.trim();
	if (agentOverride) return join(agentOverride, "memory");
	const nativeDefault = join(homedir(), ".pi", "agent", "memory");
	if (existsSync(nativeDefault)) return nativeDefault;
	const legacyDir = join(homedir(), ".tinymemory");
	if (existsSync(legacyDir)) return legacyDir;
	return nativeDefault;
}

export function isMemoryStoreEnabled(): boolean {
	return (
		process.env.PI_SAWTOOTH_MEMORY_DISABLE !== "1" &&
		process.env.PI_SAWTOOTH_TINYMEMORY_DISABLE !== "1"
	);
}

export function migrateLegacyStoreDir(
	fromDir: string,
	toDir = join(agentDir(), "memory"),
): { ok: boolean; fromDir: string; toDir: string; moved: boolean; message: string } {
	if (!existsSync(fromDir)) {
		if (existsSync(join(toDir, "memories"))) {
			return { ok: true, fromDir, toDir, moved: false, message: "Already migrated to " + toDir };
		}
		return { ok: false, fromDir, toDir, moved: false, message: "Source store not found: " + fromDir };
	}
	if (fromDir === toDir) {
		return { ok: true, fromDir, toDir, moved: false, message: "Already using " + toDir };
	}
	if (existsSync(toDir) && existsSync(join(toDir, "memories"))) {
		return {
			ok: false,
			fromDir,
			toDir,
			moved: false,
			message: "Target store already exists at " + toDir + "; merge manually or remove target first.",
		};
	}
	mkdirSync(dirname(toDir), { recursive: true });
	try {
		renameSync(fromDir, toDir);
	} catch {
		cpSync(fromDir, toDir, { recursive: true });
		rmSync(fromDir, { recursive: true, force: true });
	}
	return { ok: true, fromDir, toDir, moved: true, message: "Moved memory store " + fromDir + " -> " + toDir };
}

// ---- Fail-Closed Privacy & Secret Scanner (MemDock + claude-mem inspired) ---- //

interface SecretRule {
	id: string;
	pattern: RegExp;
}

const SECRET_RULES: readonly SecretRule[] = [
	{ id: "private_key_pem", pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g },
	{ id: "aws_access_key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
	{ id: "github_token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{22,})\b/g },
	{ id: "anthropic_key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
	{ id: "openai_key", pattern: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g },
	{ id: "google_api_key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
	{ id: "stripe_key", pattern: /\b[sr]k_(?:live|test)_[0-9A-Za-z]{20,}\b/g },
	{ id: "slack_token", pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
	{ id: "jwt_token", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
	{ id: "bearer_token", pattern: /\bBearer\s+[A-Za-z0-9._~+\/=-]{24,}\b/g },
	{ id: "database_url_creds", pattern: /\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s\/]+:[^@\s]{4,}@/gi },
	{
		id: "generic_secret_assign",
		pattern: /\b(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|DB_PASSWORD|CLIENT_SECRET)\s*[:=]\s*["']?[A-Za-z0-9\/+=._-]{16,}["']?/gi,
	},
];

export interface SecretScanResult {
	clean: boolean;
	rules: string[];
}

/** Pure-stdlib 12-rule fail-closed secret scanner. Returns rule IDs only — NEVER echoes secret material. */
export function scanForSecrets(text: string): SecretScanResult {
	if (!text) return { clean: true, rules: [] };
	const rules: string[] = [];
	for (const rule of SECRET_RULES) {
		rule.pattern.lastIndex = 0;
		if (rule.pattern.test(text)) rules.push(rule.id);
	}
	return { clean: rules.length === 0, rules };
}

/** Redact matched secrets in-place (used for auto-generated handoffs/summaries). */
export function redactSecrets(text: string): { text: string; redactedRules: string[] } {
	if (!text) return { text, redactedRules: [] };
	let out = text;
	const redactedRules: string[] = [];
	for (const rule of SECRET_RULES) {
		rule.pattern.lastIndex = 0;
		if (rule.pattern.test(out)) {
			redactedRules.push(rule.id);
			rule.pattern.lastIndex = 0;
			out = out.replace(rule.pattern, "[REDACTED:" + rule.id + "]");
		}
	}
	return { text: out, redactedRules };
}

/** Strip <private>...</private> blocks before saving to persistent memory or BM25 shards. */
export function stripPrivateTags(text: string): { text: string; redactedCount: number } {
	if (!text || !text.includes("<")) return { text, redactedCount: 0 };
	let redactedCount = 0;
	const cleaned = text.replace(/<private>[\s\S]*?<\/private>/gi, () => {
		redactedCount++;
		return "";
	});
	return {
		text: redactedCount > 0 ? cleaned.replace(/\n{3,}/g, "\n\n").trim() : text,
		redactedCount,
	};
}

// ---- Project Identity & Slugging (Worktree-safe root-commit SHA8 + UTF-8 FNV-1a) ---- //

function slugSanitize(raw: string): string {
	let out = "";
	let prevDash = false;
	for (const ch of raw) {
		if (/[\p{L}\p{N}]/u.test(ch)) {
			out += ch.toLowerCase();
			prevDash = false;
		} else if (!prevDash && out.length > 0) {
			out += "-";
			prevDash = true;
		}
	}
	return out.replace(/-+$/, "") || "project";
}

/** 32-bit FNV-1a hash over UTF-8 bytes -> 8 lowercase hex chars. */
export function fnv8(s: string): string {
	const bytes = Buffer.from(s, "utf8");
	let h = 0x811c9dc5;
	for (let i = 0; i < bytes.length; i++) {
		h ^= bytes[i]!;
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(16).padStart(8, "0");
}

function listProjectDirs(home: string): string[] {
	const memRoot = join(home, "memories");
	if (!existsSync(memRoot)) return [];
	try {
		return readdirSync(memRoot, { withFileTypes: true })
			.filter((d) => d.isDirectory() && d.name !== "_global")
			.map((d) => d.name)
			.sort();
	} catch {
		return [];
	}
}

export function findSlugsBySuffix(sha8: string, home = memoryStoreHome()): string[] {
	const suffix = "-" + sha8;
	return listProjectDirs(home).filter((name) => name.endsWith(suffix));
}

export interface ProjectSlug {
	slug: string;
	name: string;
	how: string;
}

export function resolveProjectSlug(cwd: string, home = memoryStoreHome()): ProjectSlug | null {
	if (!cwd) return null;
	const ws = resolveWorkspaceIdentity(cwd, home);
	const base = ws.name;
	if (ws.isGit && ws.rootSha8s.length > 0) {
		const dirs = listProjectDirs(home);
		for (const sha8 of ws.rootSha8s) {
			const match = dirs.find((d) => d.endsWith("-" + sha8));
			if (match) return { slug: match, name: base, how: "git root-commit (existing)" };
		}
		const sha8 = ws.rootSha8s[0]!;
		return { slug: slugSanitize(base) + "-" + sha8, name: base, how: "git root-commit" };
	}
	return { slug: slugSanitize(base) + "-" + fnv8(cwd), name: base, how: "path hash (not a git repo)" };
}

// ---- Memory Data Model & Markdown/YAML Codec ---- //

export type MemoryType = "session" | "fact";

export interface MemoryEntry {
	id: string;
	type: MemoryType;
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
	/** Provenance specs: ["rel/path[#symbol]@sha256_12:lfBytes"] */
	prov?: string[];
	/** Archived predecessor memory ID when this entry superseded an older one. */
	supersedes?: string;
	body: string;
	path?: string;
	slugDir?: string;
	archived?: boolean;
}

function yamlStr(s: string): string {
	const clean = s.replace(/\r?\n/g, " ").trim();
	if (/^[a-zA-Z0-9._\/@:-]+$/.test(clean) && !/^(true|false|null|~)$/i.test(clean)) return clean;
	return JSON.stringify(clean);
}

export function serializeMemory(mem: MemoryEntry): string {
	const lines = [
		"---",
		"id: " + mem.id,
		"type: " + mem.type,
		"title: " + yamlStr(mem.title),
		...(mem.project ? ["project: " + yamlStr(mem.project)] : []),
		"tags: [" + mem.tags.map(yamlStr).join(", ") + "]",
		"created: " + mem.createdRaw,
	];
	if (mem.source) lines.push("source: " + yamlStr(mem.source));
	if (mem.session) lines.push("session: " + yamlStr(mem.session));
	if (mem.transcript) lines.push("transcript: " + yamlStr(mem.transcript));
	if (mem.branch) lines.push("branch: " + yamlStr(mem.branch));
	if (mem.gitHead) lines.push("git_head: " + yamlStr(mem.gitHead));
	if (mem.supersedes) lines.push("supersedes: " + yamlStr(mem.supersedes));
	if (mem.prov && mem.prov.length > 0) {
		lines.push("prov: [" + mem.prov.map(yamlStr).join(", ") + "]");
	}
	lines.push("---", "");
	return lines.join("\n") + mem.body.replace(/\r\n/g, "\n").trimEnd() + "\n";
}

function unquoteYaml(v: string): string {
	const t = v.trim();
	if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
		try {
			return JSON.parse(t) as string;
		} catch {
			return t.slice(1, -1);
		}
	}
	if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
		return t.slice(1, -1).replace(/''/g, "'");
	}
	return t;
}

function parseYamlArray(raw: string): string[] {
	const t = raw.trim();
	if (!t.startsWith("[") || !t.endsWith("]")) return [];
	const inner = t.slice(1, -1).trim();
	if (!inner) return [];
	const items: string[] = [];
	let cur = "";
	let quote: string | null = null;
	let esc = false;
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i]!;
		if (quote) {
			cur += ch;
			if (esc) esc = false;
			else if (ch === "\\" && quote === '"') esc = true;
			else if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			cur += ch;
		} else if (ch === ",") {
			const val = unquoteYaml(cur);
			if (val) items.push(val);
			cur = "";
		} else {
			cur += ch;
		}
	}
	const tail = unquoteYaml(cur);
	if (tail) items.push(tail);
	return items;
}

export function parseMemory(text: string, fallbackCreated: number): MemoryEntry | null {
	const norm = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
	if (!norm.startsWith("---\n")) return null;
	const endIdx = norm.indexOf("\n---", 4);
	if (endIdx < 0) return null;
	const header = norm.slice(4, endIdx);
	const afterEnd = norm.slice(endIdx + 4);
	const body = afterEnd.startsWith("\n") ? afterEnd.slice(1).trim() : afterEnd.trim();

	const map = new Map<string, string>();
	const lines = header.split("\n");
	let curListKey: string | null = null;
	const listValues = new Map<string, string[]>();

	for (const line of lines) {
		if (/^\s*-\s+/.test(line) && curListKey) {
			const item = unquoteYaml(line.replace(/^\s*-\s+/, ""));
			if (item) {
				const arr = listValues.get(curListKey) ?? [];
				arr.push(item);
				listValues.set(curListKey, arr);
			}
			continue;
		}
		curListKey = null;
		const colon = line.indexOf(":");
		if (colon <= 0) continue;
		const key = line.slice(0, colon).trim();
		const val = line.slice(colon + 1).trim();
		if (!val) curListKey = key;
		else map.set(key, val);
	}

	const id = unquoteYaml(map.get("id") ?? "");
	const rawType = unquoteYaml(map.get("type") ?? "fact");
	const type: MemoryType = rawType === "session" ? "session" : "fact";
	const title = unquoteYaml(map.get("title") ?? "");
	if (!title) return null;

	const project = unquoteYaml(map.get("project") ?? "");
	const createdRaw = unquoteYaml(map.get("created") ?? "");
	const parsedDate = Date.parse(createdRaw);
	const created = Number.isFinite(parsedDate) ? parsedDate : fallbackCreated;
	const tags = map.has("tags") ? parseYamlArray(map.get("tags")!) : (listValues.get("tags") ?? []);
	const prov = map.has("prov") ? parseYamlArray(map.get("prov")!) : listValues.get("prov");

	return {
		id,
		type,
		title,
		project,
		tags,
		created,
		createdRaw: createdRaw || new Date(created).toISOString(),
		source: map.has("source") ? unquoteYaml(map.get("source")!) : undefined,
		session: map.has("session") ? unquoteYaml(map.get("session")!) : undefined,
		transcript: map.has("transcript") ? unquoteYaml(map.get("transcript")!) : undefined,
		branch: map.has("branch") ? unquoteYaml(map.get("branch")!) : undefined,
		gitHead: map.has("git_head") ? unquoteYaml(map.get("git_head")!) : undefined,
		supersedes: map.has("supersedes") ? unquoteYaml(map.get("supersedes")!) : undefined,
		prov: prov && prov.length > 0 ? prov : undefined,
		body,
	};
}

// ---- Slot Matching, Contradiction Radar & Loading ---- //

function normTitle(s: string): string {
	return s.toLowerCase().replace(/[^a-z0-9\p{L}\p{N}]+/gu, " ").trim();
}

function extractProvAnchors(prov?: readonly string[]): string[] {
	if (!prov || prov.length === 0) return [];
	return prov
		.map((p) => {
			const at = p.lastIndexOf("@");
			return at > 0 ? p.slice(0, at) : p;
		})
		.filter(Boolean)
		.sort();
}

const SLOT_STOPWORDS = new Set([
	"decision", "must", "dead", "end", "use", "using", "keep", "always", "never",
	"for", "the", "and", "with", "from", "into", "that", "this", "when", "only",
	"via", "per", "not", "all", "are", "was", "has", "have", "instead",
]);

function significantTitleTokens(title: string): string[] {
	return normTitle(title)
		.split(" ")
		.filter((w) => (w.length >= 2 || /[^\x00-\x7f]/.test(w)) && !SLOT_STOPWORDS.has(w));
}

function hasDecisionSubjectOverlap(aTitle: string, bTitle: string): boolean {
	const aToks = significantTitleTokens(aTitle);
	const bToks = significantTitleTokens(bTitle);
	if (aToks.length === 0 || bToks.length === 0) return false;
	const bSet = new Set(bToks);
	let shared = 0;
	for (const t of new Set(aToks)) {
		if (bSet.has(t)) shared++;
	}
	if (shared >= 2) return true;
	const union = new Set([...aToks, ...bToks]).size;
	return union > 0 && shared / union >= 0.35;
}

function decisionSymbolAnchorKey(mem: MemoryEntry): string | null {
	if (mem.type !== "fact" || !mem.title.startsWith("DECISION:")) return null;
	const anchors = extractProvAnchors(mem.prov).filter((x) => x.includes("#"));
	if (anchors.length === 0) return null;
	return (mem.branch ?? "") + "|" + anchors.join("|");
}

export function sameSlot(a: MemoryEntry, b: MemoryEntry): boolean {
	if (a.type !== b.type) return false;
	const aHandoff = a.type === "session" && a.tags.includes("handoff");
	const bHandoff = b.type === "session" && b.tags.includes("handoff");
	if (aHandoff && bHandoff) {
		return (a.branch ?? "") === (b.branch ?? "");
	}
	if (normTitle(a.title) === normTitle(b.title) && (a.branch ?? "") === (b.branch ?? "")) {
		return true;
	}
	const aKey = decisionSymbolAnchorKey(a);
	if (aKey !== null && aKey === decisionSymbolAnchorKey(b)) {
		return hasDecisionSubjectOverlap(a.title, b.title);
	}
	return false;
}

/** O(N) slot collapse using hash buckets (handoff, title+branch, and symbol-anchored decision buckets). */
export function collapseSuperseded(mems: MemoryEntry[]): MemoryEntry[] {
	if (mems.length <= 1) return [...mems];
	const sorted = [...mems].sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
	const kept: MemoryEntry[] = [];
	const seenHandoff = new Set<string>();
	const seenTitle = new Set<string>();
	const decisionBySym = new Map<string, MemoryEntry[]>();

	for (const m of sorted) {
		const branch = m.branch ?? "";
		if (m.type === "session" && m.tags.includes("handoff")) {
			if (seenHandoff.has(branch)) continue;
			seenHandoff.add(branch);
			kept.push(m);
			continue;
		}
		const titleKey = m.type + "|" + branch + "|" + normTitle(m.title);
		if (seenTitle.has(titleKey)) continue;

		const symKey = decisionSymbolAnchorKey(m);
		if (symKey !== null) {
			const bucket = decisionBySym.get(symKey);
			if (bucket && bucket.some((k) => hasDecisionSubjectOverlap(k.title, m.title))) {
				continue;
			}
			if (bucket) bucket.push(m);
			else decisionBySym.set(symKey, [m]);
		}

		seenTitle.add(titleKey);
		kept.push(m);
	}
	return kept;
}

// Per-file (mtimeNs, size) parse cache for O(delta) reloads on large stores (5,000+ memories).
interface ParsedFileCacheEntry {
	mtimeNs: bigint;
	size: number;
	mem: MemoryEntry | null;
}

const MAX_FILE_PARSE_CACHE = 50_000;
const fileParseCache = new Map<string, ParsedFileCacheEntry>();

function loadDirMemories(dir: string, slugDir: string, archived: boolean): MemoryEntry[] {
	if (!existsSync(dir)) return [];
	const out: MemoryEntry[] = [];
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return [];
	}
	if (fileParseCache.size > MAX_FILE_PARSE_CACHE) fileParseCache.clear();
	for (const name of entries) {
		if (!name.endsWith(".md")) continue;
		const full = join(dir, name);
		try {
			const st = statSync(full, { bigint: true });
			const size = Number(st.size);
			if (!st.isFile() || size > 256_000) continue;
			const cached = fileParseCache.get(full);
			let parsed: MemoryEntry | null;
			if (cached && cached.mtimeNs === st.mtimeNs && cached.size === size) {
				parsed = cached.mem;
			} else {
				parsed = parseMemory(readFileSync(full, "utf8"), Number(st.mtimeMs));
				if (parsed) {
					parsed.path = full;
					parsed.slugDir = slugDir;
					parsed.archived = archived;
				}
				fileParseCache.set(full, { mtimeNs: st.mtimeNs, size, mem: parsed });
			}
			if (parsed) out.push(parsed);
		} catch {
			// skip unreadable file
		}
	}
	return out;
}

function loadSingleSlugDir(slug: string, home: string, includeArchived: boolean): MemoryEntry[] {
	const dir = join(home, "memories", slug);
	const active = loadDirMemories(dir, slug, false);
	if (!includeArchived) return active;
	const archived = loadDirMemories(join(dir, "archive"), slug, true);
	return [...active, ...archived];
}

export function loadSlugMemories(slug: string, home = memoryStoreHome(), includeArchived = false): MemoryEntry[] {
	const slugs = slug === "_global" ? ["_global"] : relatedSlugs(slug, home);
	const all: MemoryEntry[] = [];
	const seenIds = new Set<string>();
	for (const s of slugs) {
		for (const mem of loadSingleSlugDir(s, home, includeArchived)) {
			const key = (mem.archived ? "A:" : "") + mem.id;
			if (seenIds.has(key)) continue;
			seenIds.add(key);
			all.push(mem);
		}
	}
	if (includeArchived) return all.sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
	return collapseSuperseded(all);
}

function relatedSlugs(slug: string, home: string): string[] {
	const m = /-([0-9a-f]{8})$/.exec(slug);
	if (!m) return [slug];
	const union = findSlugsBySuffix(m[1]!, home);
	if (!union.includes(slug)) union.unshift(slug);
	return union;
}

export function loadProjectAndGlobalMemories(
	slug: string,
	home = memoryStoreHome(),
	includeArchived = false,
): MemoryEntry[] {
	const slugs = Array.from(new Set([...relatedSlugs(slug, home), "_global"]));
	const all: MemoryEntry[] = [];
	const seenIds = new Set<string>();
	for (const s of slugs) {
		for (const mem of loadSingleSlugDir(s, home, includeArchived)) {
			const key = (mem.archived ? "A:" : "") + mem.id;
			if (seenIds.has(key)) continue;
			seenIds.add(key);
			all.push(mem);
		}
	}
	if (includeArchived) {
		return all.sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
	}
	return collapseSuperseded(all);
}

// ---- mtimeNs-Cached Store Stamp (0 readdirSync calls warm) ---- //

interface DirStampCache {
	memRootMtimeNs: bigint;
	slugs: string[];
	stamp: string;
}

const storeStampCache = new Map<string, DirStampCache>();

export function computeMemoryStoreStamp(slug: string, home = memoryStoreHome()): string {
	const memRoot = join(home, "memories");
	let rootMtimeNs = 0n;
	try {
		rootMtimeNs = statSync(memRoot, { bigint: true }).mtimeNs;
	} catch {
		return "missing";
	}
	const cacheKey = home + "|" + slug;
	const cached = storeStampCache.get(cacheKey);
	const slugs = cached && cached.memRootMtimeNs === rootMtimeNs ? cached.slugs : [...relatedSlugs(slug, home), "_global"];

	const parts: string[] = [String(rootMtimeNs)];
	for (const s of slugs) {
		const dir = join(memRoot, s);
		try {
			const st = statSync(dir, { bigint: true });
			parts.push(s + ":" + st.mtimeNs + ":" + st.size);
		} catch {
			// absent
		}
	}
	const stamp = parts.join("|");
	storeStampCache.set(cacheKey, { memRootMtimeNs: rootMtimeNs, slugs, stamp });
	return stamp;
}

// ---- Local Usage / Utility Tracking (gitignored state/usage.json) ---- //

type UsageMap = Record<string, { hits: number; lastUsed: number }>;
const usageCache = new Map<string, { mtimeMs: number; map: UsageMap }>();

export function loadMemoryUsage(home = memoryStoreHome()): UsageMap {
	const p = join(home, "state", "usage.json");
	try {
		const st = statSync(p);
		const cached = usageCache.get(p);
		if (cached && cached.mtimeMs === st.mtimeMs) return cached.map;
		const parsed = JSON.parse(readFileSync(p, "utf8")) as UsageMap;
		if (parsed && typeof parsed === "object") {
			usageCache.set(p, { mtimeMs: st.mtimeMs, map: parsed });
			return parsed;
		}
	} catch {
		// fresh usage state
	}
	return {};
}

export function recordMemoryUsage(ids: readonly string[], home = memoryStoreHome()): void {
	if (ids.length === 0) return;
	const stateDir = join(home, "state");
	const p = join(stateDir, "usage.json");
	const map = { ...loadMemoryUsage(home) };
	const now = Date.now();
	for (const id of ids) {
		if (!id) continue;
		const cur = map[id] ?? { hits: 0, lastUsed: 0 };
		map[id] = { hits: cur.hits + 1, lastUsed: now };
	}
	const keys = Object.keys(map);
	if (keys.length > 500) {
		keys.sort((a, b) => (map[b]?.lastUsed ?? 0) - (map[a]?.lastUsed ?? 0));
		for (const k of keys.slice(500)) delete map[k];
	}
	try {
		mkdirSync(stateDir, { recursive: true });
		writeFileSync(p, JSON.stringify(map), "utf8");
		usageCache.set(p, { mtimeMs: statSync(p).mtimeMs, map });
	} catch {
		// best effort
	}
}

// ---- Provenance Verification & OWASP ASI06 Sanitization ---- //

export type MemoryVerifyStatus = VerifyStatus;

export function verifyMemory(mem: MemoryEntry, cwd: string): MemoryVerifyStatus {
	if (!mem.prov || mem.prov.length === 0) return "UNVERIFIED";
	return verifyProvenanceSpecs(mem.prov, cwd).status;
}

const INJECTION_RE =
	/(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|system\s+prompt|you\s+are\s+now\s+|disregard\s+all\s+|jailbreak|<\/?(?:system|assistant|tool_call|instructions)[^>]*>)/gi;

export function sanitizeMemoryLine(text: string, maxChars = 140): string {
	const cleaned = stripPrivateTags(text)
		.text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
		.replace(/[\r\n\t]+/g, " ")
		.replace(/\[m\]/gi, "[mem]")
		.replace(INJECTION_RE, "[filtered]")
		.replace(/\s{2,}/g, " ")
		.trim();
	return cleaned.length > maxChars ? cleaned.slice(0, maxChars - 1) + "…" : cleaned;
}

export function sanitizeMemorySnippet(body: string, maxLines = 4): string {
	const cleaned = stripPrivateTags(body).text;
	const lines = cleaned
		.split("\n")
		.map((l) => sanitizeMemoryLine(l, 160))
		.filter(Boolean);
	return lines.slice(0, maxLines).join("\n");
}

// ---- Writing, Archiving, Restoring & Pruning ---- //

function generateMemoryId(now = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	const stamp =
		String(now.getUTCFullYear()) +
		pad(now.getUTCMonth() + 1) +
		pad(now.getUTCDate()) +
		"-" +
		pad(now.getUTCHours()) +
		pad(now.getUTCMinutes()) +
		pad(now.getUTCSeconds());
	return stamp + "-" + randomBytes(2).toString("hex");
}

export interface SaveMemoryResult {
	outcome: "saved" | "duplicate" | "blocked_secret" | "error";
	id: string;
	path?: string;
	superseded: string[];
	archived: string[];
	secretRules?: string[];
	privateRedacted?: number;
	error?: string;
}

export interface SaveMemoryOptions {
	home?: string;
	archiveSuperseded?: boolean;
	redactSecretsInsteadOfBlock?: boolean;
}

export function archiveMemoryFile(memPath: string): boolean {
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

export function restoreMemoryFile(archivedPath: string): boolean {
	try {
		if (!existsSync(archivedPath)) return false;
		const archDir = dirname(archivedPath);
		if (basename(archDir) !== "archive") return false;
		const dest = join(dirname(archDir), basename(archivedPath));
		if (existsSync(dest)) return false;
		renameSync(archivedPath, dest);
		return true;
	} catch {
		return false;
	}
}

export function saveMemory(mem: MemoryEntry, slug: string, opts?: SaveMemoryOptions): SaveMemoryResult {
	const home = opts?.home ?? memoryStoreHome();
	const dir = join(home, "memories", slug);

	const titlePriv = stripPrivateTags(mem.title);
	const bodyPriv = stripPrivateTags(mem.body);
	const privateRedacted = titlePriv.redactedCount + bodyPriv.redactedCount;
	let title = titlePriv.text || mem.title.replace(/<\/?private>/gi, "").trim();
	let body = bodyPriv.text;

	const combined = title + "\n" + body + "\n" + mem.tags.join(" ");
	if (opts?.redactSecretsInsteadOfBlock) {
		title = redactSecrets(title).text;
		body = redactSecrets(body).text;
	} else {
		const scan = scanForSecrets(combined);
		if (!scan.clean) {
			return {
				outcome: "blocked_secret",
				id: "",
				superseded: [],
				archived: [],
				secretRules: scan.rules,
				privateRedacted,
				error: "SECRET_DETECTED: " + scan.rules.join(", "),
			};
		}
	}

	const prepared: MemoryEntry = { ...mem, title, body };

	try {
		mkdirSync(dir, { recursive: true });
		const existing = loadSlugMemories(slug, home);
		const matchingSlot = existing.filter((e) => sameSlot(e, prepared));
		for (const e of matchingSlot) {
			if (e.body.trim() === prepared.body.trim() && JSON.stringify(e.prov ?? []) === JSON.stringify(prepared.prov ?? [])) {
				return { outcome: "duplicate", id: e.id, path: e.path, superseded: [], archived: [], privateRedacted };
			}
		}

		if (matchingSlot.length > 0 && !prepared.supersedes) {
			const latestOld = [...matchingSlot].sort((a, b) => b.created - a.created)[0]!;
			prepared.supersedes = latestOld.id;
		}

		let id = prepared.id;
		let filePath = "";
		for (let attempt = 0; attempt < 8; attempt++) {
			if (!id || attempt > 0) id = generateMemoryId(new Date(prepared.created || Date.now()));
			filePath = join(dir, id + ".md");
			try {
				const fd = openSync(filePath, "wx", 0o644);
				try {
					prepared.id = id;
					writeSync(fd, serializeMemory(prepared), 0, "utf8");
				} finally {
					closeSync(fd);
				}
				break;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code;
				if (code === "EEXIST" && attempt < 7) continue;
				throw err;
			}
		}

		const shouldArchive =
			opts?.archiveSuperseded ?? (prepared.source === "pi-sawtooth" || prepared.tags.includes("sawtooth"));
		const superseded: string[] = [];
		const archived: string[] = [];
		for (const old of matchingSlot) {
			superseded.push(old.id);
			if (shouldArchive && old.path && archiveMemoryFile(old.path)) {
				archived.push(old.id);
			}
		}

		return { outcome: "saved", id: prepared.id, path: filePath, superseded, archived, privateRedacted };
	} catch (err) {
		return {
			outcome: "error",
			id: "",
			superseded: [],
			archived: [],
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

export function findMemoryById(
	mems: readonly MemoryEntry[],
	idOrPrefix: string,
): { mem?: MemoryEntry; ambiguous?: string[] } {
	const needle = idOrPrefix.trim().replace(/^mem:/i, "");
	if (!needle) return {};
	const exact = mems.find((m) => m.id === needle);
	if (exact) return { mem: exact };
	const matches = mems.filter((m) => m.id.startsWith(needle) || m.id.endsWith(needle));
	if (matches.length === 1) return { mem: matches[0] };
	if (matches.length > 1) return { ambiguous: matches.map((m) => m.id) };
	return {};
}

export function archiveMemoryById(
	idOrPrefix: string,
	slug: string,
	home = memoryStoreHome(),
): { ok: boolean; id?: string; message: string } {
	const active = loadProjectAndGlobalMemories(slug, home, false);
	const found = findMemoryById(active, idOrPrefix);
	if (found.ambiguous) {
		return { ok: false, message: "Ambiguous ID prefix " + JSON.stringify(idOrPrefix) + ": " + found.ambiguous.join(", ") };
	}
	if (!found.mem?.path) {
		return { ok: false, message: "Active memory " + JSON.stringify(idOrPrefix) + " not found." };
	}
	const ok = archiveMemoryFile(found.mem.path);
	return ok
		? { ok: true, id: found.mem.id, message: "Archived memory " + found.mem.id + " (" + found.mem.title + ")" }
		: { ok: false, id: found.mem.id, message: "Failed to archive " + found.mem.id };
}

export function restoreMemoryById(
	idOrPrefix: string,
	slug: string,
	home = memoryStoreHome(),
): { ok: boolean; id?: string; message: string } {
	const all = loadProjectAndGlobalMemories(slug, home, true).filter((m) => m.archived);
	const found = findMemoryById(all, idOrPrefix);
	if (found.ambiguous) {
		return { ok: false, message: "Ambiguous archived ID " + JSON.stringify(idOrPrefix) + ": " + found.ambiguous.join(", ") };
	}
	if (!found.mem?.path) {
		return { ok: false, message: "Archived memory " + JSON.stringify(idOrPrefix) + " not found." };
	}
	const ok = restoreMemoryFile(found.mem.path);
	return ok
		? { ok: true, id: found.mem.id, message: "Restored memory " + found.mem.id + " (" + found.mem.title + ")" }
		: { ok: false, id: found.mem.id, message: "Failed to restore " + found.mem.id };
}

export interface SaveHumanMemoryInput {
	text: string;
	title?: string;
	files?: string[];
	tags?: string[];
	global?: boolean;
	cwd: string;
	home?: string;
	session?: string;
	branch?: string;
}

export function saveHumanMemory(input: SaveHumanMemoryInput): SaveMemoryResult & { slug: string } {
	const home = input.home ?? memoryStoreHome();
	const slugObj = input.global ? { slug: "_global", name: "global" } : resolveProjectSlug(input.cwd, home);
	if (!slugObj) {
		return { outcome: "error", id: "", slug: "", superseded: [], archived: [], error: "Could not resolve project slug" };
	}
	const prov: string[] = [];
	const normFiles: string[] = [];
	for (const rawFile of input.files ?? []) {
		const trimmed = rawFile.trim();
		if (!trimmed) continue;
		const fp = computeFileProvenance(input.cwd, trimmed);
		normFiles.push(fp.symbol ? fp.path + "#" + fp.symbol : fp.path);
		if (fp.exists) {
			prov.push(fp.symbol ? fp.path + "#" + fp.symbol + "@" + fp.sha256_12 + ":" + fp.size : fp.prov);
		}
	}
	const now = new Date();
	const firstLine = input.text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "Note";
	const title = (input.title?.trim() || firstLine).slice(0, 100);
	const tags = Array.from(new Set(["sawtooth", "manual", ...(input.tags ?? []).map((t) => t.trim()).filter(Boolean)]));
	const bodyLines = [input.text.trim()];
	if (normFiles.length > 0) bodyLines.push("files: " + normFiles.join(", "));

	const res = saveMemory(
		{
			id: "",
			type: "fact",
			title,
			project: slugObj.name,
			tags,
			created: now.getTime(),
			createdRaw: now.toISOString(),
			source: "pi-sawtooth",
			session: input.session,
			branch: input.global ? undefined : input.branch,
			prov: prov.length > 0 ? prov : undefined,
			body: bodyLines.join("\n") + "\n",
		},
		slugObj.slug,
		{ home, archiveSuperseded: true },
	);
	return { ...res, slug: slugObj.slug };
}

export function formatMemoryDetail(mem: MemoryEntry, cwd: string): string {
	const status = verifyMemory(mem, cwd);
	const lines = [
		"[Memory " + mem.id + " | " + mem.type + " | " + status + (mem.archived ? " | ARCHIVED" : "") + "]",
		"title: " + mem.title,
		"project: " + mem.project + " (" + (mem.slugDir ?? "unknown") + ")",
		"created: " + mem.createdRaw,
		"tags: [" + mem.tags.join(", ") + "]",
	];
	if (mem.branch) lines.push("branch: " + mem.branch);
	if (mem.session) lines.push("session: " + mem.session);
	if (mem.supersedes) lines.push("supersedes: " + mem.supersedes);
	if (mem.prov && mem.prov.length > 0) lines.push("prov: " + mem.prov.join("; "));
	lines.push("", mem.body.trim());
	return lines.join("\n");
}

// ---- Zero-LLM Offline Audit & Prune ---- //

export interface PruneCandidate {
	id: string;
	type: MemoryType;
	title: string;
	reason: "stale_provenance" | "superseded_duplicate" | "aging_session" | "stale_unverified";
	path: string;
	ageDays: number;
}

export interface PruneReport {
	slug: string;
	scanned: number;
	verifiedCurrent: number;
	modifiedSymbolPresent: number;
	unverified: number;
	staleFacts: number;
	staleUnverifiedFacts: number;
	supersededDuplicates: number;
	agingSessions: number;
	candidates: PruneCandidate[];
	archivedIds: string[];
	applied: boolean;
}

export function auditAndPruneMemories(
	slug: string,
	cwd: string,
	opts?: { apply?: boolean; staleSessionDays?: number; unverifiedDays?: number; home?: string },
): PruneReport {
	const home = opts?.home ?? memoryStoreHome();
	const staleSessionDays = Math.max(1, opts?.staleSessionDays ?? 30);
	const unverifiedReportDays = Math.max(1, opts?.unverifiedDays ?? 90);
	const pruneUnverified = typeof opts?.unverifiedDays === "number" && opts.unverifiedDays > 0;
	const now = Date.now();
	const usage = loadMemoryUsage(home);
	const slugs = Array.from(new Set([...relatedSlugs(slug, home), "_global"]));
	const rawAll: MemoryEntry[] = [];
	for (const s of slugs) {
		rawAll.push(...loadSingleSlugDir(s, home, false));
	}
	rawAll.sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));

	let verifiedCurrent = 0;
	let modifiedSymbolPresent = 0;
	let unverified = 0;
	let staleFacts = 0;
	let staleUnverifiedFacts = 0;
	let supersededDuplicates = 0;
	let agingSessions = 0;

	const seenHandoff = new Set<string>();
	const seenTitle = new Set<string>();
	const decisionBySym = new Map<string, MemoryEntry[]>();
	const candidates: PruneCandidate[] = [];

	for (const mem of rawAll) {
		const ageDays = Math.round(Math.max(0, (now - mem.created) / 86_400_000));
		const branch = mem.branch ?? "";
		let isDup = false;
		if (mem.type === "session" && mem.tags.includes("handoff")) {
			if (seenHandoff.has(branch)) isDup = true;
			else seenHandoff.add(branch);
		} else {
			const titleKey = mem.type + "|" + branch + "|" + normTitle(mem.title);
			if (seenTitle.has(titleKey)) {
				isDup = true;
			} else {
				const symKey = decisionSymbolAnchorKey(mem);
				if (symKey !== null) {
					const bucket = decisionBySym.get(symKey);
					if (bucket && bucket.some((k) => hasDecisionSubjectOverlap(k.title, mem.title))) {
						isDup = true;
					} else if (bucket) {
						bucket.push(mem);
					} else {
						decisionBySym.set(symKey, [mem]);
					}
				}
				if (!isDup) seenTitle.add(titleKey);
			}
		}

		if (isDup) {
			supersededDuplicates++;
			if (mem.path) {
				candidates.push({ id: mem.id, type: mem.type, title: mem.title, reason: "superseded_duplicate", path: mem.path, ageDays });
			}
			continue;
		}

		if (mem.type === "fact") {
			const st = verifyMemory(mem, cwd);
			if (st === "VERIFIED-CURRENT") verifiedCurrent++;
			else if (st === "MODIFIED-SYMBOL-PRESENT") modifiedSymbolPresent++;
			else if (st === "UNVERIFIED") {
				unverified++;
				const hits = usage[mem.id]?.hits ?? 0;
				if (ageDays >= unverifiedReportDays && hits === 0) {
					staleUnverifiedFacts++;
					if (pruneUnverified && mem.path) {
						candidates.push({ id: mem.id, type: mem.type, title: mem.title, reason: "stale_unverified", path: mem.path, ageDays });
					}
				}
			} else if (st === "STALE") {
				staleFacts++;
				if (mem.path) {
					candidates.push({ id: mem.id, type: mem.type, title: mem.title, reason: "stale_provenance", path: mem.path, ageDays });
				}
			}
		} else if (!mem.tags.includes("handoff") && ageDays >= staleSessionDays && mem.path) {
			agingSessions++;
			candidates.push({ id: mem.id, type: mem.type, title: mem.title, reason: "aging_session", path: mem.path, ageDays });
		}
	}

	const archivedIds: string[] = [];
	if (opts?.apply) {
		for (const c of candidates) {
			if (archiveMemoryFile(c.path)) archivedIds.push(c.id);
		}
	}

	return {
		slug,
		scanned: rawAll.length,
		verifiedCurrent,
		modifiedSymbolPresent,
		unverified,
		staleFacts,
		staleUnverifiedFacts,
		supersededDuplicates,
		agingSessions,
		candidates,
		archivedIds,
		applied: Boolean(opts?.apply),
	};
}

// ---- Unified Handoff Writer & Zero-Spawn Reader (type: session) ---- //

export interface SaveHandoffResult {
	id: string;
	path?: string;
	outcome: SaveMemoryResult["outcome"];
	archived: string[];
	packet: string;
}

export function saveHandoffMemory(
	slug: string,
	projectName: string,
	input: HandoffInput,
	cwd: string,
	home = memoryStoreHome(),
): SaveHandoffResult {
	const now = new Date();
	const branch = input.repo?.branch;
	const gitHead = input.repo?.head;
	const packet = compileHandoffPacket(input);

	const mem: MemoryEntry = {
		id: "",
		type: "session",
		title: "handoff",
		project: projectName,
		tags: ["sawtooth", "handoff"],
		created: now.getTime(),
		createdRaw: now.toISOString(),
		source: "pi-sawtooth",
		session: input.sessionId,
		branch,
		gitHead,
		body: packet,
	};
	const res = saveMemory(mem, slug, { home, archiveSuperseded: true, redactSecretsInsteadOfBlock: true });
	return { id: res.id, path: res.path, outcome: res.outcome, archived: res.archived, packet };
}

export function readHandoffMemory(
	mems: readonly MemoryEntry[],
	cwd: string,
	branch?: string,
): HandoffReadResult {
	const handoffs = mems
		.filter((m) => m.type === "session" && m.tags.includes("handoff"))
		.sort((a, b) => b.created - a.created);
	if (handoffs.length === 0) return { found: false, text: "" };
	const curBranch = branch ?? readGitHeadFast(cwd)?.branch;
	const chosen = (curBranch ? handoffs.find((h) => h.branch === curBranch) : undefined) ?? handoffs[0]!;
	const ageMs = Math.max(0, Date.now() - chosen.created);
	const parsed = parseHandoffPacketText(chosen.body, ageMs, cwd);
	if (!parsed.previousSessionId && chosen.session) parsed.previousSessionId = chosen.session;
	return parsed;
}

// ---- Legacy Project Continuity & Session Migration ---- //

export interface LegacyMigrationResult {
	ledgerMigrated: number;
	handoffMigrated: boolean;
	skippedDuplicates: number;
}

export function migrateLegacyProjectContinuity(
	cwd: string,
	projectDir: string,
	home = memoryStoreHome(),
): LegacyMigrationResult {
	const slug = resolveProjectSlug(cwd, home);
	if (!slug) return { ledgerMigrated: 0, handoffMigrated: false, skippedDuplicates: 0 };

	let ledgerMigrated = 0;
	let skippedDuplicates = 0;
	let handoffMigrated = false;

	const ledgerPath = join(projectDir, "LEDGER.md");
	if (existsSync(ledgerPath)) {
		try {
			const entries = parseLedger(readFileSync(ledgerPath, "utf8"));
			const head = readGitHeadFast(cwd);
			for (const entry of entries) {
				const fact = ledgerEntryToFact(entry, { project: slug.name, branch: head?.branch });
				const r = saveMemory(fact, slug.slug, { home, archiveSuperseded: true });
				if (r.outcome === "saved") ledgerMigrated++;
				else if (r.outcome === "duplicate") skippedDuplicates++;
			}
			renameSync(ledgerPath, join(projectDir, "LEDGER.migrated.md"));
		} catch {
			// best effort
		}
	}

	const handoffPath = join(projectDir, "HANDOFF.md");
	if (existsSync(handoffPath)) {
		try {
			const raw = readFileSync(handoffPath, "utf8");
			const parsed = parseHandoffPacketText(raw, undefined, cwd);
			if (parsed.found) {
				const now = new Date();
				const mem: MemoryEntry = {
					id: "",
					type: "session",
					title: "handoff",
					project: slug.name,
					tags: ["sawtooth", "handoff", "migrated"],
					created: now.getTime(),
					createdRaw: now.toISOString(),
					source: "pi-sawtooth",
					session: parsed.previousSessionId,
					branch: parsed.gitBranch,
					gitHead: parsed.gitHead,
					body: raw.trim() + "\n",
				};
				const r = saveMemory(mem, slug.slug, { home, archiveSuperseded: true, redactSecretsInsteadOfBlock: true });
				if (r.outcome === "saved") handoffMigrated = true;
			}
			renameSync(handoffPath, join(projectDir, "HANDOFF.migrated.md"));
		} catch {
			// best effort
		}
	}

	return { ledgerMigrated, handoffMigrated, skippedDuplicates };
}

export interface MigrateSessionOptions {
	sessionId: string;
	agentDir?: string;
	home?: string;
	cwd?: string;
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

export function migrateSessionToMemory(opts: MigrateSessionOptions): MigrateSessionResult {
	const home = opts.home ?? memoryStoreHome();
	const aDir = opts.agentDir ?? agentDir();
	const projectsRoot = join(aDir, "pi-sawtooth", "projects");

	let targetProjectDir: string | undefined;
	let discoveredCwd = opts.cwd;

	if (discoveredCwd) {
		targetProjectDir = resolveProjectStorageDir(discoveredCwd);
	} else if (existsSync(projectsRoot)) {
		const safeSid = opts.sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
		for (const ent of readdirSync(projectsRoot, { withFileTypes: true })) {
			if (!ent.isDirectory()) continue;
			const pDir = join(projectsRoot, ent.name);
			const shardPath = join(pDir, "shards", safeSid + ".json");
			const hoPath = join(pDir, "HANDOFF.md");
			const hasShard = existsSync(shardPath);
			let hoMatches = false;
			if (existsSync(hoPath)) {
				const rawHo = readFileSync(hoPath, "utf8");
				if (rawHo.includes(opts.sessionId)) {
					hoMatches = true;
					const m = /^cwd:\s*(.+)$/m.exec(rawHo);
					if (m?.[1]) discoveredCwd = m[1].trim();
				}
			}
			if (hasShard || hoMatches) {
				targetProjectDir = pDir;
				if (!discoveredCwd && hasShard) {
					try {
						const raw = JSON.parse(readFileSync(shardPath, "utf8")) as { docs?: Array<{ sessionPath?: string }> };
						const sp = raw.docs?.find((d) => d.sessionPath)?.sessionPath;
						if (sp && existsSync(sp)) {
							const firstLine = readFileSync(sp, "utf8").split("\n")[0];
							if (firstLine) {
								const hdr = JSON.parse(firstLine) as { cwd?: string };
								if (hdr.cwd) discoveredCwd = hdr.cwd;
							}
						}
					} catch {
						// ignore
					}
				}
				break;
			}
		}
	}

	if (!discoveredCwd || !targetProjectDir) {
		return {
			ok: false,
			sessionId: opts.sessionId,
			handoffSaved: 0,
			factsSaved: 0,
			milestonesSaved: 0,
			duplicatesSkipped: 0,
			message: "Could not locate project directory or cwd for session " + opts.sessionId,
		};
	}

	const slug = resolveProjectSlug(discoveredCwd, home);
	if (!slug) {
		return {
			ok: false,
			sessionId: opts.sessionId,
			cwd: discoveredCwd,
			projectDir: targetProjectDir,
			handoffSaved: 0,
			factsSaved: 0,
			milestonesSaved: 0,
			duplicatesSkipped: 0,
			message: "Could not resolve project slug for " + discoveredCwd,
		};
	}

	let handoffSaved = 0;
	let factsSaved = 0;
	let milestonesSaved = 0;
	let duplicatesSkipped = 0;
	const head = readGitHeadFast(discoveredCwd);

	for (const hoName of ["HANDOFF.md", "HANDOFF.migrated.md"]) {
		const hoPath = join(targetProjectDir, hoName);
		if (!existsSync(hoPath)) continue;
		const rawHo = readFileSync(hoPath, "utf8");
		const parsed = parseHandoffPacketText(rawHo, undefined, discoveredCwd);
		if (parsed.found) {
			const now = new Date();
			const r = saveMemory(
				{
					id: "",
					type: "session",
					title: "handoff",
					project: slug.name,
					tags: ["sawtooth", "handoff", "migrated"],
					created: now.getTime(),
					createdRaw: now.toISOString(),
					source: "pi-sawtooth",
					session: parsed.previousSessionId ?? opts.sessionId,
					branch: parsed.gitBranch ?? head?.branch,
					gitHead: parsed.gitHead ?? head?.head,
					body: rawHo.trim() + "\n",
				},
				slug.slug,
				{ home, archiveSuperseded: true, redactSecretsInsteadOfBlock: true },
			);
			if (r.outcome === "saved") handoffSaved++;
			else if (r.outcome === "duplicate") duplicatesSkipped++;
			if (opts.renameLegacyFiles && hoName === "HANDOFF.md") {
				try { renameSync(hoPath, join(targetProjectDir, "HANDOFF.migrated.md")); } catch { /* ignore */ }
			}
			break;
		}
	}

	for (const ledName of ["LEDGER.md", "LEDGER.migrated.md"]) {
		const ledPath = join(targetProjectDir, ledName);
		if (!existsSync(ledPath)) continue;
		const entries = parseLedger(readFileSync(ledPath, "utf8"));
		for (const entry of entries) {
			const fact = ledgerEntryToFact(entry, { project: slug.name, session: opts.sessionId, branch: head?.branch });
			const r = saveMemory(fact, slug.slug, { home, archiveSuperseded: true });
			if (r.outcome === "saved") factsSaved++;
			else if (r.outcome === "duplicate") duplicatesSkipped++;
		}
		if (opts.renameLegacyFiles && ledName === "LEDGER.md") {
			try { renameSync(ledPath, join(targetProjectDir, "LEDGER.migrated.md")); } catch { /* ignore */ }
		}
		break;
	}

	const safeSid = opts.sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
	const shardPath = join(targetProjectDir, "shards", safeSid + ".json");
	if (existsSync(shardPath)) {
		try {
			const store = new ProjectRecordStore(targetProjectDir, opts.sessionId);
			const rawShard = JSON.parse(readFileSync(shardPath, "utf8")) as {
				docs?: Array<{ kind?: string; snippet?: string; timestamp?: number; files?: string[] }>;
			};
			const foldDocs = (rawShard.docs ?? [])
				.filter((d) => d.kind === "fold_summary" && typeof d.snippet === "string" && !d.snippet.startsWith("[Auto-frame]"))
				.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));

			for (const d of foldDocs) {
				const harvested = strictAnchorHarvest(d.snippet!);
				if (harvested.length > 0) {
					const tmpDir = join(targetProjectDir, ".migrate-tmp");
					const res = appendLedgerEntries(discoveredCwd, tmpDir, harvested);
					rmSync(tmpDir, { recursive: true, force: true });
					for (const e of res.entries) {
						const fact = ledgerEntryToFact(e, { project: slug.name, session: opts.sessionId, branch: head?.branch });
						const sr = saveMemory(fact, slug.slug, { home, archiveSuperseded: true });
						if (sr.outcome === "saved") factsSaved++;
						else if (sr.outcome === "duplicate") duplicatesSkipped++;
					}
				}
			}

			if (foldDocs.length > 0) {
				const distinctSnippets: string[] = [];
				const seen = new Set<string>();
				for (const d of foldDocs.slice(-8)) {
					const norm = sanitizeMemorySnippet(d.snippet!, 5);
					if (norm && !seen.has(norm.slice(0, 80))) {
						seen.add(norm.slice(0, 80));
						distinctSnippets.push(norm);
					}
				}
				if (distinctSnippets.length > 0) {
					const now = new Date();
					const milestoneMem: MemoryEntry = {
						id: "",
						type: "session",
						title: "migrated-session-" + opts.sessionId.slice(0, 8),
						project: slug.name,
						tags: ["sawtooth", "migrated", "milestone"],
						created: now.getTime(),
						createdRaw: now.toISOString(),
						source: "pi-sawtooth",
						session: opts.sessionId,
						branch: head?.branch,
						gitHead: head?.head,
						body: distinctSnippets.slice(-5).join("\n\n---\n\n") + "\n",
					};
					const mr = saveMemory(milestoneMem, slug.slug, { home, archiveSuperseded: true, redactSecretsInsteadOfBlock: true });
					if (mr.outcome === "saved") milestonesSaved++;
					else if (mr.outcome === "duplicate") duplicatesSkipped++;
				}
			}
			void store;
		} catch {
			// best effort
		}
	}

	return {
		ok: true,
		sessionId: opts.sessionId,
		cwd: discoveredCwd,
		slug: slug.slug,
		projectDir: targetProjectDir,
		handoffSaved,
		factsSaved,
		milestonesSaved,
		duplicatesSkipped,
		message: "Migrated session " + opts.sessionId.slice(0, 8) + " -> " + slug.slug + " (handoff=" + handoffSaved + ", facts=" + factsSaved + ", milestones=" + milestonesSaved + ", skipped_dups=" + duplicatesSkipped + ").",
	};
}

// ---- Ledger <-> Memory Conversion & Deduplication ---- //

export interface MemorySessionMeta {
	project: string;
	session?: string;
	transcript?: string;
	branch?: string;
}

export function ledgerEntryToFact(entry: LedgerEntry, meta: MemorySessionMeta): MemoryEntry {
	const head =
		entry.kind === "DECISION"
			? entry.choice ?? entry.id
			: entry.kind === "DEAD_END"
				? entry.tried ?? entry.id
				: entry.quote ?? entry.id;
	const title = (entry.kind + ": " + head).slice(0, 100);
	const bodyLines: string[] = [];
	if (entry.kind === "DECISION") {
		bodyLines.push("choice: " + (entry.choice ?? ""));
		bodyLines.push("why: " + (entry.why ?? ""));
	} else if (entry.kind === "DEAD_END") {
		bodyLines.push("tried: " + (entry.tried ?? ""));
		bodyLines.push("failed_because: " + (entry.failedBecause ?? ""));
		if (entry.revisitOnlyIf) bodyLines.push("revisit_only_if: " + entry.revisitOnlyIf);
	} else {
		bodyLines.push("quote: " + (entry.quote ?? ""));
	}
	if (entry.files && entry.files.length > 0) bodyLines.push("files: " + entry.files.join(", "));
	if (entry.details && entry.details.trim()) {
		bodyLines.push("", "## Details", entry.details.trim());
	}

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
			return sym ? spec + "#" + sym + p.slice(at) : p;
		});
	}

	const now = new Date();
	return {
		id: "",
		type: "fact",
		title,
		project: meta.project,
		tags: Array.from(new Set(["sawtooth", entry.kind.toLowerCase(), ...(entry.tags ?? [])])),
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

export function factToLedgerEntry(mem: MemoryEntry): LedgerEntry | null {
	if (mem.type !== "fact") return null;
	const isSawtooth = mem.source === "pi-sawtooth" || mem.tags.includes("sawtooth");
	if (!isSawtooth) return null;
	const detailsMarker = mem.body.indexOf("\n## Details\n");
	const headerPart = detailsMarker >= 0 ? mem.body.slice(0, detailsMarker) : mem.body;
	const detailsPart = detailsMarker >= 0 ? mem.body.slice(detailsMarker + "\n## Details\n".length).trim() : undefined;
	const fields = new Map<string, string>();
	for (const line of headerPart.split("\n")) {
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
				? files.join(",") + "|" + (fields.get("choice") ?? "")
				: files.join(",") + "|" + (fields.get("tried") ?? "");
	const prefix = kind === "MUST" ? "m" : kind === "DECISION" ? "d" : "x";
	const sha6 = createHash("sha256").update(kind + "|" + keyText.toLowerCase()).digest("hex").slice(0, 6);
	return {
		kind,
		id: prefix + "_" + sha6,
		src: "mem:" + mem.id,
		ts,
		quote: fields.get("quote"),
		files: files.length > 0 ? files : undefined,
		prov,
		choice: fields.get("choice"),
		why: fields.get("why"),
		tried: fields.get("tried"),
		failedBecause: fields.get("failed_because"),
		revisitOnlyIf: fields.get("revisit_only_if"),
		details: detailsPart || undefined,
	};
}

function normKey(s: string): string {
	return s.replace(/\s+/g, " ").trim().toLowerCase();
}

export function canonicalLedgerKey(entry: LedgerEntry): string {
	if (entry.kind === "MUST") return "MUST|" + normKey(entry.quote ?? "");
	if (entry.kind === "DECISION") return "DECISION|" + normKey(entry.choice ?? "");
	return "DEAD_END|" + normKey(entry.tried ?? "");
}

export function canonicalMemoryKey(mem: MemoryEntry): string | null {
	const asEntry = factToLedgerEntry(mem);
	return asEntry ? canonicalLedgerKey(asEntry) : null;
}

export function strictAnchorHarvest(summary: string): LedgerEntryInput[] {
	const out: LedgerEntryInput[] = [];
	for (const line of stripPrivateTags(summary).text.split("\n")) {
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

// ---- IDF-Weighted BM25 + CJK + Path/Symbol + Utility Search (100% STALE suppression) ---- //

export interface MemorySearchHit {
	mem: MemoryEntry;
	score: number;
	status: MemoryVerifyStatus;
}

function tokenizeSearchTerms(query: string): string[] {
	const rawTerms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
	const out: string[] = [];
	for (const term of rawTerms) {
		const cleaned = term.replace(/^[.,;:!?()[\]{}"'`]+|[.,;:!?()[\]{}"'`]+$/g, "");
		if (!cleaned) continue;
		const hasNonAscii = /[^\x00-\x7f]/.test(cleaned);
		if (hasNonAscii || cleaned.length >= 2) out.push(cleaned);
	}
	return out;
}

interface CompiledSearchTerm {
	term: string;
	isAscii: boolean;
	/** Word/identifier boundary matcher (splits camelCase/snake_case/paths, avoids "go" matching "algorithm"). */
	wordRe: RegExp | null;
}

function splitCamelLower(text: string): string {
	const low = text.toLowerCase();
	if (!/[a-z0-9][A-Z]/.test(text)) return low;
	return low + " " + text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
}

function compileSearchTerms(terms: string[]): CompiledSearchTerm[] {
	return terms.map((term) => {
		const isAscii = !/[^\x00-\x7f]/.test(term);
		const wordRe = isAscii ? new RegExp("(?<![a-z0-9])" + escapeRegex(term) + "(?![a-z0-9])", "g") : null;
		return { term, isAscii, wordRe };
	});
}

function termMatchesField(fieldSplitL: string, ct: CompiledSearchTerm): boolean {
	if (!ct.wordRe) return fieldSplitL.includes(ct.term);
	ct.wordRe.lastIndex = 0;
	return ct.wordRe.test(fieldSplitL);
}

function countTermOccurrences(fieldSplitL: string, ct: CompiledSearchTerm): number {
	if (!ct.wordRe) {
		let tf = 0;
		let pos = 0;
		while ((pos = fieldSplitL.indexOf(ct.term, pos)) !== -1) {
			tf++;
			pos += ct.term.length;
			if (tf >= 16) break;
		}
		return tf;
	}
	ct.wordRe.lastIndex = 0;
	let tf = 0;
	while (ct.wordRe.exec(fieldSplitL) !== null) {
		tf++;
		if (tf >= 16) break;
	}
	return tf;
}

export function searchMemories(
	mems: readonly MemoryEntry[],
	cwd: string,
	query: string,
	limit: number,
	opts?: { home?: string; trackUsage?: boolean },
): MemorySearchHit[] {
	const terms = tokenizeSearchTerms(query);
	if (terms.length === 0) return [];
	const compiled = compileSearchTerms(terms);
	const phraseL = terms.length >= 2 ? query.toLowerCase().trim().replace(/\s+/g, " ") : "";
	const nowMs = Date.now();
	const usage = loadMemoryUsage(opts?.home);

	const candidates: Array<{
		mem: MemoryEntry;
		status: MemoryVerifyStatus;
		titleL: string;
		tagsL: string[];
		provL: string[];
		bodyL: string;
	}> = [];
	const df = new Map<string, number>();

	for (const mem of mems) {
		const status = verifyMemory(mem, cwd);
		if (status === "STALE") continue;
		const titleL = splitCamelLower(mem.title);
		const tagsL = mem.tags.map((t) => splitCamelLower(t));
		const provL = (mem.prov ?? []).map((p) => splitCamelLower(p));
		const bodyL = splitCamelLower(mem.body);
		candidates.push({ mem, status, titleL, tagsL, provL, bodyL });
		for (const ct of compiled) {
			if (
				termMatchesField(titleL, ct) ||
				termMatchesField(bodyL, ct) ||
				tagsL.some((t) => t === ct.term || termMatchesField(t, ct)) ||
				provL.some((p) => termMatchesField(p, ct))
			) {
				df.set(ct.term, (df.get(ct.term) ?? 0) + 1);
			}
		}
	}

	const N = Math.max(1, candidates.length);
	const avgBodyLen = candidates.reduce((s, c) => s + Math.max(32, c.bodyL.length), 0) / N;

	const hits: MemorySearchHit[] = [];
	for (const c of candidates) {
		let rawScore = 0;
		const lenNorm = 0.5 + 0.5 * (Math.max(32, c.bodyL.length) / avgBodyLen);
		for (const ct of compiled) {
			const idf = Math.log(1 + (N - (df.get(ct.term) ?? 0) + 0.5) / ((df.get(ct.term) ?? 0) + 0.5));
			const weight = Math.max(0.5, idf);
			if (c.tagsL.some((t) => t === ct.term || termMatchesField(t, ct))) rawScore += 5.0 * weight;
			if (c.provL.some((p) => termMatchesField(p, ct))) rawScore += 4.0 * weight;
			if (termMatchesField(c.titleL, ct)) rawScore += 3.0 * weight;
			const tf = countTermOccurrences(c.bodyL, ct);
			if (tf > 0) {
				rawScore += ((tf * 2.5) / (tf + 1.5 * lenNorm)) * weight;
			}
		}
		if (rawScore <= 0) continue;
		if (phraseL && (c.titleL.includes(phraseL) || c.bodyL.includes(phraseL))) {
			rawScore += 4.0;
		}

		const ageDays = Math.max(0, (nowMs - c.mem.created) / 86_400_000);
		const recency = 1.0 / (1.0 + ageDays / 90.0);
		const provBoost = c.status === "VERIFIED-CURRENT" ? 1.25 : c.status === "MODIFIED-SYMBOL-PRESENT" ? 1.15 : 1.0;
		const utilityBoost = 1.0 + 0.35 * Math.log1p(usage[c.mem.id]?.hits ?? 0);
		hits.push({ mem: c.mem, score: rawScore * recency * provBoost * utilityBoost, status: c.status });
	}

	hits.sort((a, b) => b.score - a.score || (a.mem.created < b.mem.created ? 1 : -1));
	const top = hits.slice(0, Math.max(1, limit));
	if (opts?.trackUsage && top.length > 0) {
		recordMemoryUsage(top.map((h) => h.mem.id), opts.home);
	}
	return top;
}

// ---- Tool-Call Path Extraction & Path-First 0-Turn Fault-In ---- //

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
		for (const pm of argSlice.matchAll(/\bpath\s*:\s*(?:"([^"\\\n]+)"|'([^'\\\n]+)'|`([^`\$\\\n]+)`)/g)) {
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

function extractFaultInRationale(mem: MemoryEntry): { line: string; hasDeepDetails: boolean } {
	const rawLines = mem.body.split("\n").map((l) => l.trim()).filter(Boolean);
	const hasDeepDetails =
		mem.body.includes("## Details") ||
		rawLines.length > 4 ||
		mem.body.trim().length > 260;

	const findField = (prefix: string): string | undefined =>
		rawLines.find((l) => l.toLowerCase().startsWith(prefix));

	// Prefer high-signal rationale over duplicating the title ("choice:"/"tried:" often mirror title).
	let chosen = "";
	if (mem.title.startsWith("DECISION:")) {
		chosen = findField("why:") ?? findField("choice:") ?? rawLines[0] ?? "";
	} else if (mem.title.startsWith("DEAD_END:")) {
		const fb = findField("failed_because:");
		const rev = findField("revisit_only_if:");
		chosen = fb && rev ? fb + " | " + rev : (fb ?? findField("tried:") ?? rawLines[0] ?? "");
	} else if (mem.title.startsWith("MUST:")) {
		chosen = findField("quote:") ?? rawLines[0] ?? "";
	} else {
		const normT = normTitle(mem.title);
		chosen = rawLines.find((l) => normTitle(l) !== normT && !l.startsWith("## ")) ?? rawLines[0] ?? "";
	}
	return { line: sanitizeMemoryLine(chosen, 140), hasDeepDetails };
}

function faultInPriorityScore(
	mem: MemoryEntry,
	status: MemoryVerifyStatus,
	hasSymbolAnchor: boolean,
	usageHits: number,
	nowMs: number,
): number {
	let score =
		status === "VERIFIED-CURRENT" ? 30 : status === "MODIFIED-SYMBOL-PRESENT" ? 22 : 8;
	if (mem.title.startsWith("MUST:")) score += 26;
	else if (mem.title.startsWith("DEAD_END:")) score += 15;
	else if (mem.title.startsWith("DECISION:")) score += 12;
	else score += 10;
	if (hasSymbolAnchor) score += 8;
	score += 6.0 * Math.log1p(usageHits);
	const ageDays = Math.max(0, (nowMs - mem.created) / 86_400_000);
	score += 4.0 / (1.0 + ageDays / 90.0);
	return score;
}

export function memoryFaultIn(
	mems: readonly MemoryEntry[],
	cwd: string,
	filePaths: string[],
	shownIds: Set<string>,
	maxNotes = 2,
	opts?: { home?: string; trackUsage?: boolean },
): string[] {
	const wanted = new Set(filePaths.map((f) => normalizeRepoRelPath(cwd, f)).filter(Boolean));
	if (wanted.size === 0 || maxNotes <= 0) return [];
	const nowMs = Date.now();
	const usage = loadMemoryUsage(opts?.home);

	const ranked: Array<{ mem: MemoryEntry; status: MemoryVerifyStatus; score: number }> = [];

	for (const mem of mems) {
		if (shownIds.has(mem.id)) continue;
		if (mem.type === "session" && mem.tags.includes("handoff")) continue;

		if (mem.prov && mem.prov.length > 0) {
			let touchesWanted = false;
			let hasSymbolAnchor = false;
			for (const p of mem.prov) {
				const at = p.lastIndexOf("@");
				const spec = at > 0 ? p.slice(0, at) : p;
				const h = spec.indexOf("#");
				const rel = normalizeRepoRelPath(cwd, h >= 0 ? spec.slice(0, h) : spec);
				if (wanted.has(rel)) {
					touchesWanted = true;
					if (h >= 0) hasSymbolAnchor = true;
				}
			}
			if (!touchesWanted) continue;

			const status = verifyMemory(mem, cwd);
			if (status === "STALE") continue;
			const score = faultInPriorityScore(mem, status, hasSymbolAnchor, usage[mem.id]?.hits ?? 0, nowMs);
			ranked.push({ mem, status, score });
		} else {
			const haystack = mem.title + "\n" + mem.body;
			let matched = false;
			for (const rel of wanted) {
				if (mentionsRepoPath(haystack, rel)) {
					matched = true;
					break;
				}
			}
			if (!matched) continue;
			const score = faultInPriorityScore(mem, "UNVERIFIED", false, usage[mem.id]?.hits ?? 0, nowMs);
			ranked.push({ mem, status: "UNVERIFIED", score });
		}
	}

	if (ranked.length === 0) return [];
	ranked.sort((a, b) => b.score - a.score || (a.mem.created < b.mem.created ? 1 : -1));

	const notes: string[] = [];
	const surfacedIds: string[] = [];
	for (const cand of ranked.slice(0, maxNotes)) {
		const { mem, status } = cand;
		const tag =
			status === "VERIFIED-CURRENT"
				? "[mem]"
				: status === "MODIFIED-SYMBOL-PRESENT"
					? "[mem ~sym]"
					: "[mem unverified]";
		const { line, hasDeepDetails } = extractFaultInRationale(mem);
		const deepHint = hasDeepDetails ? ` · read_ref("mem:${mem.id}")` : ` (id ${mem.id})`;
		notes.push(tag + " " + sanitizeMemoryLine(mem.title, 80) + (line ? " — " + line : "") + deepHint);
		shownIds.add(mem.id);
		surfacedIds.push(mem.id);
	}

	if (opts?.trackUsage && surfacedIds.length > 0) {
		recordMemoryUsage(surfacedIds, opts.home);
	}
	return notes;
}

export function buildRecallBlock(
	mems: readonly MemoryEntry[],
	cwd: string,
	opts?: { budgetChars?: number; maxSessions?: number },
): string {
	const budget = Math.max(400, opts?.budgetChars ?? 4000);
	const maxSessions = Math.max(0, opts?.maxSessions ?? 2);
	const facts = mems
		.filter((m) => m.type === "fact")
		.map((m) => ({ m, st: verifyMemory(m, cwd) }))
		.filter((x) => x.st !== "STALE");
	const sessions = mems.filter((m) => m.type === "session").slice(0, maxSessions);

	const out: string[] = [];
	let used = 0;
	const push = (block: string): boolean => {
		if (used + block.length + 2 > budget) return false;
		out.push(block);
		used += block.length + 2;
		return true;
	};

	if (facts.length > 0) {
		push("## Durable Facts");
		for (const { m, st } of facts) {
			const badge = st === "VERIFIED-CURRENT" ? "VERIFIED" : st === "MODIFIED-SYMBOL-PRESENT" ? "~sym" : "unverified";
			const snippet = sanitizeMemorySnippet(m.body, 2).replace(/\n/g, " | ");
			if (!push("- [" + badge + "] " + sanitizeMemoryLine(m.title, 90) + " (" + m.id + "): " + snippet)) break;
		}
	}
	if (sessions.length > 0) {
		push("\n## Recent Sessions");
		for (const s of sessions) {
			const snippet = sanitizeMemorySnippet(s.body, 4);
			if (!push("### " + sanitizeMemoryLine(s.title, 80) + " (" + s.createdRaw.slice(0, 10) + ", " + s.id + ")\n" + snippet)) break;
		}
	}
	return out.join("\n").trim();
}

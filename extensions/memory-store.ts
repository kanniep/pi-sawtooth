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
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
	appendLedgerEntries,
	compileHandoffPacket,
	parseHandoffPacketText,
	parseLedger,
	type HandoffInput,
	normalizeLedgerCategory,
	type HandoffReadResult,
	type LedgerCategory,
	type LedgerEntry,
	type LedgerEntryInput,
	type LedgerKind,
} from "./project-ledger.ts";
import { ProjectRecordStore, resolveProjectStorageDir } from "./project-record.ts";
import { redactSecrets, scanForSecrets } from "./secret-scan.ts";

export { redactSecrets, scanForSecrets, redactSecretsSameLength, type SecretScanResult } from "./secret-scan.ts";
import {
	computeFileProvenance,
	inferAnchorSymbol,
	normalizeRepoRelPath,
	readGitHeadFast,
	resolveWorkspaceIdentity,
	runGitSync,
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

/**
 * Resolve optional read-only base memory store layered beneath the active overlay store.
 * Configured via PI_SAWTOOTH_BASE_MEMORY_DIR (e.g. herdr-orbit Dev worktree overlays).
 *
 * Only applies when `home` is the active default store (so isolated callers passing a
 * custom `home` path are never affected by the process environment), and never returns
 * `home` itself. Base stores are strictly read-only: durable non-session facts are read
 * through live, while all writes/archives/prunes target `home` exclusively.
 */
export function memoryBaseStoreHome(home = memoryStoreHome()): string | undefined {
	const raw = process.env.PI_SAWTOOTH_BASE_MEMORY_DIR?.trim();
	if (!raw) return undefined;
	const resolvedHome = resolve(home);
	if (resolvedHome !== resolve(memoryStoreHome())) return undefined;
	const resolvedBase = resolve(raw);
	if (resolvedBase === resolvedHome) return undefined;
	if (!existsSync(resolvedBase)) return undefined;
	return resolvedBase;
}

function isPathInsideDir(filePath: string, dir: string): boolean {
	const rel = relative(resolve(dir), resolve(filePath));
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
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

// ---- Fail-Closed Privacy & Secret Scanner (shared module: secret-scan.ts, v6.6) ---- //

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
		const basePrefix = slugSanitize(base);
		const primarySha8 = ws.rootSha8s[0]!;
		const matchProjectDir = (dirs: string[]): string | undefined => {
			// 1) Exact "<repoName>-<sha8>" match across any root (also heals pre-fix sorted caches).
			for (const sha8 of ws.rootSha8s) {
				const exact = basePrefix + "-" + sha8;
				if (dirs.includes(exact)) return exact;
			}
			// 2) Rename-survival fallback: only match another repo name's dir on the primary lineage root,
			// never on secondary roots brought in via subtree/unrelated-history merges.
			return dirs.find((d) => d.endsWith("-" + primarySha8));
		};
		const dirs = listProjectDirs(home);
		const match = matchProjectDir(dirs);
		if (match) return { slug: match, name: base, how: "git root-commit (existing)" };
		const baseHome = memoryBaseStoreHome(home);
		if (baseHome) {
			const baseMatch = matchProjectDir(listProjectDirs(baseHome));
			if (baseMatch) return { slug: baseMatch, name: base, how: "git root-commit (base)" };
		}
		return { slug: basePrefix + "-" + primarySha8, name: base, how: "git root-commit" };
	}
	return { slug: slugSanitize(base) + "-" + fnv8(cwd), name: base, how: "path hash (not a git repo)" };
}

// ---- Memory Data Model & Markdown/YAML Codec ---- //

export type MemoryType = "session" | "fact";
export type MemoryCategory = LedgerCategory;

export function normalizeMemoryCategory(raw?: string): MemoryCategory | undefined {
	return normalizeLedgerCategory(raw);
}

/** Durable categories that do not depend on code file hashes and must never decay on refactors. */
export function isUnanchoredDurableCategory(cat?: MemoryCategory): boolean {
	return cat === "user" || cat === "feedback" || cat === "reference";
}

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
	/** Optional deterministic replacement slot key (MemStrata; same slot+scope supersedes cleanly). */
	slot?: string;
	/** Optional conditional scope (MemConflict; e.g. "prod", "test", "linux" — distinct scopes never supersede). */
	scope?: string;
	/** Optional non-derivable category: user | feedback | project | reference (v6.2). */
	category?: MemoryCategory;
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
	if (mem.slot) lines.push("slot: " + yamlStr(mem.slot));
	if (mem.scope) lines.push("scope: " + yamlStr(mem.scope));
	if (mem.category) lines.push("category: " + yamlStr(mem.category));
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
		slot: map.has("slot") ? unquoteYaml(map.get("slot")!).trim().toLowerCase() || undefined : undefined,
		scope: map.has("scope") ? unquoteYaml(map.get("scope")!).trim().toLowerCase() || undefined : undefined,
		category: map.has("category") ? normalizeMemoryCategory(unquoteYaml(map.get("category")!)) : undefined,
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

function significantTitleTokens(title: string, excludeTokens?: ReadonlySet<string>): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const push = (raw: string): void => {
		const w = /^[a-z]+$/.test(raw) ? stemAscii(raw) : raw;
		if ((w.length < 2 && !/[^\x00-\x7f]/.test(w)) || SLOT_STOPWORDS.has(w) || excludeTokens?.has(w)) return;
		if (!seen.has(w)) {
			seen.add(w);
			out.push(w);
		}
	};
	for (const raw of title.split(/[^A-Za-z0-9_\p{L}\p{N}]+/u)) {
		if (!raw) continue;
		const full = raw.toLowerCase().replace(/_/g, "");
		if (full) push(full);
		// Also emit camelCase/snake_case subtokens so e.g. findVideoFilesForCode overlaps with code/file.
		const parts = raw
			.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
			.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
			.replace(/_/g, " ")
			.toLowerCase()
			.split(/\s+/)
			.filter(Boolean);
		if (parts.length > 1) {
			for (const p of parts) push(p);
		}
	}
	return out;
}

function hasDecisionSubjectOverlap(aTitle: string, bTitle: string, strict = false, excludeTokens?: ReadonlySet<string>): boolean {
	const aToks = significantTitleTokens(aTitle, excludeTokens);
	const bToks = significantTitleTokens(bTitle, excludeTokens);
	if (aToks.length === 0 || bToks.length === 0) return false;
	const bSet = new Set(bToks);
	let shared = 0;
	for (const t of aToks) {
		if (bSet.has(t)) shared++;
	}
	const minShared = strict ? 3 : 2;
	if (shared >= minShared) return true;
	const union = new Set([...aToks, ...bToks]).size;
	return union > 0 && shared / union >= (strict ? 0.45 : 0.35);
}

function decisionSymbolAnchorKey(mem: MemoryEntry): string | null {
	if (mem.type !== "fact" || !mem.title.startsWith("DECISION:")) return null;
	const anchors = extractProvAnchors(mem.prov).filter((x) => x.includes("#"));
	if (anchors.length === 0) return null;
	return (mem.branch ?? "") + "|" + anchors.join("|");
}

function isTestFilePath(p: string): boolean {
	return /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[^/.]+$/i.test(p);
}

/** v6.8 same-session file-level decision bucket key (dedups iterative fold refinements on the same file). */
function decisionPrimaryFileKey(mem: MemoryEntry): string | null {
	if (mem.type !== "fact" || !mem.title.startsWith("DECISION:") || !mem.session) return null;
	const files = Array.from(
		new Set(
			extractProvAnchors(mem.prov)
				.map((a) => {
					const h = a.indexOf("#");
					return h >= 0 ? a.slice(0, h) : a;
				})
				.filter(Boolean),
		),
	).sort();
	if (files.length === 0) return null;
	const nonTests = files.filter((f) => !isTestFilePath(f));
	const primary = nonTests.length > 0 ? nonTests : files;
	return mem.session + "|" + (mem.branch ?? "") + "|" + primary.join("|");
}

function pathSegmentStopTokens(fileKey: string): Set<string> {
	const out = new Set<string>();
	for (const part of fileKey.split(/[^A-Za-z0-9]+/)) {
		const w = part.toLowerCase();
		if (w.length >= 2) {
			out.add(w);
			if (/^[a-z]+$/.test(w)) out.add(stemAscii(w));
		}
	}
	return out;
}

function normSlotVal(s?: string): string {
	return (s ?? "").trim().toLowerCase();
}

export function sameSlot(a: MemoryEntry, b: MemoryEntry): boolean {
	if (a.type !== b.type) return false;
	const aHandoff = a.type === "session" && a.tags.includes("handoff");
	const bHandoff = b.type === "session" && b.tags.includes("handoff");
	if (aHandoff && bHandoff) {
		return (a.branch ?? "") === (b.branch ?? "");
	}
	// Conditional scope isolation (MemConflict): distinct explicit scopes never supersede each other.
	const aScope = normSlotVal(a.scope);
	const bScope = normSlotVal(b.scope);
	if (aScope !== bScope) return false;
	if ((a.branch ?? "") !== (b.branch ?? "")) return false;

	// Deterministic explicit slot supersession (MemStrata): exact slot+scope+branch match always supersedes.
	const aSlot = normSlotVal(a.slot);
	const bSlot = normSlotVal(b.slot);
	if (aSlot && bSlot && aSlot === bSlot) return true;

	if (normTitle(a.title) === normTitle(b.title)) {
		return true;
	}
	const aKey = decisionSymbolAnchorKey(a);
	if (aKey !== null && aKey === decisionSymbolAnchorKey(b)) {
		return hasDecisionSubjectOverlap(a.title, b.title);
	}
	const aFileKey = decisionPrimaryFileKey(a);
	if (aFileKey !== null && aFileKey === decisionPrimaryFileKey(b)) {
		return hasDecisionSubjectOverlap(a.title, b.title, true, pathSegmentStopTokens(aFileKey));
	}
	return false;
}

/** O(N) slot collapse using hash buckets (handoff, explicit slot+scope, title+branch+scope, symbol-anchored & primary-file decision buckets). */
export function collapseSuperseded(mems: MemoryEntry[]): MemoryEntry[] {
	if (mems.length <= 1) return [...mems];
	const sorted = [...mems].sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
	const kept: MemoryEntry[] = [];
	const seenHandoff = new Set<string>();
	const seenExplicitSlot = new Set<string>();
	const seenTitle = new Set<string>();
	const decisionBySym = new Map<string, MemoryEntry[]>();
	const decisionByFile = new Map<string, MemoryEntry[]>();

	for (const m of sorted) {
		const branch = m.branch ?? "";
		if (m.type === "session" && m.tags.includes("handoff")) {
			if (seenHandoff.has(branch)) continue;
			seenHandoff.add(branch);
			kept.push(m);
			continue;
		}
		const scope = normSlotVal(m.scope);
		const slot = normSlotVal(m.slot);
		if (slot) {
			const slotKey = m.type + "|" + branch + "|" + scope + "|" + slot;
			if (seenExplicitSlot.has(slotKey)) continue;
			seenExplicitSlot.add(slotKey);
		}
		const titleKey = m.type + "|" + branch + "|" + scope + "|" + normTitle(m.title);
		if (seenTitle.has(titleKey)) continue;

		const symKey = decisionSymbolAnchorKey(m);
		if (symKey !== null) {
			const scopedSymKey = scope + "|" + symKey;
			const bucket = decisionBySym.get(scopedSymKey);
			if (bucket && bucket.some((k) => hasDecisionSubjectOverlap(k.title, m.title))) {
				continue;
			}
			if (bucket) bucket.push(m);
			else decisionBySym.set(scopedSymKey, [m]);
		}

		const fileKey = decisionPrimaryFileKey(m);
		if (fileKey !== null) {
			const scopedFileKey = scope + "|" + fileKey;
			const bucket = decisionByFile.get(scopedFileKey);
			const stop = pathSegmentStopTokens(fileKey);
			if (bucket && bucket.some((k) => hasDecisionSubjectOverlap(k.title, m.title, true, stop))) {
				continue;
			}
			if (bucket) bucket.push(m);
			else decisionByFile.set(scopedFileKey, [m]);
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

function appendLayeredBaseFacts(
	slugs: readonly string[],
	home: string,
	seenIds: Set<string>,
	all: MemoryEntry[],
): void {
	const baseHome = memoryBaseStoreHome(home);
	if (!baseHome) return;
	for (const s of slugs) {
		for (const mem of loadSingleSlugDir(s, baseHome, false)) {
			// Never inherit another checkout's ephemeral session handoffs/milestones from base layer.
			if (mem.type === "session") continue;
			const key = mem.id;
			if (seenIds.has(key)) continue;
			seenIds.add(key);
			all.push(mem);
		}
	}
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
	appendLayeredBaseFacts(slugs, home, seenIds, all);
	if (includeArchived) return all.sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
	return collapseSuperseded(all);
}

function relatedSlugs(slug: string, home: string): string[] {
	const m = /-([0-9a-f]{8})$/.exec(slug);
	if (!m) return [slug];
	const seen = new Set<string>([slug]);
	for (const s of findSlugsBySuffix(m[1]!, home)) seen.add(s);
	const baseHome = memoryBaseStoreHome(home);
	if (baseHome) {
		for (const s of findSlugsBySuffix(m[1]!, baseHome)) seen.add(s);
	}
	return Array.from(seen);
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
	appendLayeredBaseFacts(slugs, home, seenIds, all);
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

function computeSingleStoreStamp(slug: string, storeHome: string, extraSlugs?: readonly string[]): string {
	const memRoot = join(storeHome, "memories");
	let rootMtimeNs = 0n;
	try {
		rootMtimeNs = statSync(memRoot, { bigint: true }).mtimeNs;
	} catch {
		return "missing";
	}
	const cacheKey = storeHome + "|" + slug;
	const cached = storeStampCache.get(cacheKey);
	const suffixMatch = /-([0-9a-f]{8})$/.exec(slug);
	const slugs =
		cached && cached.memRootMtimeNs === rootMtimeNs
			? cached.slugs
			: Array.from(new Set([slug, ...(extraSlugs ?? []), ...(suffixMatch ? findSlugsBySuffix(suffixMatch[1]!, storeHome) : []), "_global"]));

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

export function computeMemoryStoreStamp(slug: string, home = memoryStoreHome()): string {
	const primary = computeSingleStoreStamp(slug, home);
	const baseHome = memoryBaseStoreHome(home);
	if (!baseHome) return primary;
	const baseStamp = computeSingleStoreStamp(slug, baseHome);
	return primary + "||base:" + baseStamp;
}

// ---- Local Usage / Utility Tracking (AMIE shown-vs-opened + bounded crowding suppression) ---- //

export interface MemoryUsageEntry {
	/** Explicit recall/open count (backward-compatible primary utility counter). */
	hits: number;
	lastUsed: number;
	/** L1 impression count (fault-in surfaced without necessarily being opened). */
	shown?: number;
	/** Explicit open/search count (read_ref("mem:<id>") or searchMemories hit). */
	opened?: number;
	lastShown?: number;
	lastOpened?: number;
}

type UsageMap = Record<string, MemoryUsageEntry>;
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

function persistUsageMap(home: string, map: UsageMap): void {
	const stateDir = join(home, "state");
	const p = join(stateDir, "usage.json");
	const keys = Object.keys(map);
	if (keys.length > 500) {
		keys.sort(
			(a, b) =>
				Math.max(map[b]?.lastUsed ?? 0, map[b]?.lastShown ?? 0) -
				Math.max(map[a]?.lastUsed ?? 0, map[a]?.lastShown ?? 0),
		);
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

/** Record explicit recall/open utility (read_ref("mem:<id>") or searchMemories). */
export function recordMemoryUsage(ids: readonly string[], home = memoryStoreHome()): void {
	if (ids.length === 0) return;
	const map = { ...loadMemoryUsage(home) };
	const now = Date.now();
	for (const id of ids) {
		if (!id) continue;
		const cur = map[id] ?? { hits: 0, lastUsed: 0 };
		const opened = (cur.opened ?? cur.hits ?? 0) + 1;
		map[id] = {
			...cur,
			hits: cur.hits + 1,
			opened,
			lastUsed: now,
			lastOpened: now,
		};
	}
	persistUsageMap(home, map);
}

/** Record passive L1 fault-in impression without inflating explicit open utility (AMIE anti-crowding). */
export function recordMemoryImpression(ids: readonly string[], home = memoryStoreHome()): void {
	if (ids.length === 0) return;
	const map = { ...loadMemoryUsage(home) };
	const now = Date.now();
	for (const id of ids) {
		if (!id) continue;
		const cur = map[id] ?? { hits: 0, lastUsed: 0 };
		map[id] = {
			...cur,
			shown: (cur.shown ?? 0) + 1,
			lastShown: now,
		};
	}
	persistUsageMap(home, map);
}

/** v6.4: GC AMIE usage keys for ids that left the active set (archive/supersede/prune). */
export function dropMemoryUsage(ids: readonly string[], home = memoryStoreHome()): void {
	if (ids.length === 0) return;
	const map = { ...loadMemoryUsage(home) };
	let changed = false;
	for (const id of ids) {
		if (id && map[id]) {
			delete map[id];
			changed = true;
		}
	}
	if (changed) persistUsageMap(home, map);
}

/**
 * AMIE-inspired utility multiplier:
 *  - Rewards explicitly opened/recalled facts: 1 + 0.35 * ln(1 + opened)
 *  - Applies bounded suppression (floor 0.55x) to repeatedly surfaced L1 facts that are never opened,
 *    preventing rich-get-richer crowding while never deleting any memory.
 */
export function computeUtilityFactor(entry?: MemoryUsageEntry): number {
	if (!entry) return 1.0;
	const opened = entry.opened ?? entry.hits ?? 0;
	const shown = entry.shown ?? 0;
	const boost = 1.0 + 0.35 * Math.log1p(Math.max(0, opened));
	const unusedExcess =
		opened === 0
			? Math.max(0, shown - 3)
			: shown >= 6 && opened / shown < 0.1
				? Math.max(0, shown - opened * 8 - 2)
				: 0;
	const suppression = unusedExcess > 0 ? Math.max(0.55, 1.0 / (1.0 + 0.25 * Math.log1p(unusedExcess))) : 1.0;
	return boost * suppression;
}

// ---- Provenance Verification & OWASP ASI06 Sanitization ---- //

export type MemoryVerifyStatus = VerifyStatus;

export function verifyMemory(mem: MemoryEntry, cwd: string): MemoryVerifyStatus {
	if (!mem.prov || mem.prov.length === 0) return "UNVERIFIED";
	return verifyProvenanceSpecs(mem.prov, cwd).status;
}

/** Human-facing list badge: distinguishes intentional file-less rules/sessions from unanchored code facts. */
export function formatMemoryStatusBadge(mem: MemoryEntry, status: MemoryVerifyStatus): string {
	if (status !== "UNVERIFIED") return status;
	if (mem.type === "session") return "SESSION";
	if (
		mem.slugDir === "_global" ||
		mem.category === "user" ||
		mem.category === "feedback" ||
		mem.category === "reference" ||
		mem.tags.includes("must")
	) {
		return "RULE";
	}
	return "UNVERIFIED";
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
		// v6.4: every archive path (supersede, /memory archive, prune --apply) funnels here;
		// drop the id's AMIE usage key so state/usage.json never accumulates dead entries.
		try {
			dropMemoryUsage([basename(memPath, ".md")], dirname(dirname(dirname(memPath))));
		} catch {
			// best effort — usage GC must never fail an archive
		}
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
			if ((prepared.created || Date.now()) >= latestOld.created) {
				prepared.supersedes = latestOld.id;
			}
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
			if (shouldArchive && old.path && isPathInsideDir(old.path, home) && archiveMemoryFile(old.path)) {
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
	if (!isPathInsideDir(found.mem.path, home)) {
		return { ok: false, id: found.mem.id, message: "Memory " + found.mem.id + " lives in read-only base store and cannot be archived from overlay." };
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
	if (!isPathInsideDir(found.mem.path, home)) {
		return { ok: false, id: found.mem.id, message: "Memory " + found.mem.id + " lives in read-only base store and cannot be restored from overlay." };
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
	slot?: string;
	scope?: string;
	category?: MemoryCategory;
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
	const autoCtx = [input.title, input.text].filter(Boolean).join(" ");
	for (const rawFile of input.files ?? []) {
		const trimmed = rawFile.trim();
		if (!trimmed) continue;
		const hasExplicitSym = trimmed.includes("#");
		const fp = computeFileProvenance(input.cwd, trimmed);
		const sym = hasExplicitSym ? fp.symbol : inferAnchorSymbol(input.cwd, fp.path, autoCtx);
		normFiles.push(sym ? fp.path + "#" + sym : fp.path);
		if (fp.exists) {
			prov.push(sym ? fp.path + "#" + sym + "@" + fp.sha256_12 + ":" + fp.size : fp.prov);
		}
	}
	const now = new Date();
	const firstLine = input.text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "Note";
	const title = (input.title?.trim() || firstLine).slice(0, 100);
	const cat = normalizeMemoryCategory(input.category);
	const tags = Array.from(new Set(["sawtooth", "manual", ...(cat ? [cat] : []), ...(input.tags ?? []).map((t) => t.trim()).filter(Boolean)]));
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
			slot: input.slot?.trim().toLowerCase() || undefined,
			scope: input.scope?.trim().toLowerCase() || undefined,
			category: cat,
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
	if (mem.slot) lines.push("slot: " + mem.slot);
	if (mem.scope) lines.push("scope: " + mem.scope);
	if (mem.category) lines.push("category: " + mem.category);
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
				// v6.2: user/feedback/reference standing rules never decay from missing file hashes.
				const isProtectedCat =
					isUnanchoredDurableCategory(mem.category) || mem.title.startsWith("MUST:");
				const hits = usage[mem.id]?.hits ?? 0;
				if (!isProtectedCat && ageDays >= unverifiedReportDays && hits === 0) {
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
		} else if (!mem.tags.includes("handoff")) {
			// REM milestone session records retain longer (90d) than transient session logs (30d).
			const sessLimit = mem.tags.includes("milestone") ? Math.max(staleSessionDays, 90) : staleSessionDays;
			if (ageDays >= sessLimit && mem.path) {
				agingSessions++;
				candidates.push({ id: mem.id, type: mem.type, title: mem.title, reason: "aging_session", path: mem.path, ageDays });
			}
		}
	}

	const archivedIds: string[] = [];
	if (opts?.apply) {
		for (const c of candidates) {
			if (isPathInsideDir(c.path, home) && archiveMemoryFile(c.path)) archivedIds.push(c.id);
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
	const inferredCat: MemoryCategory =
		entry.category ?? (entry.kind === "MUST" ? "feedback" : "project");
	return {
		id: "",
		type: "fact",
		title,
		project: meta.project,
		tags: Array.from(new Set(["sawtooth", entry.kind.toLowerCase(), inferredCat, ...(entry.tags ?? [])])),
		created: now.getTime(),
		createdRaw: now.toISOString(),
		source: "pi-sawtooth",
		session: meta.session,
		transcript: meta.transcript,
		branch: meta.branch,
		slot: entry.slot,
		scope: entry.scope,
		category: inferredCat,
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
	const KNOWN_KEYS = new Set(["choice", "why", "tried", "failed_because", "revisit_only_if", "quote", "files"]);
	const fields = new Map<string, string>();
	const proseLines: string[] = [];
	for (const line of headerPart.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const idx = line.indexOf(":");
		const maybeKey = idx > 0 ? line.slice(0, idx).trim() : "";
		if (maybeKey && KNOWN_KEYS.has(maybeKey)) {
			fields.set(maybeKey, line.slice(idx + 1).trim());
		} else {
			proseLines.push(trimmed);
		}
	}
	const prose = proseLines.join(" ").trim();
	let kind: LedgerKind | null = null;
	if (fields.has("choice") || /^DECISION:/i.test(mem.title)) kind = "DECISION";
	else if (fields.has("tried") || /^DEAD_END:/i.test(mem.title)) kind = "DEAD_END";
	else if (fields.has("quote") || /^MUST:/i.test(mem.title)) kind = "MUST";
	else if (mem.category === "user" || mem.category === "feedback") kind = "MUST";
	if (!kind) return null;

	const choice =
		fields.get("choice") ??
		(kind === "DECISION" ? mem.title.replace(/^DECISION:\s*/i, "").trim() || prose || undefined : undefined);
	const why = fields.get("why") ?? (kind === "DECISION" && prose && prose !== choice ? prose : undefined);
	const tried =
		fields.get("tried") ??
		(kind === "DEAD_END" ? mem.title.replace(/^DEAD_END:\s*/i, "").trim() || prose || undefined : undefined);
	const failedBecause =
		fields.get("failed_because") ?? (kind === "DEAD_END" && prose && prose !== tried ? prose : undefined);
	const quote =
		fields.get("quote") ??
		(kind === "MUST" ? prose || mem.title.replace(/^MUST:\s*/i, "").trim() || undefined : undefined);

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
			? quote ?? ""
			: kind === "DECISION"
				? files.join(",") + "|" + (choice ?? "")
				: files.join(",") + "|" + (tried ?? "");
	const prefix = kind === "MUST" ? "m" : kind === "DECISION" ? "d" : "x";
	const sha6 = createHash("sha256").update(kind + "|" + keyText.toLowerCase()).digest("hex").slice(0, 6);
	return {
		kind,
		id: prefix + "_" + sha6,
		src: "mem:" + mem.id,
		ts,
		quote,
		files: files.length > 0 ? files : undefined,
		prov,
		choice,
		why,
		tried,
		failedBecause,
		revisitOnlyIf: fields.get("revisit_only_if"),
		details: detailsPart || undefined,
		slot: mem.slot,
		scope: mem.scope,
		category: mem.category,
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
		const slot = (fields.get("slot") ?? "").trim().toLowerCase().slice(0, 80) || undefined;
		const scope = (fields.get("scope") ?? "").trim().toLowerCase().slice(0, 80) || undefined;
		const category = normalizeMemoryCategory(fields.get("category"));
		if (kind === "DECISION") {
			const why = (fields.get("why") ?? "").trim();
			if (!why) continue;
			out.push({ kind, choice: head.slice(0, 200), why: why.slice(0, 200), files, slot, scope, category });
		} else {
			const failedBecause = (fields.get("failed_because") ?? fields.get("failedBecause") ?? "").trim();
			if (!failedBecause) continue;
			out.push({
				kind,
				tried: head.slice(0, 200),
				failedBecause: failedBecause.slice(0, 200),
				revisitOnlyIf: (fields.get("revisit_only_if") ?? "").trim().slice(0, 140) || undefined,
				files,
				slot,
				scope,
				category,
			});
		}
	}
	return out;
}

// ---- BM25F + Suffix Stemming + Code-Identifier Splitting + MMR Diversity Search (100% STALE suppression) ---- //

export interface MemorySearchHit {
	mem: MemoryEntry;
	score: number;
	status: MemoryVerifyStatus;
}

/**
 * Lightweight, deterministic ASCII suffix normalizer (applied identically to queries & indexed docs).
 * Normalizes common English/code inflections (retries/retry, caching/cached/cache, tokens/token)
 * without touching short tokens (<4 chars, so "go"/"log" stay exact) or -ss/-us/-is words ("redis","status").
 */
export function stemAscii(word: string): string {
	if (word.length < 4 || !/^[a-z]+$/.test(word)) return word;
	if (word.endsWith("ss") || word.endsWith("us") || word.endsWith("is")) return word;
	let s = word;
	if (s.length >= 5 && s.endsWith("ies")) return s.slice(0, -3) + "y";
	if (s.length >= 5 && s.endsWith("ied")) return s.slice(0, -3) + "y";
	if (s.length >= 6 && s.endsWith("ing")) {
		s = s.slice(0, -3);
		if (s.length >= 3 && s[s.length - 1] === s[s.length - 2] && /[bcdfghjklmnpqrstvwxz]/.test(s[s.length - 1]!)) {
			s = s.slice(0, -1);
		}
		return s;
	}
	if (s.length >= 5 && s.endsWith("ed")) {
		s = s.slice(0, -2);
		if (s.length >= 3 && s[s.length - 1] === s[s.length - 2] && /[bcdfghjklmnpqrstvwxz]/.test(s[s.length - 1]!)) {
			s = s.slice(0, -1);
		}
		return s;
	}
	if (s.length >= 5 && (s.endsWith("ches") || s.endsWith("shes") || s.endsWith("xes") || s.endsWith("zzes") || s.endsWith("sses"))) {
		return s.slice(0, -2);
	}
	if (s.length >= 4 && s.endsWith("s")) {
		s = s.slice(0, -1);
	}
	if (s.length >= 5 && s.endsWith("e") && /[bcdfghjklmnpqrstvwxz]/.test(s[s.length - 2]!)) {
		return s.slice(0, -1);
	}
	return s;
}

/** Extract identifier-aware word counts (splits camelCase, snake_case, kebab-case, paths; keeps exact + stemmed forms). */
function tokenizeFieldCounts(text: string): { counts: Map<string, number>; len: number; rawLower: string } {
	const counts = new Map<string, number>();
	const bump = (tok: string) => {
		if (!tok) return;
		const cur = counts.get(tok) ?? 0;
		if (cur < 16) counts.set(tok, cur + 1);
	};
	const rawLower = text.toLowerCase();
	let len = 0;

	// Split on whitespace/punctuation while preserving snake_case/camelCase whole tokens AND their sub-parts.
	const rawChunks = text.split(/[^a-zA-Z0-9_\p{L}\p{N}]+/u).filter(Boolean);
	for (const chunk of rawChunks) {
		const low = chunk.toLowerCase();
		const hasNonAscii = /[^\x00-\x7f]/.test(low);
		if (!hasNonAscii && low.length < 2) continue;
		len++;
		bump(low);
		if (!hasNonAscii) {
			const st = stemAscii(low);
			if (st !== low) bump(st);
		}
		// Split camelCase and snake_case sub-identifiers (e.g. rateLimitConfig / rate_limit_config -> rate, limit, config)
		if (/[A-Z_]/.test(chunk)) {
			const parts = chunk
				.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
				.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
				.split(/[\s_]+/)
				.map((p) => p.toLowerCase())
				.filter((p) => p.length >= 2 && p !== low);
			for (const part of parts) {
				bump(part);
				const pst = stemAscii(part);
				if (pst !== part) bump(pst);
			}
		}
	}
	return { counts, len: Math.max(1, len), rawLower };
}

interface CompiledQueryTerm {
	exact: string;
	stem: string;
	isAscii: boolean;
}

function compileQueryTerms(query: string): CompiledQueryTerm[] {
	const rawChunks = query.trim().split(/\s+/).filter(Boolean);
	const out: CompiledQueryTerm[] = [];
	const seen = new Set<string>();
	const pushTerm = (raw: string) => {
		const cleaned = raw.replace(/^[.,;:!?()[\]{}"'`]+|[.,;:!?()[\]{}"'`]+$/g, "");
		if (!cleaned) return;
		const exact = cleaned.toLowerCase();
		const isAscii = !/[^\x00-\x7f]/.test(exact);
		if (isAscii && exact.length < 2) return;
		const stem = isAscii ? stemAscii(exact) : exact;
		const key = exact + "|" + stem;
		if (seen.has(key)) return;
		seen.add(key);
		out.push({ exact, stem, isAscii });
	};
	for (const chunk of rawChunks) {
		pushTerm(chunk);
		if (/[A-Z_\/-]/.test(chunk)) {
			const sub = chunk
				.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
				.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
				.split(/[\s_\/-]+/);
			for (const p of sub) pushTerm(p);
		}
	}
	return out;
}

function fieldTermTf(field: { counts: Map<string, number>; rawLower: string }, qt: CompiledQueryTerm): number {
	if (!qt.isAscii) {
		let tf = 0;
		let pos = 0;
		while ((pos = field.rawLower.indexOf(qt.exact, pos)) !== -1) {
			tf++;
			pos += qt.exact.length;
			if (tf >= 16) break;
		}
		return tf;
	}
	const exactTf = field.counts.get(qt.exact) ?? 0;
	const stemTf = qt.stem !== qt.exact ? (field.counts.get(qt.stem) ?? 0) : 0;
	// Exact form gets full TF; morphological stem match gets 0.85x so exact matches win ties.
	return Math.max(exactTf, stemTf * 0.85);
}

// ---- Token-Jaccard MMR Diversity Selection (xMemory anti-crowding) ---- //

function memoryDiversityTokens(mem: MemoryEntry): Set<string> {
	const text = mem.title + " " + mem.body.slice(0, 220);
	const tokens = new Set<string>();
	for (const w of normTitle(text).split(" ")) {
		if ((w.length >= 3 || /[^\x00-\x7f]/.test(w)) && !SLOT_STOPWORDS.has(w)) {
			tokens.add(stemAscii(w));
		}
	}
	return tokens;
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
	if (a.size === 0 || b.size === 0) return 0;
	let inter = 0;
	const [small, big] = a.size <= b.size ? [a, b] : [b, a];
	for (const t of small) if (big.has(t)) inter++;
	const union = a.size + b.size - inter;
	return union > 0 ? inter / union : 0;
}

/** Greedy MMR selection: maximizes score * (1 - redundancyPenalty * maxJaccard(cand, selected)). */
export function selectWithMmr<T extends { mem: MemoryEntry; score: number }>(
	ranked: readonly T[],
	limit: number,
	redundancyPenalty = 0.45,
): T[] {
	if (ranked.length <= 1 || limit <= 1 || redundancyPenalty <= 0) return ranked.slice(0, Math.max(0, limit));
	const pool = ranked.slice(0, Math.max(limit * 4, 24));
	const tokSets = pool.map((item) => memoryDiversityTokens(item.mem));
	const chosenIdx: number[] = [0];
	const used = new Set<number>([0]);

	while (chosenIdx.length < limit && used.size < pool.length) {
		let bestIdx = -1;
		let bestVal = -Infinity;
		for (let i = 0; i < pool.length; i++) {
			if (used.has(i)) continue;
			let maxSim = 0;
			for (const sIdx of chosenIdx) {
				const sim = jaccardSimilarity(tokSets[i]!, tokSets[sIdx]!);
				if (sim > maxSim) maxSim = sim;
			}
			const val = pool[i]!.score * (1 - redundancyPenalty * maxSim);
			if (val > bestVal) {
				bestVal = val;
				bestIdx = i;
			}
		}
		if (bestIdx < 0) break;
		used.add(bestIdx);
		chosenIdx.push(bestIdx);
	}
	return chosenIdx.map((i) => pool[i]!);
}

/** Detect multi-fact conflicts on the same file#symbol (or >=2 DECISION facts on the same file) in search hits. */
export function detectSearchConflicts(hits: readonly MemorySearchHit[]): Array<{ anchor: string; ids: string[] }> {
	const bySym = new Map<string, Set<string>>();
	const decisionsByFile = new Map<string, Set<string>>();
	for (const h of hits) {
		if (h.mem.type !== "fact") continue;
		const anchors = extractProvAnchors(h.mem.prov);
		for (const a of anchors) {
			if (a.includes("#")) {
				const set = bySym.get(a) ?? new Set<string>();
				set.add(h.mem.id);
				bySym.set(a, set);
			} else if (h.mem.title.startsWith("DECISION:")) {
				const set = decisionsByFile.get(a) ?? new Set<string>();
				set.add(h.mem.id);
				decisionsByFile.set(a, set);
			}
		}
	}
	const out: Array<{ anchor: string; ids: string[] }> = [];
	for (const [anchor, ids] of bySym) {
		if (ids.size >= 2) out.push({ anchor, ids: [...ids] });
	}
	for (const [anchor, ids] of decisionsByFile) {
		if (ids.size >= 2) out.push({ anchor, ids: [...ids] });
	}
	return out;
}

interface TokenizedMemoryFields {
	titleF: { counts: Map<string, number>; len: number; rawLower: string };
	tagsF: { counts: Map<string, number>; len: number; rawLower: string };
	provF: { counts: Map<string, number>; len: number; rawLower: string };
	bodyF: { counts: Map<string, number>; len: number; rawLower: string };
}

/** v6.2 WeakMap tokenization cache: avoids re-tokenizing unchanged MemoryEntry objects across searches (~10-15x faster at N=5k). */
const tokenizedMemoryCache = new WeakMap<MemoryEntry, TokenizedMemoryFields>();

function getTokenizedMemory(mem: MemoryEntry): TokenizedMemoryFields {
	const hit = tokenizedMemoryCache.get(mem);
	if (hit) return hit;
	const computed: TokenizedMemoryFields = {
		titleF: tokenizeFieldCounts(
			mem.title +
				(mem.slot ? " " + mem.slot : "") +
				(mem.scope ? " " + mem.scope : "") +
				(mem.category ? " " + mem.category : ""),
		),
		tagsF: tokenizeFieldCounts(mem.tags.join(" ")),
		provF: tokenizeFieldCounts((mem.prov ?? []).join(" ")),
		bodyF: tokenizeFieldCounts(mem.body),
	};
	tokenizedMemoryCache.set(mem, computed);
	return computed;
}

export function searchMemories(
	mems: readonly MemoryEntry[],
	cwd: string,
	query: string,
	limit: number,
	opts?: { home?: string; trackUsage?: boolean; diversityPenalty?: number },
): MemorySearchHit[] {
	const compiled = compileQueryTerms(query);
	if (compiled.length === 0) return [];
	const phraseL = compiled.length >= 2 ? query.toLowerCase().trim().replace(/\s+/g, " ") : "";
	const nowMs = Date.now();
	const usage = loadMemoryUsage(opts?.home);

	const candidates: Array<{
		mem: MemoryEntry;
		status: MemoryVerifyStatus;
		titleF: { counts: Map<string, number>; len: number; rawLower: string };
		tagsF: { counts: Map<string, number>; len: number; rawLower: string };
		provF: { counts: Map<string, number>; len: number; rawLower: string };
		bodyF: { counts: Map<string, number>; len: number; rawLower: string };
	}> = [];
	const df = new Map<string, number>();

	for (const mem of mems) {
		const status = verifyMemory(mem, cwd);
		if (status === "STALE") continue;
		const { titleF, tagsF, provF, bodyF } = getTokenizedMemory(mem);
		candidates.push({ mem, status, titleF, tagsF, provF, bodyF });
		for (const qt of compiled) {
			if (
				fieldTermTf(titleF, qt) > 0 ||
				fieldTermTf(tagsF, qt) > 0 ||
				fieldTermTf(provF, qt) > 0 ||
				fieldTermTf(bodyF, qt) > 0
			) {
				df.set(qt.exact, (df.get(qt.exact) ?? 0) + 1);
			}
		}
	}

	const N = Math.max(1, candidates.length);
	const avgTitle = Math.max(1, candidates.reduce((s, c) => s + c.titleF.len, 0) / N);
	const avgTags = Math.max(1, candidates.reduce((s, c) => s + c.tagsF.len, 0) / N);
	const avgProv = Math.max(1, candidates.reduce((s, c) => s + c.provF.len, 0) / N);
	const avgBody = Math.max(8, candidates.reduce((s, c) => s + c.bodyF.len, 0) / N);
	const k1 = 1.5;

	const hits: MemorySearchHit[] = [];
	for (const c of candidates) {
		let rawScore = 0;
		const normTitleLen = 0.6 + 0.4 * (c.titleF.len / avgTitle);
		const normTagsLen = 0.8 + 0.2 * (c.tagsF.len / avgTags);
		const normProvLen = 0.8 + 0.2 * (c.provF.len / avgProv);
		const normBodyLen = 0.25 + 0.75 * (c.bodyF.len / avgBody);

		for (const qt of compiled) {
			const docFreq = df.get(qt.exact) ?? 0;
			if (docFreq === 0) continue;
			const idf = Math.max(0.5, Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5)));
			// True BM25F: length-normalized weighted pseudo-TF with sublinear body TF (blocks keyword stuffing).
			const rawBodyTf = fieldTermTf(c.bodyF, qt);
			const bodyTf = rawBodyTf > 0 ? 1 + Math.log(Math.max(1, rawBodyTf)) : 0;
			const tfEff =
				5.0 * (fieldTermTf(c.tagsF, qt) / normTagsLen) +
				4.5 * (fieldTermTf(c.provF, qt) / normProvLen) +
				3.5 * (fieldTermTf(c.titleF, qt) / normTitleLen) +
				1.0 * (bodyTf / normBodyLen);
			if (tfEff > 0) {
				rawScore += idf * ((tfEff * (k1 + 1)) / (tfEff + k1));
			}
		}
		if (rawScore <= 0) continue;
		if (phraseL && (c.titleF.rawLower.includes(phraseL) || c.bodyF.rawLower.includes(phraseL))) {
			rawScore += 2.5;
		}

		const ageDays = Math.max(0, (nowMs - c.mem.created) / 86_400_000);
		const recency = 1.0 / (1.0 + ageDays / 90.0);
		const provBoost = c.status === "VERIFIED-CURRENT" ? 1.25 : c.status === "MODIFIED-SYMBOL-PRESENT" ? 1.15 : 1.0;
		const utilityBoost = computeUtilityFactor(usage[c.mem.id]);
		hits.push({ mem: c.mem, score: rawScore * recency * provBoost * utilityBoost, status: c.status });
	}

	hits.sort((a, b) => b.score - a.score || (a.mem.created < b.mem.created ? 1 : -1));
	const maxOut = Math.max(1, limit);
	const top = selectWithMmr(hits, maxOut, opts?.diversityPenalty ?? 0.35);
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
	usageEntry: MemoryUsageEntry | undefined,
	nowMs: number,
): number {
	let score =
		status === "VERIFIED-CURRENT" ? 30 : status === "MODIFIED-SYMBOL-PRESENT" ? 22 : 8;
	if (mem.title.startsWith("MUST:")) score += 52;
	else if (mem.title.startsWith("DEAD_END:")) score += 15;
	else if (mem.title.startsWith("DECISION:")) score += 12;
	else score += 10;
	if (hasSymbolAnchor) score += 8;
	const ageDays = Math.max(0, (nowMs - mem.created) / 86_400_000);
	score += 4.0 / (1.0 + ageDays / 90.0);
	// AMIE utility factor: boosts opened facts, gently damps repeatedly ignored impressions (floor 0.55x).
	return score * computeUtilityFactor(usageEntry);
}

interface PathIndexedEntry {
	mem: MemoryEntry;
	hasSymbolAnchor: boolean;
	symbol?: string;
}

interface PathMemoryIndex {
	byPath: Map<string, PathIndexedEntry[]>;
	unanchored: MemoryEntry[];
}

/** v6.2 WeakMap path index: turns O(N) fault-in and stale-on-touch lookups into O(matches) (~30-50x faster at N=5k). */
const pathIndexCache = new WeakMap<readonly MemoryEntry[], Map<string, PathMemoryIndex>>();

function getPathMemoryIndex(mems: readonly MemoryEntry[], cwd: string): PathMemoryIndex {
	let byCwd = pathIndexCache.get(mems);
	if (!byCwd) {
		byCwd = new Map();
		pathIndexCache.set(mems, byCwd);
	}
	const hit = byCwd.get(cwd);
	if (hit) return hit;

	const byPath = new Map<string, PathIndexedEntry[]>();
	const unanchored: MemoryEntry[] = [];
	for (const mem of mems) {
		if (mem.type === "session" && mem.tags.includes("handoff")) continue;
		if (mem.prov && mem.prov.length > 0) {
			const perFileSym = new Map<string, { hasSym: boolean; sym?: string }>();
			for (const p of mem.prov) {
				const at = p.lastIndexOf("@");
				const spec = at > 0 ? p.slice(0, at) : p;
				const h = spec.indexOf("#");
				const rel = normalizeRepoRelPath(cwd, h >= 0 ? spec.slice(0, h) : spec);
				if (!rel) continue;
				const sym = h >= 0 ? spec.slice(h + 1) : undefined;
				const prev = perFileSym.get(rel);
				if (!prev || (sym && !prev.hasSym)) perFileSym.set(rel, { hasSym: Boolean(sym), sym });
			}
			for (const [rel, info] of perFileSym) {
				const list = byPath.get(rel);
				const item: PathIndexedEntry = { mem, hasSymbolAnchor: info.hasSym, symbol: info.sym };
				if (list) list.push(item);
				else byPath.set(rel, [item]);
			}
		} else {
			unanchored.push(mem);
		}
	}
	const idx: PathMemoryIndex = { byPath, unanchored };
	byCwd.set(cwd, idx);
	return idx;
}

export function memoryFaultIn(
	mems: readonly MemoryEntry[],
	cwd: string,
	filePaths: string[],
	shownIds: Set<string>,
	maxNotes = 2,
	opts?: { home?: string; trackUsage?: boolean; diversityPenalty?: number },
): string[] {
	const wanted = new Set(filePaths.map((f) => normalizeRepoRelPath(cwd, f)).filter(Boolean));
	if (wanted.size === 0 || maxNotes <= 0) return [];
	const nowMs = Date.now();
	const usage = loadMemoryUsage(opts?.home);
	const idx = getPathMemoryIndex(mems, cwd);

	const ranked: Array<{ mem: MemoryEntry; status: MemoryVerifyStatus; score: number }> = [];
	const seenMem = new Set<string>();

	for (const rel of wanted) {
		const hits = idx.byPath.get(rel);
		if (!hits) continue;
		for (const entry of hits) {
			const { mem, hasSymbolAnchor } = entry;
			if (shownIds.has(mem.id) || seenMem.has(mem.id)) continue;
			seenMem.add(mem.id);
			const status = verifyMemory(mem, cwd);
			if (status === "STALE") continue;
			const score = faultInPriorityScore(mem, status, hasSymbolAnchor, usage[mem.id], nowMs);
			ranked.push({ mem, status, score });
		}
	}

	for (const mem of idx.unanchored) {
		if (shownIds.has(mem.id) || seenMem.has(mem.id)) continue;
		const haystack = mem.title + "\n" + mem.body;
		let matched = false;
		for (const rel of wanted) {
			if (mentionsRepoPath(haystack, rel)) {
				matched = true;
				break;
			}
		}
		if (!matched) continue;
		seenMem.add(mem.id);
		const score = faultInPriorityScore(mem, "UNVERIFIED", false, usage[mem.id], nowMs);
		ranked.push({ mem, status: "UNVERIFIED", score });
	}

	if (ranked.length === 0) return [];
	ranked.sort((a, b) => b.score - a.score || (a.mem.created < b.mem.created ? 1 : -1));
	const selected = selectWithMmr(ranked, maxNotes, opts?.diversityPenalty ?? 0.55);

	const notes: string[] = [];
	const surfacedIds: string[] = [];
	for (const cand of selected) {
		const { mem, status } = cand;
		const scopePart = mem.scope ? " scope:" + sanitizeMemoryLine(mem.scope, 24) : "";
		const tag =
			status === "VERIFIED-CURRENT"
				? "[mem" + scopePart + "]"
				: status === "MODIFIED-SYMBOL-PRESENT"
					? "[mem ~sym" + scopePart + "]"
					: "[mem unverified" + scopePart + "]";
		const { line, hasDeepDetails } = extractFaultInRationale(mem);
		const deepHint = hasDeepDetails ? ` · read_ref("mem:${mem.id}")` : ` (id ${mem.id})`;
		notes.push(tag + " " + sanitizeMemoryLine(mem.title, 80) + (line ? " — " + line : "") + deepHint);
		shownIds.add(mem.id);
		surfacedIds.push(mem.id);
	}

	if (opts?.trackUsage && surfacedIds.length > 0) {
		// Record passive L1 impression (AMIE): does NOT inflate explicit opened/hits utility.
		recordMemoryImpression(surfacedIds, opts.home);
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

// ---- v6.2: MemHouse Active Staleness Lifecycle + Rename Following ---- //

export interface StaleMemoryNudge {
	id: string;
	title: string;
	anchorPath: string;
	movedTo?: string;
	note: string;
}

const gitRenameCache = new Map<string, string | null>();

/**
 * Lightweight on-demand rename detector for vanished anchor files (MemHouse).
 * 1) Checks if a vanished #symbol appears in any currently touched file (0 spawns).
 * 2) Falls back to a single cached `git log --follow --diff-filter=R` check if the old path vanished.
 */
export function detectMovedAnchorPath(
	cwd: string,
	oldRelPath: string,
	symbol?: string,
	touchedRelPaths: readonly string[] = [],
): string | undefined {
	const absOld = join(cwd, oldRelPath);
	if (existsSync(absOld)) return undefined;

	if (symbol && touchedRelPaths.length > 0) {
		const symRe = new RegExp("\\b" + escapeRegex(symbol) + "\\b");
		for (const cand of touchedRelPaths) {
			if (cand === oldRelPath) continue;
			try {
				const abs = join(cwd, cand);
				if (!existsSync(abs)) continue;
				const st = statSync(abs);
				if (!st.isFile() || st.size > 512_000) continue;
				if (symRe.test(readFileSync(abs, "utf8"))) return cand;
			} catch {
				// ignore
			}
		}
	}

	const cacheKey = cwd + "\0" + oldRelPath;
	if (gitRenameCache.has(cacheKey)) return gitRenameCache.get(cacheKey) ?? undefined;
	if (gitRenameCache.size > 256) gitRenameCache.clear();
	let found: string | null = null;
	try {
		const out = runGitSync(cwd, ["log", "-n", "40", "-M", "--name-status", "--diff-filter=R", "--format="]);
		if (out) {
			for (const line of out.split("\n")) {
				const parts = line.trim().split(/\t+/);
				if (parts.length >= 3 && parts[0]?.startsWith("R")) {
					const fromRel = normalizeRepoRelPath(cwd, parts[1]!);
					if (fromRel !== oldRelPath) continue;
					const newRel = normalizeRepoRelPath(cwd, parts[2]!);
					if (newRel && existsSync(join(cwd, newRel))) {
						found = newRel;
						break;
					}
				}
			}
		}
	} catch {
		// ignore non-git
	}
	gitRenameCache.set(cacheKey, found);
	return found ?? undefined;
}

/**
 * MemHouse-style stale-on-touch detector: when an agent reads/edits files that have STALE
 * (unchecked) memories — or edits a file containing a symbol from a vanished STALE anchor —
 * emit a compact maintenance cue (NEVER injecting stale content as truth; 100% STALE suppression intact).
 */
export function findStaleMemoriesForPaths(
	mems: readonly MemoryEntry[],
	cwd: string,
	filePaths: string[],
	alreadyNudgedIds: Set<string>,
	maxNotes = 2,
): StaleMemoryNudge[] {
	const wanted = filePaths.map((f) => normalizeRepoRelPath(cwd, f)).filter(Boolean);
	if (wanted.length === 0 || maxNotes <= 0) return [];
	const idx = getPathMemoryIndex(mems, cwd);
	const nudges: StaleMemoryNudge[] = [];
	const seen = new Set<string>();

	for (const rel of wanted) {
		const hits = idx.byPath.get(rel);
		if (!hits) continue;
		for (const entry of hits) {
			if (nudges.length >= maxNotes) break;
			const { mem, symbol } = entry;
			if (mem.type !== "fact" || alreadyNudgedIds.has(mem.id) || seen.has(mem.id)) continue;
			seen.add(mem.id);
			if (verifyMemory(mem, cwd) !== "STALE") continue;
			const movedTo = detectMovedAnchorPath(cwd, rel, symbol, wanted);
			const shortId = mem.id.slice(-8);
			const movedPart = movedTo ? ` (file moved -> ${movedTo})` : "";
			const note = `[m] unchecked memory ${mem.id} ("${sanitizeMemoryLine(mem.title, 72)}") on ${rel}${movedPart} — re-anchor via compact_context({memoryAction:{verify:"${shortId}"}}) or archive via {memoryAction:{archive:"${shortId}"}}`;
			alreadyNudgedIds.add(mem.id);
			nudges.push({ id: mem.id, title: mem.title, anchorPath: rel, movedTo, note });
		}
	}

	// Also check if any touched file inherited a #symbol from a STALE memory whose original file vanished.
	if (nudges.length < maxNotes) {
		for (const [oldRel, entries] of idx.byPath) {
			if (nudges.length >= maxNotes) break;
			if (wanted.includes(oldRel) || existsSync(join(cwd, oldRel))) continue;
			for (const entry of entries) {
				if (nudges.length >= maxNotes) break;
				const { mem, symbol } = entry;
				if (!symbol || mem.type !== "fact" || alreadyNudgedIds.has(mem.id) || seen.has(mem.id)) continue;
				if (verifyMemory(mem, cwd) !== "STALE") continue;
				const movedTo = detectMovedAnchorPath(cwd, oldRel, symbol, wanted);
				if (!movedTo || !wanted.includes(movedTo)) continue;
				seen.add(mem.id);
				alreadyNudgedIds.add(mem.id);
				const shortId = mem.id.slice(-8);
				const note = `[m] unchecked memory ${mem.id} ("${sanitizeMemoryLine(mem.title, 72)}") anchored to vanished ${oldRel}#${symbol} (moved -> ${movedTo}) — re-anchor via compact_context({memoryAction:{verify:"${shortId}"}}) or archive via {memoryAction:{archive:"${shortId}"}}`;
				nudges.push({ id: mem.id, title: mem.title, anchorPath: oldRel, movedTo, note });
			}
		}
	}
	return nudges;
}

// ---- v6.2: GovMem 3-Way Write Gate & Staged Candidates (state/candidates.json) ---- //

export interface MemoryCandidate {
	id: string;
	slug: string;
	kind: LedgerKind;
	category: MemoryCategory;
	text: string;
	files?: string[];
	created: number;
	reason: string;
}

const CANDIDATE_DECISION_RE =
	/(?:\bwhy\b|\bbecause\b|\binstead of\b|\btrade-?off\b|\binvariant\b|\bdecided\b|\bchosen\b|\bchose\b|\bkeep\b.+\bso\b|\bnever\b|\bmust\b)/i;
const CANDIDATE_DEAD_END_RE =
	/(?:\bdead[ _-]?end\b|\bfailed because\b|\bregression\b|\bbroke\b|\btrap\b|\bdo not\b|\bdon't\b|\bavoid\b|\breverted\b)/i;
const CANDIDATE_NOISE_RE =
	/^(?:next:|open:|verified:|status:|ran |running |tests? pass|tsc clean|git status|committed |pushed |edited |updated |reading )/i;

/**
 * Deterministic GovMem candidate extractor: extracts ONLY high-signal rationale/failure lines
 * into `needs-review` staging (NEVER blind auto-promotion into memories/).
 */
export function extractFoldCandidates(
	summary: string,
	touchedFiles: readonly string[],
	cwd: string,
	existingMems: readonly MemoryEntry[] = [],
): Array<Omit<MemoryCandidate, "id" | "slug" | "created">> {
	const clean = stripPrivateTags(summary).text;
	const existingKeys = new Set(existingMems.map((m) => normTitle(m.title)));
	const out: Array<Omit<MemoryCandidate, "id" | "slug" | "created">> = [];
	const seenLine = new Set<string>();
	const normTouched = touchedFiles.map((f) => normalizeRepoRelPath(cwd, f)).filter(Boolean);

	let inDecisionsSection = false;
	for (const rawLine of clean.split("\n")) {
		const line = rawLine.trim();
		if (!line) continue;
		if (/^(?:2\)|##)\s*DECISIONS/i.test(line)) {
			inDecisionsSection = true;
			continue;
		}
		if (/^(?:[134]\)|##)/i.test(line)) {
			inDecisionsSection = false;
			continue;
		}
		if (/^-\s*LEDGER\s+(?:MUST|DECISION|DEAD_END):/i.test(line)) continue;
		if (!/^[-*•]\s+/.test(line)) continue;
		const body = line.replace(/^[-*•]\s+/, "").trim();
		if (body.length < 24 || body.length > 260) continue;
		if (CANDIDATE_NOISE_RE.test(body)) continue;
		if (!scanForSecrets(body).clean) continue;

		const isDeadEnd = CANDIDATE_DEAD_END_RE.test(body);
		const isDecision = inDecisionsSection || CANDIDATE_DECISION_RE.test(body);
		if (!isDeadEnd && !isDecision) continue;

		const nk = normTitle(body).slice(0, 80);
		if (seenLine.has(nk) || existingKeys.has(nk)) continue;
		seenLine.add(nk);

		const matchedFiles = normTouched.filter((rel) => mentionsRepoPath(body, rel)).slice(0, 4);
		out.push({
			kind: isDeadEnd ? "DEAD_END" : "DECISION",
			category: "project",
			text: sanitizeMemoryLine(body, 220),
			files: matchedFiles.length > 0 ? matchedFiles : undefined,
			reason: isDeadEnd ? "failure_lesson" : "decision_rationale",
		});
		if (out.length >= 4) break;
	}
	return out;
}

function candidatesFilePath(home: string): string {
	return join(home, "state", "candidates.json");
}

function readAllCandidates(home: string): Record<string, MemoryCandidate[]> {
	const file = candidatesFilePath(home);
	if (!existsSync(file)) return {};
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, MemoryCandidate[]>;
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

function writeAllCandidates(home: string, map: Record<string, MemoryCandidate[]>): void {
	const file = candidatesFilePath(home);
	mkdirSync(dirname(file), { recursive: true });
	const tmp = file + ".tmp." + process.pid + "." + Date.now();
	writeFileSync(tmp, JSON.stringify(map, null, 2) + "\n", "utf8");
	renameSync(tmp, file);
}

export function loadMemoryCandidates(slug: string, home = memoryStoreHome()): MemoryCandidate[] {
	return readAllCandidates(home)[slug] ?? [];
}

export function stageMemoryCandidates(
	slug: string,
	items: ReadonlyArray<Omit<MemoryCandidate, "id" | "slug" | "created">>,
	home = memoryStoreHome(),
): MemoryCandidate[] {
	if (items.length === 0) return [];
	const all = readAllCandidates(home);
	const cur = all[slug] ?? [];
	const seen = new Set(cur.map((c) => normTitle(c.text).slice(0, 80)));
	const added: MemoryCandidate[] = [];
	const now = Date.now();
	for (const item of items) {
		if (!scanForSecrets(item.text).clean) continue;
		const nk = normTitle(item.text).slice(0, 80);
		if (!nk || seen.has(nk)) continue;
		seen.add(nk);
		const id = "cand_" + createHash("sha256").update(slug + "|" + nk).digest("hex").slice(0, 8);
		const cand: MemoryCandidate = { ...item, id, slug, created: now };
		cur.push(cand);
		added.push(cand);
	}
	if (added.length > 0) {
		all[slug] = cur.slice(-15);
		writeAllCandidates(home, all);
	}
	return added;
}

export function dismissMemoryCandidate(
	slug: string,
	idOrPrefix: string,
	home = memoryStoreHome(),
): { ok: boolean; id?: string; message: string } {
	const all = readAllCandidates(home);
	const cur = all[slug] ?? [];
	const needle = idOrPrefix.trim().toLowerCase();
	const idx = cur.findIndex((c) => c.id.toLowerCase() === needle || c.id.toLowerCase().endsWith(needle) || c.id.toLowerCase().startsWith(needle));
	if (idx < 0) return { ok: false, message: "Candidate not found: " + idOrPrefix };
	const [removed] = cur.splice(idx, 1);
	all[slug] = cur;
	writeAllCandidates(home, all);
	return { ok: true, id: removed!.id, message: "Dismissed candidate " + removed!.id };
}

export function promoteMemoryCandidate(
	slug: string,
	idOrPrefix: string,
	cwd: string,
	home = memoryStoreHome(),
): { ok: boolean; memoryId?: string; message: string } {
	const all = readAllCandidates(home);
	const cur = all[slug] ?? [];
	const needle = idOrPrefix.trim().toLowerCase();
	const idx = cur.findIndex((c) => c.id.toLowerCase() === needle || c.id.toLowerCase().endsWith(needle) || c.id.toLowerCase().startsWith(needle));
	if (idx < 0) return { ok: false, message: "Candidate not found: " + idOrPrefix };
	const cand = cur[idx]!;
	const res = saveHumanMemory({
		text: cand.text,
		title: cand.kind + ": " + cand.text.slice(0, 85),
		files: cand.files,
		category: cand.category,
		tags: [cand.kind.toLowerCase(), "reviewed"],
		cwd,
		home,
	});
	if (res.outcome === "blocked_secret") {
		return { ok: false, message: "Blocked secret during promotion: " + (res.secretRules ?? []).join(", ") };
	}
	if (res.outcome === "error") {
		return { ok: false, message: "Promotion failed: " + (res.error ?? "unknown error") };
	}
	cur.splice(idx, 1);
	all[slug] = cur;
	writeAllCandidates(home, all);
	return { ok: true, memoryId: res.id, message: "Promoted " + cand.id + " -> memory " + res.id };
}

// ---- v6.2: REM Milestone Session Records & In-Loop Struggle-Gate Recall ---- //

export interface SaveMilestoneInput {
	title: string;
	summary: string;
	files?: string[];
	tags?: string[];
	sessionId?: string;
	branch?: string;
	gitHead?: string;
}

const MAX_ACTIVE_MILESTONES = 12;

/**
 * REM-style compact phase-structured milestone record (`type: session`, tag `milestone`).
 * Separate from the rolling `handoff` slot so completed releases/milestones remain searchable
 * across machines; caps active milestones at 12 (archiving oldest beyond cap).
 */
export function saveMilestoneMemory(
	slug: string,
	projectName: string,
	input: SaveMilestoneInput,
	cwd: string,
	home = memoryStoreHome(),
): SaveMemoryResult {
	const now = new Date();
	const head = readGitHeadFast(cwd);
	const prov: string[] = [];
	const normFiles: string[] = [];
	for (const f of (input.files ?? []).slice(0, 6)) {
		const fp = computeFileProvenance(cwd, f);
		normFiles.push(fp.symbol ? fp.path + "#" + fp.symbol : fp.path);
		if (fp.exists) {
			prov.push(fp.symbol ? fp.path + "#" + fp.symbol + "@" + fp.sha256_12 + ":" + fp.size : fp.prov);
		}
	}
	const bodyParts = [input.summary.trim()];
	if (normFiles.length > 0) bodyParts.push("", "files: " + normFiles.join(", "));

	const res = saveMemory(
		{
			id: "",
			type: "session",
			title: "milestone: " + input.title.trim().slice(0, 88),
			project: projectName,
			tags: Array.from(new Set(["sawtooth", "milestone", ...(input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)])),
			created: now.getTime(),
			createdRaw: now.toISOString(),
			source: "pi-sawtooth",
			session: input.sessionId,
			branch: input.branch ?? head?.branch,
			gitHead: input.gitHead ?? head?.head,
			category: "project",
			prov: prov.length > 0 ? prov : undefined,
			body: bodyParts.join("\n") + "\n",
		},
		slug,
		{ home, archiveSuperseded: true, redactSecretsInsteadOfBlock: true },
	);

	if (res.outcome === "saved") {
		const milestones = loadSingleSlugDir(slug, home, false)
			.filter((m) => m.type === "session" && m.tags.includes("milestone") && !m.tags.includes("handoff"))
			.sort((a, b) => b.created - a.created);
		for (const old of milestones.slice(MAX_ACTIVE_MILESTONES)) {
			if (old.path && archiveMemoryFile(old.path)) res.archived.push(old.id);
		}
	}
	return res;
}

/** v6.4: minimum BM25 score for ordinary facts to surface as struggle cues (same gate as hook user-prompt). */
const STRUGGLE_MIN_SCORE = 4;
/** v6.4: lower floor for DEAD_END/milestone lessons so distinctive single-term failure recall survives. */
const STRUGGLE_MIN_SCORE_PRIORITY = 2;

/**
 * REM + PROJECTMEM in-loop struggle gate: called ONLY after consecutive tool errors (>=2).
 * Prioritizes DEAD_ENDs, milestone records, and verified facts relevant to the failing file/error.
 */
export function struggleRecall(
	mems: readonly MemoryEntry[],
	cwd: string,
	touchedPaths: readonly string[],
	errorText: string,
	shownIds: Set<string>,
	maxNotes = 2,
	opts?: { home?: string; trackUsage?: boolean },
): string[] {
	if (mems.length === 0 || maxNotes <= 0) return [];
	const errTerms = errorText
		.replace(/[^a-zA-Z0-9_./#-]+/g, " ")
		.split(/\s+/)
		.filter((w) => w.length >= 4 && !/^(?:error|failed|line|file|node|true|false|null)$/i.test(w))
		.slice(0, 12);
	const pathTerms = touchedPaths.map((p) => normalizeRepoRelPath(cwd, p)).filter(Boolean);
	const query = [...pathTerms, ...errTerms].join(" ").trim();
	if (!query) return [];

	const pool = mems.filter((m) => !shownIds.has(m.id) && !(m.type === "session" && m.tags.includes("handoff")));
	if (pool.length === 0) return [];
	const hits = searchMemories(pool, cwd, query, maxNotes * 3, { home: opts?.home, trackUsage: false, diversityPenalty: 0.45 });
	// v6.4 precision gate: weak incidental matches (e.g. a reference fact sharing one common token
	// with the error text) must not surface as struggle cues; DEAD_END/milestone lessons keep a
	// lower floor so single-distinctive-term failure lessons still recall.
	const gated = hits.filter((h) => {
		const priority = h.mem.title.startsWith("DEAD_END:") || h.mem.tags.includes("milestone");
		return h.score >= (priority ? STRUGGLE_MIN_SCORE_PRIORITY : STRUGGLE_MIN_SCORE);
	});
	if (gated.length === 0) return [];

	// Boost DEAD_END & milestone memories during struggle so prior failure lessons surface first.
	const reranked = gated
		.map((h) => ({
			...h,
			score:
				h.score *
				(h.mem.title.startsWith("DEAD_END:") ? 1.8 : h.mem.tags.includes("milestone") ? 1.35 : 1.0),
		}))
		.sort((a, b) => b.score - a.score)
		.slice(0, maxNotes);

	const notes: string[] = [];
	const surfaced: string[] = [];
	for (const h of reranked) {
		const { line, hasDeepDetails } = extractFaultInRationale(h.mem);
		const deepHint = hasDeepDetails ? ` · read_ref("mem:${h.mem.id}")` : ` (id ${h.mem.id})`;
		notes.push(`[mem struggle] ${sanitizeMemoryLine(h.mem.title, 80)}${line ? " — " + line : ""}${deepHint}`);
		shownIds.add(h.mem.id);
		surfaced.push(h.mem.id);
	}
	if (opts?.trackUsage && surfaced.length > 0) recordMemoryImpression(surfaced, opts.home);
	return notes;
}

// ---- v6.3: MemHouse verify/re-anchor & doctor diagnostics ---- //

export interface RefreshMemoryProvenanceResult {
	ok: boolean;
	id: string;
	action: "unchanged" | "refreshed" | "moved" | "skipped" | "forced";
	message: string;
	newProv?: string[];
	newFiles?: string[];
}

/**
 * Refresh provenance hashes for MODIFIED-SYMBOL-PRESENT (~sym) memories or follow
 * git mv renames when the anchored symbol exists at the moved path. Refuses to
 * blindly re-verify genuinely STALE anchors unless force or explicit overrideFiles.
 */
export function refreshMemoryProvenance(
	mem: MemoryEntry,
	cwd: string,
	opts?: { force?: boolean; overrideFiles?: string[]; home?: string },
): RefreshMemoryProvenanceResult {
	const home = opts?.home ?? memoryStoreHome();
	if (!mem.path || !mem.slugDir || mem.archived) {
		return { ok: false, id: mem.id, action: "skipped", message: `${mem.id}: not an active on-disk memory` };
	}
	if (!isPathInsideDir(mem.path, home)) {
		return { ok: false, id: mem.id, action: "skipped", message: `${mem.id}: read-only base store memory cannot be modified from overlay` };
	}
	if (mem.type !== "fact" && !mem.tags.includes("milestone")) {
		return { ok: true, id: mem.id, action: "skipped", message: `${mem.id}: non-fact session memory skipped` };
	}
	if (opts?.overrideFiles?.length) {
		const newProv: string[] = [];
		const newFiles: string[] = [];
		for (const spec of opts.overrideFiles) {
			const fp = computeFileProvenance(cwd, spec);
			if (!fp.exists) {
				return { ok: false, id: mem.id, action: "skipped", message: `${mem.id}: override path ${spec} missing` };
			}
			newFiles.push(fp.symbol ? `${fp.path}#${fp.symbol}` : fp.path);
			newProv.push(fp.symbol ? `${fp.path}#${fp.symbol}@${fp.sha256_12}:${fp.size}` : fp.prov);
		}
		const body = mem.body.replace(/^files:.*$/m, "files: " + newFiles.join(", "));
		const updated: MemoryEntry = { ...mem, prov: newProv, body };
		writeFileSync(mem.path, serializeMemory(updated), "utf8");
		fileParseCache.delete(mem.path); // same-size rewrite within one mtime tick must not serve a stale parse
		return {
			ok: true,
			id: mem.id,
			action: opts.force ? "forced" : "refreshed",
			message: `${mem.id}: re-anchored to ${newFiles.join(", ")}`,
			newProv,
			newFiles,
		};
	}

	const st = verifyMemory(mem, cwd);
	if (st === "VERIFIED-CURRENT" || st === "UNVERIFIED") {
		return { ok: true, id: mem.id, action: "unchanged", message: `${mem.id}: already ${st}` };
	}

	const newProv: string[] = [];
	const newFiles: string[] = [];
	let movedAny = false;
	for (const p of mem.prov ?? []) {
		const at = p.lastIndexOf("@");
		const rawSpec = at >= 0 ? p.slice(0, at) : p;
		const hashIdx = rawSpec.indexOf("#");
		const oldRel = hashIdx >= 0 ? rawSpec.slice(0, hashIdx) : rawSpec;
		const symbol = hashIdx >= 0 ? rawSpec.slice(hashIdx + 1) : undefined;
		let targetRel = oldRel;
		if (!existsSync(join(cwd, oldRel))) {
			// Deleted path: attempt git mv / touched-path rename following before refusing.
			const moved = detectMovedAnchorPath(cwd, oldRel, symbol);
			if (moved) {
				targetRel = moved;
				movedAny = true;
			} else if (!opts?.force) {
				return { ok: false, id: mem.id, action: "skipped", message: `${mem.id}: anchor ${oldRel} missing and rename not found — re-save with --file <path>#<sym> or pass --force` };
			}
		} else if (symbol && !opts?.force) {
			// Path exists: refuse to re-hash when the anchored symbol itself is gone (true content drift).
			const single = verifyProvenanceSpecs([p], cwd).status;
			if (single === "STALE") {
				return { ok: false, id: mem.id, action: "skipped", message: `${mem.id}: STALE anchor ${oldRel}#${symbol} broken — re-save with --file <path>#<sym> or pass --force` };
			}
		}
		const fp = computeFileProvenance(cwd, symbol ? `${targetRel}#${symbol}` : targetRel);
		if (!fp.exists && !opts?.force) {
			return { ok: false, id: mem.id, action: "skipped", message: `${mem.id}: target ${targetRel} missing` };
		}
		newFiles.push(fp.symbol ? `${fp.path}#${fp.symbol}` : fp.path);
		newProv.push(fp.symbol ? `${fp.path}#${fp.symbol}@${fp.sha256_12}:${fp.size}` : fp.prov);
	}
	if (newProv.length === 0) {
		return { ok: true, id: mem.id, action: "unchanged", message: `${mem.id}: no provenance anchors` };
	}
	let body = mem.body;
	if (movedAny) {
		const filesLine = body.match(/^files:.*$/m)?.[0];
		if (filesLine) {
			body = body.replace(filesLine, "files: " + newFiles.join(", "));
		}
	}
	const updated: MemoryEntry = { ...mem, prov: newProv, body };
	writeFileSync(mem.path, serializeMemory(updated), "utf8");
	fileParseCache.delete(mem.path); // same-size rewrite within one mtime tick must not serve a stale parse
	const action = movedAny ? "moved" : opts?.force ? "forced" : "refreshed";
	return {
		ok: true,
		id: mem.id,
		action,
		message: `${mem.id}: ${action} (${newFiles.join(", ")})`,
		newProv,
		newFiles,
	};
}

export interface MemoryDoctorIssue {
	level: "warn" | "error";
	kind: string;
	id?: string;
	message: string;
	fix?: string;
}

export interface MemoryDoctorSync {
	gitInitialized: boolean;
	remote: string | null;
	branch: string | null;
	dirtyCount: number;
	ahead: number;
	behind: number;
	lastError?: string | null;
}

/** Local zero-circular-dependency git sync probe (memory-sync imports this module, so no reverse import). */
function probeSyncForDoctor(home: string): MemoryDoctorSync {
	const gitInitialized = existsSync(join(home, ".git"));
	if (!gitInitialized) {
		return { gitInitialized: false, remote: null, branch: null, dirtyCount: 0, ahead: 0, behind: 0 };
	}
	const remote = runGitSync(home, ["remote", "get-url", "origin"]) || null;
	const branch = runGitSync(home, ["symbolic-ref", "--short", "HEAD"]) || null;
	const dirtyOut = runGitSync(home, ["status", "--porcelain", "--", ".gitignore", "memories"]);
	const dirtyCount = dirtyOut ? dirtyOut.split("\n").filter(Boolean).length : 0;
	let ahead = 0;
	let behind = 0;
	const ab = runGitSync(home, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]);
	if (ab) {
		const [a, b] = ab.split(/\s+/).map((n) => Number.parseInt(n, 10) || 0);
		ahead = a ?? 0;
		behind = b ?? 0;
	}
	let lastError: string | null = null;
	try {
		const stamp = JSON.parse(readFileSync(join(home, ".sync.stamp"), "utf8")) as { ok?: boolean; error?: string | null };
		if (stamp.ok === false) lastError = stamp.error ?? "last sync failed";
	} catch { /* no stamp yet */ }
	return { gitInitialized, remote, branch, dirtyCount, ahead, behind, lastError };
}

export interface MemoryDoctorReport {
	home: string;
	baseHome?: string;
	cwd: string;
	slug: string;
	counts: {
		total: number;
		verified: number;
		sym: number;
		unverified: number;
		stale: number;
		sessions: number;
		global: number;
		candidates: number;
		unreadable: number;
	};
	sync: MemoryDoctorSync;
	issues: MemoryDoctorIssue[];
	ok: boolean;
}

/** Real store diagnostics: unreadable files, drifted/broken anchors, staged candidates, legacy dir, sync health. */
export function diagnoseMemoryStore(cwd: string, home = memoryStoreHome()): MemoryDoctorReport {
	const slugObj = resolveProjectSlug(cwd, home);
	const slug = slugObj?.slug ?? "unknown";
	const mems = slugObj ? loadProjectAndGlobalMemories(slugObj.slug, home, false) : [];
	const counts = { total: mems.length, verified: 0, sym: 0, unverified: 0, stale: 0, sessions: 0, global: 0, candidates: 0, unreadable: 0 };
	const issues: MemoryDoctorIssue[] = [];
	const slugDir = join(home, "memories", slug);
	if (existsSync(slugDir)) {
		for (const f of readdirSync(slugDir)) {
			if (!f.endsWith(".md")) continue;
			try {
				const text = readFileSync(join(slugDir, f), "utf8");
				const parsed = parseMemory(text, Date.now());
				if (!parsed) {
					counts.unreadable++;
					issues.push({ level: "error", kind: "unreadable_file", id: f, message: `Cannot parse ${f}: missing/invalid YAML frontmatter`, fix: `inspect or remove memories/${slug}/${f}` });
				}
			} catch (err) {
				counts.unreadable++;
				issues.push({ level: "error", kind: "unreadable_file", id: f, message: `Cannot parse ${f}: ${String(err).slice(0, 80)}`, fix: `inspect or remove memories/${slug}/${f}` });
			}
		}
	}
	for (const m of mems) {
		if (m.slugDir === "_global") counts.global++;
		if (m.type === "session") {
			counts.sessions++;
			// Historical session snapshots (handoffs, milestones, migrated sessions) are aged by prune,
			// not live code invariants — don't emit false-positive anchor-drift warnings for them.
			continue;
		}
		const st = verifyMemory(m, cwd);
		if (st === "VERIFIED-CURRENT") counts.verified++;
		else if (st === "MODIFIED-SYMBOL-PRESENT") {
			counts.sym++;
			issues.push({ level: "warn", kind: "modified_symbol", id: m.id, message: `Anchor modified (symbol present): ${sanitizeMemoryLine(m.title, 72)}`, fix: `sawtooth-memory verify ${m.id}` });
		} else if (st === "STALE") {
			counts.stale++;
			issues.push({ level: "warn", kind: "stale_anchor", id: m.id, message: `Broken anchor: ${sanitizeMemoryLine(m.title, 72)}`, fix: `sawtooth-memory verify ${m.id} --file <path>#<sym> or archive ${m.id}` });
		} else {
			counts.unverified++;
		}
	}
	const cands = slugObj ? loadMemoryCandidates(slugObj.slug, home) : [];
	counts.candidates = cands.length;
	if (cands.length > 0) {
		issues.push({ level: "warn", kind: "staged_candidates", message: `${cands.length} GovMem candidate(s) awaiting review`, fix: "sawtooth-memory candidates" });
	}
	const legacyDir = join(homedir(), ".tinymemory");
	if (existsSync(legacyDir) && legacyDir !== home) {
		issues.push({ level: "warn", kind: "legacy_store", message: `Legacy ~/.tinymemory still exists at ${legacyDir}`, fix: "sawtooth-memory migrate-store" });
	}
	const baseHome = memoryBaseStoreHome(home);
	const sync = probeSyncForDoctor(home);
	if (!sync.gitInitialized && !baseHome) {
		issues.push({ level: "warn", kind: "sync_off", message: "Git sync not initialized", fix: "sawtooth-memory init <git-remote-url>" });
	} else {
		if (sync.lastError) {
			issues.push({ level: "error", kind: "sync_error", message: `Last sync failed: ${sync.lastError}`, fix: "sawtooth-memory sync" });
		}
		if (sync.dirtyCount > 0) issues.push({ level: "warn", kind: "dirty", message: `${sync.dirtyCount} uncommitted memory change(s)`, fix: "sawtooth-memory sync" });
		if (sync.ahead > 0) issues.push({ level: "warn", kind: "ahead", message: `${sync.ahead} commit(s) ahead of remote`, fix: "sawtooth-memory sync" });
		if (sync.behind > 0) issues.push({ level: "warn", kind: "behind", message: `${sync.behind} commit(s) behind remote`, fix: "sawtooth-memory sync" });
	}
	return { home, baseHome, cwd, slug, counts, sync, issues, ok: issues.every((i) => i.level !== "error") && counts.unreadable === 0 };
}

export function formatMemoryDoctorReport(rep: MemoryDoctorReport): string {
	const lines = [
		`memory doctor (${rep.home}) | slug=${rep.slug} | total=${rep.counts.total} (verified=${rep.counts.verified}, sym=${rep.counts.sym}, unverified=${rep.counts.unverified}, stale=${rep.counts.stale}, sessions=${rep.counts.sessions}, global=${rep.counts.global}, candidates=${rep.counts.candidates}, unreadable=${rep.counts.unreadable})`,
		...(rep.baseHome ? [`base-store: ${rep.baseHome} (read-only layered)`] : []),
		rep.sync.gitInitialized
			? `git-sync: ${rep.sync.remote ?? "local-only"} (branch=${rep.sync.branch ?? "?"}, dirty=${rep.sync.dirtyCount}, ahead=${rep.sync.ahead}, behind=${rep.sync.behind})`
			: rep.baseHome
				? "git-sync: overlay (isolated from canonical store)"
				: "git-sync: off (run: sawtooth-memory init <git-remote-url>)",
	];
	if (rep.issues.length === 0) {
		lines.push("health: OK (0 issues)");
	} else {
		lines.push(`health: ${rep.ok ? "WARN" : "ERROR"} (${rep.issues.length} issue(s))`);
		for (const i of rep.issues.slice(0, 12)) {
			lines.push(`  - [${i.level}] ${i.kind}${i.id ? " " + i.id : ""}: ${i.message}${i.fix ? " -> " + i.fix : ""}`);
		}
		if (rep.issues.length > 12) lines.push(`  … (+${rep.issues.length - 12} more)`);
	}
	return lines.join("\n");
}

/**
 * Unified workspace git identity & nanosecond-stat-cached MemTrace provenance core (v5.5).
 *
 * Replaces duplicate git spawns across project-record.ts, memory-store.ts, and project-ledger.ts:
 *  - Single `git rev-parse` spawn per workspace + persisted immutable `commonGitDir -> rootSha8s`
 *    cache under `<memoryHome>/state/repo-roots.json` (gitignored via `/state/`).
 *  - Zero-spawn `.git/HEAD` + loose/packed ref reader for handoff derivation currency (`CURRENT` vs `MOVED`).
 *  - Shared LF-normalized POSIX-path SHA-256 provenance + `(mtimeNs, ctimeNs, size, ino)`-cached
 *    3-tier staleness verifier (`VERIFIED-CURRENT` / `MODIFIED-SYMBOL-PRESENT` / `STALE` / `UNVERIFIED`).
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type VerifyStatus = "VERIFIED-CURRENT" | "MODIFIED-SYMBOL-PRESENT" | "STALE" | "UNVERIFIED";

export interface FileProvenance {
	path: string;
	symbol?: string;
	sha256_12: string;
	size: number;
	exists: boolean;
	prov: string;
}

export interface WorkspaceIdentity {
	cwd: string;
	isGit: boolean;
	/** Superproject working tree root (worktree- & submodule-safe). */
	toplevel?: string;
	/** Canonical realpath of --git-common-dir (shared across linked worktrees). */
	commonGitDir?: string;
	/** Per-worktree --git-dir (for zero-spawn HEAD lookup). */
	gitDir?: string;
	/** Human-readable repo/directory basename. */
	name: string;
	/** Sorted unique 8-char root-commit SHAs (empty for non-git or 0-commit repos). */
	rootSha8s: string[];
}

function realpathOrSelf(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}

export function runGitSync(cwd: string, args: string[], timeout = 4000): string | null {
	try {
		const out = execFileSync("git", ["-C", cwd, ...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout,
		}).trim();
		return out.length > 0 ? out : null;
	} catch {
		return null;
	}
}

// ---- Persisted immutable commonGitDir -> rootSha8s cache ---- //

let rootCacheFileLoaded: string | null = null;
let rootCacheMap: Record<string, string[]> = {};

function loadRootCache(memoryHome?: string): Record<string, string[]> {
	if (!memoryHome) return rootCacheMap;
	const cachePath = join(memoryHome, "state", "repo-roots.json");
	if (rootCacheFileLoaded === cachePath) return rootCacheMap;
	rootCacheFileLoaded = cachePath;
	rootCacheMap = {};
	try {
		if (existsSync(cachePath)) {
			const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as Record<string, unknown>;
			if (parsed && typeof parsed === "object") {
				for (const [k, v] of Object.entries(parsed)) {
					if (Array.isArray(v) && v.every((x) => typeof x === "string" && x.length === 8)) {
						rootCacheMap[k] = v;
					}
				}
			}
		}
	} catch {
		rootCacheMap = {};
	}
	return rootCacheMap;
}

function saveRootCache(memoryHome: string, commonGitDir: string, roots: string[]): void {
	if (roots.length === 0) return;
	const map = loadRootCache(memoryHome);
	map[commonGitDir] = roots;
	try {
		const stateDir = join(memoryHome, "state");
		mkdirSync(stateDir, { recursive: true });
		const cachePath = join(stateDir, "repo-roots.json");
		const tmp = `${cachePath}.tmp.${process.pid}.${Date.now()}`;
		writeFileSync(tmp, JSON.stringify(map) + "\n", "utf8");
		renameSync(tmp, cachePath);
	} catch {
		/* best-effort cache */
	}
}

const workspaceIdentityCache = new Map<string, WorkspaceIdentity>();

/**
 * Resolve workspace git identity with at most 1 `git rev-parse` spawn (and 0 `rev-list`
 * spawns once cached under `<memoryHome>/state/repo-roots.json`).
 */
export function resolveWorkspaceIdentity(cwd: string, memoryHome?: string): WorkspaceIdentity {
	const cached = workspaceIdentityCache.get(cwd);
	if (cached) return cached;

	// Single spawn returns: line 0 = toplevel, line 1 = git-dir, line 2 = git-common-dir,
	// optional line 3 = superproject working tree (only non-empty inside a submodule).
	const raw = runGitSync(cwd, [
		"rev-parse",
		"--show-toplevel",
		"--git-dir",
		"--git-common-dir",
		"--show-superproject-working-tree",
	]);
	if (!raw) {
		const canon = realpathOrSelf(cwd);
		const res: WorkspaceIdentity = { cwd, isGit: false, name: basename(canon) || "project", rootSha8s: [] };
		workspaceIdentityCache.set(cwd, res);
		return res;
	}

	const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
	let toplevel = lines[0] ?? cwd;
	const rawGitDir = lines[1] ?? ".git";
	const rawCommonDir = lines[2] ?? rawGitDir;
	const superTree = lines[3];

	const gitDir = realpathOrSelf(isAbsolute(rawGitDir) ? rawGitDir : join(cwd, rawGitDir));
	const commonGitDir = realpathOrSelf(isAbsolute(rawCommonDir) ? rawCommonDir : join(cwd, rawCommonDir));

	if (superTree) {
		toplevel = superTree;
		for (let i = 0; i < 9; i++) {
			const sup = runGitSync(toplevel, ["rev-parse", "--show-superproject-working-tree"]);
			if (!sup) break;
			toplevel = sup;
		}
	}

	const rootKey = superTree ? realpathOrSelf(toplevel) : commonGitDir;
	const diskCache = loadRootCache(memoryHome);
	let rootSha8s = diskCache[rootKey];
	if (!rootSha8s || rootSha8s.length === 0) {
		const parseSha8s = (rawOut: string | null): string[] =>
			rawOut ? rawOut.split("\n").map((l) => l.trim().slice(0, 8)).filter(Boolean) : [];
		// Prefer the repo's primary lineage root (--first-parent HEAD) ahead of secondary
		// roots introduced by subtree/unrelated-history merges so alphabetical sort cannot
		// let a merged subtree's root SHA hijack this repo's project slug.
		const primary = [...new Set(parseSha8s(runGitSync(toplevel, ["rev-list", "--max-parents=0", "--first-parent", "HEAD"])))];
		const all = [...new Set(parseSha8s(runGitSync(toplevel, ["rev-list", "--max-parents=0", "--all"])))];
		const secondary = all.filter((s) => !primary.includes(s)).sort();
		rootSha8s = [...primary, ...secondary];
		if (memoryHome && rootSha8s.length > 0) saveRootCache(memoryHome, rootKey, rootSha8s);
	}

	let repoName = basename(toplevel);
	if (!superTree && gitDir !== commonGitDir) {
		// Linked git worktree: derive canonical repo name from commonGitDir
		// (e.g. /path/kctl-rs/.git -> "kctl-rs", /path/kctl-rs.git -> "kctl-rs")
		// rather than the worktree directory basename (e.g. "storage-tui").
		const commonBase = basename(commonGitDir);
		const derived = commonBase === ".git"
			? basename(dirname(commonGitDir))
			: commonBase.replace(/\.git$/i, "");
		if (derived) repoName = derived;
	}

	const res: WorkspaceIdentity = {
		cwd,
		isGit: true,
		toplevel,
		commonGitDir,
		gitDir,
		name: repoName || "project",
		rootSha8s,
	};
	// Only cache committed repos so an empty repo initialized with a first commit resolves fresh.
	if (rootSha8s.length > 0) workspaceIdentityCache.set(cwd, res);
	return res;
}

/**
 * Zero-spawn HEAD branch + 7-char OID reader via `.git/HEAD` + loose/packed refs,
 * falling back to `git rev-parse` only if ref files are unreadable.
 */
export function readGitHeadFast(cwd: string, memoryHome?: string): { head?: string; branch?: string } {
	const id = resolveWorkspaceIdentity(cwd, memoryHome);
	if (!id.isGit || !id.gitDir || !id.commonGitDir) return {};
	try {
		const headTxt = readFileSync(join(id.gitDir, "HEAD"), "utf8").trim();
		if (headTxt.startsWith("ref:")) {
			const refName = headTxt.slice(4).trim();
			const branch = refName.startsWith("refs/heads/") ? refName.slice("refs/heads/".length) : refName;
			const loosePath = join(id.commonGitDir, refName);
			if (existsSync(loosePath)) {
				const oid = readFileSync(loosePath, "utf8").trim();
				if (/^[0-9a-f]{7,40}$/i.test(oid)) return { head: oid.slice(0, 7), branch };
			}
			const packedPath = join(id.commonGitDir, "packed-refs");
			if (existsSync(packedPath)) {
				for (const line of readFileSync(packedPath, "utf8").split("\n")) {
					if (!line || line.startsWith("#") || line.startsWith("^")) continue;
					const sp = line.indexOf(" ");
					if (sp >= 7 && line.slice(sp + 1).trim() === refName) {
						return { head: line.slice(0, 7), branch };
					}
				}
			}
			// Unborn branch or reftable backend -> fallback once
			const head = runGitSync(cwd, ["rev-parse", "--short=7", "HEAD"]) ?? undefined;
			return { head, branch };
		}
		if (/^[0-9a-f]{7,40}$/i.test(headTxt)) {
			return { head: headTxt.slice(0, 7), branch: "HEAD" };
		}
	} catch {
		/* fallback below */
	}
	const head = runGitSync(cwd, ["rev-parse", "--short=7", "HEAD"]) ?? undefined;
	const branch = head ? (runGitSync(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]) ?? undefined) : undefined;
	return { head, branch };
}

// ---- Portable LF-Normalized Provenance + Nanosecond Stat-Cached 3-Tier Verifier ---- //

/**
 * Canonicalize a file path to repo-relative POSIX form (`src/foo.ts`) so provenance
 * keys and fault-in path matching are portable across machines, checkouts, and OSes.
 */
export function normalizeRepoRelPath(cwd: string, rawPath: string): string {
	const hashIdx = rawPath.indexOf("#");
	const trimmed = (hashIdx >= 0 ? rawPath.slice(0, hashIdx) : rawPath).trim();
	if (!trimmed) return "";
	const posix = trimmed.replace(/\\/g, "/");
	const abs = isAbsolute(trimmed) || /^[A-Za-z]:\//.test(posix) ? resolve(posix) : resolve(cwd, posix);
	const rel = relative(resolve(cwd), abs).replace(/\\/g, "/");
	if (rel && rel !== "." && !rel.startsWith("../") && rel !== ".." && !isAbsolute(rel)) {
		return rel.replace(/^\.\//, "");
	}
	return posix.replace(/^\.\//, "");
}

/** Normalize CRLF -> LF so provenance SHA-256 hashes match across Windows and POSIX checkouts. */
export function lfNormalizeBuffer(buf: Buffer): Buffer {
	if (!buf.includes(0x0d)) return buf;
	return Buffer.from(buf.toString("binary").replace(/\r\n/g, "\n"), "binary");
}

interface FileHashCacheEntry {
	mtimeNs: bigint;
	ctimeNs: bigint;
	size: bigint;
	ino: bigint;
	sha12: string;
	lfBytes: number;
	text?: string;
}

const FILE_HASH_CACHE_MAX = 512;
const fileHashCache = new Map<string, FileHashCacheEntry>();

function getCachedFileHash(absPath: string, needText = false): FileHashCacheEntry | null {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(absPath, { bigint: true });
	} catch {
		fileHashCache.delete(absPath);
		return null;
	}
	const cached = fileHashCache.get(absPath);
	if (
		cached &&
		cached.mtimeNs === st.mtimeNs &&
		cached.ctimeNs === st.ctimeNs &&
		cached.size === st.size &&
		cached.ino === st.ino
	) {
		if (!needText || cached.text !== undefined) return cached;
	}
	let raw: Buffer;
	try {
		raw = readFileSync(absPath);
	} catch {
		fileHashCache.delete(absPath);
		return null;
	}
	const lf = lfNormalizeBuffer(raw);
	const sha12 = createHash("sha256").update(lf).digest("hex").slice(0, 12);
	const entry: FileHashCacheEntry = {
		mtimeNs: st.mtimeNs,
		ctimeNs: st.ctimeNs,
		size: st.size,
		ino: st.ino,
		sha12,
		lfBytes: lf.length,
		...(needText ? { text: lf.toString("utf8") } : {}),
	};
	if (fileHashCache.size >= FILE_HASH_CACHE_MAX) {
		const oldest = fileHashCache.keys().next().value;
		if (oldest !== undefined) fileHashCache.delete(oldest);
	}
	fileHashCache.set(absPath, entry);
	return entry;
}

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const AUTO_SYMBOL_STOP = new Set([
	"http", "https", "json", "html", "css", "sql", "api", "url", "uri", "cli", "uuid", "utf8", "utf",
	"todo", "fixme", "note", "decision", "dead_end", "must", "readme", "true", "false", "null",
	"undefined", "function", "return", "const", "async", "await", "import", "export", "class",
	"interface", "type", "string", "number", "boolean", "error", "array", "object", "promise",
	"record", "response", "request", "date", "math", "set", "map", "buffer", "process", "console",
]);

/**
 * v6.8 Auto-symbol anchoring: when a caller anchors a bare file path without `#symbol`,
 * infer a real symbol mentioned in the decision/memory context that actually exists in the file.
 * Uses the stat-cached file reader; returns undefined if no high-confidence symbol matches.
 */
export function inferAnchorSymbol(cwd: string, rawPath: string, contextText: string): string | undefined {
	if (!contextText || !rawPath) return undefined;
	const relPath = normalizeRepoRelPath(cwd, rawPath);
	const abs = isAbsolute(relPath) ? relPath : join(cwd, relPath);
	const info = getCachedFileHash(abs, true);
	if (!info?.text || info.text.length === 0 || info.text.length > 512_000) return undefined;
	const text = info.text;

	const seen = new Set<string>();
	const tier1: string[] = [];
	const tier2: string[] = [];
	const push = (bucket: string[], raw: string): void => {
		const id = raw.trim();
		if (id.length < 3 || id.length > 60 || seen.has(id)) return;
		if (AUTO_SYMBOL_STOP.has(id.toLowerCase())) return;
		seen.add(id);
		bucket.push(id);
	};

	// Tier 1: explicit backticked identifiers or fn() call mentions
	for (const m of contextText.matchAll(/`([A-Za-z_][A-Za-z0-9_]{2,60})`|\b([A-Za-z_][A-Za-z0-9_]{2,60})\s*\(/g)) {
		push(tier1, m[1] ?? m[2] ?? "");
	}
	// Tier 2: camelCase, PascalCase (2+ humps), or snake_case identifiers
	for (const m of contextText.matchAll(/\b([a-z][a-z0-9]*[A-Z][A-Za-z0-9]*|[A-Z][a-z]+[A-Z][A-Za-z0-9]*|[a-z][a-z0-9]*_[a-z0-9_]+)\b/g)) {
		const id = m[1] ?? "";
		if (id.length >= 4) push(tier2, id);
	}

	const candidates = [...tier1, ...tier2];
	if (candidates.length === 0) return undefined;

	// Prefer a definition site in the file, then fall back to any exact word-boundary occurrence.
	for (const sym of candidates) {
		const esc = escapeRegex(sym);
		const defRe = new RegExp(
			`(?:^|[^A-Za-z0-9_])(?:function|class|interface|type|const|let|var|def|fn|struct|enum|trait|impl)\\s+${esc}\\b|^\\s*(?:export\\s+)?(?:default\\s+)?(?:public|private|protected|static|async|get|set)?\\s*${esc}\\s*\\(`,
			"m",
		);
		if (defRe.test(text)) return sym;
	}
	for (const sym of candidates) {
		if (new RegExp(`\\b${escapeRegex(sym)}\\b`).test(text)) return sym;
	}
	return undefined;
}

/** Compute deterministic LF-normalized provenance `relPath@sha12:bytes` for a file or `file#symbol`. */
export function computeFileProvenance(cwd: string, fileSpec: string): FileProvenance {
	const hashIdx = fileSpec.indexOf("#");
	const rawPath = (hashIdx >= 0 ? fileSpec.slice(0, hashIdx) : fileSpec).trim();
	const symbol = hashIdx >= 0 ? fileSpec.slice(hashIdx + 1).trim() || undefined : undefined;
	const relPath = normalizeRepoRelPath(cwd, rawPath);
	const abs = isAbsolute(relPath) ? relPath : join(cwd, relPath);
	const cached = getCachedFileHash(abs, false);
	if (!cached) {
		return { path: relPath, symbol, sha256_12: "missing", size: 0, exists: false, prov: `${relPath}@missing` };
	}
	return {
		path: relPath,
		symbol,
		sha256_12: cached.sha12,
		size: cached.lfBytes,
		exists: true,
		prov: `${relPath}@${cached.sha12}:${cached.lfBytes}`,
	};
}

/**
 * Stat-cached 3-tier MemTrace verification over `prov` specs (`path[#symbol]@sha12:bytes`).
 * Warm hits perform only `statSync(abs, { bigint: true })` — zero file reads or SHA-256 recomputes.
 */
export function verifyProvenanceSpecs(
	prov: readonly string[] | undefined,
	cwd: string,
	extraSymbols?: ReadonlyMap<string, string>,
): { status: VerifyStatus; reason?: string } {
	if (!prov || prov.length === 0) return { status: "UNVERIFIED", reason: "no provenance anchors" };

	let worst: VerifyStatus = "VERIFIED-CURRENT";
	const reasons: string[] = [];

	for (const p of prov) {
		const at = p.lastIndexOf("@");
		if (at < 0) return { status: "UNVERIFIED", reason: `malformed prov: ${p}` };
		const rawSpec = p.slice(0, at);
		const tail = p.slice(at + 1);
		if (tail === "missing") return { status: "STALE", reason: `${rawSpec} missing at write time` };
		const colon = tail.indexOf(":");
		if (colon < 0) return { status: "UNVERIFIED", reason: `malformed prov: ${p}` };
		const expectedSha = tail.slice(0, colon);
		const expectedBytes = Number.parseInt(tail.slice(colon + 1), 10);
		const hashIdx = rawSpec.indexOf("#");
		const rawPath = hashIdx >= 0 ? rawSpec.slice(0, hashIdx) : rawSpec;
		const relPath = normalizeRepoRelPath(cwd, rawPath);
		const symbol = (hashIdx >= 0 ? rawSpec.slice(hashIdx + 1).trim() : "") || extraSymbols?.get(relPath);
		const abs = isAbsolute(relPath) ? relPath : join(cwd, relPath);

		const info = getCachedFileHash(abs, false);
		if (!info) return { status: "STALE", reason: `${relPath} deleted` };
		if (info.sha12 === expectedSha && info.lfBytes === expectedBytes) continue;

		if (symbol) {
			const withText = getCachedFileHash(abs, true);
			if (withText?.text && new RegExp(`\\b${escapeRegex(symbol)}\\b`).test(withText.text)) {
				worst = "MODIFIED-SYMBOL-PRESENT";
				reasons.push(`${relPath} modified (symbol ${symbol} still present)`);
				continue;
			}
			return { status: "STALE", reason: `${relPath} modified and symbol ${symbol} absent` };
		}
		return { status: "STALE", reason: `${relPath} modified` };
	}

	return reasons.length > 0 ? { status: worst, reason: reasons.join("; ") } : { status: worst };
}

export function clearRepoIdentityCaches(): void {
	workspaceIdentityCache.clear();
	fileHashCache.clear();
	rootCacheFileLoaded = null;
	rootCacheMap = {};
}

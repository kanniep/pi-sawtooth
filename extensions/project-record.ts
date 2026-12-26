/**
 * pi-sawtooth Tier-2 Track B1 — Sharded Cross-Session BM25 Record (PLAN.md Phase 2).
 *
 * Self-contained (node builtins only; zero external npm packages):
 *  - Worktree-aware project key resolution (--git-common-dir, cached per cwd).
 *  - Per-session JSON shards with atomic tmp+rename writes + docId dedupe.
 *  - VibeMemBench form-degradation firewall (sanitizeForIndex).
 *  - Code-aware tokenizer + mtime-cached multi-shard Okapi BM25 search.
 *  - Cross-session drill-down (readPriorSessionSpan) for #obs_NNN refs and raw JSONL spans.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

// ---- 2.1 Worktree-Aware Project Key Resolution ---- //

/** Cache of canonical repo identity per cwd (git --git-common-dir, realpath-normalized). */
const repoIdentityCache = new Map<string, string>();

function agentDir(): string {
	// Read at call time (never cached at module load): --agent-dir sets PI_CODING_AGENT_DIR late.
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function slugify(name: string): string {
	const s = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return s || "project";
}

function resolveRepoIdentity(cwd: string): string {
	const cached = repoIdentityCache.get(cwd);
	if (cached) return cached;
	let identity: string;
	try {
		const out = execFileSync("git", ["-C", cwd, "rev-parse", "--git-common-dir"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5000,
		}).trim();
		// --git-common-dir is relative (".git") for a normal checkout, absolute for linked worktrees.
		const abs = isAbsolute(out) ? out : join(cwd, out);
		identity = realpathSync(abs);
	} catch {
		try {
			identity = realpathSync(cwd);
		} catch {
			identity = cwd;
		}
	}
	repoIdentityCache.set(cwd, identity);
	return identity;
}

/**
 * Resolve the cross-session storage directory for a project.
 * envOverride (or PI_SAWTOOTH_PROJECT_DIR) short-circuits for isolated parallel tests.
 * Linked git worktrees share the same --git-common-dir, so they share recall automatically.
 */
export function resolveProjectStorageDir(cwd: string, envOverride?: string): string {
	const override = envOverride ?? process.env.PI_SAWTOOTH_PROJECT_DIR;
	if (override && override.trim()) return override;
	const identity = resolveRepoIdentity(cwd);
	const sha12 = createHash("sha256").update(identity).digest("hex").slice(0, 12);
	const projectsRoot = join(agentDir(), "pi-sawtooth", "projects");
	// v5.4: pre-rename stores used slugify(basename(".git")) === "git"; keep resolving
	// to the existing dir so live sessions (marauder, pi-sawtooth, hermes) keep their shards.
	const legacy = join(projectsRoot, `git-${sha12}`);
	if (existsSync(legacy)) return legacy;
	// Normal checkouts and linked worktrees share the same --git-common-dir, so its
	// parent (the main repo root) is the stable, human-readable display name.
	const base = basename(identity) === ".git" ? basename(dirname(identity)) : basename(identity);
	const slug = slugify(base);
	return join(projectsRoot, `${slug}-${sha12}`);
}

// ---- 2.2 Shard Types & Form-Degradation Firewall ---- //

export type RecordDocKind =
	| "user_prompt"
	| "assistant_conclusion"
	| "fold_summary"
	| "l2_manifest"
	| "failed_command";

export interface ProjectRecordDoc {
	/** "<sessionId>#<entryId>" or "<sessionId>:fold:<seq>". */
	docId: string;
	sessionId: string;
	/** Backing transcript.jsonl / Pi session jsonl path for drill-down. */
	sessionPath?: string;
	entryId: number;
	/** Optional #obs_NNN handle. */
	refId?: string;
	kind: RecordDocKind;
	timestamp: number;
	/** Extracted repo-relative file paths & symbols (max 12). */
	files: string[];
	/** Normalized high-signal text, HARD CAP <= 10 lines & <= 600 chars. */
	snippet: string;
}

export interface ProjectSearchHit {
	doc: ProjectRecordDoc;
	score: number;
}

const ANSI_RE =
	/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const BASE64_RE = /[A-Za-z0-9+/]{64,}={0,2}/g;

function stripAnsi(text: string): string {
	return text.replace(ANSI_RE, "");
}

function sanitizeFailedCommand(lines: string[]): string {
	const nonEmpty = lines.map((l) => l.trim()).filter((l) => l.length > 0);
	if (nonEmpty.length === 0) return "";
	const cmd = nonEmpty[0]!.slice(0, 500);
	const tail = nonEmpty.slice(1).slice(-6);
	let tailStr = tail.join("\n");
	const budget = 500 - cmd.length - 1;
	if (budget <= 0) return cmd.slice(0, 500);
	if (tailStr.length > budget) tailStr = tailStr.slice(tailStr.length - budget);
	const out = tailStr.length > 0 ? `${cmd}\n${tailStr}` : cmd;
	return out.slice(0, 500);
}

/**
 * VibeMemBench form-degradation firewall: never index raw tool-output dumps.
 * Strips ANSI escapes, base64 runs (>=64 chars) and >200-char JSON dump lines,
 * then hard-caps to <=10 lines & <=600 chars (failed_command: cmd + last <=6 error lines, <=500 chars).
 */
export function sanitizeForIndex(text: string, kind: RecordDocKind): string {
	const t = stripAnsi(text);
	const lines = t
		.split("\n")
		.filter((ln) => !(ln.length > 200 && /^\s*[\[{]/.test(ln)))
		.map((ln) => ln.replace(BASE64_RE, " "));
	if (kind === "failed_command") return sanitizeFailedCommand(lines);
	const kept = lines
		.map((l) => l.replace(/\s+$/g, ""))
		.filter((l) => l.trim().length > 0)
		.slice(0, 10);
	let out = kept.join("\n");
	if (out.length > 600) out = out.slice(0, 600);
	return out;
}

const FILE_EXT =
	"ts|tsx|js|jsx|mjs|cjs|json|md|py|rs|go|java|c|cc|cpp|h|hpp|sh|bash|yml|yaml|toml|txt|css|scss|html|sql|rb|php|swift|kt|lua|zig|nix|xml|gradle|lock";
const PATH_RE = new RegExp(`(?:[\\w.@-]+/)*[\\w.@-]+\\.(?:${FILE_EXT})(?:#[A-Za-z_$][\\w$]*)?`, "g");
const PATH_SYMBOL_RE = /[\w./-]+#[A-Za-z_$][\w$]*/g;

/** Extract up to 12 repo-relative file paths / path#symbol tokens (deduped, order-preserving). */
export function extractRepoFileTokens(text: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const push = (raw: string): void => {
		const v = raw.trim();
		if (v && !seen.has(v)) {
			seen.add(v);
			out.push(v);
		}
	};
	for (const m of text.matchAll(PATH_RE)) push(m[0]!);
	for (const m of text.matchAll(PATH_SYMBOL_RE)) push(m[0]!);
	return out.slice(0, 12);
}

// ---- 2.3 Code-Aware Tokenizer ---- //

const STOPWORDS = new Set([
	"the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "with", "is", "are", "was",
	"were", "be", "been", "it", "this", "that", "these", "those", "as", "at", "by", "from",
	"into", "than", "then", "so", "such", "if", "but", "when", "while", "do", "does", "did",
	"have", "has", "had", "will", "would", "can", "could", "should", "may", "might", "i",
	"you", "we", "they", "he", "she", "my", "your", "our", "their", "me", "him", "her", "us",
	"them", "what", "which", "who", "whom", "how", "why", "where", "there", "here", "all",
	"any", "both", "each", "few", "more", "most", "other", "some", "no", "nor", "only", "own",
	"same", "too", "very", "just", "also", "about", "against", "between", "through", "during",
	"before", "after", "above", "below", "up", "down", "out", "off", "over", "under", "again",
	"further", "once",
]);
/** Technical keywords preserved even though some are English stopwords. */
const TECH_KEEP = new Set([
	"must", "not", "never", "error", "fail", "stale", "opt", "dp", "lcp", "no", "null",
	"true", "false", "nan", "enoent", "enospc", "eacces", "einval",
]);

function keepToken(low: string): boolean {
	if (!low) return false;
	if (TECH_KEEP.has(low)) return true;
	if (low.length < 2) return false;
	if (!/[a-z]/.test(low)) return false;
	if (STOPWORDS.has(low)) return false;
	return true;
}

function splitSubtokens(tok: string): string[] {
	const parts = tok.split(/[._/#-]+/).filter(Boolean);
	const subs: string[] = [];
	for (const p of parts) {
		const camel = p
			.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
			.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
		for (const c of camel.split(/\s+/)) if (c) subs.push(c);
	}
	return subs;
}

const RAW_TOKEN_RE = /[A-Za-z0-9_$]+(?:[._/#-][A-Za-z0-9_$]+)*/g;

/**
 * Exact lowered identifier tokens PLUS camelCase / snake_case / path sub-tokens.
 * Drops 1-char noise and common English stopwords while keeping technical keywords.
 */
export function tokenizeCodeQuery(text: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const add = (raw: string): void => {
		const low = raw.toLowerCase();
		if (keepToken(low) && !seen.has(low)) {
			seen.add(low);
			out.push(low);
		}
	};
	const raw = text.match(RAW_TOKEN_RE) ?? [];
	for (const tok of raw) {
		add(tok);
		for (const sub of splitSubtokens(tok)) add(sub);
	}
	return out;
}

// ---- 2.2/2.3 Per-Session Shard Store + Multi-Shard BM25 ---- //

const KIND_BOOST: Record<RecordDocKind, number> = {
	fold_summary: 1.35,
	failed_command: 1.25,
	l2_manifest: 1.15,
	assistant_conclusion: 1.05,
	user_prompt: 1.0,
};
const K1 = 1.5;
const B = 0.75;
const DAY_MS = 86_400_000;

function safeSessionId(sessionId: string): string {
	return sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96) || "default";
}

function isValidDoc(d: unknown): d is ProjectRecordDoc {
	if (!d || typeof d !== "object") return false;
	const o = d as Record<string, unknown>;
	return (
		typeof o.docId === "string" &&
		typeof o.sessionId === "string" &&
		typeof o.entryId === "number" &&
		typeof o.kind === "string" &&
		typeof o.timestamp === "number" &&
		typeof o.snippet === "string" &&
		Array.isArray(o.files)
	);
}

interface ShardFile {
	version: number;
	sessionId: string;
	docs: ProjectRecordDoc[];
}

function atomicWriteText(filePath: string, content: string): void {
	const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, filePath);
}

export interface SearchOptions {
	excludeSessionId?: string;
	includeCurrent?: boolean;
	limit?: number;
	nowMs?: number;
}

export interface PriorSpanOptions {
	sessionId: string;
	id?: string;
	startLine?: number;
	endLine?: number;
	maxChars?: number;
	agentDir?: string;
}

export class ProjectRecordStore {
	public readonly projectStorageDir: string;
	public readonly sessionId: string;
	public readonly shardsDir: string;
	public readonly shardPath: string;

	private docs = new Map<string, ProjectRecordDoc>();
	private dirty = false;
	private shardCache = new Map<string, { mtimeMs: number; docs: ProjectRecordDoc[] }>();

	public constructor(projectStorageDir: string, sessionId: string) {
		this.projectStorageDir = projectStorageDir;
		this.sessionId = sessionId;
		this.shardsDir = join(projectStorageDir, "shards");
		this.shardPath = join(this.shardsDir, `${safeSessionId(sessionId)}.json`);
		this.loadOwnShard();
	}

	private loadOwnShard(): void {
		try {
			const raw = JSON.parse(readFileSync(this.shardPath, "utf8")) as Partial<ShardFile>;
			if (raw.version === 1 && Array.isArray(raw.docs)) {
				for (const d of raw.docs) if (isValidDoc(d)) this.docs.set(d.docId, d);
			}
		} catch {
			// fresh shard
		}
	}

	/** Upsert a single doc (deduped by docId); applies the firewall + file cap defensively. */
	public upsertDoc(doc: ProjectRecordDoc): void {
		const normalized: ProjectRecordDoc = {
			...doc,
			snippet: sanitizeForIndex(doc.snippet, doc.kind),
			files: extractRepoFileTokens((doc.files ?? []).join(" ")).slice(0, 12),
		};
		this.docs.set(normalized.docId, normalized);
		this.dirty = true;
	}

	public upsertDocs(docs: ProjectRecordDoc[]): void {
		for (const d of docs) this.upsertDoc(d);
	}

	/** Persist only when there are unpersisted changes. Returns true if a write happened. */
	public flushIfDirty(): boolean {
		if (!this.dirty) return false;
		this.saveShard();
		return true;
	}

	/** Atomic tmp+rename write of this session's shard. */
	public saveShard(): void {
		mkdirSync(this.shardsDir, { recursive: true });
		const payload: ShardFile = { version: 1, sessionId: this.sessionId, docs: [...this.docs.values()] };
		atomicWriteText(this.shardPath, JSON.stringify(payload));
		this.dirty = false;
		try {
			this.shardCache.set(basename(this.shardPath), {
				mtimeMs: statSync(this.shardPath).mtimeMs,
				docs: payload.docs,
			});
		} catch {
			// cache refresh is best-effort
		}
	}

	public get docCount(): number {
		return this.docs.size;
	}

	/** Mtime-cached multi-shard loader: reload only shards whose mtimeMs changed. */
	private loadAllShards(): ProjectRecordDoc[] {
		const docs: ProjectRecordDoc[] = [];
		let files: string[] = [];
		try {
			files = readdirSync(this.shardsDir).filter((f) => f.endsWith(".json"));
		} catch {
			files = [];
		}
		const seen = new Set<string>();
		for (const f of files) {
			const p = join(this.shardsDir, f);
			let mtimeMs = 0;
			try {
				mtimeMs = statSync(p).mtimeMs;
			} catch {
				continue;
			}
			seen.add(f);
			const cached = this.shardCache.get(f);
			if (cached && cached.mtimeMs === mtimeMs) {
				docs.push(...cached.docs);
				continue;
			}
			try {
				const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<ShardFile>;
				const valid = (Array.isArray(raw.docs) ? raw.docs : []).filter(isValidDoc);
				this.shardCache.set(f, { mtimeMs, docs: valid });
				docs.push(...valid);
			} catch {
				// skip corrupt shard
			}
		}
		for (const key of [...this.shardCache.keys()]) if (!seen.has(key)) this.shardCache.delete(key);
		return docs;
	}

	/** Okapi BM25 cross-session search with kind boosts, file-match bonus and recency decay. */
	public search(query: string, opts: SearchOptions = {}): ProjectSearchHit[] {
		const includeCurrent = opts.includeCurrent === true;
		const limit = Math.max(1, Math.floor(opts.limit ?? 5));
		const nowMs = opts.nowMs ?? Date.now();
		const qTokens = tokenizeCodeQuery(query);
		if (qTokens.length === 0) return [];

		// Merge disk shards with this session's (possibly unflushed) in-memory docs.
		const byId = new Map<string, ProjectRecordDoc>();
		for (const d of this.loadAllShards()) byId.set(d.docId, d);
		for (const d of this.docs.values()) byId.set(d.docId, d);

		const corpus: ProjectRecordDoc[] = [];
		for (const d of byId.values()) {
			if (opts.excludeSessionId && d.sessionId === opts.excludeSessionId) continue;
			if (!includeCurrent && d.sessionId === this.sessionId) continue;
			corpus.push(d);
		}
		const N = corpus.length;
		if (N === 0) return [];

		const df = new Map<string, number>();
		const prepared: Array<{
			doc: ProjectRecordDoc;
			tf: Map<string, number>;
			dl: number;
			fileTokens: Set<string>;
		}> = [];
		let totalDl = 0;
		for (const doc of corpus) {
			const text = `${doc.snippet}\n${(doc.files ?? []).join(" ")}`;
			const toks = tokenizeCodeQuery(text);
			const tf = new Map<string, number>();
			for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
			for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
			const dl = toks.length;
			totalDl += dl;
			prepared.push({
				doc,
				tf,
				dl,
				fileTokens: new Set(tokenizeCodeQuery((doc.files ?? []).join(" "))),
			});
		}
		const avgdl = totalDl / N || 1;

		const hits: ProjectSearchHit[] = [];
		for (const { doc, tf, dl, fileTokens } of prepared) {
			let s = 0;
			for (const q of qTokens) {
				const f = tf.get(q) ?? 0;
				if (f === 0) continue;
				const dft = df.get(q) ?? 0;
				const idf = Math.log(1 + (N - dft + 0.5) / (dft + 0.5));
				s += idf * ((f * (K1 + 1)) / (f + K1 * (1 - B + (B * dl) / avgdl)));
			}
			if (s <= 0) continue;
			s *= KIND_BOOST[doc.kind] ?? 1;
			let fileMatch = false;
			for (const q of qTokens) {
				if (fileTokens.has(q)) {
					fileMatch = true;
					break;
				}
			}
			if (fileMatch) s *= 1.25;
			const ageDays = Math.max(0, (nowMs - doc.timestamp) / DAY_MS);
			s *= 1 / (1 + 0.015 * ageDays);
			hits.push({ doc, score: s });
		}
		hits.sort((a, b) => b.score - a.score);
		return hits.slice(0, limit);
	}

	private lookupSessionPath(sessionId: string): string | undefined {
		if (sessionId === this.sessionId) {
			for (const d of this.docs.values()) if (d.sessionPath) return d.sessionPath;
		}
		const p = join(this.shardsDir, `${safeSessionId(sessionId)}.json`);
		try {
			const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<ShardFile>;
			for (const d of raw.docs ?? []) if (isValidDoc(d) && d.sessionPath) return d.sessionPath;
		} catch {
			// no shard
		}
		return undefined;
	}

	/**
	 * Cross-session drill-down (read-only; never mutates the current session's foldedMap).
	 *  - id "#obs_NNN"/"obs_NNN": resolve via sessions/<sessionId>/v4-paging.json refs.
	 *  - otherwise: archived JSONL line span [startLine, endLine] from the shard's sessionPath.
	 */
	public readPriorSessionSpan(opts: PriorSpanOptions): { found: boolean; text: string } {
		const maxChars = Math.min(opts.maxChars ?? 8000, 8000);
		const dir = opts.agentDir ?? agentDir();
		const safe = safeSessionId(opts.sessionId);
		const id = (opts.id ?? "").trim();

		if (id && /^#?obs_/.test(id)) {
			const refId = id.replace(/^#/, "");
			const sessionDir = join(dir, "pi-sawtooth", "sessions", safe);
			const cpPath = join(sessionDir, "v4-paging.json");
			try {
				const cp = JSON.parse(readFileSync(cpPath, "utf8")) as {
					refs?: Record<string, { filePath?: string; toolName?: string; summaryTarget?: string }>;
				};
				const ref = cp.refs?.[refId];
				if (!ref || !ref.filePath) {
					return { found: false, text: `Reference "${id}" not found in session ${opts.sessionId}.` };
				}
				const fp = isAbsolute(ref.filePath) ? ref.filePath : join(sessionDir, ref.filePath);
				const raw = readFileSync(fp, "utf8");
				const lines = raw.split("\n");
				const total = lines.length;
				const s = Math.max(1, Math.floor(opts.startLine ?? 1));
				const e = Math.min(total, Math.floor(opts.endLine ?? Math.min(total, s + 249)));
				let body = lines.slice(s - 1, e).join("\n");
				if (body.length > maxChars) body = body.slice(0, maxChars);
				return {
					found: true,
					text: `[Prior session ${opts.sessionId} | #${refId} | lines ${s}-${e} of ${total}]\n${body}`,
				};
			} catch {
				return { found: false, text: `Prior session ref "${id}" unavailable for ${opts.sessionId}.` };
			}
		}

		const sessionPath = this.lookupSessionPath(opts.sessionId);
		if (!sessionPath) {
			return { found: false, text: `No recorded sessionPath for session ${opts.sessionId}.` };
		}
		try {
			const raw = readFileSync(sessionPath, "utf8");
			const lines = raw.split("\n");
			const total = lines.length;
			const s = Math.max(1, Math.floor(opts.startLine ?? 1));
			const e = Math.min(total, Math.floor(opts.endLine ?? total));
			let body = lines.slice(s - 1, e).join("\n");
			if (body.length > maxChars) body = body.slice(0, maxChars);
			return {
				found: true,
				text: `[Prior session ${opts.sessionId} | lines ${s}-${e} of ${total}]\n${body}`,
			};
		} catch {
			return { found: false, text: `Archived transcript for ${opts.sessionId} unavailable.` };
		}
	}
}

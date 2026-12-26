/**
 * pi-sawtooth Tier-2 Track B2 — Typed Repo-Verified Ledger & U-Curve /handoff (PLAN.md Phase 3).
 *
 * Self-contained (node builtins only; zero external npm packages):
 *  - Human-editable Markdown ledger (MUST / DECISION / DEAD_END) with strict parse/serialize.
 *  - <=10-line / <=600-char firewall + verbatim MUST guard (arXiv:2608.24569v2).
 *  - Lock-retried atomic read-merge-dedupe-write; MUSTs kept, 50 recent DECISION/DEAD_END, archive eviction.
 *  - Deterministic MemTrace provenance (sha256_12 + byte size) & staleness verifier.
 *  - searchLedger, /handoff packet compile/write/read, and the 3 U-curve reset signals.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { tokenizeCodeQuery } from "./project-record.ts";

// ---- 3.1 Ledger Location & Types ---- //

/** Team mode (git-tracked) if it already exists, else user-local zero-repo-pollution mode. */
export function resolveLedgerPath(cwd: string, projectStorageDir: string): string {
	const team = join(cwd, ".pi", "sawtooth-ledger.md");
	if (existsSync(team)) return team;
	return join(projectStorageDir, "LEDGER.md");
}

export type LedgerKind = "MUST" | "DECISION" | "DEAD_END";

export interface LedgerEntry {
	kind: LedgerKind;
	id: string;
	src: string;
	/** YYYY-MM-DD. */
	ts: string;
	quote?: string;
	files?: string[];
	/** "path@sha256_12:size" provenance strings. */
	prov?: string[];
	choice?: string;
	why?: string;
	tried?: string;
	failedBecause?: string;
	revisitOnlyIf?: string;
}

/** Write-time input; id/src/ts/prov are auto-filled, sourceText drives the verbatim MUST guard. */
export interface LedgerEntryInput {
	kind: LedgerKind;
	id?: string;
	src?: string;
	ts?: string;
	quote?: string;
	files?: string[];
	choice?: string;
	why?: string;
	tried?: string;
	failedBecause?: string;
	revisitOnlyIf?: string;
	sourceText?: string;
	sourceId?: number;
}

export type VerifyStatus = "VERIFIED-CURRENT" | "MODIFIED-SYMBOL-PRESENT" | "STALE";

export interface FileProvenance {
	path: string;
	symbol?: string;
	sha256_12: string;
	size: number;
	exists: boolean;
	prov: string;
}

export interface LedgerSearchHit {
	entry: LedgerEntry;
	score: number;
	status: VerifyStatus;
}

// ---- Markdown parse / serialize ---- //

const HEADER_RE =
	/^###\s+\[(MUST|DECISION|DEAD_END)\]\s+id=([^\s|]+)\s*\|\s*src=([^\s|]+)\s*\|\s*ts=(\d{4}-\d{2}-\d{2})\s*$/;
const FIELD_RE = /^([a-z_]+):\s*(.*)$/;

function normWs(s: string): string {
	return s.replace(/\s+/g, " ").trim();
}

function parseQuoteValue(v: string): string {
	const t = v.trim();
	if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
		try {
			return JSON.parse(t) as string;
		} catch {
			return t.slice(1, -1);
		}
	}
	return t;
}

function splitList(v: string, sep: string): string[] {
	return v
		.split(sep)
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
}

/** Parse structured ### [KIND] blocks; ignores prose / blank lines outside blocks. */
export function parseLedger(markdown: string): LedgerEntry[] {
	const entries: LedgerEntry[] = [];
	let cur: LedgerEntry | null = null;
	const flush = (): void => {
		if (cur) entries.push(cur);
		cur = null;
	};
	for (const line of markdown.split("\n")) {
		const h = HEADER_RE.exec(line);
		if (h) {
			flush();
			cur = { kind: h[1] as LedgerKind, id: h[2]!, src: h[3]!, ts: h[4]! };
			continue;
		}
		if (!cur) continue;
		const f = FIELD_RE.exec(line);
		if (!f) continue;
		const key = f[1]!;
		const val = f[2] ?? "";
		switch (key) {
			case "quote":
				cur.quote = parseQuoteValue(val);
				break;
			case "files":
				cur.files = splitList(val, ",");
				break;
			case "prov":
				cur.prov = splitList(val, ";");
				break;
			case "choice":
				cur.choice = val.trim();
				break;
			case "why":
				cur.why = val.trim();
				break;
			case "tried":
				cur.tried = val.trim();
				break;
			case "failed_because":
				cur.failedBecause = val.trim();
				break;
			case "revisit_only_if":
				cur.revisitOnlyIf = val.trim();
				break;
			default:
				break;
		}
	}
	flush();
	return entries;
}

/** Serialize one entry to its Markdown block (no trailing newline). */
export function entryToBlock(e: LedgerEntry): string {
	const L: string[] = [`### [${e.kind}] id=${e.id} | src=${e.src} | ts=${e.ts}`];
	if (e.kind === "MUST") {
		if (e.files && e.files.length > 0) L.push(`files: ${e.files.join(", ")}`);
		L.push(`quote: ${JSON.stringify(e.quote ?? "")}`);
	} else {
		if (e.files && e.files.length > 0) L.push(`files: ${e.files.join(", ")}`);
		if (e.prov && e.prov.length > 0) L.push(`prov: ${e.prov.join("; ")}`);
		if (e.kind === "DECISION") {
			if (e.choice) L.push(`choice: ${e.choice}`);
			if (e.why) L.push(`why: ${e.why}`);
		} else {
			if (e.tried) L.push(`tried: ${e.tried}`);
			if (e.failedBecause) L.push(`failed_because: ${e.failedBecause}`);
			if (e.revisitOnlyIf) L.push(`revisit_only_if: ${e.revisitOnlyIf}`);
		}
	}
	return L.join("\n");
}

export function serializeLedger(entries: LedgerEntry[]): string {
	if (entries.length === 0) return "# Sawtooth Ledger\n";
	return `# Sawtooth Ledger\n\n${entries.map(entryToBlock).join("\n\n")}\n`;
}

// ---- 3.3 Deterministic MemTrace Provenance ---- //

function stripSymbol(spec: string): string {
	const i = spec.indexOf("#");
	return i >= 0 ? spec.slice(0, i) : spec;
}

/** Canonicalize a file path to a repo-relative POSIX path when inside cwd (portable across machines/OSes). */
export function normalizeRepoRelPath(cwd: string, rawPath: string): string {
	const trimmed = stripSymbol(rawPath).trim();
	if (!trimmed) return "";
	const posix = trimmed.replace(/\\/g, "/");
	const abs = isAbsolute(trimmed) || /^[A-Za-z]:\//.test(posix) ? resolve(posix) : resolve(cwd, posix);
	const rel = relative(resolve(cwd), abs).replace(/\\/g, "/");
	if (rel && rel !== "." && !rel.startsWith("../") && rel !== ".." && !isAbsolute(rel)) {
		return rel;
	}
	return posix.replace(/^(?:\.\/)+/, "");
}

/**
 * LF-normalize text buffers (\r\n -> \n) before hashing so prov anchors stay valid across
 * Linux/macOS (LF) and Windows (core.autocrlf CRLF) checkouts. Zero-copy no-op on LF/binary files.
 */
export function lfNormalizeBuffer(buf: Buffer): Buffer {
	if (!buf.includes(0x0d) || buf.includes(0x00)) return buf;
	const bytes: number[] = [];
	for (let i = 0; i < buf.length; i++) {
		if (buf[i] === 0x0d && i + 1 < buf.length && buf[i + 1] === 0x0a) continue;
		bytes.push(buf[i]!);
	}
	return Buffer.from(bytes);
}

/** Compute sha256_12 + LF-normalized byte size for 'path/file.ts' or 'path/file.ts#symbol'. */
export function computeFileProvenance(cwd: string, fileSpec: string): FileProvenance {
	const i = fileSpec.indexOf("#");
	const rawPath = i >= 0 ? fileSpec.slice(0, i) : fileSpec;
	const path = normalizeRepoRelPath(cwd, rawPath);
	const symbol = i >= 0 ? fileSpec.slice(i + 1) : undefined;
	const abs = isAbsolute(path) ? path : join(cwd, path);
	try {
		const buf = lfNormalizeBuffer(readFileSync(abs));
		const sha = createHash("sha256").update(buf).digest("hex").slice(0, 12);
		return { path, symbol, sha256_12: sha, size: buf.length, exists: true, prov: `${path}@${sha}:${buf.length}` };
	} catch {
		return { path, symbol, sha256_12: "", size: 0, exists: false, prov: `${path}@missing` };
	}
}

function parseProv(s: string): { path: string; sha: string; size: number } {
	const at = s.lastIndexOf("@");
	if (at < 0) return { path: s, sha: "", size: 0 };
	const path = s.slice(0, at);
	const rest = s.slice(at + 1);
	if (rest === "missing") return { path, sha: "", size: 0 };
	const colon = rest.indexOf(":");
	const sha = colon >= 0 ? rest.slice(0, colon) : rest;
	const size = colon >= 0 ? Number.parseInt(rest.slice(colon + 1), 10) || 0 : 0;
	return { path, sha, size };
}

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readFileSafe(abs: string): string | null {
	try {
		return readFileSync(abs, "utf8");
	} catch {
		return null;
	}
}

const STATUS_RANK: Record<VerifyStatus, number> = {
	"VERIFIED-CURRENT": 0,
	"MODIFIED-SYMBOL-PRESENT": 1,
	STALE: 2,
};

/** Repo-verify a ledger entry against current disk state (worst status across anchors wins). */
export function verifyLedgerEntry(entry: LedgerEntry, cwd: string): { status: VerifyStatus; detail: string } {
	const provs = entry.prov ?? [];
	const files = entry.files ?? [];
	if (provs.length === 0 && files.length === 0) {
		return {
			status: "VERIFIED-CURRENT",
			detail: entry.kind === "MUST" ? "verbatim MUST rule (no repo anchor)" : "no repo anchor",
		};
	}
	const symByPath = new Map<string, string>();
	for (const f of files) {
		const i = f.indexOf("#");
		if (i >= 0) symByPath.set(normalizeRepoRelPath(cwd, f.slice(0, i)), f.slice(i + 1));
	}
	const specs =
		provs.length > 0
			? provs.map(parseProv)
			: files.map((f) => ({ path: stripSymbol(f), sha: "", size: 0 }));
	let worst: VerifyStatus = "VERIFIED-CURRENT";
	const reasons: string[] = [];
	const bump = (s: VerifyStatus): void => {
		if (STATUS_RANK[s] > STATUS_RANK[worst]) worst = s;
	};
	for (const { path: rawSpecPath, sha } of specs.slice(0, 4)) {
		const specSymIdx = rawSpecPath.indexOf("#");
		const path = normalizeRepoRelPath(cwd, rawSpecPath);
		const symbol = (specSymIdx >= 0 ? rawSpecPath.slice(specSymIdx + 1) : undefined) ?? symByPath.get(path);
		const cur = computeFileProvenance(cwd, symbol ? `${path}#${symbol}` : path);
		if (!cur.exists) {
			bump("STALE");
			reasons.push(`missing ${path}`);
			continue;
		}
		if (sha && cur.sha256_12 === sha) {
			reasons.push(`${path} verified`);
			continue;
		}
		if (!sha) {
			reasons.push(`${path} present (no provenance)`);
			continue;
		}
		if (symbol) {
			const content = readFileSafe(isAbsolute(path) ? path : join(cwd, path));
			if (content && new RegExp(`\\b${escapeRegex(symbol)}\\b`).test(content)) {
				bump("MODIFIED-SYMBOL-PRESENT");
				reasons.push(`${path} modified, #${symbol} present`);
				continue;
			}
		}
		bump("STALE");
		reasons.push(`${path} modified since note`);
	}
	return { status: worst, detail: reasons.join("; ") };
}

// ---- 3.2 Validation Guards + Lock-Retried Atomic Merge ---- //

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withLock<T>(lockPath: string, fn: () => T): T {
	const maxAttempts = 100;
	let acquired = false;
	for (let i = 0; i < maxAttempts; i++) {
		try {
			mkdirSync(lockPath);
			acquired = true;
			break;
		} catch {
			try {
				const st = statSync(lockPath);
				if (Date.now() - st.mtimeMs > 10_000) {
					rmdirSync(lockPath);
					continue;
				}
			} catch {
				// lock vanished; retry immediately
				continue;
			}
			if (i === maxAttempts - 1) throw new Error(`Ledger lock busy after retries: ${lockPath}`);
			sleepSync(20);
		}
	}
	if (!acquired) throw new Error(`Ledger lock not acquired: ${lockPath}`);
	try {
		return fn();
	} finally {
		try {
			rmdirSync(lockPath);
		} catch {
			// best-effort release
		}
	}
}

function atomicWriteText(filePath: string, content: string): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, filePath);
}

function dedupKey(e: LedgerEntry): string {
	const files = (e.files ?? []).join(",").toLowerCase();
	if (e.kind === "MUST") return `MUST|${normWs(e.quote ?? "").toLowerCase()}`;
	if (e.kind === "DECISION") return `DECISION|${files}|${normWs(e.choice ?? "").toLowerCase()}`;
	return `DEAD_END|${files}|${normWs(e.tried ?? "").toLowerCase()}`;
}

function todayISO(): string {
	return new Date().toISOString().slice(0, 10);
}

function genId(kind: LedgerKind, key: string): string {
	const prefix = kind === "MUST" ? "m" : kind === "DECISION" ? "d" : "x";
	const sha6 = createHash("sha256").update(key).digest("hex").slice(0, 6);
	return `${prefix}_${sha6}`;
}

function normalizeEntry(input: LedgerEntryInput, cwd: string): LedgerEntry {
	const files = (input.files ?? []).slice(0, 4).map((f) => {
		const i = f.indexOf("#");
		const p = normalizeRepoRelPath(cwd, i >= 0 ? f.slice(0, i) : f);
		return i >= 0 ? `${p}#${f.slice(i + 1)}` : p;
	});
	const prov = files.map((f) => computeFileProvenance(cwd, f).prov);
	const provisional: LedgerEntry = {
		kind: input.kind,
		id: input.id ?? "",
		src: input.src ?? "",
		ts: input.ts ?? todayISO(),
		quote: input.quote != null ? normWs(input.quote) : undefined,
		files,
		prov,
		choice: input.choice != null ? normWs(input.choice) : undefined,
		why: input.why != null ? normWs(input.why) : undefined,
		tried: input.tried != null ? normWs(input.tried) : undefined,
		failedBecause: input.failedBecause != null ? normWs(input.failedBecause) : undefined,
		revisitOnlyIf: input.revisitOnlyIf != null ? normWs(input.revisitOnlyIf) : undefined,
	};
	const id = input.id ?? genId(input.kind, dedupKey(provisional));
	const src = input.src ?? (input.sourceId != null ? `#${input.sourceId}` : "manual");
	return { ...provisional, id, src };
}

function mergeEntries(existing: LedgerEntry[], incoming: LedgerEntry[]): LedgerEntry[] {
	const out = [...existing];
	for (const e of incoming) {
		const key = dedupKey(e);
		const idx = out.findIndex((x) => x.id === e.id || dedupKey(x) === key);
		if (idx >= 0) out[idx] = e;
		else out.push(e);
	}
	return out;
}

export interface AppendResult {
	path: string;
	written: number;
	archived: number;
	/** The normalized entries as written (v5.4: consumed by the tinymemory harvest). */
	entries: LedgerEntry[];
}

/**
 * Lock-retried atomic read-merge-dedupe-write. Keeps all MUSTs + up to 50 recent
 * DECISION/DEAD_END entries, evicting older ones to LEDGER.archive.md.
 * Enforces <=10-line / <=600-char caps and the verbatim MUST guard on every write.
 */
export function appendLedgerEntries(
	cwd: string,
	projectStorageDir: string,
	inputs: LedgerEntryInput[],
): AppendResult {
	const ledgerPath = resolveLedgerPath(cwd, projectStorageDir);
	mkdirSync(dirname(ledgerPath), { recursive: true });

	const normalized: LedgerEntry[] = [];
	for (const input of inputs) {
		if (input.kind === "DECISION") {
			if (!input.choice?.trim() || !input.why?.trim()) {
				throw new Error("DECISION entry requires non-empty choice and why fields.");
			}
		} else if (input.kind === "DEAD_END") {
			if (!input.tried?.trim() || !input.failedBecause?.trim()) {
				throw new Error("DEAD_END entry requires non-empty tried and failedBecause fields.");
			}
		} else if (input.kind === "MUST") {
			if (!input.quote || !input.quote.trim()) {
				throw new Error("MUST entry requires a non-empty verbatim quote.");
			}
			if (input.sourceText != null) {
				const nq = normWs(input.quote);
				const ns = normWs(input.sourceText);
				if (!ns.includes(nq)) {
					throw new Error(
						`MUST quote is paraphrased, not a verbatim substring of the source entry. ` +
							`Pass the exact verbatim substring (whitespace-normalized) from sourceId=${input.sourceId ?? "?"}. ` +
							`quote=${JSON.stringify(input.quote)}`,
					);
				}
			}
		}
		const entry = normalizeEntry(input, cwd);
		const block = entryToBlock(entry);
		const lineCount = block.split("\n").length;
		if (lineCount > 10) {
			throw new Error(`Ledger ${entry.kind} entry exceeds the 10-line cap (${lineCount} lines). Trim it before writing.`);
		}
		if (block.length > 600) {
			throw new Error(`Ledger ${entry.kind} entry exceeds the 600-char cap (${block.length} chars). Trim it before writing.`);
		}
		normalized.push(entry);
	}

	return withLock(`${ledgerPath}.lock`, () => {
		const existing = existsSync(ledgerPath) ? parseLedger(readFileSync(ledgerPath, "utf8")) : [];
		const merged = mergeEntries(existing, normalized);
		const musts = merged.filter((e) => e.kind === "MUST");
		const others = merged.filter((e) => e.kind !== "MUST");
		const indexed = others.map((e, i) => ({ e, i }));
		indexed.sort((a, b) => (a.e.ts < b.e.ts ? 1 : a.e.ts > b.e.ts ? -1 : a.i - b.i));
		const keep = indexed.slice(0, 50).map((x) => x.e);
		const evict = indexed.slice(50).map((x) => x.e);
		const active = [...musts, ...keep];
		atomicWriteText(ledgerPath, serializeLedger(active));
		let archived = 0;
		if (evict.length > 0) {
			const archivePath = join(dirname(ledgerPath), "LEDGER.archive.md");
			const prev = existsSync(archivePath) ? readFileSync(archivePath, "utf8") : "";
			atomicWriteText(archivePath, prev + serializeLedger(evict));
			archived = evict.length;
		}
		return { path: ledgerPath, written: normalized.length, archived, entries: normalized };
	});
}

// ---- 3.3 Ledger Search ---- //

const LEDGER_STOP = new Set([
	"the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "with", "is", "are", "was",
	"were", "be", "it", "this", "that", "as", "at", "by", "from", "if", "but", "when", "do",
	"does", "did", "have", "has", "had", "will", "would", "can", "could", "should", "i", "you",
	"we", "they", "my", "your", "our", "their", "what", "which", "how", "why", "where", "there",
	"here", "all", "any", "some", "no", "only", "same", "too", "very", "just", "also", "about",
]);
const LEDGER_TECH = new Set(["must", "not", "never", "error", "fail", "stale", "opt", "dp", "lcp"]);

function ledgerTokens(text: string): string[] {
	return tokenizeCodeQuery(text);
}

function entryText(e: LedgerEntry): string {
	return [
		e.kind,
		e.quote ?? "",
		e.choice ?? "",
		e.why ?? "",
		e.tried ?? "",
		e.failedBecause ?? "",
		e.revisitOnlyIf ?? "",
		(e.files ?? []).join(" "),
	]
		.join(" ")
		.toLowerCase();
}

/** Search the ledger: 1.6x MUST, 1.4x VERIFIED-CURRENT, 0.7x STALE (multiplicative). */
export function searchLedger(
	cwd: string,
	projectStorageDir: string,
	query: string,
	limit = 5,
): LedgerSearchHit[] {
	const ledgerPath = resolveLedgerPath(cwd, projectStorageDir);
	if (!existsSync(ledgerPath)) return [];
	const entries = parseLedger(readFileSync(ledgerPath, "utf8"));
	const qTokens = ledgerTokens(query);
	if (qTokens.length === 0) return [];
	const hits: LedgerSearchHit[] = [];
	for (const entry of entries) {
		const eTokens = new Set(ledgerTokens(entryText(entry)));
		let matched = 0;
		for (const q of qTokens) if (eTokens.has(q)) matched++;
		if (matched === 0) continue;
		const base = matched / qTokens.length;
		const { status } = verifyLedgerEntry(entry, cwd);
		let mult = entry.kind === "MUST" ? 1.6 : 1.0;
		if (status === "VERIFIED-CURRENT") mult *= 1.4;
		else if (status === "STALE") mult *= 0.7;
		hits.push({ entry, score: base * mult, status });
	}
	hits.sort((a, b) => b.score - a.score);
	return hits.slice(0, Math.max(1, limit));
}

// ---- 3.4 /handoff Packet ---- //

export interface HandoffRepoSnapshot {
	cwd: string;
	branch?: string;
	head?: string;
	headSubject?: string;
	recentCommits?: string[];
	dirtyFiles?: string[];
	dirtyCount?: number;
}

export interface HandoffInput {
	sessionId: string;
	previousSessionId?: string;
	createdAt?: string;
	repo?: HandoffRepoSnapshot;
	musts?: LedgerEntry[];
	/** Latest fold/session 4-anchor state (VERIFIED files/tests vs OPEN items + next). */
	state?: string;
	/** Post-fold / recent turn highlights so /handoff never goes stale behind an old fold. */
	recentActivity?: string[];
	deadEnds?: LedgerEntry[];
	nextStep?: string;
}

export interface HandoffReadResult {
	found: boolean;
	text: string;
	ageMs?: number;
	previousSessionId?: string;
	gitHead?: string;
	gitBranch?: string;
	repoFreshness?: "CURRENT" | "MOVED";
	currentGitHead?: string;
}

const HANDOFF_MAX_LINES = 40;
const HANDOFF_ANSI_RE =
	/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const HANDOFF_BASE64_RE = /[A-Za-z0-9+/]{64,}={0,2}/g;

function runGit(cwd: string, args: string[]): string | undefined {
	try {
		return execFileSync("git", ["-C", cwd, ...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 3000,
		}).trim();
	} catch {
		return undefined;
	}
}

/** Collect deterministic workspace/git provenance for HANDOFF.md (Session Master Kit / Who Said That?). */
export function collectRepoSnapshot(cwd: string): HandoffRepoSnapshot {
	const snap: HandoffRepoSnapshot = { cwd };
	const head = runGit(cwd, ["rev-parse", "--short", "HEAD"]);
	if (!head) return snap;
	snap.head = head;
	const branch = runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
	if (branch) snap.branch = branch;
	const subject = runGit(cwd, ["log", "-1", "--pretty=%s"]);
	if (subject) snap.headSubject = subject;
	const logRaw = runGit(cwd, ["log", "-n", "4", "--oneline"]);
	if (logRaw) {
		snap.recentCommits = logRaw
			.split("\n")
			.map((l) => l.trim())
			.filter(Boolean)
			.slice(0, 4);
	}
	const statusRaw = runGit(cwd, ["status", "--porcelain"]);
	if (statusRaw !== undefined) {
		const dirty = statusRaw
			.split("\n")
			.map((l) => l.trim())
			.filter(Boolean);
		snap.dirtyCount = dirty.length;
		snap.dirtyFiles = dirty.slice(0, 6);
	}
	return snap;
}

/** Clean a single line and truncate at a word boundary (never mid-word). */
export function truncateHandoffLine(line: string, maxChars: number): string {
	const cleaned = line
		.replace(HANDOFF_ANSI_RE, "")
		.replace(HANDOFF_BASE64_RE, "[base64]")
		.replace(/\s+/g, " ")
		.trim();
	if (cleaned.length <= maxChars) return cleaned;
	const limit = Math.max(12, maxChars - 1);
	const slice = cleaned.slice(0, limit);
	const lastSpace = slice.lastIndexOf(" ");
	const cut = lastSpace >= Math.floor(limit * 0.55) ? slice.slice(0, lastSpace) : slice;
	return `${cut.replace(/[.,;:\-–—]+$/g, "").trimEnd()}…`;
}

/** Clean multi-line fold state for HANDOFF.md without mid-word 600-char clipping. */
export function sanitizeHandoffState(text: string, maxLines = 12, maxLineChars = 160): string {
	const cleanedLines = text
		.replace(HANDOFF_ANSI_RE, "")
		.split("\n")
		.filter((ln) => !(ln.length > 220 && /^\s*[\[{]/.test(ln)))
		.map((ln) => truncateHandoffLine(ln, maxLineChars))
		.filter((ln) => ln.length > 0);
	if (cleanedLines.length <= maxLines) return cleanedLines.join("\n");
	return [
		...cleanedLines.slice(0, Math.max(1, maxLines - 1)),
		"… (clipped to fit handoff; use read_ref({query}) for full prior fold)",
	].join("\n");
}

/** Compile a deterministic <=40-line HANDOFF.md baton with provenance & guaranteed MUST/Next slots. */
export function compileHandoffPacket(input: HandoffInput): string {
	const header: string[] = ["# HANDOFF"];
	header.push(`previous_session: ${input.previousSessionId ?? input.sessionId}`);
	if (input.createdAt) header.push(`created_at: ${input.createdAt}`);
	if (input.repo) {
		header.push(`cwd: ${input.repo.cwd}`);
		if (input.repo.branch) header.push(`git_branch: ${input.repo.branch}`);
		if (input.repo.head) {
			const subj = input.repo.headSubject ? ` ${truncateHandoffLine(input.repo.headSubject, 110)}` : "";
			header.push(`git_head: ${input.repo.head}${subj}`);
		}
		if (input.repo.dirtyCount !== undefined) {
			if (input.repo.dirtyCount === 0) {
				header.push("git_status: clean");
			} else {
				const files = (input.repo.dirtyFiles ?? []).slice(0, 4).join(", ");
				const more = input.repo.dirtyCount > 4 ? `, +${input.repo.dirtyCount - 4} more` : "";
				header.push(truncateHandoffLine(`git_status: ${input.repo.dirtyCount} dirty (${files}${more})`, 160));
			}
		}
	}

	// Priority-reserved blocks: MUST (verbatim) and Next are never silently truncated by state overflow.
	const mustLines: string[] = [];
	if (input.musts && input.musts.length > 0) {
		mustLines.push("", "## MUST (verbatim)");
		for (const m of input.musts) if (m.quote) mustLines.push(`- ${JSON.stringify(m.quote)}`);
	}

	const nextLines: string[] = [];
	if (input.nextStep && input.nextStep.trim()) {
		nextLines.push("", "## Next");
		for (const l of input.nextStep.trim().split("\n")) {
			const t = truncateHandoffLine(l, 160);
			if (t) nextLines.push(t);
		}
	}

	const middle: string[] = [];
	let remaining = Math.max(0, HANDOFF_MAX_LINES - header.length - mustLines.length - nextLines.length);

	const pushSection = (heading: string, items: string[], maxItems: number): void => {
		if (items.length === 0 || remaining < 3) return;
		const allow = Math.min(items.length, maxItems, remaining - 2);
		if (allow <= 0) return;
		middle.push("", heading);
		if (items.length > allow && allow >= 2) {
			middle.push(...items.slice(0, allow - 1));
			middle.push(`… (+${items.length - (allow - 1)} more; use read_ref({query}) for full history)`);
		} else {
			middle.push(...items.slice(0, allow));
		}
		remaining -= 2 + allow;
	};

	if (input.repo?.recentCommits && input.repo.recentCommits.length > 0) {
		pushSection(
			"## Recent Commits",
			input.repo.recentCommits.map((c) => `- ${truncateHandoffLine(c, 140)}`),
			4,
		);
	}

	if (input.recentActivity && input.recentActivity.length > 0) {
		pushSection(
			"## Recent Activity (post-fold)",
			input.recentActivity
				.map((a) => truncateHandoffLine(a, 150))
				.filter(Boolean)
				.map((a) => (a.startsWith("- ") ? a : `- ${a}`)),
			6,
		);
	}

	if (input.state) {
		const stateLines = sanitizeHandoffState(input.state, 12, 160)
			.split("\n")
			.filter(Boolean);
		pushSection("## State (VERIFIED vs OPEN + next)", stateLines, 12);
	}

	if (input.deadEnds && input.deadEnds.length > 0) {
		const deadLines = input.deadEnds.map((d) => {
			const files = d.files && d.files.length > 0 ? ` (${d.files.join(", ")})` : "";
			return `- ${truncateHandoffLine(`${d.tried ?? ""}${files}`, 150)}`;
		});
		pushSection("## VERIFIED-CURRENT DEAD_ENDs", deadLines, 6);
	}

	const all = [...header, ...mustLines, ...middle, ...nextLines];
	return `${all.slice(0, HANDOFF_MAX_LINES).join("\n")}\n`;
}

/** Atomically write <projectStorageDir>/HANDOFF.md; returns the path. */
export function writeHandoffPacket(projectStorageDir: string, input: HandoffInput): string {
	const path = join(projectStorageDir, "HANDOFF.md");
	atomicWriteText(path, compileHandoffPacket(input));
	return path;
}

/** Read HANDOFF.md; age comes from file mtime, and optional cwd checks git HEAD freshness. */
export function readHandoffPacket(projectStorageDir: string, cwd?: string): HandoffReadResult {
	const path = join(projectStorageDir, "HANDOFF.md");
	if (!existsSync(path)) return { found: false, text: "" };
	try {
		const text = readFileSync(path, "utf8");
		const ageMs = Date.now() - statSync(path).mtimeMs;
		const m = /^previous_session:\s*(.+)$/m.exec(text);
		const headMatch = /^git_head:\s*([0-9a-f]{4,40})\b/im.exec(text);
		const branchMatch = /^git_branch:\s*(.+)$/m.exec(text);
		const gitHead = headMatch ? headMatch[1]!.trim() : undefined;
		const gitBranch = branchMatch ? branchMatch[1]!.trim() : undefined;
		let repoFreshness: "CURRENT" | "MOVED" | undefined;
		let currentGitHead: string | undefined;
		if (cwd && gitHead) {
			currentGitHead = runGit(cwd, ["rev-parse", "--short", "HEAD"]);
			if (currentGitHead) {
				repoFreshness =
					currentGitHead.startsWith(gitHead) || gitHead.startsWith(currentGitHead)
						? "CURRENT"
						: "MOVED";
			}
		}
		return {
			found: true,
			text,
			ageMs,
			previousSessionId: m ? m[1]!.trim() : undefined,
			gitHead,
			gitBranch,
			repoFreshness,
			currentGitHead,
		};
	} catch {
		return { found: false, text: "" };
	}
}

// ---- 3.4 U-Curve Reset Advisor ---- //

export interface ResetCommand {
	command: string;
	failed: boolean;
	turn?: number;
}

export interface ResetSignalInput {
	turn: number;
	/** Number of transcript folds/edits so far. */
	transcriptEdits: number;
	/** Current context fill ratio (0..1). */
	fillRatio: number;
	recentCommands?: ResetCommand[];
	/** Distinct repo files touched in the last 8 turns. */
	recentFiles?: string[];
	/** L2 folded-prefix files. */
	foldedPrefixFiles?: string[];
	/** Turn of the last emitted signal (15-turn cooldown). */
	lastSignalTurn?: number;
}

export interface ResetSignalResult {
	signal: boolean;
	reason?: "multi_fold_depth" | "idea_basin" | "topic_shift";
	tip?: string;
}

function normalizedPrefix(command: string): string {
	const tokens = command.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return "";
	const runners = new Set(["npm", "npx", "pnpm", "yarn", "bun"]);
	if (runners.has(tokens[0]!) && tokens[1] === "run") return tokens.slice(0, 3).join(" ");
	return tokens.slice(0, 2).join(" ");
}

function jaccard(a: string[], b: string[]): number {
	const A = new Set(a);
	const B = new Set(b);
	if (A.size === 0 && B.size === 0) return 1;
	let inter = 0;
	for (const x of A) if (B.has(x)) inter++;
	const union = A.size + B.size - inter;
	return union === 0 ? 1 : inter / union;
}

function ideaBasin(commands: ResetCommand[], turn: number): boolean {
	const recent = commands.filter((c) => c.turn == null || c.turn >= turn - 6).slice(-6);
	let run = 0;
	let lastPrefix = "";
	for (const c of recent) {
		if (!c.failed) {
			run = 0;
			lastPrefix = "";
			continue;
		}
		const p = normalizedPrefix(c.command);
		if (p && p === lastPrefix) {
			run++;
		} else {
			run = 1;
			lastPrefix = p;
		}
		if (run >= 3) return true;
	}
	return false;
}

/**
 * The 3 U-curve reset signals with a 15-turn cooldown:
 *  1. multi_fold_depth: >=3 folds at >=0.12 fill.
 *  2. idea_basin: >=3 consecutive failed commands sharing a normalized test/build prefix (last 6 turns).
 *  3. topic_shift: >=1 fold, >=35 turns, >=3 recent files, Jaccard <0.10 vs folded-prefix files.
 */
export function evaluateSessionResetSignal(input: ResetSignalInput): ResetSignalResult {
	if (input.lastSignalTurn != null && input.turn - input.lastSignalTurn < 15) {
		return { signal: false };
	}
	const tip = (reason: string): string =>
		`[m] boundary tip (${reason}): /handoff writes a verified baton for a fresh 0-carry session`;

	if (input.transcriptEdits >= 3 && input.fillRatio >= 0.12) {
		return { signal: true, reason: "multi_fold_depth", tip: tip("multi_fold_depth") };
	}
	if (input.recentCommands && ideaBasin(input.recentCommands, input.turn)) {
		return { signal: true, reason: "idea_basin", tip: tip("idea_basin") };
	}
	const recentFiles = [...new Set(input.recentFiles ?? [])];
	if (
		input.transcriptEdits >= 1 &&
		input.turn >= 35 &&
		recentFiles.length >= 3 &&
		jaccard(recentFiles, input.foldedPrefixFiles ?? []) < 0.1
	) {
		return { signal: true, reason: "topic_shift", tip: tip("topic_shift") };
	}
	return { signal: false };
}

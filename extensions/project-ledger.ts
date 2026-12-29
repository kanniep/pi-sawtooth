/**
 * pi-sawtooth Continuity Types, Validation, /handoff Packet & U-Curve Reset Advisor (v5.5).
 *
 * Writable durable facts and handoffs live in the native memory store (`extensions/memory-store.ts`);
 * this module provides:
 *  - Typed LedgerEntry schema + Markdown parse/serialize (for team `.pi/sawtooth-ledger.md` & legacy migration)
 *  - Verbatim MUST guard + <=10-line / <=600-char entry validation (`validateAndNormalizeLedgerEntries`)
 *  - Delegates MemTrace provenance & verification to `extensions/repo-identity.ts` (0 duplicate hashing/git)
 *  - Compact <=40-line `compileHandoffPacket` + 2-spawn `collectRepoSnapshot` + 3 U-curve reset signals
 */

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
import { dirname, join } from "node:path";
import { tokenizeCodeQuery } from "./project-record.ts";
import {
	computeFileProvenance,
	inferAnchorSymbol,
	lfNormalizeBuffer,
	normalizeRepoRelPath,
	readGitHeadFast,
	runGitSync,
	verifyProvenanceSpecs,
	type FileProvenance,
	type VerifyStatus as RepoVerifyStatus,
} from "./repo-identity.ts";

export { computeFileProvenance, lfNormalizeBuffer, normalizeRepoRelPath, type FileProvenance };

// ---- 3.1 Ledger Location & Types ---- //

/** Team mode (git-tracked) if it already exists, else legacy user-local path (for migration/fallback). */
export function resolveLedgerPath(cwd: string, projectStorageDir: string): string {
	const team = join(cwd, ".pi", "sawtooth-ledger.md");
	if (existsSync(team)) return team;
	return join(projectStorageDir, "LEDGER.md");
}

/** Returns checked-in team ledger path (`<cwd>/.pi/sawtooth-ledger.md` or `.pi/LEDGER.md`) if present. */
export function resolveTeamLedgerPath(cwd: string): string | null {
	const primary = join(cwd, ".pi", "sawtooth-ledger.md");
	if (existsSync(primary)) return primary;
	const alt = join(cwd, ".pi", "LEDGER.md");
	return existsSync(alt) ? alt : null;
}

export type LedgerKind = "MUST" | "DECISION" | "DEAD_END";

/** Non-derivable durable memory categories (Claude Code / GovMem): user & feedback/reference never decay on code refactors. */
export type LedgerCategory = "user" | "feedback" | "project" | "reference";

export function normalizeLedgerCategory(raw?: string): LedgerCategory | undefined {
	const v = raw?.trim().toLowerCase();
	if (v === "user" || v === "feedback" || v === "project" || v === "reference") return v;
	return undefined;
}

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
	/** Optional richer L2 narrative/commands/gotchas (stored in memory body, <=1200 chars). */
	details?: string;
	/** Optional topical tags merged into memory frontmatter for BM25F retrieval. */
	tags?: string[];
	/** Optional deterministic replacement slot key (e.g. "cache-backend"); same slot+scope supersedes cleanly. */
	slot?: string;
	/** Optional conditional scope (e.g. "prod", "test", "linux"); distinct scopes never supersede each other. */
	scope?: string;
	/** Optional durable category: user | feedback | project | reference. */
	category?: LedgerCategory;
}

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
	details?: string;
	tags?: string[];
	slot?: string;
	scope?: string;
	category?: LedgerCategory;
	sourceText?: string;
	sourceId?: number;
}

export type VerifyStatus = Exclude<RepoVerifyStatus, "UNVERIFIED">;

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

function splitList(v: string, delim: string): string[] {
	return v.split(delim).map((s) => s.trim()).filter((s) => s.length > 0);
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
			case "quote": cur.quote = parseQuoteValue(val); break;
			case "files": cur.files = splitList(val, ","); break;
			case "prov": cur.prov = splitList(val, ";"); break;
			case "choice": cur.choice = val.trim(); break;
			case "why": cur.why = val.trim(); break;
			case "tried": cur.tried = val.trim(); break;
			case "failed_because": cur.failedBecause = val.trim(); break;
			case "revisit_only_if": cur.revisitOnlyIf = val.trim(); break;
			case "slot": cur.slot = val.trim() || undefined; break;
			case "scope": cur.scope = val.trim() || undefined; break;
			case "category": cur.category = normalizeLedgerCategory(val); break;
			default: break;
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
	if (e.slot) L.push(`slot: ${e.slot}`);
	if (e.scope) L.push(`scope: ${e.scope}`);
	if (e.category) L.push(`category: ${e.category}`);
	return L.join("\n");
}

export function serializeLedger(entries: LedgerEntry[]): string {
	if (entries.length === 0) return "# Sawtooth Ledger\n";
	return `# Sawtooth Ledger\n\n${entries.map(entryToBlock).join("\n\n")}\n`;
}

// ---- 3.2 Stat-Cached Provenance Verification & Entry Validation ---- //

export function verifyLedgerEntry(entry: LedgerEntry, cwd: string): { status: VerifyStatus; reason?: string } {
	if (!entry.prov || entry.prov.length === 0) return { status: "VERIFIED-CURRENT" };
	const symByPath = new Map<string, string>();
	for (const f of entry.files ?? []) {
		const idx = f.indexOf("#");
		if (idx > 0 && idx < f.length - 1) {
			const rel = normalizeRepoRelPath(cwd, f.slice(0, idx));
			if (rel) symByPath.set(rel, f.slice(idx + 1).trim());
		}
	}
	const res = verifyProvenanceSpecs(entry.prov, cwd, symByPath);
	return { status: res.status === "UNVERIFIED" ? "VERIFIED-CURRENT" : res.status, reason: res.reason };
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

/**
 * Validate verbatim MUST guard + <=10-line / <=600-char firewall and compute
 * portable repo-relative LF-normalized provenance without touching LEDGER.md.
 */
export function validateAndNormalizeLedgerEntries(cwd: string, inputs: LedgerEntryInput[]): LedgerEntry[] {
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
				throw new Error('MUST entry requires a non-empty verbatim quote (put the exact standing rule in quote:"...", not choice).');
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
		const contextText = [input.choice, input.tried, input.quote, input.why, input.failedBecause]
			.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
			.join(" ");
		const files = (input.files ?? []).slice(0, 8).map((f) => {
			const i = f.indexOf("#");
			const p = normalizeRepoRelPath(cwd, i >= 0 ? f.slice(0, i) : f);
			if (i >= 0) return `${p}#${f.slice(i + 1)}`;
			const inferred = inferAnchorSymbol(cwd, p, contextText);
			return inferred ? `${p}#${inferred}` : p;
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
			details: input.details != null && input.details.trim() ? input.details.replace(/\r\n/g, "\n").trim().slice(0, 1200) : undefined,
			tags: Array.isArray(input.tags)
				? Array.from(new Set(input.tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean))).slice(0, 8)
				: undefined,
			slot: input.slot != null && input.slot.trim() ? normWs(input.slot).toLowerCase().slice(0, 80) : undefined,
			scope: input.scope != null && input.scope.trim() ? normWs(input.scope).toLowerCase().slice(0, 80) : undefined,
			category: normalizeLedgerCategory(input.category),
		};
		const id = input.id ?? genId(input.kind, dedupKey(provisional));
		const src = input.src ?? (input.sourceId != null ? `#${input.sourceId}` : "manual");
		const entry: LedgerEntry = { ...provisional, id, src };
		const block = entryToBlock(entry);
		const lineCount = block.split("\n").length;
		if (lineCount > 10) {
			throw new Error(`Ledger ${entry.kind} entry exceeds the 10-line cap (${lineCount} lines). Trim it before writing.`);
		}
		// Apply the 600-char firewall to authored payload fields only — auto-generated
		// header, files, and SHA prov lines should not steal budget unpredictably.
		const payloadParts =
			entry.kind === "MUST"
				? [entry.quote]
				: entry.kind === "DECISION"
					? [entry.choice, entry.why]
					: [entry.tried, entry.failedBecause, entry.revisitOnlyIf];
		const payloadLen = payloadParts.filter((s): s is string => Boolean(s)).join("\n").length;
		const charCap = 600;
		if (payloadLen > charCap) {
			throw new Error(`Ledger ${entry.kind} entry exceeds the ${charCap}-char cap (${payloadLen} payload chars). Trim it before writing.`);
		}
		const maxBlockCap = 1600;
		if (block.length > maxBlockCap) {
			throw new Error(`Ledger ${entry.kind} entry exceeds the ${maxBlockCap}-char total block cap (${block.length} chars). Trim file anchors before writing.`);
		}
		normalized.push(entry);
	}
	return normalized;
}

// ---- Legacy / Fallback LEDGER.md atomic writer & search (kept for fallback & compat tests) ---- //

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withLock<T>(lockPath: string, fn: () => T): T {
	for (let i = 0; i < 100; i++) {
		try {
			mkdirSync(lockPath);
			try {
				return fn();
			} finally {
				try { rmdirSync(lockPath); } catch { /* ignore */ }
			}
		} catch {
			try {
				if (Date.now() - statSync(lockPath).mtimeMs > 10_000) {
					rmdirSync(lockPath);
					continue;
				}
			} catch {
				continue;
			}
			if (i === 99) throw new Error(`Ledger lock busy after retries: ${lockPath}`);
			sleepSync(20);
		}
	}
	throw new Error(`Ledger lock not acquired: ${lockPath}`);
}

function atomicWriteText(filePath: string, content: string): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, filePath);
}

export interface AppendResult {
	path: string;
	written: number;
	archived: number;
	entries: LedgerEntry[];
}

export function appendLedgerEntries(
	cwd: string,
	projectStorageDir: string,
	inputs: LedgerEntryInput[],
): AppendResult {
	const ledgerPath = resolveLedgerPath(cwd, projectStorageDir);
	mkdirSync(dirname(ledgerPath), { recursive: true });
	const normalized = validateAndNormalizeLedgerEntries(cwd, inputs);

	return withLock(`${ledgerPath}.lock`, () => {
		const existing = existsSync(ledgerPath) ? parseLedger(readFileSync(ledgerPath, "utf8")) : [];
		const merged = [...existing];
		for (const e of normalized) {
			const key = dedupKey(e);
			const idx = merged.findIndex((x) => x.id === e.id || dedupKey(x) === key);
			if (idx >= 0) merged[idx] = e;
			else merged.push(e);
		}
		const musts = merged.filter((e) => e.kind === "MUST");
		const others = merged
			.filter((e) => e.kind !== "MUST")
			.map((e, i) => ({ e, i }))
			.sort((a, b) => (a.e.ts < b.e.ts ? 1 : a.e.ts > b.e.ts ? -1 : a.i - b.i));
		const keep = others.slice(0, 50).map((x) => x.e);
		const evict = others.slice(50).map((x) => x.e);
		atomicWriteText(ledgerPath, serializeLedger([...musts, ...keep]));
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

function entryText(e: LedgerEntry): string {
	return [
		e.kind, e.quote ?? "", e.choice ?? "", e.why ?? "",
		e.tried ?? "", e.failedBecause ?? "", e.revisitOnlyIf ?? "", (e.files ?? []).join(" "),
	].join(" ").toLowerCase();
}

export function searchLedgerEntries(entries: readonly LedgerEntry[], cwd: string, query: string, limit = 5): LedgerSearchHit[] {
	const qTokens = tokenizeCodeQuery(query);
	if (qTokens.length === 0) return [];
	const hits: LedgerSearchHit[] = [];
	for (const entry of entries) {
		const eTokens = new Set(tokenizeCodeQuery(entryText(entry)));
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

export function searchLedger(cwd: string, projectStorageDir: string, query: string, limit = 5): LedgerSearchHit[] {
	const ledgerPath = resolveLedgerPath(cwd, projectStorageDir);
	if (!existsSync(ledgerPath)) return [];
	return searchLedgerEntries(parseLedger(readFileSync(ledgerPath, "utf8")), cwd, query, limit);
}

// ---- 3.3 /handoff Packet (2-spawn git snapshot + <=40-line baton) ---- //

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
	state?: string;
	stateIsPriorFold?: boolean;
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
	source?: "memory" | "file";
	memoryId?: string;
}

const HANDOFF_MAX_LINES = 40;
const HANDOFF_ANSI_RE =
	/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const HANDOFF_BASE64_RE = /[A-Za-z0-9+/]{64,}={0,2}/g;

/** Collect workspace/git provenance in 2 git spawns (down from 5). */
export function collectRepoSnapshot(cwd: string): HandoffRepoSnapshot {
	const snap: HandoffRepoSnapshot = { cwd };
	const statusRaw = runGitSync(cwd, ["status", "--porcelain=v2", "--branch"]);
	if (!statusRaw) return snap;
	const dirty: string[] = [];
	for (const line of statusRaw.split("\n")) {
		if (line.startsWith("# branch.oid ")) {
			const oid = line.slice("# branch.oid ".length).trim();
			if (oid && oid !== "(initial)") snap.head = oid.slice(0, 7);
		} else if (line.startsWith("# branch.head ")) {
			const b = line.slice("# branch.head ".length).trim();
			if (b && b !== "(detached)") snap.branch = b;
			else if (b === "(detached)") snap.branch = "HEAD";
		} else if (line.startsWith("1 ") || line.startsWith("2 ")) {
			const parts = line.split(" ");
			const xy = (parts[1] ?? "").replace(/\./g, " ").trim() || "M";
			const pathPart = line.startsWith("2 ") ? parts.slice(9).join(" ").split("\t")[0]! : parts.slice(8).join(" ");
			if (pathPart) dirty.push(`${xy} ${pathPart}`);
		} else if (line.startsWith("u ")) {
			const pathPart = line.split(" ").slice(10).join(" ");
			if (pathPart) dirty.push(`UU ${pathPart}`);
		} else if (line.startsWith("? ")) {
			dirty.push(`?? ${line.slice(2)}`);
		}
	}
	if (!snap.head) return snap;
	snap.dirtyCount = dirty.length;
	snap.dirtyFiles = dirty.slice(0, 6);
	const logRaw = runGitSync(cwd, ["log", "-n", "4", "--oneline"]);
	if (logRaw) {
		const commits = logRaw.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 4);
		snap.recentCommits = commits;
		if (commits[0]) {
			const sp = commits[0].indexOf(" ");
			snap.headSubject = sp > 0 ? commits[0].slice(sp + 1).trim() : commits[0];
		}
	}
	return snap;
}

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

	if (input.repo?.recentCommits?.length) {
		pushSection("## Recent Commits", input.repo.recentCommits.map((c) => `- ${truncateHandoffLine(c, 140)}`), 4);
	}
	if (input.recentActivity?.length) {
		pushSection(
			"## Recent Activity (post-fold)",
			input.recentActivity.map((a) => truncateHandoffLine(a, 150)).filter(Boolean).map((a) => (a.startsWith("- ") ? a : `- ${a}`)),
			6,
		);
	}
	if (input.state) {
		const heading = input.stateIsPriorFold
			? "## Prior Fold Summary (predates post-fold activity above)"
			: "## State (VERIFIED vs OPEN + next)";
		pushSection(heading, sanitizeHandoffState(input.state, 12, 160).split("\n").filter(Boolean), 12);
	}
	if (input.deadEnds?.length) {
		pushSection(
			"## VERIFIED-CURRENT DEAD_ENDs",
			input.deadEnds.map((d) => {
				const files = d.files?.length ? ` (${d.files.join(", ")})` : "";
				return `- ${truncateHandoffLine(`${d.tried ?? ""}${files}`, 150)}`;
			}),
			6,
		);
	}

	return `${[...header, ...mustLines, ...middle, ...nextLines].slice(0, HANDOFF_MAX_LINES).join("\n")}\n`;
}

/** Parse handoff body metadata and verify derivation currency against cwd HEAD (0 git spawns). */
export function parseHandoffPacketText(text: string, ageMs?: number, cwd?: string): HandoffReadResult {
	const m = /^previous_session:\s*(.+)$/m.exec(text);
	const headMatch = /^git_head:\s*([0-9a-f]{4,40})\b/im.exec(text);
	const branchMatch = /^git_branch:\s*(.+)$/m.exec(text);
	const gitHead = headMatch ? headMatch[1]!.trim() : undefined;
	const gitBranch = branchMatch ? branchMatch[1]!.trim() : undefined;
	let repoFreshness: "CURRENT" | "MOVED" | undefined;
	let currentGitHead: string | undefined;
	if (cwd && gitHead) {
		currentGitHead = readGitHeadFast(cwd).head;
		if (currentGitHead) {
			repoFreshness = currentGitHead.startsWith(gitHead) || gitHead.startsWith(currentGitHead) ? "CURRENT" : "MOVED";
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
}

export function writeHandoffPacket(projectStorageDir: string, input: HandoffInput): string {
	const path = join(projectStorageDir, "HANDOFF.md");
	atomicWriteText(path, compileHandoffPacket(input));
	return path;
}

export function readHandoffPacket(projectStorageDir: string, cwd?: string): HandoffReadResult {
	const path = join(projectStorageDir, "HANDOFF.md");
	if (!existsSync(path)) return { found: false, text: "" };
	try {
		const text = readFileSync(path, "utf8");
		const ageMs = Date.now() - statSync(path).mtimeMs;
		return { ...parseHandoffPacketText(text, ageMs, cwd), source: "file" };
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
	transcriptEdits: number;
	fillRatio: number;
	recentCommands?: ResetCommand[];
	recentFiles?: string[];
	foldedPrefixFiles?: string[];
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
		if (!c.failed) { run = 0; lastPrefix = ""; continue; }
		const p = normalizedPrefix(c.command);
		if (p && p === lastPrefix) run++;
		else { run = 1; lastPrefix = p; }
		if (run >= 3) return true;
	}
	return false;
}

export function evaluateSessionResetSignal(input: ResetSignalInput): ResetSignalResult {
	if (input.lastSignalTurn != null && input.turn - input.lastSignalTurn < 15) return { signal: false };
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

// Split from project-ledger.ts: ledger location, types, Markdown parse/serialize (section 3.1).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type VerifyStatus as RepoVerifyStatus } from "./repo-identity.ts";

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

export function normWs(s: string): string {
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

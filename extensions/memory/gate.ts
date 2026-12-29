// ---- v6.2: GovMem 3-Way Write Gate & Staged Candidates (state/candidates.json) ---- //

import {
	createHash
} from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync
} from "node:fs";
import {
	dirname,
	join
} from "node:path";
import {
	type LedgerKind
} from "../project-ledger.ts";
import {
	normalizeRepoRelPath
} from "../repo-identity.ts";
import {
	scanForSecrets
} from "../secret-scan.ts";
import {
	type MemoryCategory,
	type MemoryEntry
} from "./codec.ts";
import {
	memoryStoreHome
} from "./env.ts";
import {
	mentionsRepoPath
} from "./paths.ts";
import {
	stripPrivateTags
} from "./privacy.ts";
import {
	sanitizeMemoryLine
} from "./provenance.ts";
import {
	normTitle
} from "./slots.ts";
import {
	saveHumanMemory
} from "./write.ts";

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


// v6.30 C1: pre-execution edit preflight. Validates each oldText against the
// live target file BEFORE the edit runs: must exist, must be unique, edits
// must not overlap. Replicates the real edit tool's matching tolerance
// (reverse-engineered by differential testing): CRLF->LF, trailing spaces/tabs
// stripped before each newline and at EOF, leading/internal whitespace and
// case preserved, overlapping occurrence count. A stale or ambiguous oldText
// is blocked with a precise reason + closest-line hint instead of failing
// mid-batch. Unreadable files pass through (real tool surfaces EACCES/ENOENT).
// Corpus: 94 direct edit failures (32 not-found, 49 ambiguous, 13 other)
// across 252 sessions; 7.7% edit error rate. Zero false positives
// differential-tested against the real edit tool.
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export interface EditPreflightResult {
	ok: boolean;
	message?: string;
	editIndex?: number;
	occurrences?: number;
	line?: number;
}

// Mirror of the real edit tool's whitespace normalization.
function normalize(s: string): string {
	return s.replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/[ \t]+$/, "");
}

function countOccurrences(content: string, needle: string): number[] {
	// Overlapping (step 1) matches the real tool's "Found N occurrences".
	const positions: number[] = [];
	if (needle.length === 0) return positions;
	let idx = content.indexOf(needle);
	while (idx !== -1) {
		positions.push(idx);
		idx = content.indexOf(needle, idx + 1);
	}
	return positions;
}

function closestLine(content: string, oldText: string): number | undefined {
	const probe = oldText.split("\n").map((l) => l.trim()).find((l) => l.length > 0);
	if (!probe) return undefined;
	const lines = content.split("\n");
	for (let i = 0; i < lines.length; i++) {
		if (lines[i]!.includes(probe)) return i + 1;
	}
	return undefined;
}

export function preflightEdit(args: unknown, cwd: string): EditPreflightResult {
	const a = args as { path?: unknown; edits?: unknown } | null;
	if (!a || typeof a.path !== "string" || !Array.isArray(a.edits) || a.edits.length === 0) return { ok: true };
	const edits = a.edits as Array<{ oldText?: unknown; newText?: unknown }>;
	for (const e of edits) {
		if (!e || typeof e.oldText !== "string" || typeof e.newText !== "string") return { ok: true };
	}
	const file = isAbsolute(a.path) ? a.path : resolve(cwd, a.path);
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return { ok: true };
	}
	const content = normalize(raw);
	const ranges: Array<{ start: number; end: number; i: number }> = [];
	for (let i = 0; i < edits.length; i++) {
		const oldRaw = edits[i]!.oldText as string;
		if (oldRaw.length === 0) {
			return { ok: false, editIndex: i, occurrences: 0, message: `edits[${i}].oldText is empty in ${a.path}` };
		}
		const old = normalize(oldRaw);
		if (old.length === 0) {
			// oldText was all-whitespace; real tool rejects empty after trim.
			return { ok: false, editIndex: i, occurrences: 0, message: `edits[${i}].oldText is whitespace-only in ${a.path}` };
		}
		const positions = countOccurrences(content, old);
		if (positions.length === 0) {
			const line = closestLine(content, old);
			return {
				ok: false,
				editIndex: i,
				occurrences: 0,
				line,
				message: `oldText not found in ${a.path}${line ? ` (closest match near line ${line})` : ""}`,
			};
		}
		if (positions.length > 1) {
			return {
				ok: false,
				editIndex: i,
				occurrences: positions.length,
				message: `Found ${positions.length} occurrences of edits[${i}] in ${a.path}; each oldText must be unique — add context`,
			};
		}
		const pos = positions[0]!;
		ranges.push({ start: pos, end: pos + old.length, i });
	}
	ranges.sort((x, y) => x.start - y.start);
	for (let k = 1; k < ranges.length; k++) {
		const cur = ranges[k]!;
		const prev = ranges[k - 1]!;
		if (cur.start < prev.end) {
			return {
				ok: false,
				editIndex: cur.i,
				message: `edits[${prev.i}] and edits[${cur.i}] overlap in ${a.path}`,
			};
		}
	}
	return { ok: true };
}

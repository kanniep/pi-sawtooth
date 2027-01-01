// v6.30 C1 / v6.32: pre-execution edit preflight (top-level + nested codemode).
// Validates each oldText against the live target file BEFORE edit runs: must
// exist, must be unique, edits must not overlap. Mirrors Pi-Bolt edit-diff.js
// character-for-character (BOM strip, CRLF/CR->LF, per-line trimEnd, Unicode
// curly quotes/dashes/ellipsis/special spaces via normalizeForFuzzyMatch, exact-
// first + fuzzy-fallback base selection, overlapping occurrence count) so valid
// fuzzy edits never false-block, while stale oldText gets a closest-line hint.
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export interface EditPreflightResult {
	ok: boolean;
	message?: string;
	editIndex?: number;
	occurrences?: number;
	line?: number;
}

function stripBom(s: string): string {
	return s.startsWith("\uFEFF") ? s.slice(1) : s;
}

function normalizeToLF(s: string): string {
	return s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** Exact mirror of @earendil-works/pi-coding-agent edit-diff.js normalizeForFuzzyMatch. */
export function normalizeForFuzzyMatch(text: string): string {
	return normalizeToLF(text)
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
		.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
		.replace(/\u2026/g, "...")
		.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}

function fuzzyFind(content: string, oldLf: string): { found: boolean; index: number; length: number; usedFuzzy: boolean } {
	const exactIdx = content.indexOf(oldLf);
	if (exactIdx !== -1) {
		return { found: true, index: exactIdx, length: oldLf.length, usedFuzzy: false };
	}
	const fuzzyContent = normalizeForFuzzyMatch(content);
	const fuzzyOld = normalizeForFuzzyMatch(oldLf);
	const fuzzyIdx = fuzzyContent.indexOf(fuzzyOld);
	if (fuzzyIdx === -1) {
		return { found: false, index: -1, length: 0, usedFuzzy: false };
	}
	return { found: true, index: fuzzyIdx, length: fuzzyOld.length, usedFuzzy: true };
}

function countFuzzyOccurrences(fuzzyContent: string, fuzzyNeedle: string): number {
	if (fuzzyNeedle.length === 0) return 0;
	let count = 0;
	let idx = fuzzyContent.indexOf(fuzzyNeedle);
	while (idx !== -1) {
		count += 1;
		idx = fuzzyContent.indexOf(fuzzyNeedle, idx + 1);
	}
	return count;
}

function closestLine(fuzzyContent: string, fuzzyOld: string): number | undefined {
	const candidates = fuzzyOld
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0)
		.sort((a, b) => b.length - a.length);
	if (candidates.length === 0) return undefined;
	const lines = fuzzyContent.split("\n");
	for (const probe of candidates) {
		for (let i = 0; i < lines.length; i++) {
			if (lines[i]!.includes(probe)) return i + 1;
		}
	}
	// Token-overlap fallback for single-line modified statements.
	const idRe = /[A-Za-z_$][\w$]{2,}/g;
	const needleIds = new Set(fuzzyOld.match(idRe) ?? []);
	if (needleIds.size < 2) return undefined;
	let bestLine: number | undefined;
	let bestScore = 0;
	for (let i = 0; i < lines.length; i++) {
		const lineIds = new Set(lines[i]!.match(idRe) ?? []);
		let shared = 0;
		for (const tok of needleIds) {
			if (lineIds.has(tok)) shared += 1;
		}
		if (shared >= 2 && shared / needleIds.size >= 0.5 && shared > bestScore) {
			bestScore = shared;
			bestLine = i + 1;
		}
	}
	return bestLine;
}

export function preflightEdit(args: unknown, cwd: string): EditPreflightResult {
	const a = args as { path?: unknown; edits?: unknown } | null;
	if (!a || typeof a.path !== "string" || !Array.isArray(a.edits) || a.edits.length === 0) return { ok: true };
	const edits = a.edits as Array<{ oldText?: unknown; newText?: unknown }>;
	for (const e of edits) {
		if (!e || typeof e.oldText !== "string" || typeof e.newText !== "string") return { ok: true };
	}
	const cleanPath = a.path.startsWith("@") ? a.path.slice(1) : a.path;
	const file = isAbsolute(cleanPath) ? cleanPath : resolve(cwd, cleanPath);
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return { ok: true };
	}
	const normalizedContent = normalizeToLF(stripBom(raw));
	const fuzzyContent = normalizeForFuzzyMatch(normalizedContent);
	const lfEdits: Array<{ oldLf: string; oldFuzzy: string }> = [];
	for (let i = 0; i < edits.length; i++) {
		const oldRaw = edits[i]!.oldText as string;
		if (oldRaw.length === 0) {
			return { ok: false, editIndex: i, occurrences: 0, message: `edits[${i}].oldText is empty in ${a.path}` };
		}
		const oldLf = normalizeToLF(oldRaw);
		const oldFuzzy = normalizeForFuzzyMatch(oldLf);
		if (oldFuzzy.length === 0) {
			return { ok: false, editIndex: i, occurrences: 0, message: `edits[${i}].oldText is whitespace-only in ${a.path}` };
		}
		lfEdits.push({ oldLf, oldFuzzy });
	}

	const initial = lfEdits.map((e) => fuzzyFind(normalizedContent, e.oldLf));
	const anyFuzzy = initial.some((m) => m.usedFuzzy);
	const baseContent = anyFuzzy ? fuzzyContent : normalizedContent;
	const ranges: Array<{ start: number; end: number; i: number }> = [];

	for (let i = 0; i < lfEdits.length; i++) {
		const { oldLf, oldFuzzy } = lfEdits[i]!;
		const m = fuzzyFind(baseContent, oldLf);
		if (!m.found) {
			const line = closestLine(fuzzyContent, oldFuzzy);
			return {
				ok: false,
				editIndex: i,
				occurrences: 0,
				line,
				message: `oldText not found in ${a.path}${line ? ` (closest match near line ${line})` : ""}`,
			};
		}
		const occurrences = countFuzzyOccurrences(fuzzyContent, oldFuzzy);
		if (occurrences > 1) {
			return {
				ok: false,
				editIndex: i,
				occurrences,
				message: `Found ${occurrences} occurrences of edits[${i}] in ${a.path}; each oldText must be unique — add context`,
			};
		}
		ranges.push({ start: m.index, end: m.index + m.length, i });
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

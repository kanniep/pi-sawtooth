// Split from v3-mechanisms.ts: deterministic Folio L2 archive manifest + standing-rule dossier.
import type { ActiveEntry } from "./transcript.ts";
import { rawEntryText } from "./v3-mechanisms-budget.ts";

const FILE_PATH_RE = /(?:^|[\s"'\(\[\{,:])((?:\.?\/)?(?:src|lib|extensions|scripts|test|tests|docs|config|packages)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})(?=[\s"'\)\]\},;:#]|$)/g;
const STANDING_RULE_LINE_RE = /(?:standing\s+(?:rule|charter|policy|requirement|invariant)|charter\s*#?\d*|compliance\s+(?:rule|charter|header|envelope)|must\s+(?:always|never)|all\s+endpoints?\s+must|do\s+not\s+(?:create|leave|modify|delete))/i;
const PLAN_ANCHOR_RE = /^\s*(?:[-*•]|\d+[.)])?\s*(?:DECISION|NEXT STEP|VERIFIED|OPEN|MUST|PLAN)\b/i;

export interface FolioL2Manifest {
	files: string[];
	commands: string[];
	dossierRules: string[];
	/** Active plan/rationale anchors (F2 architectural-plan continuity, arXiv:2611.38421). */
	planAnchors: string[];
}

/**
 * Deterministically extract Folio L2 metadata (touched file paths, key shell commands,
 * and standing-rule / charter lines) from entries being folded — zero LLM calls.
 */
export function extractFolioL2Manifest(
	entries: readonly ActiveEntry[],
	range: [number, number],
): FolioL2Manifest {
	const filesSet = new Set<string>();
	const cmdsSet = new Set<string>();
	const rulesSet = new Set<string>();
	const planSet = new Set<string>();
	const [startId, endId] = range;

	for (const e of entries) {
		if (e.id < startId || e.id > endId) continue;
		const text = rawEntryText(e);
		if (!text) continue;

		// 1. File paths
		FILE_PATH_RE.lastIndex = 0;
		let m: RegExpExecArray | null;
		while ((m = FILE_PATH_RE.exec(text)) !== null) {
			const norm = m[1]!.replace(/^\.\//, "");
			if (norm.length >= 4 && norm.length <= 96) filesSet.add(norm);
			if (filesSet.size >= 16) break;
		}

		// 2. Shell/test commands and file paths from direct tool calls & nested codemode details.calls
		if (e.message.role === "assistant" && Array.isArray(e.message.content)) {
			for (const b of e.message.content) {
				if (b && typeof b === "object" && (b as { type?: string }).type === "toolCall") {
					const tc = b as { name?: string; arguments?: Record<string, unknown> };
					if (tc.name === "bash" && typeof tc.arguments?.command === "string") {
						const cmd = tc.arguments.command.trim().split("\n")[0]!.slice(0, 72);
						if (cmd.length > 0 && cmdsSet.size < 4) cmdsSet.add(cmd);
					} else if ((tc.name === "read" || tc.name === "edit" || tc.name === "write") && typeof tc.arguments?.path === "string") {
						const p = tc.arguments.path.replace(/^\.\//, "");
						if (p.length >= 2 && p.length <= 96 && filesSet.size < 16) filesSet.add(p);
					}
				}
			}
		} else if (e.message.role === "toolResult") {
			const recAny = e.message as unknown as { details?: { calls?: Array<{ name?: string; args?: unknown; arguments?: unknown }> }; nestedCalls?: Array<{ name?: string; args?: unknown; arguments?: unknown }> };
			const nested = Array.isArray(recAny.details?.calls)
				? recAny.details!.calls!
				: Array.isArray(recAny.nestedCalls)
					? recAny.nestedCalls!
					: [];
			for (const c of nested) {
				let cArgs: Record<string, unknown> = {};
				const rawArgs = c.args ?? c.arguments;
				if (typeof rawArgs === "string") {
					try { cArgs = JSON.parse(rawArgs) as Record<string, unknown>; } catch { cArgs = {}; }
				} else if (rawArgs && typeof rawArgs === "object") {
					cArgs = rawArgs as Record<string, unknown>;
				}
				const cn = (c.name ?? "").toLowerCase();
				if ((cn === "read" || cn === "edit" || cn === "write") && typeof (cArgs.path ?? cArgs.file_path) === "string") {
					const p = String(cArgs.path ?? cArgs.file_path).replace(/^\.\//, "");
					if (p.length >= 2 && p.length <= 96 && filesSet.size < 16) filesSet.add(p);
				} else if (cn === "bash" && typeof cArgs.command === "string") {
					const cmd = cArgs.command.trim().split("\n")[0]!.slice(0, 72);
					if (cmd.length > 0 && cmdsSet.size < 4) cmdsSet.add(cmd);
				}
			}
		}

		// 3. Standing rules / ConPACT charters from user messages or prior [Dossier] blocks
		if (e.message.role === "user") {
			for (const rawLine of text.split("\n")) {
				const line = rawLine.trim();
				if (line.length < 16 || line.length > 260) continue;
				if (line.startsWith("[Dossier]")) {
					const body = line.replace(/^\[Dossier\]\s*/, "").trim();
					if (body) rulesSet.add(body);
					continue;
				}
				if (STANDING_RULE_LINE_RE.test(line) && !line.startsWith("[m]") && !line.startsWith("[raw #")) {
					rulesSet.add(line.replace(/^[-*]\s*/, "").slice(0, 180));
					if (rulesSet.size >= 6) break;
				}
			}
		}
	}

	// 4. Active plan / rationale anchors (mechanical F2 continuity preservation).
	for (const e of entries) {
		if (e.id < startId || e.id > endId) continue;
		for (const rawLine of rawEntryText(e).split("\n")) {
			const line = rawLine.trim();
			if (line.length < 16 || line.length > 260) continue;
			if (line.startsWith("[m]") || line.startsWith("[raw #")) continue;
			if (PLAN_ANCHOR_RE.test(line)) {
				planSet.add(line.replace(/^[-*•]\s*/, "").slice(0, 180));
				if (planSet.size >= 4) break;
			}
		}
		if (planSet.size >= 4) break;
	}

	return {
		files: [...filesSet].slice(0, 10),
		commands: [...cmdsSet].slice(0, 3),
		dossierRules: [...rulesSet].slice(0, 4),
		planAnchors: [...planSet].slice(0, 4),
	};
}

/**
 * Enrich a model-authored fold summary with any missing Folio L2 manifest anchors
 * (touched files + persistent [Dossier] standing rules). Tightly bounded so summaries stay compact.
 */
export function enrichSummaryWithFolioL2(
	summary: string | undefined,
	entries: readonly ActiveEntry[],
	range: [number, number],
): string | undefined {
	if (!summary || !summary.trim()) return summary;
	// Only enrich multi-entry folds (skip single-entry [id,id] trims)
	if (range[1] <= range[0]) return summary;
	const manifest = extractFolioL2Manifest(entries, range);
	const lower = summary.toLowerCase();
	const additions: string[] = [];

	const missingFiles = manifest.files.filter((f) => !lower.includes(f.toLowerCase()));
	if (missingFiles.length > 0) {
		additions.push("[L2 files] " + missingFiles.slice(0, 8).join(", "));
	}

	const missingRules = manifest.dossierRules.filter((r) => {
		const probe = r.slice(0, 36).toLowerCase();
		return !lower.includes(probe);
	});
	if (missingRules.length > 0) {
		for (const r of missingRules.slice(0, 3)) {
			additions.push("[Dossier] " + r);
		}
	}

	const missingPlan = manifest.planAnchors.filter((p) => !lower.includes(p.slice(0, 36).toLowerCase()));
	for (const p of missingPlan.slice(0, 3)) {
		additions.push("[L2 plan] " + p);
	}

	if (additions.length === 0) return summary;
	return summary.trimEnd() + "\n" + additions.join("\n");
}

/**
 * Deterministic fold-time hallucinated-path guard (Sokolov arXiv:2612.22551):
 * returns repo-like file paths mentioned in a model-authored summary that do not appear
 * anywhere in the archived #start..#end raw entries (including nested codemode details.calls).
 */
export function findUnverifiedSummaryPaths(
	summary: string | undefined,
	entries: readonly ActiveEntry[],
	range: [number, number],
): string[] {
	if (!summary || !summary.trim() || range[1] <= range[0]) return [];
	const sourceLower = collectRangeSourceLower(entries, range);
	if (!sourceLower) return [];
	const unverified: string[] = [];
	const seen = new Set<string>();
	FILE_PATH_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = FILE_PATH_RE.exec(summary)) !== null) {
		const norm = m[1]!.replace(/^\.\//, "");
		const lower = norm.toLowerCase();
		if (seen.has(lower)) continue;
		seen.add(lower);
		if (!sourceLower.includes(lower)) {
			unverified.push(norm);
			if (unverified.length >= 5) break;
		}
	}
	return unverified;
}

function collectRangeSourceLower(entries: readonly ActiveEntry[], range: [number, number]): string {
	const [startId, endId] = range;
	const sourceChunks: string[] = [];
	for (const e of entries) {
		if (e.id < startId || e.id > endId) continue;
		sourceChunks.push(rawEntryText(e));
		if (e.message.role === "toolResult") {
			const recAny = e.message as unknown as { details?: { calls?: unknown }; nestedCalls?: unknown };
			if (recAny.details?.calls) sourceChunks.push(JSON.stringify(recAny.details.calls));
			if (recAny.nestedCalls) sourceChunks.push(JSON.stringify(recAny.nestedCalls));
		}
	}
	return sourceChunks.join("\n").toLowerCase();
}

const SYMBOL_STOPWORDS = new Set([
	"true", "false", "null", "undefined", "string", "number", "boolean", "object", "any", "unknown",
	"void", "never", "promise", "array", "record", "partial", "readonly", "keyof", "typeof",
	"return", "import", "export", "const", "function", "class", "interface", "type", "async", "await",
]);

/**
 * Deterministic fold-time hallucinated-symbol guard (Sokolov arXiv:2612.22551, F2):
 * returns backtick-quoted identifiers mentioned in a model-authored summary that do not
 * appear anywhere in the archived #start..#end raw entries (including nested codemode calls).
 */
export function findUnverifiedSummarySymbols(
	summary: string | undefined,
	entries: readonly ActiveEntry[],
	range: [number, number],
): string[] {
	if (!summary || !summary.trim() || range[1] <= range[0]) return [];
	const sourceLower = collectRangeSourceLower(entries, range);
	if (!sourceLower) return [];
	const unverified: string[] = [];
	const seen = new Set<string>();
	for (const m of summary.matchAll(/`([A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*)`/g)) {
		const sym = m[1]!;
		const lower = sym.toLowerCase();
		if (seen.has(lower)) continue;
		seen.add(lower);
		if (sym.length < 4 || SYMBOL_STOPWORDS.has(lower)) continue;
		if (!/[A-Z_]/.test(sym) && sym.length < 6) continue;
		if (!sourceLower.includes(lower)) {
			unverified.push(sym);
			if (unverified.length >= 5) break;
		}
	}
	return unverified;
}

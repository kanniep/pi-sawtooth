// Split from planner.ts: curation types, condensed-summary detection, frame-fold decisions, auto-frame plan.
import { estimateTokensMinOne as estimateTokensFromChars } from "./lib.ts";
import { type ActiveEntry } from "./transcript.ts";
import { computeBreakEvenTurns } from "./economics.ts";
import { MAX_TAIL_SURGICAL_BREAKEVEN_TURNS, computeSafeCutoffIndex, entryTextPreview } from "./planner-core.ts";

export interface SurgicalSubtaskCandidate {
	startId: number;
	endId: number;
	startIdx: number;
	endIdx: number;
	entryCount: number;
	estTokens: number;
	label: string;
}

export interface SurgicalOutputCandidate {
	id: number;
	idx: number;
	estTokens: number;
	superseded?: boolean;
}

export type CurationRegime = "tail-surgical" | "sawtooth-fold";

export interface SurgicalCurationPlan {
	regime: CurationRegime;
	estBreakEvenTurns: number | null;
	outputs: SurgicalOutputCandidate[];
	subtasks: SurgicalSubtaskCandidate[];
	protectedFromId: number | null;
	landmarks: string;
	/** Cache-optimal ready-to-paste argument literal for compact_context(...). */
	suggestedCallArg: string;
}

export function isCondensedSummaryEntry(entry: ActiveEntry): boolean {
	// Native Pi folds can overwrite a leading pi-sawtooth:meter custom_message (role === "custom")
	// in place with the summary text; recognize both user and custom summary entries, while
	// never matching standalone "[m] ..." meter lines (which lack summary markers).
	if (entry.record.role !== "user" && entry.record.role !== "custom") return false;
	const { text, chars } = entryTextPreview(entry);
	const trimmed = text.trimStart();
	if (
		chars < 28_000 &&
		(trimmed.startsWith("[Condensed") ||
			trimmed.startsWith("[Compacted") ||
			trimmed.startsWith("[Auto-frame]") ||
			trimmed.startsWith("(Session") ||
			trimmed.startsWith("## Session") ||
			trimmed.includes("recall via compact_context"))
	) {
		return true;
	}
	return false;
}

export function isAlreadyCondensedSingleSummary(chunk: ActiveEntry[]): boolean {
	return chunk.length === 1 && isCondensedSummaryEntry(chunk[0]!);
}


/**
 * Cache-optimal two-regime curation planner:
 *
 * 1. Regime 1 ("tail-surgical", FreeHand Fig. 7a/b + Yang et al. Eq. 2 + CADOC Eq. 14):
 *    When bulky stale toolResults or a recent completed subtask sit near the tail
 *    such that suffix rebuild S_after <= 38k tokens and break-even R* <= 15 turns,
 *    prune from that tail point (sweeping any later bulky toolResults into the same
 *    batch at zero extra cache break), keeping the entire earlier prefix 100% cached.
 *
 * 2. Regime 2 ("sawtooth-fold", FreeHand Fig. 6b + CADOC Eq. 14 + CLM + AgentFold):
 *    When bloat is distributed across the prefix so reaching back would invalidate
 *    >38k of suffix anyway (making an early-head single-subtask nibble a cache-bust
 *    trap!), fold the entire uncompacted prefix [foldStart..hotTailCutoff] in one
 *    sawtooth batch (R* ~ 1.5-2.5 turns), keeping leading summaries (<18k tok) cached
 *    and keeping the ~24k Hot Tail verbatim. If stacked leading summaries exceed 18k
 *    tokens across many cycles, roll them into the sawtooth fold (AgentFold).
 */
/**
 * Cache-safe scoped-frame fold decision (Spine arXiv:2610.37224 / context-call-return):
 * a completed exploration frame may fold immediately only when its whole span sits inside
 * the curatable prefix (hot tail protected); otherwise it queues for the next batch boundary.
 */
export function decideFrameFold(entries: ActiveEntry[], start: number, end: number): boolean {
	if (end < start) return false;
	const cutoffIdx = computeSafeCutoffIndex(entries);
	const cutoffId = cutoffIdx >= 0 ? entries[cutoffIdx]!.id : -1;
	return end <= cutoffId;
}

/** Options gating the conservative automatic exploration-frame fold (v5.3 headless automation). */
export interface AutoFrameOptions {
	resetAdvised: boolean;
	stagedThisTurn: boolean;
	turn: number;
	lastAutoFrameTurn?: number;
	cooldownTurns?: number;
	/** Cache-miss penalty factor (1-c)/c; when provided, enforces explicit break-even gating. */
	penaltyFactor?: number;
	/** True on head-snapshot cache providers (e.g. Gemini) where any fold rebuilds full retained prompt. */
	headSnapshotCache?: boolean;
	/** Active soft budget in tokens; prevents premature auto-frame busts at low context fill. */
	softBudgetTokens?: number;
	/** Maximum allowable break-even turns for an automatic topic-shift fold (default 15). */
	maxBreakEvenTurns?: number;
}

/**
 * Decide a conservative auto-frame fold: only a COLD exploration span (since the last condensed
 * summary) that ends at/before the safe hot-tail cutoff, exceeds 2x the adaptive min-batch floor,
 * and respects a cooldown. Returns null unless every guard passes — never folds hot working set,
 * never breaks prefix-cache monotonicity. Pure; the caller stages via stageCompactionPatches.
 */
export function planAutoFrameFold(
	entries: ActiveEntry[],
	minBatchTokens: number,
	opts: AutoFrameOptions,
): { start: number; end: number } | null {
	if (!opts.resetAdvised || opts.stagedThisTurn) return null;
	const cooldown = opts.cooldownTurns ?? 8;
	if (opts.lastAutoFrameTurn != null && opts.turn - opts.lastAutoFrameTurn < cooldown) return null;
	if (entries.length <= 3) return null;
	let startId = 0;
	if (!opts.headSnapshotCache) {
		for (let i = entries.length - 1; i >= 0; i--) {
			if (isCondensedSummaryEntry(entries[i]!)) { startId = entries[i]!.id + 1; break; }
		}
	}
	const cutoffIdx = computeSafeCutoffIndex(entries);
	if (cutoffIdx < 0) return null;
	const endId = entries[cutoffIdx]!.id;
	if (endId < startId) return null;
	if (!decideFrameFold(entries, startId, endId)) return null;
	let spanTok = 0;
	let totalTok = 0;
	let suffixTok = 0;
	for (const e of entries) {
		const tok = estimateTokensFromChars(entryTextPreview(e).chars);
		totalTok += tok;
		if (e.id >= startId && e.id <= endId) spanTok += tok;
		else if (e.id > endId) suffixTok += tok;
	}
	if (spanTok < 2 * minBatchTokens) return null;
	if (opts.softBudgetTokens != null && opts.softBudgetTokens > 0 && totalTok < Math.round(opts.softBudgetTokens * 0.55)) {
		return null;
	}
	if (opts.penaltyFactor != null && Number.isFinite(opts.penaltyFactor) && opts.penaltyFactor > 0) {
		const retainedAfter = opts.headSnapshotCache ? Math.max(0, totalTok - spanTok) : suffixTok;
		const breakEven = computeBreakEvenTurns(spanTok, retainedAfter, opts.penaltyFactor);
		const maxBe = opts.maxBreakEvenTurns ?? MAX_TAIL_SURGICAL_BREAKEVEN_TURNS;
		if (breakEven > maxBe) return null;
	}
	return { start: startId, end: endId };
}

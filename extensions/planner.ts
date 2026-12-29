import { estimateTokensMinOne as estimateTokensFromChars } from "./lib.ts";
/**
 * Two-regime cache-aware curation planner for pi-sawtooth (pure functions; no Pi lifecycle deps).
 * Extracted from index.ts (v5.2 Phase C): tail-surgical vs sawtooth-fold, hot-tail cutoff,
 * break-even advisories, and scoped-frame fold decisions.
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import { formatCompactTokens } from "./meter.ts";
import { STRUCTURAL_OUTLIER_CHARS, STRUCTURAL_STUB_MIN_CHARS } from "./structural-stub.ts";
import { IMAGE_TOKENS_EST, type ActiveEntry } from "./transcript.ts";
import {
	CACHE_DISCOUNT_RATIO,
	DEFAULT_CACHE_PENALTY_FACTOR,
	SOFT_PCT_LABEL,
	computeBreakEvenTurns,
} from "./economics.ts";

const PROTECTED_TAIL_CHARS = 32_000; // ~8k tokens Hot Tail — lowers post-fold landing floor P (~40k -> ~22-26k)
const MIN_PROTECTED_TAIL_ENTRIES = 6;
const MAX_PRESERVED_SUMMARY_TOKENS = 10_000; // AgentFold multi-scale rollup cap for stacked summaries
const MAX_PRESERVED_SUMMARY_COUNT = 3; // Coalesce when >3 leading summaries stack up
const MAX_TAIL_SURGICAL_BREAKEVEN_TURNS = 15; // Yang et al. Eq. 2: R* <= 15 turns
const MAX_TAIL_SURGICAL_REBUILD_TOKENS = 38_000; // Max S_after for tail-surgical before sawtooth fold dominates

export function entryTextPreview(entry: ActiveEntry): { text: string; chars: number } {
	const raw = entry.record.content;
	if (typeof raw === "string") return { text: raw, chars: raw.length };
	if (Array.isArray(raw)) {
		const parts: string[] = [];
		let chars = 0;
		for (const b of raw) {
			if (typeof b === "string") {
				parts.push(b);
				chars += b.length;
			} else if (b && typeof b === "object") {
				const obj = b as Record<string, unknown>;
				if (obj.type === "image") {
					// Match transcript.ts IMAGE_TOKENS_EST (1,500 tok ≈ 6,000 chars); never count raw base64 bytes.
					chars += IMAGE_TOKENS_EST * 4;
				} else if (typeof obj.text === "string") {
					parts.push(obj.text);
					chars += obj.text.length;
				} else {
					chars += JSON.stringify(obj).length;
				}
			}
		}
		return { text: parts.join(" "), chars };
	}
	const s = raw == null ? "" : JSON.stringify(raw);
	return { text: s, chars: s.length };
}

export { estimateTokensFromChars };

function snapCutoffBackward(entries: ActiveEntry[], idx: number): number {
	let cutIdx = idx;
	while (cutIdx > 0 && entries[cutIdx]!.message.role === "toolResult") {
		cutIdx -= 1;
	}
	if (cutIdx > 0 && entries[cutIdx]!.message.role === "assistant") {
		const hasCall = (entries[cutIdx]!.message as AssistantMessage).content.some((b) => b.type === "toolCall");
		if (hasCall) cutIdx -= 1;
	}
	return cutIdx;
}

/**
 * Compute the highest index in entries eligible for curation, protecting
 * both >=MIN_PROTECTED_TAIL_ENTRIES recent entries and ~24k tokens of active
 * Hot Tail (capped at 45% of total chars so smaller contexts still expose a prefix).
 */
export function computeSafeCutoffIndex(entries: ActiveEntry[]): number {
	if (entries.length <= 3) return -1;
	const entryChars = entries.map((e) => entryTextPreview(e).chars);
	const totalChars = entryChars.reduce((a, b) => a + b, 0);
	const targetTailChars = Math.min(PROTECTED_TAIL_CHARS, Math.floor(totalChars * 0.45));

	const maxCutIdx = entries.length > 8 ? entries.length - (MIN_PROTECTED_TAIL_ENTRIES + 1) : entries.length - 3;
	let tailChars = 0;
	for (let i = entries.length - 1; i > maxCutIdx; i--) {
		tailChars += entryChars[i]!;
	}
	let cutIdx = maxCutIdx;
	while (cutIdx > 1 && tailChars < targetTailChars) {
		tailChars += entryChars[cutIdx]!;
		cutIdx -= 1;
	}
	return snapCutoffBackward(entries, cutIdx);
}

export function computeSafeCutoffId(entries: ActiveEntry[]): number | null {
	const idx = computeSafeCutoffIndex(entries);
	return idx >= 0 ? entries[idx]!.id : null;
}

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

function isAlreadyCondensedSingleSummary(chunk: ActiveEntry[]): boolean {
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


export function planSurgicalCuration(
	entries: ActiveEntry[],
	excessTokens = 25_000,
	opts?: { penaltyFactor?: number; headSnapshotCache?: boolean; supersededToolCallIds?: ReadonlySet<string> },
): SurgicalCurationPlan {
	const penaltyFactor = opts?.penaltyFactor ?? DEFAULT_CACHE_PENALTY_FACTOR;
	const headSnapshotCache = Boolean(opts?.headSnapshotCache);
	const supersededToolCallIds = opts?.supersededToolCallIds;
	if (entries.length === 0) {
		return {
			regime: "sawtooth-fold",
			estBreakEvenTurns: null,
			outputs: [],
			subtasks: [],
			protectedFromId: null,
			landmarks: "",
			suggestedCallArg: '{replaces:[start, end], summary:"..."}',
		};
	}

	const entryToks = entries.map((e) => estimateTokensFromChars(entryTextPreview(e).chars));
	const totalToks = entryToks.reduce((a, b) => a + b, 0);
	const suffixToksFrom = (startIdx: number): number => {
		let sum = 0;
		for (let i = Math.max(0, startIdx); i < entryToks.length; i++) sum += entryToks[i]!;
		return sum;
	};

	const cutIdx = computeSafeCutoffIndex(entries);
	const curatable = cutIdx >= 0 ? entries.slice(0, cutIdx + 1) : [];
	const protectedFromId = cutIdx >= 0 && cutIdx + 1 < entries.length ? entries[cutIdx + 1]!.id : null;

	// Determine how many leading condensed summaries to preserve vs consolidate (AgentFold cap).
	let preservedPrefixIdx = 0;
	let preservedSummaryToks = 0;
	while (preservedPrefixIdx < curatable.length && isCondensedSummaryEntry(curatable[preservedPrefixIdx]!)) {
		preservedSummaryToks += entryToks[preservedPrefixIdx]!;
		preservedPrefixIdx += 1;
	}
	const foldStartIdx =
		headSnapshotCache ||
		preservedSummaryToks > MAX_PRESERVED_SUMMARY_TOKENS ||
		preservedPrefixIdx > MAX_PRESERVED_SUMMARY_COUNT
			? 0
			: Math.min(preservedPrefixIdx, Math.max(0, curatable.length - 1));

	// 1. Bulky outlier toolResults (>=3k tokens / 12k chars) from foldStartIdx up to entries.length - 4
	// (protects the latest 2 tool turns raw while allowing in-place [id,id] Tier 0 stubs near the tail
	// before 24k tokens pile on top of them and blow past R* <= 15t on 19x-24x cache-discount models!).
	const outlierScanLimit = Math.max(curatable.length, entries.length - 4);
	const allBulkyOutputs: SurgicalOutputCandidate[] = [];
	for (let i = foldStartIdx; i < outlierScanLimit; i++) {
		const e = entries[i]!;
		if (e.record.role !== "toolResult") continue;
		const chars = entryTextPreview(e).chars;
		const recTcId = typeof e.record.toolCallId === "string" ? e.record.toolCallId : undefined;
		const msgTcId =
			typeof (e.message as { toolCallId?: unknown } | undefined)?.toolCallId === "string"
				? ((e.message as { toolCallId?: string }).toolCallId as string)
				: undefined;
		const tcId = recTcId ?? msgTcId;
		const superseded = Boolean(tcId && supersededToolCallIds?.has(tcId));
		if (chars >= 12_000 || (superseded && chars >= 4_000)) {
			allBulkyOutputs.push({ id: e.id, idx: i, estTokens: estimateTokensFromChars(chars), superseded });
		}
	}
	const outputs = [...allBulkyOutputs]
		.sort((a, b) => Number(Boolean(b.superseded)) - Number(Boolean(a.superseded)) || b.estTokens - a.estTokens)
		.slice(0, 3);

	// 2. Partition curatable region from foldStartIdx into discrete user-turn / subtask chunks
	const rawChunks: Array<{ entries: ActiveEntry[]; startIdx: number; endIdx: number }> = [];
	let curEntries: ActiveEntry[] = [];
	let curStart = foldStartIdx;
	for (let i = foldStartIdx; i < curatable.length; i++) {
		const e = curatable[i]!;
		const preview = entryTextPreview(e);
		const isRealUserTurn = e.record.role === "user" && !preview.text.trimStart().startsWith("[m] ");
		if (isRealUserTurn && curEntries.length > 0) {
			rawChunks.push({ entries: curEntries, startIdx: curStart, endIdx: i - 1 });
			curEntries = [e];
			curStart = i;
		} else {
			if (curEntries.length === 0) curStart = i;
			curEntries.push(e);
		}
	}
	if (curEntries.length > 0) {
		rawChunks.push({ entries: curEntries, startIdx: curStart, endIdx: curatable.length - 1 });
	}

	const mergedChunks: Array<{ entries: ActiveEntry[]; startIdx: number; endIdx: number }> = [];
	const TARGET_SUBTASK_CHARS = 140_000;
	for (const ch of rawChunks) {
		if (isAlreadyCondensedSingleSummary(ch.entries)) {
			mergedChunks.push(ch);
			continue;
		}
		const chChars = ch.entries.reduce((s, e) => s + entryTextPreview(e).chars, 0);
		const prev = mergedChunks[mergedChunks.length - 1];
		if (prev && !isAlreadyCondensedSingleSummary(prev.entries)) {
			const prevChars = prev.entries.reduce((s, e) => s + entryTextPreview(e).chars, 0);
			if (prevChars < 24_000 && prevChars + chChars <= TARGET_SUBTASK_CHARS) {
				prev.entries.push(...ch.entries);
				prev.endIdx = ch.endIdx;
				continue;
			}
		}
		mergedChunks.push({ entries: [...ch.entries], startIdx: ch.startIdx, endIdx: ch.endIdx });
	}

	const subtasks: SurgicalSubtaskCandidate[] = [];
	for (const ch of mergedChunks) {
		if (isAlreadyCondensedSingleSummary(ch.entries)) continue;
		const endSnapOffset = snapCutoffBackward(ch.entries, ch.entries.length - 1);
		if (endSnapOffset < 0) continue;
		const validSlice = ch.entries.slice(0, endSnapOffset + 1);
		const chars = validSlice.reduce((s, e) => s + entryTextPreview(e).chars, 0);
		if (validSlice.length < 2 && chars < 2_400) continue;
		const firstUser = validSlice.find((e) => e.record.role === "user") ?? validSlice[0]!;
		const label = entryTextPreview(firstUser).text.replace(/\s+/g, " ").trim().slice(0, 22);
		subtasks.push({
			startId: validSlice[0]!.id,
			endId: validSlice[validSlice.length - 1]!.id,
			startIdx: ch.startIdx,
			endIdx: ch.startIdx + endSnapOffset,
			entryCount: validSlice.length,
			estTokens: estimateTokensFromChars(chars),
			label,
		});
	}

	// 3. Evaluate Regime 1 (Tail-Surgical) vs Regime 2 (Sawtooth Batch Fold up to Hot Tail)
	// Note: when stacked leading summaries exceed 18k tokens (AgentFold cap), skip Regime 1 so
	// Regime 2 consolidates the stacked summaries + completed prefix in one multi-scale rollup.
	const needsSummaryRollup =
		preservedSummaryToks > MAX_PRESERVED_SUMMARY_TOKENS ||
		preservedPrefixIdx > MAX_PRESERVED_SUMMARY_COUNT;
	// Tail-surgical must clear >=80% of excessTokens in <=3 outlier outputs (or 1 tail subtask) while
	// keeping >=55% of context cached; otherwise a single Regime 2 sawtooth fold strictly dominates.
	const minSurgicalSave = Math.max(4_800, Math.round(excessTokens * 0.80));
	const minPreservedPrefixRatio = 0.55;

	interface CandidateBatch {
		callArg: string;
		netSaved: number;
		rebuildSuffix: number;
		breakEvenTurns: number;
		preservedPrefix: number;
		supersededCount: number;
	}

	const tailCandidates: CandidateBatch[] = [];

	if (!needsSummaryRollup && !headSnapshotCache) {
		// 3a. Tail-anchored outlier output batches (1-3 bulky dumps): keep >=55% of context cached
		for (const anchor of allBulkyOutputs) {
			const preservedPrefix = totalToks - suffixToksFrom(anchor.idx);
			if (preservedPrefix < totalToks * minPreservedPrefixRatio) continue;
			const swept = allBulkyOutputs
				.filter((o) => o.idx >= anchor.idx)
				.sort((a, b) => a.idx - b.idx)
				.slice(0, 3);
			const grossRemoved = swept.reduce((s, o) => s + o.estTokens, 0);
			const estSummary = swept.length * 120;
			const netSaved = Math.max(0, grossRemoved - estSummary);
			const rebuildSuffix = Math.max(0, suffixToksFrom(anchor.idx) - netSaved);
			const rStar = computeBreakEvenTurns(netSaved, rebuildSuffix, penaltyFactor);
			if (
				netSaved >= minSurgicalSave &&
				rebuildSuffix <= MAX_TAIL_SURGICAL_REBUILD_TOKENS &&
				rStar <= MAX_TAIL_SURGICAL_BREAKEVEN_TURNS
			) {
				const fmtOutlier = (o: SurgicalOutputCandidate): string =>
					o.estTokens * 4 >= STRUCTURAL_OUTLIER_CHARS
						? `{replaces:[${o.id}, ${o.id}]}`
						: `{replaces:[${o.id}, ${o.id}], summary:"..."}`;
				const callArg =
					swept.length === 1
						? fmtOutlier(swept[0]!)
						: `{edits:[${swept.map(fmtOutlier).join(", ")}]}`;
				tailCandidates.push({
					callArg,
					netSaved,
					rebuildSuffix,
					breakEvenTurns: rStar,
					preservedPrefix,
					supersededCount: swept.filter((o) => o.superseded).length,
				});
			}
		}

		// 3b. Tail-most single exploratory subtask fold: when the latest completed subtask alone covers
		// >=75% of excessTokens while keeping >=55% of total context cached before it.
		// (If folding would reach back across multiple older subtasks, Regime 2 sawtooth-fold dominates
		// because moving startId earlier adds 0 uncached suffix tokens while freeing all older bloat.)
		const tailSub = subtasks.length >= 2 ? subtasks[subtasks.length - 1] : undefined;
		if (tailSub) {
			const preservedPrefix = totalToks - suffixToksFrom(tailSub.startIdx);
			const endEntry = curatable[curatable.length - 1]!;
			const grossRemoved = suffixToksFrom(tailSub.startIdx) - suffixToksFrom(cutIdx + 1);
			const estSummary = Math.min(1_800, Math.max(300, Math.round(grossRemoved * 0.08)));
			const netSaved = Math.max(0, grossRemoved - estSummary);
			const rebuildSuffix = Math.max(0, suffixToksFrom(cutIdx + 1) + estSummary);
			const rStar = computeBreakEvenTurns(netSaved, rebuildSuffix, penaltyFactor);
			if (
				preservedPrefix >= totalToks * minPreservedPrefixRatio &&
				netSaved >= minSurgicalSave &&
				rebuildSuffix <= MAX_TAIL_SURGICAL_REBUILD_TOKENS &&
				rStar <= MAX_TAIL_SURGICAL_BREAKEVEN_TURNS
			) {
				tailCandidates.push({
					callArg: `{replaces:[${tailSub.startId}, ${endEntry.id}], summary:"..."}`,
					netSaved,
					rebuildSuffix,
					breakEvenTurns: rStar,
					preservedPrefix,
					supersededCount: 0,
				});
			}
		}
	}

	tailCandidates.sort(
		(a, b) =>
			(Math.abs(a.breakEvenTurns - b.breakEvenTurns) <= 1 ? b.supersededCount - a.supersededCount : 0) ||
			a.breakEvenTurns - b.breakEvenTurns ||
			b.netSaved - a.netSaved,
	);
	const bestTail = tailCandidates[0];

	let regime: CurationRegime = "sawtooth-fold";
	let suggestedCallArg: string;
	let estBreakEvenTurns: number | null = null;

	if (bestTail) {
		regime = "tail-surgical";
		suggestedCallArg = bestTail.callArg;
		estBreakEvenTurns = bestTail.breakEvenTurns;
	} else if (curatable.length > foldStartIdx) {
		// Regime 2: Sawtooth fold [foldStart..cutIdx] keeping Hot Tail intact (never early-head nibble!)
		const startEntry = curatable[foldStartIdx]!;
		const endEntry = curatable[curatable.length - 1]!;
		const grossRemoved = suffixToksFrom(foldStartIdx) - suffixToksFrom(cutIdx + 1);
		const estSummary = Math.min(2_200, Math.max(400, Math.round(grossRemoved * 0.06)));
		const netSaved = Math.max(1, grossRemoved - estSummary);
		const rebuildSuffix = headSnapshotCache
			? Math.max(0, totalToks - netSaved)
			: suffixToksFrom(cutIdx + 1) + estSummary;
		estBreakEvenTurns = computeBreakEvenTurns(netSaved, rebuildSuffix, penaltyFactor);
		suggestedCallArg = `{replaces:[${startEntry.id}, ${endEntry.id}], summary:"..."}`;
	} else if (outputs.length > 0 && !headSnapshotCache) {
		regime = "tail-surgical";
		suggestedCallArg = `{replaces:[${outputs[0]!.id}, ${outputs[0]!.id}], summary:"..."}`;
	} else {
		suggestedCallArg = '{replaces:[start, end], summary:"..."}';
	}

	const parts: string[] = [`mode: ${regime}${estBreakEvenTurns !== null ? ` (break-even ~${estBreakEvenTurns}t)` : ""}`];
	if (outputs.length > 0) {
		parts.push(
			`outputs: ${outputs.map((o) => `#${o.id}(~${formatCompactTokens(o.estTokens)}${o.superseded ? ",superseded" : ""})`).join(", ")}`,
		);
	}
	if (subtasks.length > 0) {
		parts.push(
			`subtasks: ${subtasks
				.slice(0, 3)
				.map((s) => `[#${s.startId}..#${s.endId} ~${formatCompactTokens(s.estTokens)} "${s.label}"]`)
				.join(", ")}`,
		);
	}
	if (protectedFromId !== null) {
		parts.push(`hot tail >=#${protectedFromId}`);
	}

	return {
		regime,
		estBreakEvenTurns,
		outputs,
		subtasks,
		protectedFromId,
		landmarks: parts.join(" | "),
		suggestedCallArg,
	};
}

export function buildCompactionLandmarks(entries: ActiveEntry[], excessTokens?: number): string {
	return planSurgicalCuration(entries, excessTokens).landmarks;
}

export interface StagedFoldFacts {
	earliestId: number;
	netSavedTokens: number;
	suffixRebuildTokens: number;
	breakEvenTurns: number;
}

/**
 * Break-even facts (Yang et al. Eq. 2) for a staged fold batch against the active entries:
 * the cache-bust cost is the suffix from the earliest edited entry onward, minus what the fold frees.
 */
export function computeStagedFoldFacts(
	entries: ActiveEntry[],
	earliestId: number,
	netSavedTokens: number,
	penaltyFactor = DEFAULT_CACHE_PENALTY_FACTOR,
	opts?: { headSnapshotCache?: boolean },
): StagedFoldFacts {
	const relevantTokens = (opts?.headSnapshotCache ? entries : entries.filter((e) => e.id >= earliestId))
		.reduce((s, e) => s + estimateTokensFromChars(entryTextPreview(e).chars), 0);
	const rebuild = Math.max(0, relevantTokens - netSavedTokens);
	return {
		earliestId,
		netSavedTokens,
		suffixRebuildTokens: rebuild,
		breakEvenTurns: computeBreakEvenTurns(netSavedTokens, rebuild, penaltyFactor),
	};
}

/**
 * Advisory for a below-gate staged fold that fails the tail-surgical break-even law
 * (R* > 15 turns): the fold is accepted, but the model is told a sawtooth fold to the
 * hot tail frees more at the same cache-bust cost. Never fires when the gate is active
 * (over 15%, any shave is acceptable) or when the fold already passes break-even.
 */
export function buildBreakEvenAdvisory(
	facts: StagedFoldFacts,
	alternative: SurgicalCurationPlan | null,
): string | null {
	if (!Number.isFinite(facts.breakEvenTurns)) return null;
	if (facts.breakEvenTurns <= MAX_TAIL_SURGICAL_BREAKEVEN_TURNS) return null;
	const alt =
		alternative && !alternative.suggestedCallArg.includes("start, end")
			? " A single sawtooth fold to the hot tail frees more at the same cache cost: compact_context(" +
				alternative.suggestedCallArg +
				")"
			: "";
	return (
		"[m] advisory: this fold frees ~" + formatCompactTokens(facts.netSavedTokens) +
		" but rebuilds ~" + formatCompactTokens(facts.suffixRebuildTokens) +
		" of cached suffix (break-even ~" + String(facts.breakEvenTurns) +
		"t > " + String(MAX_TAIL_SURGICAL_BREAKEVEN_TURNS) + "t)." + alt
	);
}

/**
 * Escalation when a gate recovery barely shaved and re-crossed the budget quickly:
 * minimal shaves re-cross within a few turns and each re-crossing fold busts suffix
 * cache — one sawtooth fold (the full suggested span) reaches ~11% and stays there.
 */
export function buildGateEscalationNote(
	lastRecovery: { turn: number; ratioAfter: number } | null,
	currentTurn: number,
): string | null {
	if (!lastRecovery) return null;
	const turnsSince = currentTurn - lastRecovery.turn;
	if (turnsSince < 0 || turnsSince > 6) return null;
	if (lastRecovery.ratioAfter < 0.12) return null;
	return (
		"[m] escalation: the last shave left context at " + Math.round(lastRecovery.ratioAfter * 100) +
		"% and re-crossed within " + String(turnsSince) + "t; each re-crossing fold busts suffix cache. " +
		"One sawtooth fold (the full suggested span) reaches ~11% and breaks even immediately."
	);
}

/**
 * Below-gate opportunistic nudge: folding bulky outputs is cheap even under budget
 * (cached tokens still cost 0.1x each), so offer the planner's tail-surgical batch.
 */
export interface OpportunisticNoteOptions {
	/** True when prefix cache just re-primed (<50% hit) or model switched (w_bust is sunk -> free fold). */
	coldCache?: boolean;
	/** Effective c = w_read / w_bust for human-readable display (default 0.10). */
	cacheDiscount?: number;
}

export function buildOpportunisticNote(
	plan: SurgicalCurationPlan,
	bulkyTotalTokens: number,
	noticeCount = 1,
	opts?: OpportunisticNoteOptions,
): string | null {
	if (plan.suggestedCallArg.includes("start, end")) return null;
	const coldCache = Boolean(opts?.coldCache);
	if (!coldCache && plan.estBreakEvenTurns !== null && plan.estBreakEvenTurns > MAX_TAIL_SURGICAL_BREAKEVEN_TURNS) {
		return null;
	}
	const minBulky = plan.regime === "tail-surgical" ? 6_000 : 12_000;
	if (!coldCache && bulkyTotalTokens < minBulky) return null;
	const discountLabel = (Math.round((opts?.cacheDiscount ?? CACHE_DISCOUNT_RATIO) * 100) / 100).toString() + "x";
	const nag = noticeCount >= 3
		? " (notice #" + String(noticeCount) + ": the CURATE GATE will force a fold at " + SOFT_PCT_LABEL + " regardless — folding the suggested batch now is cheaper than waiting)"
		: "";
	if (coldCache) {
		return (
			"[m] opportunistic (below gate, cold-cache free-fold window): prefix cache inactive across consecutive turns, so folding now adds ~0 extra cache-bust cost (" +
			plan.landmarks +
			"); optional compact_context(" + plan.suggestedCallArg + ")" + nag
		);
	}
	return (
		"[m] opportunistic (below gate): ~" + formatCompactTokens(bulkyTotalTokens) +
		" of bulky outputs can fold cheaply (" + plan.landmarks +
		") — cached tokens still cost " + discountLabel + "; optional compact_context(" + plan.suggestedCallArg + ")" + nag
	);
}


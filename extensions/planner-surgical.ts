// Split from planner.ts: tail-surgical vs sawtooth-fold curation plan (the planner core).
import { estimateTokensMinOne as estimateTokensFromChars } from "./lib.ts";
import { formatCompactTokens } from "./meter.ts";
import { STRUCTURAL_OUTLIER_CHARS } from "./structural-stub.ts";
import { type ActiveEntry } from "./transcript.ts";
import { DEFAULT_CACHE_PENALTY_FACTOR, computeBreakEvenTurns } from "./economics.ts";
import { MAX_TAIL_SURGICAL_BREAKEVEN_TURNS, computeSafeCutoffIndex, entryTextPreview, snapCutoffBackward } from "./planner-core.ts";
import { isAlreadyCondensedSingleSummary, isCondensedSummaryEntry, type CurationRegime, type SurgicalCurationPlan, type SurgicalSubtaskCandidate, type SurgicalOutputCandidate } from "./planner-fold.ts";

const MAX_PRESERVED_SUMMARY_TOKENS = 10_000; // AgentFold multi-scale rollup cap for stacked summaries
const MAX_PRESERVED_SUMMARY_COUNT = 3; // Coalesce when >3 leading summaries stack up
const MAX_TAIL_SURGICAL_REBUILD_TOKENS = 38_000; // Max S_after for tail-surgical before sawtooth fold dominates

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

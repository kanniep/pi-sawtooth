// Split from planner.ts: landmarks, staged-fold facts, break-even/gate/opportunistic advisories.
import { estimateTokensMinOne as estimateTokensFromChars } from "./lib.ts";
import { formatCompactTokens } from "./meter.ts";
import { type ActiveEntry } from "./transcript.ts";
import { CACHE_DISCOUNT_RATIO, DEFAULT_CACHE_PENALTY_FACTOR, SOFT_PCT_LABEL, computeBreakEvenTurns } from "./economics.ts";
import { MAX_TAIL_SURGICAL_BREAKEVEN_TURNS, entryTextPreview } from "./planner-core.ts";
import { type SurgicalCurationPlan } from "./planner-fold.ts";
import { planSurgicalCuration } from "./planner-surgical.ts";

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

/**
 * Pure stateless cache-economics scheduling gates for VirtualPagingEngine:
 * - Batch break-even gate (R * c * B > (w - c) * S)
 * - LazySweep online rent-amortization gate (sum p_i >= K_t(c) + payback cap + fold deferral)
 * - Idle-TTL cold-cache probability estimator & hot-window boundary scan
 */

import type { PagingMessageLike } from "./v4-paging.ts";

export interface BatchGateInput {
	coldTokensB: number;
	suffixTokensS: number;
	totalTokens: number;
	contextWindow: number;
	/** Effective cache read ratio c = cacheRead / bustRate (implicit-cache aware). */
	cachePriceRatio: number;
	/** Effective cache write ratio w = cacheWrite / input (>=1.0; 1.0 on implicit caches). */
	cacheWriteMultiplier: number;
	estimatedRemainingTurns: number;
	minBatchTokens: number;
	hardCeilingRatio: number;
}

export interface FreeSweepSpec {
	/** Probability in (0, 1] that the provider cache is already cold from minCandidateIndex onward. */
	coldProbability: number;
	/** Lowest message index eligible for free sweep (0 when entire cache is cold; >= edit index on partial LCP fold). */
	minCandidateIndex?: number;
	/** Gate reason emitted when the free sweep fires. */
	reason: "idle_ttl_free_sweep" | "post_compact_piggyback";
	/** Optional tighter hot window (in turns) used exclusively for the free sweep pass. */
	hotTurnsOverride?: number;
}

export interface BatchGateDecision {
	shouldFlush: boolean;
	reason: "no_candidates" | "below_min_batch" | "hard_ceiling" | "break_even" | "not_profitable" | "lazysweep_rent" | "rent_accruing" | "deferred_near_fold" | "idle_ttl_free_sweep" | "post_compact_piggyback";
	coldTokensB: number;
	suffixTokensS: number;
	totalTokens: number;
	contextWindow: number;
	expectedSavings: number;
	recomputePenalty: number;
	/** Index into ordered candidates where LazySweep cuts (undefined unless lazysweep_rent/hard_ceiling/freeSweep). */
	sweepStartCandidateIdx?: number;
}

export interface LazySweepCandidateInput {
	toolCallId: string;
	savingsTokens: number;
	/** Accumulated cache-read rent p_i already paid by this unswept dead segment on prior calls. */
	paidRentTokens: number;
	/** Retained tokens A_t(c) after this candidate (full retained prompt on head-snapshot caches). */
	retainedAfterTokens: number;
	/** Message index in the projected transcript (used to enforce prefix-monotonic minCandidateIndex). */
	messageIndex?: number;
}

export interface LazySweepGateInput {
	candidates: readonly LazySweepCandidateInput[];
	totalTokens: number;
	contextWindow: number;
	/** Effective cache read ratio r = cacheRead / input. */
	cachePriceRatio: number;
	/** Effective cache write multiplier w = cacheWrite / input (>= 1.0). */
	cacheWriteMultiplier: number;
	hardCeilingRatio: number;
	maxPaybackTurns?: number;
	/** Optional active Sawtooth soft budget for fold-coordinated deferral (avoids double cache-bust). */
	softBudgetTokens?: number;
	/** Optional EMA prompt growth per turn used to estimate turns until next Sawtooth fold. */
	growthPerTurn?: number;
	/** True on head-snapshot cache models where standalone LazySweep pays a full prompt rebuild. */
	headSnapshotCache?: boolean;
	/** Optional zero/reduced-penalty free sweep when provider cache is already cold (idle TTL or post-compact). */
	freeSweep?: FreeSweepSpec;
}

// ---- Batch Break-Even Gate (R * c * B > (w - c) * S) ---- //

export function computeAdaptiveMinBatchTokens(contextWindow: number, capTokens = 20_000): number {
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) return capTokens;
	const scaled = contextWindow <= 60_000
		? Math.floor(contextWindow * 0.35)
		: Math.floor(contextWindow * 0.04);
	return Math.min(capTokens, Math.max(4_000, scaled));

}

export function evaluateBatchPagingGate(input: BatchGateInput): BatchGateDecision {
	const c = Math.max(0.005, Math.min(1, Number.isFinite(input.cachePriceRatio) ? input.cachePriceRatio : 0.05));
	const w = Math.max(1.0, Number.isFinite(input.cacheWriteMultiplier) ? input.cacheWriteMultiplier : 1.0);
	const r = Math.max(0, Number.isFinite(input.estimatedRemainingTurns) ? input.estimatedRemainingTurns : 12);
	const expectedSavings = r * c * input.coldTokensB;
	const recomputePenalty = Math.max(0, w - c) * input.suffixTokensS;

	if (input.coldTokensB <= 0) {
		return {
			shouldFlush: false,
			reason: "no_candidates",
			coldTokensB: input.coldTokensB,
			suffixTokensS: input.suffixTokensS,
			totalTokens: input.totalTokens,
			contextWindow: input.contextWindow,
			expectedSavings,
			recomputePenalty,
		};
	}

	// Imminent overflow (>= 95% of window): flush any available cold tokens to prevent hard API failure.
	if (input.contextWindow > 0 && input.totalTokens >= input.contextWindow * 0.95) {
		return {
			shouldFlush: true,
			reason: "hard_ceiling",
			coldTokensB: input.coldTokensB,
			suffixTokensS: input.suffixTokensS,
			totalTokens: input.totalTokens,
			contextWindow: input.contextWindow,
			expectedSavings,
			recomputePenalty,
		};
	}

	if (input.coldTokensB < input.minBatchTokens) {
		return {
			shouldFlush: false,
			reason: "below_min_batch",
			coldTokensB: input.coldTokensB,
			suffixTokensS: input.suffixTokensS,
			totalTokens: input.totalTokens,
			contextWindow: input.contextWindow,
			expectedSavings,
			recomputePenalty,
		};
	}

	if (input.contextWindow > 0 && input.totalTokens >= input.contextWindow * input.hardCeilingRatio) {
		return {
			shouldFlush: true,
			reason: "hard_ceiling",
			coldTokensB: input.coldTokensB,
			suffixTokensS: input.suffixTokensS,
			totalTokens: input.totalTokens,
			contextWindow: input.contextWindow,
			expectedSavings,
			recomputePenalty,
		};
	}

	const tol = Math.max(1e-9, recomputePenalty * 1e-9);
	if (expectedSavings - recomputePenalty > tol) {
		return {
			shouldFlush: true,
			reason: "break_even",
			coldTokensB: input.coldTokensB,
			suffixTokensS: input.suffixTokensS,
			totalTokens: input.totalTokens,
			contextWindow: input.contextWindow,
			expectedSavings,
			recomputePenalty,
		};
	}

	return {
		shouldFlush: false,
		reason: "not_profitable",
		coldTokensB: input.coldTokensB,
		suffixTokensS: input.suffixTokensS,
		totalTokens: input.totalTokens,
		contextWindow: input.contextWindow,
		expectedSavings,
		recomputePenalty,
	};
}

/**
 * Parameter-free LazySweep scheduler (Jia, Yang, Liu & Luo, arXiv:2612.28038 Algorithm 1).
 * Scans ordered unswept dead segments c_1 < ... < c_k deepest-first and sweeps the deepest
 * suffix c_j satisfying R_t(c_j) = sum_{i>=j}(p_i + r*g_i) >= K_t(c_j) = (w - r) * A_t(c_j).
 * On head-snapshot caches, callers pass A_t(c_j) = A_t(0) (all retained tokens), collapsing
 * cleanly to full-batch sweeping.
 */
export function evaluateLazySweepGate(input: LazySweepGateInput): BatchGateDecision {
	const cands = input.candidates;
	if (cands.length === 0) {
		return {
			shouldFlush: false,
			reason: "no_candidates",
			coldTokensB: 0,
			suffixTokensS: 0,
			totalTokens: input.totalTokens,
			contextWindow: input.contextWindow,
			expectedSavings: 0,
			recomputePenalty: 0,
		};
	}

	const r = Math.max(0.005, Math.min(1, Number.isFinite(input.cachePriceRatio) ? input.cachePriceRatio : 0.05));
	const w = Math.max(1.0, Number.isFinite(input.cacheWriteMultiplier) ? input.cacheWriteMultiplier : 1.0);
	const rewriteRate = Math.max(0, w - r);

	const n = cands.length;
	const suffixRent = new Array<number>(n);
	const suffixCold = new Array<number>(n);
	let accRent = 0;
	let accCold = 0;
	for (let i = n - 1; i >= 0; i--) {
		const cand = cands[i]!;
		const g = Math.max(0, cand.savingsTokens);
		const p = Math.max(0, cand.paidRentTokens);
		accRent += p + r * g;
		accCold += g;
		suffixRent[i] = accRent;
		suffixCold[i] = accCold;
	}

	const fullPenalty = rewriteRate * Math.max(0, cands[0]!.retainedAfterTokens);
	if (input.contextWindow > 0 && input.totalTokens >= input.contextWindow * Math.min(0.95, input.hardCeilingRatio)) {
		return {
			shouldFlush: true,
			reason: "hard_ceiling",
			coldTokensB: suffixCold[0]!,
			suffixTokensS: Math.max(0, cands[0]!.retainedAfterTokens),
			totalTokens: input.totalTokens,
			contextWindow: input.contextWindow,
			expectedSavings: suffixRent[0]!,
			recomputePenalty: fullPenalty,
			sweepStartCandidateIdx: 0,
		};
	}

	// Zero/reduced-penalty free sweep when provider cache is already cold (post-compact piggyback or idle TTL expiry).
	// Uses strict 1-turn Bayesian EV: pCold * w * B >= (1 - pCold) * (w - r) * A (positive EV even with 0 future turns).
	if (input.freeSweep && Number.isFinite(input.freeSweep.coldProbability) && input.freeSweep.coldProbability > 0) {
		const pCold = Math.max(0, Math.min(1, input.freeSweep.coldProbability));
		const minIdx = input.freeSweep.minCandidateIndex ?? 0;
		let startJ = -1;
		for (let j = 0; j < n; j++) {
			if ((cands[j]!.messageIndex ?? 0) >= minIdx) {
				startJ = j;
				break;
			}
		}
		if (startJ >= 0) {
			const B = suffixCold[startJ]!;
			const A = Math.max(0, cands[startJ]!.retainedAfterTokens);
			const immediateSave = pCold * w * B;
			const expectedBust = (1 - pCold) * rewriteRate * A;
			if (B >= 400 && immediateSave + 1e-9 >= expectedBust) {
				return {
					shouldFlush: true,
					reason: input.freeSweep.reason,
					coldTokensB: B,
					suffixTokensS: A,
					totalTokens: input.totalTokens,
					contextWindow: input.contextWindow,
					expectedSavings: immediateSave,
					recomputePenalty: expectedBust,
					sweepStartCandidateIdx: startJ,
				};
			}
		}
	}

	// Fold-coordinated deferral: avoid paying a standalone LazySweep cache bust right before
	// an imminent Sawtooth compact_context fold (eliminates double cache-bust on head-snapshot caches).
	let effectiveMaxPayback = input.maxPaybackTurns;
	if (input.softBudgetTokens != null && input.softBudgetTokens > 0) {
		if (input.headSnapshotCache && input.totalTokens >= input.softBudgetTokens * 0.65) {
			return {
				shouldFlush: false,
				reason: "deferred_near_fold",
				coldTokensB: suffixCold[0]!,
				suffixTokensS: Math.max(0, cands[0]!.retainedAfterTokens),
				totalTokens: input.totalTokens,
				contextWindow: input.contextWindow,
				expectedSavings: suffixRent[0]!,
				recomputePenalty: fullPenalty,
			};
		}
		const headroom = Math.max(0, input.softBudgetTokens - input.totalTokens);
		const growth = Math.max(1_000, input.growthPerTurn ?? 2_500);
		const estTurnsToFold = headroom / growth;
		const horizonCap = Math.max(2, Math.floor(estTurnsToFold * 0.75));
		effectiveMaxPayback =
			effectiveMaxPayback != null && effectiveMaxPayback > 0
				? Math.min(effectiveMaxPayback, horizonCap)
				: horizonCap;
	}

	for (let j = 0; j < n; j++) {
		const R = suffixRent[j]!;
		const B = suffixCold[j]!;
		const A = Math.max(0, cands[j]!.retainedAfterTokens);
		const K = rewriteRate * A;
		const tol = Math.max(1e-9, K * 1e-9);
		const paybackOk =
			effectiveMaxPayback == null || effectiveMaxPayback <= 0
				? true
				: r * B > 0 && K <= effectiveMaxPayback * r * B + tol;
		if (R + tol >= K && paybackOk) {
			return {
				shouldFlush: true,
				reason: "lazysweep_rent",
				coldTokensB: suffixCold[j]!,
				suffixTokensS: A,
				totalTokens: input.totalTokens,
				contextWindow: input.contextWindow,
				expectedSavings: R,
				recomputePenalty: K,
				sweepStartCandidateIdx: j,
			};
		}
	}

	return {
		shouldFlush: false,
		reason: "rent_accruing",
		coldTokensB: suffixCold[0]!,
		suffixTokensS: Math.max(0, cands[0]!.retainedAfterTokens),
		totalTokens: input.totalTokens,
		contextWindow: input.contextWindow,
		expectedSavings: suffixRent[0]!,
		recomputePenalty: fullPenalty,
	};
}

/**
 * Empirically calibrated probability in [0, 1] that the provider's prompt cache has expired
 * after an idle gap of idleGapMs (calibrated across 60 real Pi sessions; conservative thresholds
 * so warm caches are not disturbed).
 */
export function estimateIdleColdCacheProbability(input: {
	idleGapMs: number;
	modelId?: string;
	provider?: string;
	cacheWriteMultiplier?: number;
}): number {
	const gapMin = Number.isFinite(input.idleGapMs) && input.idleGapMs > 0 ? input.idleGapMs / 60_000 : 0;
	if (gapMin < 5.5) return 0;
	const id = (input.modelId ?? "").toLowerCase();
	const prov = (input.provider ?? "").toLowerCase();
	// DeepSeek implicit cache stays 87.5%+ hot even past 60 min — never idle-sweep.
	if (id.includes("deepseek") || prov.includes("deepseek")) return 0;
	const w = Number.isFinite(input.cacheWriteMultiplier) ? input.cacheWriteMultiplier! : 1.0;
	// Explicit 1-hour extended cache-write tier (e.g. Anthropic 2.0x write).
	if (w >= 1.75) return gapMin >= 61 ? 0.95 : 0;
	// Explicit 5-minute ephemeral cache-write tier (e.g. Anthropic 1.25x write) or Claude.
	if (w >= 1.05 || id.includes("claude") || prov.includes("anthropic")) return gapMin >= 5.5 ? 0.95 : 0;
	// Gemini implicit cache: 71.1% cold at 30-60m, 86.5% cold at 60m+.
	if (prov === "google" || id.includes("gemini")) {
		if (gapMin >= 60) return 0.86;
		if (gapMin >= 35) return 0.72;
		return 0;
	}
	// Qwen, GLM, OpenAI, and other implicit-cache providers: ~100% cold at 60m+.
	return gapMin >= 60 ? 0.95 : 0;
}

// ---- Hot Recency Window ---- //

export function computeHotStartIndex(
	messages: readonly PagingMessageLike[],
	hotWindowTurns: number,
	options: { projectedTokensPerMessage?: readonly number[]; maxHotTokens?: number; minHotTurns?: number } = {},
): number {
	if (hotWindowTurns <= 0) return messages.length;
	const minHotTurns = Math.min(hotWindowTurns, Math.max(1, options.minHotTurns ?? 2));
	const maxHotTokens =
		options.maxHotTokens !== undefined && Number.isFinite(options.maxHotTokens) && options.maxHotTokens > 0
			? options.maxHotTokens
			: undefined;

	let turnsSeen = 0;
	let hotTokens = 0;
	let lastTurnStartIndex = messages.length;
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		hotTokens += options.projectedTokensPerMessage?.[i] ?? 0;
		if (msg && msg.role === "assistant") {
			if (
				maxHotTokens !== undefined &&
				turnsSeen >= minHotTurns &&
				hotTokens > maxHotTokens &&
				lastTurnStartIndex < messages.length
			) {
				return lastTurnStartIndex;
			}
			turnsSeen += 1;
			lastTurnStartIndex = i;
			if (turnsSeen >= hotWindowTurns) return i;
		}
	}
	return 0;
}

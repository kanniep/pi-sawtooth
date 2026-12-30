// Split from gates.ts: gate evaluation (over-soft state, turn-end status, auto-frame fold attempt).
import type { SawtoothState } from "./state.ts";
import { type ModelCostLike, SOFT_BUDGET_RATIO, SOFT_OVERRIDE, computeCachePenaltyFactor, computeEffectiveCacheDiscount } from "../economics.ts";
import { type SawtoothMeta, formatMeterWithFill, getContextFillRatio } from "../meter.ts";
import { appendTelemetry, computeEffectiveBudget, remainingCalls } from "./budget.ts";
import { enrichSummaryWithFolioL2, shouldFoldOnColdCacheWritePremium, shouldTriggerSkiRental } from "../v3-mechanisms.ts";
import { type ActiveEntry } from "../transcript.ts";
import { type AssistantMessage } from "@earendil-works/pi-ai";
import { buildGateEscalationNote, buildOpportunisticNote, planAutoFrameFold, planSurgicalCuration } from "../planner.ts";
import { evaluateSessionResetSignal } from "../project-ledger.ts";
import { type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type SawtoothBackend } from "./state.ts";
import { computeAdaptiveMinBatchTokens } from "../v4-paging.ts";
import { recordSuccessfulCuration, useHeadSnapshotCache } from "./gates-record.ts";

export function evaluateOverSoftState(sst: SawtoothState, 
	meta: SawtoothMeta,
	ctxTok: number,
	bud: ReturnType<typeof computeEffectiveBudget>,
	model?: ModelCostLike | null,
): { skiTriggered: boolean; overSoft: boolean } {
	const win = meta.contextWindow ?? 0;
	const softFloorTokens = Math.round(win * SOFT_BUDGET_RATIO);
	const skiTriggered =
		SOFT_OVERRIDE == null &&
		win >= 400_000 &&
		ctxTok >= softFloorTokens &&
		!useHeadSnapshotCache(sst, model) &&
		shouldTriggerSkiRental({
			accumulatedExcessRentTokens: sst.accumulatedExcessRentTokens,
			currentCtxTokens: ctxTok,
			landingTokens: bud.landingTokens,
			cacheDiscount: bud.cacheDiscount,
			foldRewriteCostTokens: bud.foldRewriteCostTokens,
			expectedRemainingCalls: remainingCalls(sst, meta),
		});
	const overSoft = win > 0 && (ctxTok >= bud.softBudgetTokens || skiTriggered);
	return { skiTriggered, overSoft };
}

export function evaluateTurnEndStatus(sst: SawtoothState, 
	meta: SawtoothMeta,
	entries: ActiveEntry[],
	idSpan: [number, number],
	didEdit: boolean,
	hadStagedEdit: boolean,
	assistant: AssistantMessage,
	model?: ModelCostLike | null,
): string {
	const ratio = getContextFillRatio(meta);
	const ctxTok = meta.contextEstimate ?? meta.lastContextTokens;
	const bud = computeEffectiveBudget(sst, meta, entries, model);

	// Update running-mean per-turn growth & online ski-rental excess-rent accumulator on warm non-edit turns
	if (!didEdit && !hadStagedEdit && ctxTok > 0) {
		if (sst.prevWarmCtxTokens > 0 && ctxTok > sst.prevWarmCtxTokens) {
			const delta = ctxTok - sst.prevWarmCtxTokens;
			sst.growthSumTokens += delta;
			sst.growthSamples += 1;
			sst.growthEmaTokens = Math.round(sst.growthSumTokens / sst.growthSamples);
		}
		sst.prevWarmCtxTokens = ctxTok;
		if (!useHeadSnapshotCache(sst, model) && ctxTok > bud.landingTokens) {
			sst.accumulatedExcessRentTokens += ctxTok - bud.landingTokens;
		}
	}

	const { skiTriggered, overSoft } = evaluateOverSoftState(sst, meta, ctxTok, bud, model);
	if (overSoft) {
		sst.lastNudgeTurn = meta.turn;
		sst.lastNudgeReason = skiTriggered ? "ski-rental" : "nudge";
	}
	if (!overSoft) {
		sst.turnsOverSoftBudget = 0;
	} else if (!didEdit && !hadStagedEdit) {
		sst.turnsOverSoftBudget += 1;
	}

	const targetTok = bud.targetPostPruneTokens;
	const excessTok = Math.max(4_000, ctxTok - targetTok);
	const penaltyFactor = computeCachePenaltyFactor(model, sst.observedBilledCacheWrite);
	const headSnapshotCache = useHeadSnapshotCache(sst, model);
	const postEditCooldown = sst.lastCuratedTurn !== null && meta.turn - sst.lastCuratedTurn <= 3;
	const isModelSwitchPrime = sst.justSwitchedModel;
	sst.justSwitchedModel = false;
	const promptToks = (assistant.usage?.input ?? 0) + (assistant.usage?.cacheRead ?? 0);
	const turnWasUncached =
		!isModelSwitchPrime &&
		!didEdit &&
		!hadStagedEdit &&
		!postEditCooldown &&
		promptToks >= 40_000 &&
		(assistant.usage?.cacheRead ?? 0) < promptToks * 0.25;
	sst.consecutiveColdMissTurns = turnWasUncached ? sst.consecutiveColdMissTurns + 1 : 0;
	// ContextPilot Proposition 6 (w-aware cold-cache rule):
	// - On explicit write-premium caches (w > 1, e.g. Anthropic), a single post-idle cold miss can
	//   profitably fold immediately when (w-1)*ctx > w*s + overhead.
	// - On implicit caches (w <= 1: Gemini/Qwen/OpenAI), a single cold miss ALREADY re-primed the
	//   prefix cache (sunk cost), so only >=2 consecutive misses get coldCache = true.
	const writePremiumColdFold =
		turnWasUncached &&
		shouldFoldOnColdCacheWritePremium({
			ctxTokens: ctxTok,
			landingTokens: bud.landingTokens,
			cacheWriteRatio: bud.cacheWriteRatio,
		});
	const coldCache = sst.consecutiveColdMissTurns >= 2 || writePremiumColdFold;
		appendTelemetry(sst, {
		type: "turn",
		turn: meta.turn,
		ctxTokens: ctxTok,
		softBudgetTokens: bud.softBudgetTokens,
		landingTokens: bud.landingTokens,
		growthPerTurn: sst.growthEmaTokens,
		cacheDiscount: bud.cacheDiscount,
		cacheWriteRatio: bud.cacheWriteRatio,
		foldRewriteCostTokens: bud.foldRewriteCostTokens,
		breakEvenCalls: bud.breakEvenCalls,
		foldDeferred: bud.foldDeferred,
		overSoft,
		skiTriggered,
		coldCache,
		observedLandingEma: sst.observedLandingEmaTokens,
	});
	const allowBelowGateCheck = !headSnapshotCache || coldCache || turnWasUncached;
	const inPostEditCooldown = !coldCache && postEditCooldown;
	const supersededToolCallIds = sst.pagingEngine?.getSupersededToolCallIds();
	const plan = overSoft
		? planSurgicalCuration(entries, excessTok, { penaltyFactor, headSnapshotCache, supersededToolCallIds })
		: null;
	let statusLine = formatMeterWithFill(meta, {
		idSpan,
		nudge: overSoft,
		turnsOverSoftBudget: sst.turnsOverSoftBudget,
		landmarks: plan?.landmarks,
		suggestedCallArg: plan?.suggestedCallArg,
		escalationNote: overSoft ? (buildGateEscalationNote(sst.lastGateRecovery, meta.turn) ?? undefined) : undefined,
		staleMemoryCount: sst.ledgerStaleCountCache,
		effectiveBudgetTokens: bud.softBudgetTokens,
		effectiveHardGateTokens: bud.hardGateTokens,
		effectiveTargetTokens: bud.targetPostPruneTokens,
		forceOverSoft: skiTriggered,
		unverifiedEdits: sst.livelockMonitor.hasUnverifiedEdits(),
		consecutiveSameError: sst.livelockMonitor.getConsecutiveSameError(),
	});
	if (
		!overSoft &&
		!inPostEditCooldown &&
		allowBelowGateCheck &&
		ctxTok >= bud.softBudgetTokens * 0.5
	) {
		const surgicalOppPlan = planSurgicalCuration(entries, 6_000, {
			penaltyFactor,
			headSnapshotCache,
			supersededToolCallIds,
		});
		const oppPlan =
			!coldCache && surgicalOppPlan.regime === "tail-surgical"
				? surgicalOppPlan
				: planSurgicalCuration(entries, excessTok, {
						penaltyFactor: coldCache ? 0 : penaltyFactor,
						headSnapshotCache,
						supersededToolCallIds,
					});
		const bulkyTotal = oppPlan.outputs.reduce((s, o) => s + o.estTokens, 0);
		const note = buildOpportunisticNote(oppPlan, bulkyTotal, sst.opportunisticNotices + 1, {
			coldCache,
			cacheDiscount: computeEffectiveCacheDiscount(model, sst.observedBilledCacheWrite),
		});
		if (note) {
			sst.opportunisticNotices += 1;
			statusLine += "\n" + note;
		}
	} else if (overSoft || ctxTok < bud.softBudgetTokens * 0.5) {
		sst.opportunisticNotices = 0;
	}
	const recentTouchFiles = [
		...new Set(
			sst.recentFilesWindow
				.filter((w) => w.turn >= meta.turn - 8)
				.flatMap((w) => w.files),
		),
	];
	const resetAdvice = evaluateSessionResetSignal({
		turn: meta.turn,
		transcriptEdits: meta.transcriptEdits,
		fillRatio: ratio ?? 0,
		recentCommands: sst.recentCommands,
		recentFiles: recentTouchFiles,
		foldedPrefixFiles: [...sst.foldedPrefixFiles],
		lastSignalTurn: sst.lastResetSignalTurn,
	});
	if (resetAdvice.signal && resetAdvice.tip) {
		sst.lastResetSignalTurn = meta.turn;
		sst.resetAdvised = true;
		statusLine += "\n" + resetAdvice.tip;
	}
	if (sst.pendingLivelockNote) {
		statusLine += "\n" + sst.pendingLivelockNote;
		sst.pendingLivelockNote = null;
	}
	return statusLine;
}

export function attemptAutoFrameFold(sst: SawtoothState, ctx: ExtensionContext, m: SawtoothBackend): void {
	const entries = m.getActiveEntries(ctx.model);
	const effBudget = computeEffectiveBudget(sst, m.meta, entries, ctx.model);
	const plan = planAutoFrameFold(entries, computeAdaptiveMinBatchTokens(m.meta.contextWindow ?? 0), {
		resetAdvised: sst.resetAdvised,
		stagedThisTurn: sst.stagedThisTurn,
		turn: m.meta.turn,
		lastAutoFrameTurn: sst.lastAutoFrameTurn,
		penaltyFactor: computeCachePenaltyFactor(ctx.model, sst.observedBilledCacheWrite),
		headSnapshotCache: useHeadSnapshotCache(sst, ctx.model),
		softBudgetTokens: effBudget.softBudgetTokens,
	});
	if (!plan) return;
	const summary = enrichSummaryWithFolioL2("[Auto-frame] topic shift; cold exploration span folded (lossless recall via read_ref)", entries, [plan.start, plan.end]);
	const staged = m.stageCompactionPatches([{ start: plan.start, end: plan.end, summary }], ctx.model);
	if (staged.edits.length === 0) return;
	const autoEarliestId = Math.min(...staged.edits.map((e) => e.appliedRange[0]!));
	sst.stagedPreservedPrefixCount = entries.filter((e) => e.id < autoEarliestId).length;
	sst.stagedThisTurn = true;
	sst.lastAutoFrameTurn = m.meta.turn;
	sst.resetAdvised = false;
	recordSuccessfulCuration(sst, m.meta.turn);
		m.queueNote("[m] auto-frame folded cold exploration #" + plan.start + "..#" + plan.end + " (topic shift; " + staged.entriesBefore + "->" + staged.entriesAfter + " entries)");
}

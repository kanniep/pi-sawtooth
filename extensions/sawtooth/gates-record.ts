// Split from gates.ts: gate state recording and resets (head-snapshot cache flag, fold/curation/model-switch records).
import type { SawtoothState } from "./state.ts";
import { type ModelCostLike, isHeadSnapshotCacheModel } from "../economics.ts";
import { type TranscriptEditEvent } from "../meter.ts";
import { appendTelemetry } from "./budget.ts";
import { isNativeBridge } from "./state.ts";

const POST_EDIT_GRACE_TURNS = 2;

export function useHeadSnapshotCache(sst: SawtoothState, model?: ModelCostLike | null): boolean {
	const persisted = sst.manager !== null && isNativeBridge(sst.manager) && sst.manager.observedHeadSnapshotCache;
	return sst.observedHeadSnapshotCache || persisted || isHeadSnapshotCacheModel(model);
}

export function resetGateState(sst: SawtoothState): void {
	sst.stagedThisTurn = false;
	sst.turnsOverSoftBudget = 0;
	sst.graceUntilTurn = null;
	sst.consecutiveBlockedTurns = 0;
	sst.lastBlockedTurn = null;
	sst.lastGateRecovery = null;
	sst.lastCuratedTurn = null;
	sst.consecutiveColdMissTurns = 0;
	sst.justSwitchedModel = false;
	sst.observedHeadSnapshotCache = false;
	sst.observedBilledCacheWrite = false;
	sst.pendingLivelockNote = null;
	sst.livelockMonitor.reset();
	sst.stagedPreservedPrefixToks = 0;
	sst.stagedPreservedPrefixCount = 0;
	sst.checkPostEditCacheToks = 0;
	sst.lastAssistantTs = 0;
	sst.idleSweepEvaluatedTurn = null;
	sst.pendingPostCompactSweep = null;
	sst.growthEmaTokens = 3_500;
	sst.growthSumTokens = 3_500 * 3;
	sst.growthSamples = 3;
	sst.prevWarmCtxTokens = 0;
	sst.accumulatedExcessRentTokens = 0;
	sst.observedLandingEmaTokens = null;
	sst.lastSoftBudgetTokens = null;
	sst.budgetCacheKey = "";
	sst.budgetCacheVal = null;
	sst.lastBudgetWindow = null;
	sst.lastNudgeTurn = null;
	sst.lastNudgeReason = "voluntary";
	sst.lastFoldSummaryChars = 0;
	sst.singleCodemodeRun = 0;
	sst.observedFoldCount = 0;
	sst.lastIndexedEntryId = -1;
	sst.recentCommands = [];
	sst.recentFilesWindow = [];
	sst.foldedPrefixFiles = new Set<string>();
	sst.lastResetSignalTurn = undefined;
	sst.resetAdvised = false;
}

export function recordObservedFold(sst: SawtoothState, turn: number, applied: TranscriptEditEvent, assistantOutputTokens: number): void {
	sst.observedFoldCount += 1;
	if (applied.tokensAfterEst != null && applied.tokensAfterEst > 0) {
		sst.observedLandingEmaTokens =
			sst.observedLandingEmaTokens == null
				? applied.tokensAfterEst
				: Math.round(0.5 * sst.observedLandingEmaTokens + 0.5 * applied.tokensAfterEst);
	}
	const trigger = sst.lastNudgeTurn != null && turn - sst.lastNudgeTurn <= 3 ? sst.lastNudgeReason : "voluntary";
	appendTelemetry(sst, {
		type: "fold",
		turn,
		trigger,
		tokensBefore: applied.tokensBefore,
		landingTokens: applied.tokensAfterEst,
		itemsBefore: applied.itemsBefore,
		itemsAfter: applied.itemsAfter,
		ranges: applied.ranges,
		summaryChars: sst.lastFoldSummaryChars,
		summaryOutputTokensEst: Math.ceil(sst.lastFoldSummaryChars / 3.8),
		assistantOutputTokens,
		observedLandingEma: sst.observedLandingEmaTokens,
	});
	sst.lastFoldSummaryChars = 0;
}

export function recordSuccessfulCuration(sst: SawtoothState, currentTurn: number): void {
	sst.turnsOverSoftBudget = 0;
	sst.consecutiveBlockedTurns = 0;
	sst.lastBlockedTurn = null;
	sst.lastCuratedTurn = currentTurn;
	sst.graceUntilTurn = currentTurn + POST_EDIT_GRACE_TURNS;
	sst.accumulatedExcessRentTokens = 0;
	sst.prevWarmCtxTokens = 0;
	sst.lastSoftBudgetTokens = null;
	sst.lastBudgetWindow = null;
	sst.lastNudgeTurn = null;
	sst.lastNudgeReason = "voluntary";
}

export function recordModelSwitch(sst: SawtoothState, currentTurn: number, nativeBridge: boolean): void {
	// Mark the upcoming turn as a model-switch prime so its expected 0-cacheRead prefill
	// is not misclassified in turn_end as a user-idle TTL expiry.
	sst.justSwitchedModel = true;
	// Clear prior-model excess rent, cache-mode probe, and EOQ hysteresis so stale state
	// from another provider/window cannot trigger false ski-rental nudges on turn 1.
	sst.accumulatedExcessRentTokens = 0;
	sst.prevWarmCtxTokens = 0;
	sst.observedHeadSnapshotCache = false;
	sst.observedBilledCacheWrite = false;
	sst.lastSoftBudgetTokens = null;
	sst.lastBudgetWindow = null;
	// Grant 1 turn of grace on model downsize (e.g. 1M -> 200k) so the agent receives
	// an updated [m] meter & suggestedCallArg before CURATE GATE blocks tool calls.
	// On NativeSessionBridge, syncFromSession() increments meta.turn when the next
	// assistant message is appended (before tool_call), so 1 grace turn needs turn + 2.
	const graceOffset = nativeBridge ? 2 : 1;
	sst.graceUntilTurn = Math.max(sst.graceUntilTurn ?? 0, currentTurn + graceOffset);
}


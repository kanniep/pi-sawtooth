import { EDIT_ENTRY_TYPE, REVERT_ENTRY_TYPE, type SawtoothState, isNativeBridge } from "./state.ts";
import { type ExtensionAPI, type TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { ensureManager } from "./backend.ts";
import { ensurePagingEngine, indexActiveDeltaEntries } from "./ledger-store.ts";
import { evaluateTurnEndStatus, recordObservedFold, recordSuccessfulCuration, useHeadSnapshotCache } from "./gates.ts";
import { SOFT_BUDGET_RATIO, computeEffectiveCacheDiscount } from "../economics.ts";
import { appendTelemetry, computeCacheWriteRatio, computeEffectiveBudget, remainingCalls } from "./budget.ts";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import { type FreeSweepSpec, estimateIdleColdCacheProbability } from "../v4-paging.ts";
import { type TranscriptEditEvent, type TranscriptRevertEvent, getContextFillRatio, recordTurnUsage } from "../meter.ts";
import { type AssistantMessage } from "@earendil-works/pi-ai";
import { NATIVE_METER_CUSTOM_TYPE } from "../session-bridge.ts";



export function registerContextEvents(pi: ExtensionAPI, sst: SawtoothState): void {
pi.on("context", (event, ctx) => {
	const m = ensureManager(sst, ctx);
	const pe = ensurePagingEngine(sst, m.sessionDir, ctx.cwd);
	const headSnapshotCache = useHeadSnapshotCache(sst, ctx.model);
	const cachePriceRatio = computeEffectiveCacheDiscount(ctx.model, sst.observedBilledCacheWrite);
	const cacheWriteMultiplier = computeCacheWriteRatio(sst, ctx.model);
	const remTurns = remainingCalls(sst, m.meta);

	const runPagingAndLcp = (msgs: AgentMessage[]): { messages: AgentMessage[]; changed: boolean } => {
		const win = m.meta.contextWindow ?? ctx.model?.contextWindow ?? 0;
		const effBudget = computeEffectiveBudget(sst, m.meta, m.getActiveEntries(ctx.model), ctx.model);
		const pagingRuntime = {
			contextWindow: win,
			cachePriceRatio,
			cacheWriteMultiplier,
			headSnapshotCache,
			estimatedRemainingTurns: remTurns ?? undefined,
			turn: m.meta.turn,
			deferRentCheckpoint: true,
			thinkingBilledInPrompt: ctx.model?.provider !== "google",
			softBudgetTokens: effBudget.softBudgetTokens,
			growthPerTurn: sst.growthEmaTokens,
			freeSweep: (() => {
				if (sst.pendingPostCompactSweep) {
					const spec = sst.pendingPostCompactSweep;
					sst.pendingPostCompactSweep = null;
					return {
						coldProbability: 1.0,
						minCandidateIndex: spec.minCandidateIndex,
						reason: "post_compact_piggyback",
						hotTurnsOverride: 2,
					} satisfies FreeSweepSpec;
				}
				if (sst.lastAssistantTs > 0 && sst.idleSweepEvaluatedTurn !== m.meta.turn) {
					sst.idleSweepEvaluatedTurn = m.meta.turn;
					const pCold = estimateIdleColdCacheProbability({
						idleGapMs: Math.max(0, Date.now() - sst.lastAssistantTs),
						modelId: ctx.model?.id,
						provider: ctx.model?.provider,
						cacheWriteMultiplier,
					});
					if (pCold > 0) {
						return {
							coldProbability: pCold,
							minCandidateIndex: 0,
							reason: "idle_ttl_free_sweep",
						} satisfies FreeSweepSpec;
					}
				}
				return undefined;
			})(),
		};
		let proj = pe.projectMessages(
			msgs as unknown as Array<AgentMessage & { toolCallId?: string; toolName?: string }>,
			pagingRuntime,
		);
		if (proj.didFlush) {
			sst.accumulatedExcessRentTokens = 0;
			appendTelemetry(sst, {
				type: "paging_flush",
				turn: m.meta.turn,
				reason: proj.gateDecision.reason,
				foldedInBatch: proj.foldedInBatch,
				reclaimedTokens: proj.reclaimedTokens,
				coldTokensB: proj.gateDecision.coldTokensB,
				suffixTokensS: proj.gateDecision.suffixTokensS,
				expectedSavings: Math.round(proj.gateDecision.expectedSavings),
				recomputePenalty: Math.round(proj.gateDecision.recomputePenalty),
			});
		}
		let didEmergencyModify = false;
		if (win > 0) {
			const estTotal = proj.gateDecision.totalTokens - proj.reclaimedTokens;
			if (estTotal >= Math.floor(win * 0.92)) {
				const emerg = pe.forceEmergencySweep(proj.messages, pagingRuntime);
				if (emerg.foldedInBatch > 0) {
					sst.emergencySweepCount += 1;
					didEmergencyModify = true;
					proj = pe.projectMessages(
						msgs as unknown as Array<AgentMessage & { toolCallId?: string; toolName?: string }>,
						pagingRuntime,
					);
					appendTelemetry(sst, {
						type: "paging_emergency_sweep",
						turn: m.meta.turn,
						foldedInBatch: emerg.foldedInBatch,
						reclaimedTokens: emerg.reclaimedTokens,
					});
					const llEmerg = sst.livelockMonitor.onCompactionEpoch({
						turn: m.meta.turn,
						tokensBefore: estTotal,
						softBudgetTokens: Math.round(win * SOFT_BUDGET_RATIO),
						contextWindow: win,
					});
					if (llEmerg.stage !== "healthy") {
						if (llEmerg.note) sst.pendingLivelockNote = llEmerg.note;
						if (llEmerg.breakerGraceUntilTurn !== null) {
							sst.graceUntilTurn = Math.max(sst.graceUntilTurn ?? 0, llEmerg.breakerGraceUntilTurn);
						}
						appendTelemetry(sst, {
							type: llEmerg.stage === "breaker" ? "livelock_detected" : "livelock_relief",
							turn: m.meta.turn,
							consecutiveStalledEpochs: llEmerg.consecutiveStalledEpochs,
							budgetReliefTokens: llEmerg.budgetReliefTokens,
						});
					}
				}
			}
		}
		const lcp = sst.lcpMeter.measure(proj.messages, { headSnapshotCache });
		appendTelemetry(sst, {
			type: "lcp",
			turn: m.meta.turn,
			promptTokens: lcp.promptTokens,
			lcpTokens: lcp.lcpTokens,
			hitRatio: lcp.hitRatio,
			prefixBroken: lcp.prefixBroken,
		});
		return { messages: proj.messages as unknown as AgentMessage[], changed: proj.didModify || didEmergencyModify };
	};

	if (isNativeBridge(m)) {
		// In v2 native mode, SessionManager.buildSessionProjection() owns committed context_edit
		// and compaction entries; v4 hybrid applies monotonic L3 tool-output paging on top.
		m.syncFromSession(ctx.sessionManager, ctx.model);
		const res = runPagingAndLcp(event.messages);
		return res.changed ? { messages: res.messages } : undefined;
	}
	const editCheck = m.detectAndApplyEdits(ctx.model);
	if (editCheck.applied) {
		sst.pendingPostCompactSweep = {
			minCandidateIndex: useHeadSnapshotCache(sst, ctx.model) ? 0 : sst.stagedPreservedPrefixCount,
		};
		sst.stagedPreservedPrefixCount = 0;
		pi.appendEntry<TranscriptEditEvent>(EDIT_ENTRY_TYPE, editCheck.applied);
		recordSuccessfulCuration(sst, m.meta.turn);
		const ratioAfter = getContextFillRatio(m.meta);
		sst.lastGateRecovery = ratioAfter !== null ? { turn: m.meta.turn, ratioAfter } : null;
		sst.opportunisticNotices = 0;
	}
	m.syncWithSourceMessages(event.messages);
	m.flushNotes();
	m.saveState();
	const res = runPagingAndLcp(m.getActiveMessages(ctx.model));
	return { messages: res.messages };
});
pi.on("turn_end", (event, ctx) => {
	sst.footerGitRefresh?.();
	const hadStagedEdit = sst.stagedThisTurn;
	sst.stagedThisTurn = false;
	const currentManager = sst.manager ?? ensureManager(sst, ctx);
	if (event.message.role !== "assistant") return;
	const assistant = event.message as AssistantMessage;

	if (isNativeBridge(currentManager)) {
		const canEmitBoundary = Array.isArray((event as Partial<TurnEndEvent>).entries);
		if (assistant.stopReason === "error") {
			currentManager.discardStaged();
			if (canEmitBoundary) {
				const dropDrafts: Array<{ type: "context_edit"; targetId: string; replacement: null }> = [];
				if (event.messageEntryId) {
					dropDrafts.push({ type: "context_edit", targetId: event.messageEntryId, replacement: null });
				}
				for (const trId of event.toolResultEntryIds ?? []) {
					dropDrafts.push({ type: "context_edit", targetId: trId, replacement: null });
				}
				if (dropDrafts.length > 0) {
					return { entries: [...event.entries, ...dropDrafts] };
				}
			}
			return;
		}
		if (assistant.stopReason === "aborted") {
			currentManager.discardStaged();
			if (canEmitBoundary) {
				return {
					entries: [
						...event.entries,
						{
							type: "custom_message",
							customType: NATIVE_METER_CUSTOM_TYPE,
							content: "[m] turn interrupted by user",
							display: false,
						},
					],
				};
			}
			return;
		}

		sst.lastAssistantTs = Date.now();
		if ((assistant.usage?.cacheWrite ?? 0) > 0) sst.observedBilledCacheWrite = true;
		recordTurnUsage(currentManager.meta, assistant.usage, ctx.model?.contextWindow ?? null);
		if (sst.checkPostEditCacheToks >= 15_000) {
			if ((assistant.usage?.cacheRead ?? 0) < sst.checkPostEditCacheToks * 0.25) {
				sst.observedHeadSnapshotCache = true;
				currentManager.markObservedHeadSnapshotCache();
			}
			sst.checkPostEditCacheToks = 0;
		}
		const { activeEntries, appliedEdit } = currentManager.prepareTurnEnd(ctx.model);
		if (appliedEdit) {
			sst.checkPostEditCacheToks = sst.stagedPreservedPrefixToks;
			sst.stagedPreservedPrefixToks = 0;
			sst.pendingPostCompactSweep = {
				minCandidateIndex: useHeadSnapshotCache(sst, ctx.model) ? 0 : sst.stagedPreservedPrefixCount,
			};
			sst.stagedPreservedPrefixCount = 0;
			recordObservedFold(sst, currentManager.meta.turn, appliedEdit, assistant.usage?.output ?? 0);
			recordSuccessfulCuration(sst, currentManager.meta.turn);
			if (getContextFillRatio(currentManager.meta) !== null && getContextFillRatio(currentManager.meta)! < SOFT_BUDGET_RATIO) {
				sst.resetAdvised = false;
			}
			const llFold = sst.livelockMonitor.onCompactionEpoch({
				turn: currentManager.meta.turn,
				tokensBefore: appliedEdit.tokensBefore ?? currentManager.meta.lastContextTokens,
				softBudgetTokens: sst.lastSoftBudgetTokens ?? Math.round((currentManager.meta.contextWindow ?? 0) * SOFT_BUDGET_RATIO),
				contextWindow: currentManager.meta.contextWindow ?? 0,
			});
			if (llFold.stage !== "healthy") {
				if (llFold.note) sst.pendingLivelockNote = llFold.note;
				if (llFold.breakerGraceUntilTurn !== null) {
					sst.graceUntilTurn = Math.max(sst.graceUntilTurn ?? 0, llFold.breakerGraceUntilTurn);
				}
				appendTelemetry(sst, {
					type: llFold.stage === "breaker" ? "livelock_detected" : "livelock_relief",
					turn: currentManager.meta.turn,
					consecutiveStalledEpochs: llFold.consecutiveStalledEpochs,
					budgetReliefTokens: llFold.budgetReliefTokens,
				});
			}
			const ratioAfter = getContextFillRatio(currentManager.meta);
			sst.lastGateRecovery = ratioAfter !== null ? { turn: currentManager.meta.turn, ratioAfter } : null;
			sst.opportunisticNotices = 0;
			sst.consecutiveColdMissTurns = 0;
		}

		const statusLine = evaluateTurnEndStatus(
			sst, currentManager.meta,
			activeEntries,
			[activeEntries[0]?.id ?? 0, activeEntries[activeEntries.length - 1]?.id ?? (activeEntries[0]?.id ?? 0)],
			Boolean(appliedEdit),
			hadStagedEdit,
			assistant,
			ctx.model,
		);

		indexActiveDeltaEntries(sst, ctx, currentManager, Boolean(appliedEdit));
		if (appliedEdit) sst.recordStore?.flushIfDirty();
		const drafts = currentManager.finalizeTurnEnd(event, statusLine, appliedEdit);
		if (canEmitBoundary && drafts.length > 0) {
			return { entries: [...event.entries, ...drafts] };
		}
		return;
	}

	const legacy = currentManager;

	if (assistant.stopReason === "error") {
		legacy.markSourceMessageSkipped(assistant);
		for (const tr of event.toolResults) legacy.markSourceMessageSkipped(tr);
		if (legacy.meta.editedPending) {
			const reason = assistant.errorMessage ?? "provider rejected edited transcript";
			const reverted = legacy.revertToLastGood(reason, ctx.model);
			if (reverted) {
				pi.appendEntry<TranscriptRevertEvent>(REVERT_ENTRY_TYPE, reverted);
				if (ctx.hasUI) ctx.ui.notify(`pi-sawtooth reverted transcript: ${reason.slice(0, 120)}`, "warning");
			}
		}
		legacy.saveState();
		return;
	}

	if (assistant.stopReason === "aborted") {
		const editCheck = legacy.detectAndApplyEdits(ctx.model);
		if (editCheck.applied) {
			pi.appendEntry<TranscriptEditEvent>(EDIT_ENTRY_TYPE, editCheck.applied);
			recordSuccessfulCuration(sst, legacy.meta.turn);
		}
		legacy.markSourceMessageSkipped(assistant);
		for (const tr of event.toolResults) legacy.markSourceMessageSkipped(tr);
		legacy.queueNote("[m] turn interrupted by user");
		legacy.flushNotes();
		legacy.saveState();
		return;
	}

	sst.lastAssistantTs = Date.now();
	if ((assistant.usage?.cacheWrite ?? 0) > 0) sst.observedBilledCacheWrite = true;
	recordTurnUsage(legacy.meta, assistant.usage, ctx.model?.contextWindow ?? null);
	if (sst.checkPostEditCacheToks >= 15_000) {
		if ((assistant.usage?.cacheRead ?? 0) < sst.checkPostEditCacheToks * 0.25) {
			sst.observedHeadSnapshotCache = true;
		}
		sst.checkPostEditCacheToks = 0;
	}
	legacy.markAccepted();

	const editCheck = legacy.detectAndApplyEdits(ctx.model);
	if (editCheck.applied) {
		sst.checkPostEditCacheToks = sst.stagedPreservedPrefixToks;
		sst.stagedPreservedPrefixToks = 0;
		sst.pendingPostCompactSweep = {
			minCandidateIndex: useHeadSnapshotCache(sst, ctx.model) ? 0 : sst.stagedPreservedPrefixCount,
		};
		sst.stagedPreservedPrefixCount = 0;
		pi.appendEntry<TranscriptEditEvent>(EDIT_ENTRY_TYPE, editCheck.applied);
		recordObservedFold(sst, legacy.meta.turn, editCheck.applied, assistant.usage?.output ?? 0);
		recordSuccessfulCuration(sst, legacy.meta.turn);
		if (getContextFillRatio(legacy.meta) !== null && getContextFillRatio(legacy.meta)! < SOFT_BUDGET_RATIO) {
			sst.resetAdvised = false;
		}
		const llLegacy = sst.livelockMonitor.onCompactionEpoch({
			turn: legacy.meta.turn,
			tokensBefore: editCheck.applied.tokensBefore ?? legacy.meta.lastContextTokens,
			softBudgetTokens: sst.lastSoftBudgetTokens ?? Math.round((legacy.meta.contextWindow ?? 0) * SOFT_BUDGET_RATIO),
			contextWindow: legacy.meta.contextWindow ?? 0,
		});
		if (llLegacy.stage !== "healthy") {
			if (llLegacy.note) sst.pendingLivelockNote = llLegacy.note;
			if (llLegacy.breakerGraceUntilTurn !== null) {
				sst.graceUntilTurn = Math.max(sst.graceUntilTurn ?? 0, llLegacy.breakerGraceUntilTurn);
			}
			appendTelemetry(sst, {
				type: llLegacy.stage === "breaker" ? "livelock_detected" : "livelock_relief",
				turn: legacy.meta.turn,
				consecutiveStalledEpochs: llLegacy.consecutiveStalledEpochs,
				budgetReliefTokens: llLegacy.budgetReliefTokens,
			});
		}
		const ratioAfter = getContextFillRatio(legacy.meta);
		sst.lastGateRecovery = ratioAfter !== null ? { turn: legacy.meta.turn, ratioAfter } : null;
		sst.opportunisticNotices = 0;
		sst.consecutiveColdMissTurns = 0;
	}

	const activeBeforeTurn = legacy.getActiveEntries(ctx.model);
	const firstId = activeBeforeTurn[0]?.id ?? legacy.meta.nextEntryId;
	const lastId = legacy.meta.nextEntryId + event.toolResults.length;
	const statusLine = evaluateTurnEndStatus(
		sst, legacy.meta,
		activeBeforeTurn,
		[firstId, lastId],
		Boolean(editCheck.applied),
		hadStagedEdit,
		assistant,
		ctx.model,
	);
	legacy.appendTurn(assistant, event.toolResults, statusLine);
	indexActiveDeltaEntries(sst, ctx, legacy, Boolean(editCheck.applied));
	if (editCheck.applied) sst.recordStore?.flushIfDirty();

	if (!legacy.meta.editedPending) legacy.markAccepted();
	legacy.saveState();
});
}

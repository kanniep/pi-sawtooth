// Split from context-events.ts: context handler (fill ratio, cache discount, native meter).
import { EDIT_ENTRY_TYPE, type SawtoothState, isNativeBridge } from "./state.ts";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ensureManager } from "./backend.ts";
import { ensurePagingEngine } from "./ledger-store.ts";
import { recordSuccessfulCuration, useHeadSnapshotCache } from "./gates.ts";
import { SOFT_BUDGET_RATIO, computeEffectiveCacheDiscount } from "../economics.ts";
import { appendTelemetry, computeCacheWriteRatio, computeEffectiveBudget, remainingCalls } from "./budget.ts";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import { type FreeSweepSpec, estimateIdleColdCacheProbability } from "../v4-paging.ts";
import { type TranscriptEditEvent, getContextFillRatio } from "../meter.ts";

export function registerMeterEvents(pi: ExtensionAPI, sst: SawtoothState): void {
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
}

import type { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { hydrateSummaryPlaceholders, isPureStubArgs, type ParsedMeterSignal, type TrackedArtifact } from "./sim-run-meters.ts";
import { PROSE_RETAIN_BASE, PROSE_RETAIN_DECAY, RECALL_INLINE_FRACTION, STUB_RECALL_NEED_PROB } from "./sim-rng.ts";
import type { SimModelSpec } from "./sim-models.ts";
import type { WireValidationIssue } from "./sim-cache.ts";
import type { AgentPolicyName, WorkloadStep } from "./sim-workloads.ts";
import { type FlyRafterKnobs, DEFAULT_KNOBS, triggerFires, checkpointServes } from "./fly-rafter-knobs.ts";
import type { SimRunTelemetry } from "./sim-run.ts";

export interface SimRunOpts {
	scenario: string;
	policy: AgentPolicyName;
	steps: readonly WorkloadStep[];
	initialModel?: string;
	initialModelSpec?: SimModelSpec;
	extensionFactory?: (pi: any) => void;
	rootDir?: string;
	keepFiles?: boolean;
	seed?: number;
	stochasticEviction?: boolean;
	informationLoss?: boolean;
	sysOverheadTokens?: number;
	charsPerTokenOverride?: number;
	stubRecallNeedProb?: number;
	recallInlineFraction?: number;
	proseRetainBase?: number;
	proseRetainDecay?: number;
	composite?: FlyRafterKnobs;
	checkpoint?: boolean;
	checkpointServeFrac?: number;
	groundSummaries?: boolean;
};

export interface SimTurnState {
	queue: WorkloadStep[];
	artifacts: Map<string, TrackedArtifact>;
	stubbedEntryIds: Set<number>;
	wireIssues: WireValidationIssue[];
	firstSystemPrompt: string | null;
	systemPromptMutations: number;
	meterParseFailures: number;
	executedTurns: number;
	elongatedTurns: number;
	summaryDepth: number;
	summaryGenOutputTokens: number;
	refetchInjectedTokens: number;
	totalInputTokens: number;
	totalCacheReadTokens: number;
	totalUncachedTokens: number;
	totalOutputTokens: number;
	totalCostUsd: number;
	peakRealCtx: number;
	finalRealCtx: number;
	peakMeterDriftPct: number;
	compactionsStaged: number;
	tier0ZeroTokStubs: number;
	sawtoothRangeFolds: number;
	recallCalls: number;
	gateBlocks: number;
	nativeEmergencyCompactions: number;
	tierCliffTurns: number;
	spontaneousMisses: number;
	summaryIdentsTotal: number;
	summaryIdentsGrounded: number;
	summaryFoldsAudited: number;
}

export function createSimTurnState(steps: readonly WorkloadStep[]): SimTurnState {
	return {
		queue: steps.map((s) => ({ ...s })),
		artifacts: new Map(),
		stubbedEntryIds: new Set(),
		wireIssues: [],
		firstSystemPrompt: null,
		systemPromptMutations: 0,
		meterParseFailures: 0,
		executedTurns: 0,
		elongatedTurns: 0,
		summaryDepth: 0,
		summaryGenOutputTokens: 0,
		refetchInjectedTokens: 0,
		totalInputTokens: 0,
		totalCacheReadTokens: 0,
		totalUncachedTokens: 0,
		totalOutputTokens: 0,
		totalCostUsd: 0,
		peakRealCtx: 0,
		finalRealCtx: 0,
		peakMeterDriftPct: 0,
		compactionsStaged: 0,
		tier0ZeroTokStubs: 0,
		sawtoothRangeFolds: 0,
		recallCalls: 0,
		gateBlocks: 0,
		nativeEmergencyCompactions: 0,
		tierCliffTurns: 0,
		spontaneousMisses: 0,
		summaryIdentsTotal: 0,
		summaryIdentsGrounded: 0,
		summaryFoldsAudited: 0,
	};
}

export function applyInfoLossCheck(
	st: SimTurnState,
	step: WorkloadStep,
	messages: unknown[],
	workloadIdx: number,
	rng: () => number,
	opts: SimRunOpts,
	infoLoss: boolean,
): void {
	// 2b. Closed-loop working-set information-loss check (Complexity Trap + Compact-Bench).
	// Referenced st.artifacts whose verbatim detail was masked/folded may require recall or disk re-read.
	if (infoLoss && !step.isRecovery && step.referencedArtifacts && step.referencedArtifacts.length > 0) {
		const projText = JSON.stringify(messages);
		for (const artKey of step.referencedArtifacts) {
			const tracked = st.artifacts.get(artKey);
			if (!tracked || workloadIdx - tracked.lastRefetch <= 10) continue;
			const probe = tracked.snippet.slice(0, 80);
			if (probe.length >= 20 && projText.includes(probe)) continue; // still verbatim in context

			const stubVisible = projText.includes("recall:[") && (st.stubbedEntryIds.has(tracked.entryId) || projText.includes(artKey));
			tracked.lastRefetch = workloadIdx;
			if (stubVisible) {
				// Tier 0 structural stub: schema/signature survives; 28% of references need deep lines.
				if (rng() < (opts.stubRecallNeedProb ?? STUB_RECALL_NEED_PROB)) {
					if (rng() < (opts.recallInlineFraction ?? RECALL_INLINE_FRACTION)) {
						step.recallSpan = [tracked.entryId, tracked.entryId];
						step.recallGrep = artKey.slice(0, 24);
					} else if (!checkpointServes(opts.checkpoint === true, rng, opts.checkpointServeFrac)) {
						st.elongatedTurns++;
						st.queue.unshift({
							toolName: "codemode",
							toolOutput: "",
							isRecovery: true,
							recallSpan: [tracked.entryId, tracked.entryId],
							recallGrep: artKey.slice(0, 24),
							outputTokens: 65,
							gapMs: 2_500,
						});
					}
				}
			} else {
				// Prose-summary loss: retention decays p(d) = 0.78 * 0.72^(d-1) across fold generations.
				const pRetain = (opts.proseRetainBase ?? PROSE_RETAIN_BASE) * Math.pow(opts.proseRetainDecay ?? PROSE_RETAIN_DECAY, Math.max(1, st.summaryDepth) - 1);
				if (rng() > pRetain && !checkpointServes(opts.checkpoint === true, rng, opts.checkpointServeFrac)) {
					st.elongatedTurns++;
					st.queue.unshift({
						toolName: "read",
						toolOutput: tracked.snippet,
						isRecovery: true,
						outputTokens: 140,
						gapMs: 3_200,
					});
				}
			}
		}
	}
}

export function decideCurateArgs(
	pol: AgentPolicyName,
	signal: ParsedMeterSignal,
	turnNum: number,
	composite?: FlyRafterKnobs,
): Record<string, unknown> | null {
	// Policy decision engine (observes ONLY the [m] trailer, like a real LLM agent)
	let curateArgsToRun: Record<string, unknown> | null = null;
	if (pol === "composite") {
		const k = composite ?? DEFAULT_KNOBS;
		if (!triggerFires(k.trigger, signal)) return null;
		if (k.mask === "none") {
			const suggestedEnd = (signal.suggestedArgs?.replaces as [number, number] | undefined)?.[1];
			const end = signal.hotTailStartId !== null ? signal.hotTailStartId - 1 : (suggestedEnd ?? 0);
			if (end >= 1) return hydrateSummaryPlaceholders({ replaces: [0, end], summary: "..." }, turnNum);
			return null;
		}
		if (signal.gateActive && signal.suggestedArgs) return hydrateSummaryPlaceholders(signal.suggestedArgs, turnNum);
		if (k.mask === "pure-stub" && signal.suggestedArgs && isPureStubArgs(signal.suggestedArgs)) return signal.suggestedArgs;
		if (signal.bulkyOutlierIds.length > 0) {
			const top = signal.bulkyOutlierIds[0]!;
			return { replaces: [top.id, top.id] };
		}
		if (signal.suggestedArgs) return hydrateSummaryPlaceholders(signal.suggestedArgs, turnNum);
		return null;
	}
	if (pol === "reactive-15pct") {
		if ((signal.overSoft || signal.gateActive) && signal.suggestedArgs) {
			curateArgsToRun = hydrateSummaryPlaceholders(signal.suggestedArgs, turnNum);
		}
	} else if (pol === "opportunistic-v2") {
		if ((signal.overSoft || signal.gateActive || signal.opportunistic || signal.coldCacheOpp) && signal.suggestedArgs) {
			curateArgsToRun = hydrateSummaryPlaceholders(signal.suggestedArgs, turnNum);
		}
	} else if (pol === "lazy-gate-hugger") {
		if (signal.gateActive && signal.suggestedArgs) {
			curateArgsToRun = hydrateSummaryPlaceholders(signal.suggestedArgs, turnNum);
		}
	} else if (pol === "masking-only") {
		// Observation masking first-line defense: stub bulky outliers whenever cheap;
		// prose summary ONLY when the hard gate forces it.
		if (signal.gateActive && signal.suggestedArgs) {
			curateArgsToRun = hydrateSummaryPlaceholders(signal.suggestedArgs, turnNum);
		} else if (signal.suggestedArgs && isPureStubArgs(signal.suggestedArgs) && (signal.overSoft || signal.opportunistic || signal.coldCacheOpp)) {
			curateArgsToRun = signal.suggestedArgs;
		} else if ((signal.opportunistic || signal.overSoft) && signal.bulkyOutlierIds.length > 0) {
			const top = signal.bulkyOutlierIds[0]!;
			curateArgsToRun = { replaces: [top.id, top.id] };
		}
	} else if (pol === "summary-only") {
		// Standard self-summarization: never masks individual observations; folds the
		// whole prefix [0..hotTailCutoff] into prose once the soft budget is crossed.
		if (signal.overSoft || signal.gateActive) {
			const suggestedEnd = (signal.suggestedArgs?.replaces as [number, number] | undefined)?.[1];
			const end = signal.hotTailStartId !== null ? signal.hotTailStartId - 1 : (suggestedEnd ?? 0);
			if (end >= 1) {
				curateArgsToRun = hydrateSummaryPlaceholders({ replaces: [0, end], summary: "..." }, turnNum);
			}
		}
	}
	return curateArgsToRun;
}

export function buildSimAssistantMessage(
	step: WorkloadStep,
	curateArgsToRun: Record<string, unknown> | null,
	model: SimModelSpec,
	usage: AssistantMessage["usage"],
	clockMs: number,
	turnNum: number,
	policy: AgentPolicyName,
	callId: string,
	assistantStopReason: "error" | "toolUse",
): AssistantMessage {
	const assistantMsg: AssistantMessage = {
		role: "assistant",
		api: model.api as any,
		provider: model.provider,
		model: model.id,
		content:
			assistantStopReason === "error"
				? [{ type: "text", text: "" }]
				: [
						{
							type: "toolCall",
							id: callId,
							name: "codemode",
							arguments: {
								code: [
									curateArgsToRun ? "await tools.compact_context(" + JSON.stringify(curateArgsToRun) + ");" : "",
									step.recallSpan && policy !== "baseline-none"
										? "await tools.compact_context({ recall: [" + step.recallSpan[0] + ", " + step.recallSpan[1] + "] });"
										: "",
									step.codeOverride ?? "await tools." + step.toolName + "();",
								].filter(Boolean).join(" "),
							},
						},
					],
		stopReason: assistantStopReason as any,
		...(assistantStopReason === "error" ? { errorMessage: "upstream 503 overloaded" } : {}),
		usage: usage,
		timestamp: clockMs + 100,
	};
	return assistantMsg;
}

export async function executeSimToolCall(
	st: SimTurnState,
	step: WorkloadStep,
	curateArgsToRun: Record<string, unknown> | null,
	assistantMsg: AssistantMessage,
	callId: string,
	turnNum: number,
	toolsMap: Map<string, any>,
	ctx: any,
	emit: (event: string, payload: any) => Promise<any>,
	policy: AgentPolicyName,
	cpt: number,
): Promise<{ toolResultText: string; toolIsError: boolean }> {
	// 5. tool_call hook (CURATE GATE enforcement)
	const gateRes = await emit("tool_call", {
		type: "tool_call",
		toolCallId: callId,
		toolName: "codemode",
		input: (assistantMsg.content[0] as any).arguments,
	});

	let toolResultText = step.toolOutput;
	let toolIsError = Boolean(step.isError);

	if (gateRes?.block) {
		st.gateBlocks++;
		toolResultText = String(gateRes.reason ?? "Blocked by CURATE GATE");
		toolIsError = true;
	} else {
		const compactTool = toolsMap.get("compact_context");
		if (step.recallSpan && policy !== "baseline-none" && compactTool) {
			const rRes = await compactTool.execute(
				"sub_recall_" + turnNum,
				{ recall: step.recallSpan, ...(step.recallGrep ? { grep: step.recallGrep } : {}) },
				undefined,
				undefined,
				ctx,
			);
			st.recallCalls++;
			const recalledTxt = String(rRes?.content?.[0]?.text ?? "").slice(0, 4_200);
			if (recalledTxt) {
				st.refetchInjectedTokens += Math.ceil(recalledTxt.length / cpt);
				toolResultText = recalledTxt + (toolResultText ? "\n" + toolResultText : "");
			}
		}
		if (curateArgsToRun && compactTool) {
			const cRes = await compactTool.execute("sub_compact_" + turnNum, curateArgsToRun, undefined, undefined, ctx);
			if (!cRes?.isError) {
				st.compactionsStaged++;
				const rep = curateArgsToRun.replaces as [number, number] | undefined;
				if (rep && rep[0] === rep[1] && !curateArgsToRun.summary) {
					st.tier0ZeroTokStubs++;
					st.stubbedEntryIds.add(rep[0]);
				} else if (Array.isArray(curateArgsToRun.edits)) {
					const edits = curateArgsToRun.edits as Array<{ replaces?: [number, number]; summary?: string }>;
					const allStubs = edits.every((e) => e.replaces && e.replaces[0] === e.replaces[1] && !e.summary);
					if (allStubs) {
						st.tier0ZeroTokStubs++;
						for (const e of edits) if (e.replaces) st.stubbedEntryIds.add(e.replaces[0]);
					} else {
						st.sawtoothRangeFolds++;
						st.summaryDepth++;
					}
				} else {
					st.sawtoothRangeFolds++;
					st.summaryDepth++;
				}
			}
		}
	}
	return { toolResultText, toolIsError };
}

export function registerProducedArtifacts(
	st: SimTurnState,
	step: WorkloadStep,
	sm: SessionManager,
	toolResultText: string,
	toolIsError: boolean,
	workloadIdx: number,
): void {
	// Register produced st.artifacts with their bridge int-id (max #id from fresh meter tail)
	if (!step.isRecovery && step.producedArtifacts && step.producedArtifacts.length > 0 && toolResultText.length >= 1_200 && !toolIsError) {
		const afterProj = sm.buildSessionProjection().messages;
		let maxIntId = 0;
		for (let mi = afterProj.length - 1; mi >= 0; mi--) {
			const txt = JSON.stringify(afterProj[mi]);
			const mm = /#0\.\.(\d+)/.exec(txt);
			if (mm) { maxIntId = Number(mm[1]); break; }
		}
		for (const art of step.producedArtifacts) {
			st.artifacts.set(art, {
				key: art,
				snippet: toolResultText.slice(0, 3_200),
				entryId: maxIntId,
				turn: workloadIdx,
				lastRefetch: workloadIdx,
			});
		}
	}
}

function nativeEmergencyCeiling(m: SimModelSpec): number {
	return m.contextWindow >= 1_000_000 ? m.contextWindow - 780_000 : Math.round(m.contextWindow * 0.85);
}

export async function runNativeEmergencyCompaction(
	st: SimTurnState,
	sm: SessionManager,
	model: SimModelSpec,
	turnNum: number,
	emit: (event: string, payload: any) => Promise<any>,
): Promise<void> {
	// 7. Native Pi emergency overflow compaction backstop
	if (st.finalRealCtx >= nativeEmergencyCeiling(model)) {
		const branch = sm.getBranch();
		const msgEntries = branch.filter((e) => e.type === "message");
		let keptIdx = Math.max(0, msgEntries.length - 14);
		// Never split a toolCall/toolResult pair: the kept span must not begin with an
		// orphaned toolResult, so back the boundary up to the preceding assistant/user.
		const roleOf = (e: any) => e.message?.role ?? e.role;
		while (keptIdx > 0 && roleOf(msgEntries[keptIdx]) === "toolResult") keptIdx--;
		const keptEntry = msgEntries[keptIdx];
		if (keptEntry) {
			sm.appendCompaction(
				"[Native Pi emergency compaction @ t" + turnNum + ": summarized prefix before " + keptEntry.id + "]",
				keptEntry.id,
				st.finalRealCtx,
			);
			st.nativeEmergencyCompactions++;
			st.summaryDepth += 2;
			await emit("session_compact", { type: "session_compact" });
		}
	}
}

export function buildSimRunTelemetry(
	st: SimTurnState,
	opts: SimRunOpts,
	seed: number,
	sessionFile: string,
): SimRunTelemetry {
	const origSteps = opts.steps.length;
	return {
		scenario: opts.scenario,
		policy: opts.policy,
		seed,
		turns: origSteps,
		executedTurns: st.executedTurns,
		elongatedTurns: st.elongatedTurns,
		elongationPct: origSteps > 0 ? Math.round((st.elongatedTurns / origSteps) * 1000) / 10 : 0,
		totalInputTokens: st.totalInputTokens,
		totalCacheReadTokens: st.totalCacheReadTokens,
		totalUncachedTokens: st.totalUncachedTokens,
		totalOutputTokens: st.totalOutputTokens,
		summaryGenOutputTokens: st.summaryGenOutputTokens,
		refetchInjectedTokens: st.refetchInjectedTokens,
		cacheHitPct: st.totalInputTokens > 0 ? Math.round((st.totalCacheReadTokens / st.totalInputTokens) * 1000) / 10 : 0,
		totalCostUsd: Math.round(st.totalCostUsd * 1000) / 1000,
		costPerTurnUsd: st.executedTurns > 0 ? Math.round((st.totalCostUsd / st.executedTurns) * 10000) / 10000 : 0,
		costPerTaskStepUsd: origSteps > 0 ? Math.round((st.totalCostUsd / origSteps) * 10000) / 10000 : 0,
		peakRealCtx: st.peakRealCtx,
		finalRealCtx: st.finalRealCtx,
		peakMeterDriftPct: Math.round(st.peakMeterDriftPct * 1000) / 10,
		compactionsStaged: st.compactionsStaged,
		tier0ZeroTokStubs: st.tier0ZeroTokStubs,
		sawtoothRangeFolds: st.sawtoothRangeFolds,
		recallCalls: st.recallCalls,
		gateBlocks: st.gateBlocks,
		nativeEmergencyCompactions: st.nativeEmergencyCompactions,
		tierCliffTurns: st.tierCliffTurns,
		spontaneousMisses: st.spontaneousMisses,
		systemPromptMutations: st.systemPromptMutations,
		meterParseFailures: st.meterParseFailures,
		wireIssues: st.wireIssues,
		summaryFoldsAudited: st.summaryFoldsAudited,
		summaryHallucinationRatePct: st.summaryIdentsTotal > 0
			? Math.round(((st.summaryIdentsTotal - st.summaryIdentsGrounded) / st.summaryIdentsTotal) * 1000) / 10
			: 0,
		sessionFile,
	};
}

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { SessionManager, type SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { METER_RE, parseTok } from "./report.ts";
import { DEFAULT_CHARS_PER_TOKEN, DEFAULT_SYS_OVERHEAD_TOKENS, PROSE_RETAIN_BASE, PROSE_RETAIN_DECAY, RECALL_INLINE_FRACTION, STUB_RECALL_NEED_PROB, createRng } from "./sim-rng.ts";
import { type SimModelSpec, resolveSimModel } from "./sim-models.ts";
import { KvPrefixCacheSimulator, type WireValidationIssue, validateProjectedWireMessages } from "./sim-cache.ts";
import { type AgentPolicyName, type WorkloadStep } from "./sim-workloads.ts";
import { cleanWire } from "./sim-hindcast.ts";
import { auditSummaryIdentifierHallucinations } from "./metrics.ts";
import { buildGroundedSummary } from "./fly-rafter-knobs.ts";
import sawtoothExtension from "../extensions/index.ts";
import { type TrackedArtifact, applyDraftsToSessionManager, hydrateSummaryPlaceholders, isPureStubArgs, parseSuggestedCallFromMeter } from "./sim-run-meters.ts";
import { type SimRunOpts, applyInfoLossCheck, buildSimAssistantMessage, buildSimRunTelemetry, createSimTurnState, decideCurateArgs, executeSimToolCall, registerProducedArtifacts, runNativeEmergencyCompaction } from "./sim-run-steps.ts";

export interface SimRunTelemetry {
	scenario: string;
	policy: AgentPolicyName;
	seed: number;
	turns: number; // original workload steps
	executedTurns: number; // including elongated recovery turns
	elongatedTurns: number;
	elongationPct: number;
	totalInputTokens: number;
	totalCacheReadTokens: number;
	totalUncachedTokens: number;
	totalOutputTokens: number;
	summaryGenOutputTokens: number;
	refetchInjectedTokens: number;
	cacheHitPct: number;
	totalCostUsd: number;
	costPerTurnUsd: number;
	costPerTaskStepUsd: number;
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
	systemPromptMutations: number;
	meterParseFailures: number;
	wireIssues: WireValidationIssue[];
	summaryFoldsAudited: number;
	summaryHallucinationRatePct: number;
	sessionFile: string;
}



export async function runSimulation(opts: SimRunOpts): Promise<SimRunTelemetry> {
	const ownRoot = !opts.rootDir;
	const root = opts.rootDir ?? mkdtempSync(join(tmpdir(), "sawtooth-sim-"));
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	// v6.0: hermetic native memory store isolation (never touch the real shared store or spawn bg git).
	const prevMemDir = process.env.PI_SAWTOOTH_MEMORY_DIR;
	const prevDisableBgSync = process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
	process.env.PI_SAWTOOTH_MEMORY_DIR = join(root, "memory");
	process.env.PI_SAWTOOTH_DISABLE_BG_SYNC = "1";

	const seed = opts.seed ?? 1337;
	const rng = createRng(seed);
	const infoLoss = opts.informationLoss !== false;
	const cpt = opts.charsPerTokenOverride ?? DEFAULT_CHARS_PER_TOKEN;
	const sysOverhead = opts.sysOverheadTokens ?? DEFAULT_SYS_OVERHEAD_TOKENS;

	const cwd = join(root, "workspace");
	const sessDir = join(root, "agent", "sessions", "--workspace--");
	let sm = SessionManager.create(cwd, sessDir);
	let currentModel: SimModelSpec = opts.initialModelSpec ?? resolveSimModel(opts.initialModel ?? "qwen4-max");
	const kv = new KvPrefixCacheSimulator();

	let handlers = new Map<string, Array<(...args: any[]) => any>>();
	let toolsMap = new Map<string, any>();

	const ctx: any = {
		cwd,
		mode: "tui",
		hasUI: true,
		model: currentModel,
		sessionManager: sm,
		ui: { notify() {} },
	};

	function bindExtension() {
		handlers = new Map();
		toolsMap = new Map();
		const pi = {
			on(event: string, fn: (...args: any[]) => any) {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
				return () => {};
			},
			registerCommand() {},
			registerTool(def: any) { toolsMap.set(def.name, def); },
			appendEntry(customType: string, data?: unknown) { sm.appendCustomEntry(customType, data); },
		};
		(opts.extensionFactory ?? sawtoothExtension)(pi as any);
	}

	async function emit(event: string, payload: any) {
		const list = handlers.get(event) ?? [];
		let result: any;
		for (const fn of list) {
			const r = await fn(payload, ctx);
			if (r !== undefined) result = r;
		}
		return result;
	}

	bindExtension();
	await emit("session_start", { type: "session_start", reason: "startup" });

	const st = createSimTurnState(opts.steps);

	let clockMs = 1_775_000_000_000;
	let workloadIdx = 0;

	try {
		while (st.queue.length > 0) {
			const step = st.queue.shift()!;
			const turnNum = st.executedTurns + 1;
			if (!step.isRecovery) workloadIdx++;

			if (step.injectRestart) {
				const file = sm.getSessionFile()!;
				sm = SessionManager.open(file, sessDir);
				ctx.sessionManager = sm;
				bindExtension();
				await emit("session_start", { type: "session_start", reason: "startup" });
			} else if (step.injectReload) {
				bindExtension();
				await emit("session_start", { type: "session_start", reason: "reload" });
			}

			if (step.switchModelTo) {
				const prevModel = currentModel;
				currentModel = resolveSimModel(step.switchModelTo);
				ctx.model = currentModel;
				sm.appendModelChange(currentModel.provider, currentModel.id);
				await emit("model_select", {
					type: "model_select",
					model: currentModel,
					previousModel: prevModel,
					source: "set",
				});
			}

			clockMs += step.gapMs ?? 6_000;

			if (step.userPrompt) {
				const uMsg: UserMessage = {
					role: "user",
					content: [{ type: "text", text: step.userPrompt }],
					timestamp: clockMs,
				};
				sm.appendMessage(uMsg);
			}

			// 1. before_agent_start -> system prompt byte-stability check
			const beforeEvent: any = {
				type: "before_agent_start",
				prompt: step.userPrompt ?? "",
				systemPrompt: "Base Pi harness system prompt",
				systemPromptOptions: { sections: {} },
			};
			await emit("before_agent_start", beforeEvent);
			const transcriptPrompt = String(beforeEvent.systemPromptOptions?.sections?.transcript ?? "");
			if (st.firstSystemPrompt === null) st.firstSystemPrompt = transcriptPrompt;
			else if (transcriptPrompt !== st.firstSystemPrompt) st.systemPromptMutations += 1;

			// 2. Inspect projected context BEFORE LLM call (exact model view)
			const projection = sm.buildSessionProjection();
			const issues = validateProjectedWireMessages(turnNum, projection.messages);
			if (issues.length > 0) st.wireIssues.push(...issues);

			applyInfoLossCheck(st, step, projection.messages, workloadIdx, rng, opts, infoLoss);

			// Read last [m] trailer visible to the agent
			let lastRawBlockText = "";
			const lastMsg = projection.messages[projection.messages.length - 1];
			if (lastMsg) {
				if (typeof (lastMsg as { content?: unknown }).content === "string") {
					lastRawBlockText = (lastMsg as { content: string }).content;
				} else if (Array.isArray((lastMsg as { content?: unknown[] }).content)) {
					const blocks = (lastMsg as { content: Array<{ type?: string; text?: string }> }).content;
					lastRawBlockText = blocks.map((b) => b.text ?? "").join("\n");
				}
			}
			const lastVisibleText = projection.messages.length > 0 ? JSON.stringify(projection.messages[projection.messages.length - 1]) : "";
			const { signal, parseError } = parseSuggestedCallFromMeter(lastRawBlockText || lastVisibleText);
			if (parseError && opts.policy !== "baseline-none") st.meterParseFailures += 1;

			const curateArgsToRun = decideCurateArgs(opts.policy, signal, turnNum, opts.composite);

			// Evidence-retention audit (arXiv:2612.22551): ground composite summaries in the
			// folded source span, then audit identifier hallucinations for every prose fold.
			if (curateArgsToRun) {
				const ground = opts.groundSummaries ?? opts.policy === "composite";
				const auditFold = (summary: string, span: [number, number]): string => {
					const lo = Math.max(0, span[0]);
					const hi = Math.min(projection.messages.length, span[1] + 1);
					const sourceText = JSON.stringify(projection.messages.slice(lo, hi));
					const text = ground ? buildGroundedSummary(span, sourceText, turnNum) : summary;
					const audit = auditSummaryIdentifierHallucinations(text, sourceText);
					st.summaryIdentsTotal += audit.totalIdentifiers;
					st.summaryIdentsGrounded += audit.groundedCount;
					st.summaryFoldsAudited += 1;
					return text;
				};
				if (typeof curateArgsToRun.summary === "string" && Array.isArray(curateArgsToRun.replaces)) {
					curateArgsToRun.summary = auditFold(curateArgsToRun.summary, curateArgsToRun.replaces as [number, number]);
				} else if (Array.isArray(curateArgsToRun.edits)) {
					for (const e of curateArgsToRun.edits as Array<{ replaces?: [number, number]; summary?: string }>) {
						if (typeof e.summary === "string" && e.replaces) e.summary = auditFold(e.summary, e.replaces);
					}
				}
			}

			// Output token cost: prose summaries cost real generation tokens; Tier 0 stubs ~16 call-emission tokens.
			let simOutputTokens = step.outputTokens ?? 160;
			let proseSummaryLen = 0;
			if (curateArgsToRun) {
				if (typeof curateArgsToRun.summary === "string") proseSummaryLen = curateArgsToRun.summary.length;
				else if (Array.isArray(curateArgsToRun.edits)) {
					for (const e of curateArgsToRun.edits as Array<{ summary?: string }>) {
						if (typeof e.summary === "string") proseSummaryLen += e.summary.length;
					}
				}
				if (proseSummaryLen > 0) {
					const genTok = Math.ceil(proseSummaryLen / 3.8) + 25;
					simOutputTokens += genTok;
					st.summaryGenOutputTokens += genTok;
				} else {
					simOutputTokens += 16;
				}
			}

			// 3. Simulate LLM call & KV-Prefix Cache Physics
			const llmCall = kv.evaluateCall(currentModel, transcriptPrompt, projection.messages.map(cleanWire), {
				outputTokens: simOutputTokens,
				nowMs: clockMs,
				rng,
				stochasticEviction: opts.stochasticEviction,
				ttlExpired: step.ttlExpired,
				charsPerTokenOverride: cpt,
				staticSysOverheadTokens: sysOverhead,
			});
			if (llmCall.crossedTierCliff) st.tierCliffTurns++;
			if (llmCall.spontaneousMiss) st.spontaneousMisses++;

			// Meter accuracy drift vs previous turn's reported ctx (non-estimate meters only)
			const meterMatches = Array.from(lastRawBlockText.matchAll(new RegExp(METER_RE.source, "g")));
			const lastMeter = meterMatches.length > 0 ? meterMatches[meterMatches.length - 1]! : null;
			if (lastMeter && !lastMeter[4]!.startsWith("~") && st.finalRealCtx > 0) {
				const reportedCtx = parseTok(lastMeter[4]!);
				const drift = Math.abs(reportedCtx - st.finalRealCtx) / st.finalRealCtx;
				if (drift > st.peakMeterDriftPct) st.peakMeterDriftPct = drift;
			}

			st.totalInputTokens += llmCall.totalInputTokens;
			st.totalCacheReadTokens += llmCall.usage.cacheRead;
			st.totalUncachedTokens += llmCall.uncachedTokens;
			st.totalOutputTokens += llmCall.usage.output;
			st.totalCostUsd += llmCall.usage.cost.total;
			st.finalRealCtx = llmCall.totalInputTokens;
			if (st.finalRealCtx > st.peakRealCtx) st.peakRealCtx = st.finalRealCtx;
			st.executedTurns++;

			// 4. Assistant message appended BEFORE tool execution (exact Pi AgentSession ordering)
			const callId = "call_" + turnNum;
			const assistantStopReason = step.injectUpstreamError ? "error" : "toolUse";
			const assistantMsg = buildSimAssistantMessage(step, curateArgsToRun, currentModel, llmCall.usage, clockMs, turnNum, opts.policy, callId, assistantStopReason);

			const aEntryId = sm.appendMessage(assistantMsg);

			if (assistantStopReason === "error") {
				const errBoundary = await emit("turn_end", {
					type: "turn_end",
					turnIndex: turnNum,
					message: assistantMsg,
					toolResults: [],
					messageEntryId: aEntryId,
					toolResultEntryIds: [],
					outcome: "error",
					entries: [] as SessionBoundaryDraft[],
					continue: false,
				});
				if (errBoundary?.entries?.length) applyDraftsToSessionManager(sm, errBoundary.entries, st.finalRealCtx);
				continue;
			}

			const { toolResultText, toolIsError } = await executeSimToolCall(st, step, curateArgsToRun, assistantMsg, callId, turnNum, toolsMap, ctx, emit, opts.policy, cpt);

			// 6. toolResult + turn_end boundary commit
			const trMsg: ToolResultMessage = {
				role: "toolResult",
				toolCallId: callId,
				toolName: "codemode",
				content: [{ type: "text", text: toolResultText }],
				isError: toolIsError,
				timestamp: clockMs + 200,
			};
			const trEntryId = sm.appendMessage(trMsg);

			const boundaryRes = await emit("turn_end", {
				type: "turn_end",
				turnIndex: turnNum,
				message: assistantMsg,
				toolResults: [trMsg],
				messageEntryId: aEntryId,
				toolResultEntryIds: [trEntryId],
				outcome: "completed",
				entries: [] as SessionBoundaryDraft[],
				continue: false,
			});
			if (boundaryRes?.entries?.length) applyDraftsToSessionManager(sm, boundaryRes.entries, st.finalRealCtx);

			registerProducedArtifacts(st, step, sm, toolResultText, toolIsError, workloadIdx);

			await runNativeEmergencyCompaction(st, sm, currentModel, turnNum, emit);
		}

		const finalIssues = validateProjectedWireMessages(st.executedTurns + 1, sm.buildSessionProjection().messages);
		if (finalIssues.length > 0) st.wireIssues.push(...finalIssues);

		const sessionFile = sm.getSessionFile() ?? "";
		return buildSimRunTelemetry(st, opts, seed, sessionFile);
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		if (prevMemDir === undefined) delete process.env.PI_SAWTOOTH_MEMORY_DIR;
		else process.env.PI_SAWTOOTH_MEMORY_DIR = prevMemDir;
		if (prevDisableBgSync === undefined) delete process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
		else process.env.PI_SAWTOOTH_DISABLE_BG_SYNC = prevDisableBgSync;
		if (ownRoot && !opts.keepFiles) rmSync(root, { recursive: true, force: true });
	}
}

// ---- Empirical Working-Set Locality Sampler (fleet n=14,263: p50=2t p75=7t p90=24t p95=51t) ---- //



export function sampleLocalityReference(
	history: Array<{ turn: number; key: string }>,
	curTurn: number,
	rng: () => number,
): string[] {
	if (history.length === 0 || rng() > 0.55) return [];
	const u = rng();
	let lag: number;
	if (u < 0.50) lag = 1 + Math.floor(rng() * 3);
	else if (u < 0.75) lag = 4 + Math.floor(rng() * 5);
	else if (u < 0.90) lag = 9 + Math.floor(rng() * 17);
	else if (u < 0.96) lag = 26 + Math.floor(rng() * 28);
	else lag = 54 + Math.floor(rng() * 90);
	const desired = Math.max(0, curTurn - lag);
	let best = history[0]!;
	let bestDist = Math.abs(best.turn - desired);
	for (const item of history) {
		const d = Math.abs(item.turn - desired);
		if (d < bestDist) { best = item; bestDist = d; }
	}
	return [best.key];
}

// ---- Realistic Synthetic Workload Generators ---- //



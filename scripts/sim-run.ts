import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { SessionManager, type SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { METER_RE, parseTok } from "./report.ts";
import sawtoothExtension from "../extensions/index.ts";
import { DEFAULT_CHARS_PER_TOKEN, DEFAULT_SYS_OVERHEAD_TOKENS, PROSE_RETAIN_BASE, PROSE_RETAIN_DECAY, RECALL_INLINE_FRACTION, STUB_RECALL_NEED_PROB, createRng } from "./sim-rng.ts";
import { type SimModelSpec, resolveSimModel } from "./sim-models.ts";
import { KvPrefixCacheSimulator, type WireValidationIssue, validateProjectedWireMessages } from "./sim-cache.ts";
import { type AgentPolicyName, type WorkloadStep } from "./sim-workloads.ts";
import { cleanWire } from "./sim-hindcast.ts";

const ARTIFACT_PATH_RE = /(?:^|[\s"'(\[])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:ts|tsx|js|py|rs|go|json|toml|md|yaml|yml))/g;

const ARTIFACT_SYM_RE = /\b(?:function|class|interface|struct|enum|fn|def)\s+([A-Za-z_][A-Za-z0-9_]{3,})\b/g;


export function extractArtifacts(text: string, maxCount = 6): string[] {
	const found = new Set<string>();
	for (const m of text.matchAll(ARTIFACT_PATH_RE)) {
		const parts = m[1]!.split("/");
		found.add(parts[parts.length - 1]!);
		if (found.size >= maxCount) return [...found];
	}
	for (const m of text.matchAll(ARTIFACT_SYM_RE)) {
		found.add(m[1]!);
		if (found.size >= maxCount) return [...found];
	}
	return [...found];
}

// ---- Simulated Agent Policies (Closed-Loop on [m] Trailers Only) ---- //


interface ParsedMeterSignal {
	overSoft: boolean;
	gateActive: boolean;
	opportunistic: boolean;
	coldCacheOpp: boolean;
	suggestedArgs: Record<string, unknown> | null;
	hotTailStartId: number | null;
	bulkyOutlierIds: Array<{ id: number; tokEst: number }>;
	rawTail: string;
}


function parseSuggestedCallFromMeter(text: string): {
	signal: ParsedMeterSignal;
	parseError?: string;
} {
	const idx = text.lastIndexOf("[m] t");
	const tail = idx >= 0 ? text.slice(idx) : text;
	const overSoft = /\[m\] (?:OVER \d+(?:\.\d+)?%|SKI-RENTAL)/.test(tail);
	const gateActive = tail.includes("[m] CURATE GATE");
	const opportunistic = tail.includes("[m] opportunistic");
	const coldCacheOpp = tail.includes("cold-cache free-fold window");

	const htMatch = /hot tail >=#(\d+)/.exec(tail);
	const hotTailStartId = htMatch ? Number(htMatch[1]) : null;
	const bulkyOutlierIds: Array<{ id: number; tokEst: number }> = [];
	for (const m of tail.matchAll(/#(\d+)\(~([\d.]+)k\)/g)) {
		bulkyOutlierIds.push({ id: Number(m[1]), tokEst: Math.round(parseFloat(m[2]!) * 1_000) });
	}

	const base: ParsedMeterSignal = {
		overSoft, gateActive, opportunistic, coldCacheOpp,
		suggestedArgs: null, hotTailStartId, bulkyOutlierIds, rawTail: tail,
	};

	const callIdx = tail.lastIndexOf("compact_context(");
	if (callIdx < 0) return { signal: base };

	const startBrace = tail.indexOf("{", callIdx);
	if (startBrace < 0) {
		return { signal: base, parseError: "missing '{' in compact_context(...) suggestion: " + tail.slice(callIdx, callIdx + 120) };
	}
	let depth = 0;
	let inStr = false;
	let esc = false;
	let endBrace = -1;
	for (let i = startBrace; i < tail.length; i++) {
		const ch = tail[i]!;
		if (esc) { esc = false; continue; }
		if (ch === "\\") { esc = true; continue; }
		if (ch === '"') { inStr = !inStr; continue; }
		if (!inStr) {
			if (ch === "{") depth++;
			else if (ch === "}") {
				depth--;
				if (depth === 0) { endBrace = i; break; }
			}
		}
	}
	if (endBrace < 0) {
		return { signal: base, parseError: "unbalanced braces in suggestedCallArg: " + tail.slice(startBrace, startBrace + 120) };
	}

	const objLiteral = tail.slice(startBrace, endBrace + 1);
	const jsonReady = objLiteral.replace(/([{,]\s*)(replaces|edits|summary|recall|grep|maxChars)\s*:/g, '$1"$2":');
	try {
		const parsed = JSON.parse(jsonReady) as Record<string, unknown>;
		return { signal: { ...base, suggestedArgs: parsed } };
	} catch (err) {
		return { signal: base, parseError: "JSON parse failed on '" + jsonReady + "': " + String(err) };
	}
}


function isPureStubArgs(args: Record<string, unknown>): boolean {
	const rep = args.replaces as [number, number] | undefined;
	if (rep && rep[0] === rep[1] && !args.summary) return true;
	if (Array.isArray(args.edits)) {
		const edits = args.edits as Array<{ replaces?: [number, number]; summary?: string }>;
		return edits.length > 0 && edits.every((e) => e.replaces && e.replaces[0] === e.replaces[1] && !e.summary);
	}
	return false;
}


function hydrateSummaryPlaceholders(args: Record<string, unknown>, turn: number): Record<string, unknown> {
	const clone = JSON.parse(JSON.stringify(args)) as Record<string, unknown>;
	const synthSummary = (span: unknown) =>
		"[Condensed " + JSON.stringify(span) + " @ t" + turn + "] Paths: src/core.ts, src/api.ts, extensions/session-bridge.ts. " +
		"Symbols: NativeSessionBridge, buildSessionProjection, validateWire. Decisions: validated schema & cache invariants; " +
		"Tier 0 stubs preserve toolCallId pairing. Verified: tsc --noEmit exit 0, 43/43 tests green. Next: continue implementation.";
	if (clone.summary === "...") clone.summary = synthSummary(clone.replaces);
	if (Array.isArray(clone.edits)) {
		for (const item of clone.edits as Array<Record<string, unknown>>) {
			if (item.summary === "...") item.summary = synthSummary(item.replaces);
		}
	}
	return clone;
}

// ---- Workload Event Stream & Telemetry ---- //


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
	sessionFile: string;
}


function applyDraftsToSessionManager(sm: SessionManager, drafts: readonly SessionBoundaryDraft[], estTokensBefore: number): void {
	for (const draft of drafts) {
		switch (draft.type) {
			case "custom":
				sm.appendCustomEntry(draft.customType, draft.data);
				break;
			case "custom_message":
				sm.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details);
				break;
			case "context_edit":
				sm.appendContextEdit(draft.targetId, draft.replacement);
				break;
			case "compaction":
				sm.appendCompaction(draft.summary, draft.firstKeptEntryId, estTokensBefore, draft.details, true, draft.usage);
				break;
		}
	}
}


interface TrackedArtifact {
	key: string;
	snippet: string;
	entryId: number;
	turn: number;
	lastRefetch: number;
}



export async function runSimulation(opts: {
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
}): Promise<SimRunTelemetry> {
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

	let totalInputTokens = 0;
	let totalCacheReadTokens = 0;
	let totalUncachedTokens = 0;
	let totalOutputTokens = 0;
	let summaryGenOutputTokens = 0;
	let refetchInjectedTokens = 0;
	let totalCostUsd = 0;
	let peakRealCtx = 0;
	let finalRealCtx = 0;
	let peakMeterDriftPct = 0;
	let compactionsStaged = 0;
	let tier0ZeroTokStubs = 0;
	let sawtoothRangeFolds = 0;
	let recallCalls = 0;
	let gateBlocks = 0;
	let nativeEmergencyCompactions = 0;
	let tierCliffTurns = 0;
	let spontaneousMisses = 0;
	let firstSystemPrompt: string | null = null;
	let systemPromptMutations = 0;
	let meterParseFailures = 0;
	let executedTurns = 0;
	let elongatedTurns = 0;
	let summaryDepth = 0;
	const wireIssues: WireValidationIssue[] = [];
	const artifacts = new Map<string, TrackedArtifact>();
	const stubbedEntryIds = new Set<number>();

	const nativeEmergencyCeiling = (m: SimModelSpec) =>
		m.contextWindow >= 1_000_000 ? m.contextWindow - 780_000 : Math.round(m.contextWindow * 0.85);

	// Dynamic queue: recovery turns (trajectory elongation) are unshifted ahead of the next workload step.
	const queue: WorkloadStep[] = opts.steps.map((s) => ({ ...s }));
	let clockMs = 1_775_000_000_000;
	let workloadIdx = 0;

	try {
		while (queue.length > 0) {
			const step = queue.shift()!;
			const turnNum = executedTurns + 1;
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
			if (firstSystemPrompt === null) firstSystemPrompt = transcriptPrompt;
			else if (transcriptPrompt !== firstSystemPrompt) systemPromptMutations += 1;

			// 2. Inspect projected context BEFORE LLM call (exact model view)
			const projection = sm.buildSessionProjection();
			const issues = validateProjectedWireMessages(turnNum, projection.messages);
			if (issues.length > 0) wireIssues.push(...issues);

			// 2b. Closed-loop working-set information-loss check (Complexity Trap + Compact-Bench).
			// Referenced artifacts whose verbatim detail was masked/folded may require recall or disk re-read.
			if (infoLoss && !step.isRecovery && step.referencedArtifacts && step.referencedArtifacts.length > 0) {
				const projText = JSON.stringify(projection.messages);
				for (const artKey of step.referencedArtifacts) {
					const tracked = artifacts.get(artKey);
					if (!tracked || workloadIdx - tracked.lastRefetch <= 10) continue;
					const probe = tracked.snippet.slice(0, 80);
					if (probe.length >= 20 && projText.includes(probe)) continue; // still verbatim in context

					const stubVisible = projText.includes("recall:[") && (stubbedEntryIds.has(tracked.entryId) || projText.includes(artKey));
					tracked.lastRefetch = workloadIdx;
					if (stubVisible) {
						// Tier 0 structural stub: schema/signature survives; 28% of references need deep lines.
						if (rng() < (opts.stubRecallNeedProb ?? STUB_RECALL_NEED_PROB)) {
							if (rng() < (opts.recallInlineFraction ?? RECALL_INLINE_FRACTION)) {
								step.recallSpan = [tracked.entryId, tracked.entryId];
								step.recallGrep = artKey.slice(0, 24);
							} else {
								elongatedTurns++;
								queue.unshift({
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
						const pRetain = (opts.proseRetainBase ?? PROSE_RETAIN_BASE) * Math.pow(opts.proseRetainDecay ?? PROSE_RETAIN_DECAY, Math.max(1, summaryDepth) - 1);
						if (rng() > pRetain) {
							elongatedTurns++;
							queue.unshift({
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
			if (parseError && opts.policy !== "baseline-none") meterParseFailures += 1;

			// Policy decision engine (observes ONLY the [m] trailer, like a real LLM agent)
			let curateArgsToRun: Record<string, unknown> | null = null;
			const pol = opts.policy;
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
					summaryGenOutputTokens += genTok;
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
			if (llmCall.crossedTierCliff) tierCliffTurns++;
			if (llmCall.spontaneousMiss) spontaneousMisses++;

			// Meter accuracy drift vs previous turn's reported ctx (non-estimate meters only)
			const meterMatches = Array.from(lastRawBlockText.matchAll(new RegExp(METER_RE.source, "g")));
			const lastMeter = meterMatches.length > 0 ? meterMatches[meterMatches.length - 1]! : null;
			if (lastMeter && !lastMeter[4]!.startsWith("~") && finalRealCtx > 0) {
				const reportedCtx = parseTok(lastMeter[4]!);
				const drift = Math.abs(reportedCtx - finalRealCtx) / finalRealCtx;
				if (drift > peakMeterDriftPct) peakMeterDriftPct = drift;
			}

			totalInputTokens += llmCall.totalInputTokens;
			totalCacheReadTokens += llmCall.usage.cacheRead;
			totalUncachedTokens += llmCall.uncachedTokens;
			totalOutputTokens += llmCall.usage.output;
			totalCostUsd += llmCall.usage.cost.total;
			finalRealCtx = llmCall.totalInputTokens;
			if (finalRealCtx > peakRealCtx) peakRealCtx = finalRealCtx;
			executedTurns++;

			// 4. Assistant message appended BEFORE tool execution (exact Pi AgentSession ordering)
			const callId = "call_" + turnNum;
			const assistantStopReason = step.injectUpstreamError ? "error" : "toolUse";
			const assistantMsg: AssistantMessage = {
				role: "assistant",
				api: currentModel.api as any,
				provider: currentModel.provider,
				model: currentModel.id,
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
											step.recallSpan && opts.policy !== "baseline-none"
												? "await tools.compact_context({ recall: [" + step.recallSpan[0] + ", " + step.recallSpan[1] + "] });"
												: "",
											step.codeOverride ?? "await tools." + step.toolName + "();",
										].filter(Boolean).join(" "),
									},
								},
							],
				stopReason: assistantStopReason as any,
				...(assistantStopReason === "error" ? { errorMessage: "upstream 503 overloaded" } : {}),
				usage: llmCall.usage,
				timestamp: clockMs + 100,
			};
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
				if (errBoundary?.entries?.length) applyDraftsToSessionManager(sm, errBoundary.entries, finalRealCtx);
				continue;
			}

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
				gateBlocks++;
				toolResultText = String(gateRes.reason ?? "Blocked by CURATE GATE");
				toolIsError = true;
			} else {
				const compactTool = toolsMap.get("compact_context");
				if (step.recallSpan && opts.policy !== "baseline-none" && compactTool) {
					const rRes = await compactTool.execute(
						"sub_recall_" + turnNum,
						{ recall: step.recallSpan, ...(step.recallGrep ? { grep: step.recallGrep } : {}) },
						undefined,
						undefined,
						ctx,
					);
					recallCalls++;
					const recalledTxt = String(rRes?.content?.[0]?.text ?? "").slice(0, 4_200);
					if (recalledTxt) {
						refetchInjectedTokens += Math.ceil(recalledTxt.length / cpt);
						toolResultText = recalledTxt + (toolResultText ? "\n" + toolResultText : "");
					}
				}
				if (curateArgsToRun && compactTool) {
					const cRes = await compactTool.execute("sub_compact_" + turnNum, curateArgsToRun, undefined, undefined, ctx);
					if (!cRes?.isError) {
						compactionsStaged++;
						const rep = curateArgsToRun.replaces as [number, number] | undefined;
						if (rep && rep[0] === rep[1] && !curateArgsToRun.summary) {
							tier0ZeroTokStubs++;
							stubbedEntryIds.add(rep[0]);
						} else if (Array.isArray(curateArgsToRun.edits)) {
							const edits = curateArgsToRun.edits as Array<{ replaces?: [number, number]; summary?: string }>;
							const allStubs = edits.every((e) => e.replaces && e.replaces[0] === e.replaces[1] && !e.summary);
							if (allStubs) {
								tier0ZeroTokStubs++;
								for (const e of edits) if (e.replaces) stubbedEntryIds.add(e.replaces[0]);
							} else {
								sawtoothRangeFolds++;
								summaryDepth++;
							}
						} else {
							sawtoothRangeFolds++;
							summaryDepth++;
						}
					}
				}
			}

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
			if (boundaryRes?.entries?.length) applyDraftsToSessionManager(sm, boundaryRes.entries, finalRealCtx);

			// Register produced artifacts with their bridge int-id (max #id from fresh meter tail)
			if (!step.isRecovery && step.producedArtifacts && step.producedArtifacts.length > 0 && toolResultText.length >= 1_200 && !toolIsError) {
				const afterProj = sm.buildSessionProjection().messages;
				let maxIntId = 0;
				for (let mi = afterProj.length - 1; mi >= 0; mi--) {
					const txt = JSON.stringify(afterProj[mi]);
					const mm = /#0\.\.(\d+)/.exec(txt);
					if (mm) { maxIntId = Number(mm[1]); break; }
				}
				for (const art of step.producedArtifacts) {
					artifacts.set(art, {
						key: art,
						snippet: toolResultText.slice(0, 3_200),
						entryId: maxIntId,
						turn: workloadIdx,
						lastRefetch: workloadIdx,
					});
				}
			}

			// 7. Native Pi emergency overflow compaction backstop
			if (finalRealCtx >= nativeEmergencyCeiling(currentModel)) {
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
						finalRealCtx,
					);
					nativeEmergencyCompactions++;
					summaryDepth += 2;
					await emit("session_compact", { type: "session_compact" });
				}
			}
		}

		const finalIssues = validateProjectedWireMessages(executedTurns + 1, sm.buildSessionProjection().messages);
		if (finalIssues.length > 0) wireIssues.push(...finalIssues);

		const sessionFile = sm.getSessionFile() ?? "";
		const origSteps = opts.steps.length;
		return {
			scenario: opts.scenario,
			policy: opts.policy,
			seed,
			turns: origSteps,
			executedTurns,
			elongatedTurns,
			elongationPct: origSteps > 0 ? Math.round((elongatedTurns / origSteps) * 1000) / 10 : 0,
			totalInputTokens,
			totalCacheReadTokens,
			totalUncachedTokens,
			totalOutputTokens,
			summaryGenOutputTokens,
			refetchInjectedTokens,
			cacheHitPct: totalInputTokens > 0 ? Math.round((totalCacheReadTokens / totalInputTokens) * 1000) / 10 : 0,
			totalCostUsd: Math.round(totalCostUsd * 1000) / 1000,
			costPerTurnUsd: executedTurns > 0 ? Math.round((totalCostUsd / executedTurns) * 10000) / 10000 : 0,
			costPerTaskStepUsd: origSteps > 0 ? Math.round((totalCostUsd / origSteps) * 10000) / 10000 : 0,
			peakRealCtx,
			finalRealCtx,
			peakMeterDriftPct: Math.round(peakMeterDriftPct * 1000) / 10,
			compactionsStaged,
			tier0ZeroTokStubs,
			sawtoothRangeFolds,
			recallCalls,
			gateBlocks,
			nativeEmergencyCompactions,
			tierCliffTurns,
			spontaneousMisses,
			systemPromptMutations,
			meterParseFailures,
			wireIssues,
			sessionFile,
		};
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


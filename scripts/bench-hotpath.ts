/**
 * Deterministic CPU & I/O microbenchmark for pi-sawtooth v5 Phase 1 Per-Turn Fast Path.
 *
 * Measures per-turn harness overhead across:
 *   1. NativeSessionBridge.syncFromSession (4 calls/turn: ensureManager + context + tool/meter + turn_end)
 *   2. VirtualPagingEngine.projectMessages (token estimation + LazySweep candidate analysis + checkpointing)
 *   3. OwnCacheLcpMeter.measure (message fingerprinting + own-cache LCP token scan)
 *
 * Compares at 50, 200, and 300 turns (~600 tok/turn -> ~180k tok at 300 turns):
 *   - Cold / Legacy (uncached message clones + full O(N) branch rebuild + immediate rent checkpoint writes)
 *   - Warm / Fast-Path (WeakMap token+fingerprint cache + 3-tier O(1)/O(delta) sync + turn-deduped dirty checkpoint)
 *
 * Usage:
 *   TMPDIR=/var/tmp npx tsx scripts/bench-hotpath.ts [--json]
 */

import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { NativeSessionBridge } from "../extensions/session-bridge.ts";
import {
	OwnCacheLcpMeter,
	VirtualPagingEngine,
	type PagingMessageLike,
	type PagingRuntimeInfo,
} from "../extensions/v4-paging.ts";

const TURN_SCALES = [50, 200, 300] as const;
const CONTEXT_WINDOW = 1_048_576;

interface ScaleBenchResult {
	turns: number;
	finalPromptTokens: number;
	cold: {
		totalMs: number;
		msPerTurn: number;
		syncMsPerTurn: number;
		pagingMsPerTurn: number;
		lcpMsPerTurn: number;
		contextCheckpointWrites: number;
		contextCheckpointBytes: number;
	};
	warm: {
		totalMs: number;
		msPerTurn: number;
		syncMsPerTurn: number;
		pagingMsPerTurn: number;
		lcpMsPerTurn: number;
		contextCheckpointWrites: number;
		contextCheckpointBytes: number;
	};
	speedupX: number;
	checkpointBytesReductionPct: number;
}

function resolveSafeTmpBase(): string {
	if (process.env.TMPDIR && existsSync(process.env.TMPDIR)) return process.env.TMPDIR;
	if (existsSync("/var/tmp")) return "/var/tmp";
	return tmpdir();
}

function buildDeterministicToolOutput(turn: number): string {
	const lines: string[] = [];
	const lineCount = 17 + (turn % 7) * 2;
	for (let i = 0; i < lineCount; i++) {
		lines.push(
			`src/module_${turn % 16}.ts:${i + 1}: export const metric_${turn}_${i} = "payload_block_${(turn * 31 + i * 17) % 9973}_0123456789abcdef";`,
		);
	}
	return lines.join("\n");
}

function makeUserMessage(turn: number, ts: number): UserMessage {
	return {
		role: "user",
		content: `[Turn ${turn}] Inspect module_${turn % 16}.ts invariants and verify regression assertions.`,
		timestamp: ts,
	};
}

function makeAssistantToolCall(turn: number, callId: string, promptEst: number, ts: number): AssistantMessage {
	const uncached = Math.min(promptEst, 1_200);
	const cacheRead = Math.max(0, promptEst - uncached);
	return {
		role: "assistant",
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		content: [
			{
				type: "thinking",
				thinking: `Analyzing module_${turn % 16}.ts call graph and checking invariants for step ${turn}.`,
			},
			{
				type: "toolCall",
				id: callId,
				name: "read",
				arguments: { path: `src/module_${turn % 16}.ts`, offset: 1, limit: 60 },
			},
		],
		stopReason: "toolUse",
		usage: {
			input: uncached,
			output: 95,
			cacheRead,
			cacheWrite: 0,
			totalTokens: promptEst + 95,
			cost: { input: 0.0036, output: 0.0014, cacheRead: 0.0024, cacheWrite: 0, total: 0.0074 },
		},
		timestamp: ts,
	};
}

function makeToolResult(callId: string, output: string, ts: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: callId,
		toolName: "read",
		content: [{ type: "text", text: output }],
		isError: false,
		timestamp: ts,
	};
}

function cloneMessagesUncached(msgs: readonly PagingMessageLike[]): PagingMessageLike[] {
	const out = new Array<PagingMessageLike>(msgs.length);
	for (let i = 0; i < msgs.length; i++) {
		const m = msgs[i]!;
		out[i] = {
			...m,
			content: Array.isArray(m.content) ? m.content.map((b) => (b && typeof b === "object" ? { ...b } : b)) : m.content,
		};
	}
	return out;
}

function runMode(turns: number, mode: "cold" | "warm"): ScaleBenchResult["cold"] & { finalPromptTokens: number } {
	const baseTmp = resolveSafeTmpBase();
	const root = mkdtempSync(join(baseTmp, `sawtooth-bench-hotpath-${mode}-${turns}-`));
	try {
		const sm = SessionManager.inMemory(root);
		const bridge = new NativeSessionBridge({
			sessionManager: sm,
			sessionDir: root,
			cwd: root,
			contextWindow: CONTEXT_WINDOW,
		});
		const paging = new VirtualPagingEngine(root, {
			schedulingPolicy: "lazysweep",
			hotWindowTurns: 8,
			minHotWindowTurns: 2,
		});
		const lcp = new OwnCacheLcpMeter();
		const activeMessages: PagingMessageLike[] = [];

		let syncMs = 0;
		let pagingMs = 0;
		let lcpMs = 0;
		let contextCheckpointWrites = 0;
		let contextCheckpointBytes = 0;
		let finalPromptTokens = 0;
		let baseTs = 1_798_000_000_000;

		const forceFullRebuildSync = () => {
			// Force O(N) rebuild matching pre-Phase-1.2 syncFromSession behavior on every invocation.
			const fresh = new NativeSessionBridge({
				sessionManager: sm,
				sessionDir: root,
				cwd: root,
				contextWindow: CONTEXT_WINDOW,
			});
			return fresh.meta.turn;
		};

		for (let t = 1; t <= turns; t++) {
			if (t === 1 || t % 5 === 0) {
				const u = makeUserMessage(t, (baseTs += 1_000));
				sm.appendMessage(u);
				activeMessages.push(u as unknown as PagingMessageLike);
			}

			// 1) before_agent_start + 2) ensureManager + 3) context syncFromSession calls
			const tSyncStart1 = performance.now();
			if (mode === "warm") {
				bridge.syncFromSession(sm); // Tier 2 O(delta) or Tier 1 O(1)
				bridge.syncFromSession(sm); // Tier 1 O(1)
				bridge.syncFromSession(sm); // Tier 1 O(1)
			} else {
				forceFullRebuildSync();
				forceFullRebuildSync();
				forceFullRebuildSync();
			}
			syncMs += performance.now() - tSyncStart1;

			// Context event: projectMessages + OwnCacheLcpMeter.measure
			const inputMsgs = mode === "warm" ? activeMessages : cloneMessagesUncached(activeMessages);
			const cpBeforeMtime = existsSync(paging.checkpointPath) ? statSync(paging.checkpointPath).mtimeMs : -1;
			const runtime: PagingRuntimeInfo =
				mode === "warm"
					? {
							contextWindow: CONTEXT_WINDOW,
							cachePriceRatio: 0.1,
							cacheWriteMultiplier: 1.25,
							headSnapshotCache: false,
							turn: t,
							deferRentCheckpoint: true,
						}
					: {
							contextWindow: CONTEXT_WINDOW,
							cachePriceRatio: 0.1,
							cacheWriteMultiplier: 1.25,
							headSnapshotCache: false,
						};

			const tPageStart = performance.now();
			const proj = paging.projectMessages(inputMsgs, runtime);
			pagingMs += performance.now() - tPageStart;

			if (existsSync(paging.checkpointPath)) {
				const st = statSync(paging.checkpointPath);
				if (st.mtimeMs !== cpBeforeMtime || proj.didFlush || mode === "cold") {
					if (proj.didFlush || (mode === "cold" && proj.gateDecision.reason === "rent_accruing")) {
						contextCheckpointWrites += 1;
						contextCheckpointBytes += st.size;
					}
				}
			}

			const lcpInput = mode === "warm" ? proj.messages : cloneMessagesUncached(proj.messages);
			const tLcpStart = performance.now();
			const lcpRes = lcp.measure(lcpInput, { headSnapshotCache: false });
			lcpMs += performance.now() - tLcpStart;
			finalPromptTokens = lcpRes.promptTokens;

			// Execute tool & append assistant + toolResult (outside context measurement, except turn_end sync)
			const callId = `tc_${t}`;
			const rawOut = buildDeterministicToolOutput(t);
			paging.recordAndWrapToolResult({
				toolCallId: callId,
				toolName: "read",
				input: { path: `src/module_${t % 16}.ts` },
				content: [{ type: "text", text: rawOut }],
			});

			const aMsg = makeAssistantToolCall(t, callId, Math.max(1_500, finalPromptTokens), (baseTs += 1_000));
			const trMsg = makeToolResult(callId, rawOut, (baseTs += 500));
			sm.appendMessage(aMsg);
			sm.appendMessage(trMsg);
			activeMessages.push(aMsg as unknown as PagingMessageLike, trMsg as unknown as PagingMessageLike);

			// 4) turn_end syncFromSession
			const tSyncStart2 = performance.now();
			if (mode === "warm") {
				bridge.syncFromSession(sm); // Tier 2 O(delta)
			} else {
				forceFullRebuildSync();
			}
			syncMs += performance.now() - tSyncStart2;
		}

		if (mode === "warm") {
			paging.flushCheckpointIfDirty();
		}

		const totalMs = syncMs + pagingMs + lcpMs;
		return {
			totalMs,
			msPerTurn: totalMs / turns,
			syncMsPerTurn: syncMs / turns,
			pagingMsPerTurn: pagingMs / turns,
			lcpMsPerTurn: lcpMs / turns,
			contextCheckpointWrites,
			contextCheckpointBytes,
			finalPromptTokens,
		};
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

export function runHotpathBenchmarks(): ScaleBenchResult[] {
	// JIT warm-up run (discarded)
	runMode(20, "cold");
	runMode(20, "warm");

	const results: ScaleBenchResult[] = [];
	for (const turns of TURN_SCALES) {
		const cold = runMode(turns, "cold");
		const warm = runMode(turns, "warm");
		const speedupX = warm.totalMs > 0 ? cold.totalMs / warm.totalMs : 0;
		const checkpointBytesReductionPct =
			cold.contextCheckpointBytes > 0
				? ((cold.contextCheckpointBytes - warm.contextCheckpointBytes) / cold.contextCheckpointBytes) * 100
				: 0;

		results.push({
			turns,
			finalPromptTokens: warm.finalPromptTokens,
			cold: {
				totalMs: Number(cold.totalMs.toFixed(2)),
				msPerTurn: Number(cold.msPerTurn.toFixed(3)),
				syncMsPerTurn: Number(cold.syncMsPerTurn.toFixed(3)),
				pagingMsPerTurn: Number(cold.pagingMsPerTurn.toFixed(3)),
				lcpMsPerTurn: Number(cold.lcpMsPerTurn.toFixed(3)),
				contextCheckpointWrites: cold.contextCheckpointWrites,
				contextCheckpointBytes: cold.contextCheckpointBytes,
			},
			warm: {
				totalMs: Number(warm.totalMs.toFixed(2)),
				msPerTurn: Number(warm.msPerTurn.toFixed(3)),
				syncMsPerTurn: Number(warm.syncMsPerTurn.toFixed(3)),
				pagingMsPerTurn: Number(warm.pagingMsPerTurn.toFixed(3)),
				lcpMsPerTurn: Number(warm.lcpMsPerTurn.toFixed(3)),
				contextCheckpointWrites: warm.contextCheckpointWrites,
				contextCheckpointBytes: warm.contextCheckpointBytes,
			},
			speedupX: Number(speedupX.toFixed(2)),
			checkpointBytesReductionPct: Number(checkpointBytesReductionPct.toFixed(1)),
		});
	}
	return results;
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
	const results = runHotpathBenchmarks();
	if (process.argv.includes("--json")) {
		console.log(JSON.stringify({ phase1Hotpath: results }, null, 2));
	} else {
		console.log("=== pi-sawtooth v5 Phase 1 Hot-Path Benchmark (syncFromSession + projectMessages + OwnCacheLcpMeter) ===");
		console.log(
			"Turns | PromptTok | Cold ms/turn (sync / page / lcp) | Warm ms/turn (sync / page / lcp) | Speedup | Context CP Bytes (Cold -> Warm)",
		);
		console.log("-".repeat(126));
		for (const r of results) {
			const coldDetail = `${r.cold.msPerTurn.toFixed(3)} (${r.cold.syncMsPerTurn.toFixed(3)} / ${r.cold.pagingMsPerTurn.toFixed(3)} / ${r.cold.lcpMsPerTurn.toFixed(3)})`;
			const warmDetail = `${r.warm.msPerTurn.toFixed(3)} (${r.warm.syncMsPerTurn.toFixed(3)} / ${r.warm.pagingMsPerTurn.toFixed(3)} / ${r.warm.lcpMsPerTurn.toFixed(3)})`;
			const cpStr = `${(r.cold.contextCheckpointBytes / 1024).toFixed(1)}KB (${r.cold.contextCheckpointWrites}w) -> ${(r.warm.contextCheckpointBytes / 1024).toFixed(1)}KB (${r.warm.contextCheckpointWrites}w) [-${r.checkpointBytesReductionPct.toFixed(1)}%]`;
			console.log(
				`${String(r.turns).padStart(5)} | ${String(r.finalPromptTokens).padStart(9)} | ${coldDetail.padEnd(32)} | ${warmDetail.padEnd(32)} | ${(`${r.speedupX.toFixed(2)}x`).padStart(7)} | ${cpStr}`,
			);
		}
	}
}

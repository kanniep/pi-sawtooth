#!/usr/bin/env node
/**
 * Tier 1 Counterfactual Replay Benchmark (MEASUREMENT.md):
 * Replays v4.2 (fixed_horizon) vs v4.3 (LazySweep) vs no-paging vs exact hindsight DP OPT
 * on immutable real recorded traces (test/fixtures/hindcast-real-v3.jsonl) and synthetic
 * tool-heavy coding sessions across provider cache geometries (LCP & head-snapshot).
 *
 * Cost = $0, LLM variance = 0%.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	estimateMessageTokens,
	OwnCacheLcpMeter,
	VirtualPagingEngine,
	type PagingMessageLike,
	type PagingSchedulingPolicy,
} from "../extensions/v4-paging.ts";
import {
	computeFramesCacheAttribution,
	computeHindsightOptimalFullSweepDP,
	type CallCacheSample,
	type DeadSegmentStep,
} from "./metrics.ts";

interface ProviderRegime {
	name: string;
	contextWindow: number;
	cacheReadRatio: number;
	cacheWriteMultiplier: number;
	headSnapshotCache: boolean;
	inputPricePerM: number;
}

const REGIMES: ProviderRegime[] = [
	{ name: "Claude-5m (LCP 0.10x/1.25x, 200k)", contextWindow: 200_000, cacheReadRatio: 0.10, cacheWriteMultiplier: 1.25, headSnapshotCache: false, inputPricePerM: 3.0 },
	{ name: "OpenAI/Sol (LCP 0.05x/1.0x, 200k)", contextWindow: 200_000, cacheReadRatio: 0.05, cacheWriteMultiplier: 1.0, headSnapshotCache: false, inputPricePerM: 2.5 },
	{ name: "Qwen4-Max (LCP 0.05x/1.0x, 1M)", contextWindow: 1_000_000, cacheReadRatio: 0.05, cacheWriteMultiplier: 1.0, headSnapshotCache: false, inputPricePerM: 1.6 },
	{ name: "DeepSeek-v4.1 (LCP 0.02x/1.0x, 128k)", contextWindow: 128_000, cacheReadRatio: 0.02, cacheWriteMultiplier: 1.0, headSnapshotCache: false, inputPricePerM: 0.28 },
	{ name: "Gemini-4-Neon (HeadSnap 0.05x, 1M)", contextWindow: 1_048_576, cacheReadRatio: 0.05, cacheWriteMultiplier: 1.0, headSnapshotCache: true, inputPricePerM: 2.0 },
];

interface ReplayTurn {
	messages: PagingMessageLike[];
	toolInputs: Record<string, Record<string, unknown>>;
	outputTokens: number;
}

function loadRealHindcastTurns(fixturePath: string): ReplayTurn[] {
	const raw = readFileSync(fixturePath, "utf8").split("\n").filter(Boolean);
	const turns: ReplayTurn[] = [];
	let cur: PagingMessageLike[] = [];
	let curInputs: Record<string, Record<string, unknown>> = {};
	const callArgsById = new Map<string, Record<string, unknown>>();
	let toolSeq = 0;
	for (const line of raw) {
		let rec: Record<string, unknown>;
		try {
			rec = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (rec.type !== "message" || !rec.message || typeof rec.message !== "object") continue;
		const m = rec.message as Record<string, unknown>;
		const role = typeof m.role === "string" ? m.role : "";
		if (role !== "user" && role !== "assistant" && role !== "toolResult") continue;
		if (role === "assistant" && Array.isArray(m.content)) {
			for (const blk of m.content as Array<Record<string, unknown>>) {
				if (blk && blk.type === "toolCall" && typeof blk.id === "string") {
					const args = blk.arguments && typeof blk.arguments === "object" ? (blk.arguments as Record<string, unknown>) : { callId: blk.id };
					callArgsById.set(blk.id, args);
				}
			}
		}
		const tcId = typeof m.toolCallId === "string" ? m.toolCallId : role === "toolResult" ? `real_tc_${++toolSeq}` : undefined;
		const msg: PagingMessageLike = {
			role,
			content: m.content,
			toolCallId: tcId,
			toolName: typeof m.toolName === "string" ? m.toolName : role === "toolResult" ? "tool" : undefined,
			isError: m.isError === true,
		};
		if (tcId) curInputs[tcId] = callArgsById.get(tcId) ?? { path: `call_${tcId}` };
		cur.push(msg);
		if (role === "assistant") {
			const usage = (m.usage ?? {}) as { output?: number };
			turns.push({ messages: cur, toolInputs: curInputs, outputTokens: Math.max(200, usage.output ?? 600) });
			cur = [];
			curInputs = {};
		}
	}
	if (cur.length > 0 && turns.length > 0) {
		turns[turns.length - 1]!.messages.push(...cur);
	}
	return turns;
}

function buildToolHeavyCodingTurns(turnCount: number, seed = 42): ReplayTurn[] {
	let s = seed >>> 0;
	const rand = () => {
		s = (1664525 * s + 1013904223) >>> 0;
		return s / 4294967296;
	};
	const turns: ReplayTurn[] = [];
	for (let t = 0; t < turnCount; t++) {
		const msgs: PagingMessageLike[] = [];
		if (t === 0 || t % 15 === 0) {
			msgs.push({ role: "user", content: `Milestone ${Math.floor(t / 15) + 1}: implement and verify module_${t}.ts` });
		}
		msgs.push({ role: "assistant", content: `Inspecting module_${t}.ts and running targeted checks.` + " detail".repeat(40) });
		const r = rand();
		const isErr = r < 0.08;
		// Mix of bulky file reads / grep / test logs (2k-16k tokens) and small edits
		const lines = isErr ? 45 : r < 0.35 ? 240 : r < 0.70 ? 110 : 18;
		const payload = Array.from(
			{ length: lines },
			(_, i) => `L${t}_${i}: export function fn_${t}_${i}(x: number) { return x * ${(i % 7) + 1}; } // ${"payload_".repeat(6)}`,
		).join("\n") + (isErr ? "\ncommand exited with code 1" : "");
		msgs.push({
			role: "toolResult",
			toolCallId: `sim_tc_${t}`,
			toolName: isErr ? "bash" : r < 0.6 ? "read" : "grep",
			content: [{ type: "text", text: payload }],
			isError: isErr,
		});
		turns.push({ messages: msgs, toolInputs: { [`sim_tc_${t}`]: isErr ? { command: `npm test -- case_${t}` } : { path: `src/module_${t}.ts` } }, outputTokens: 700 + Math.round(rand() * 500) });
	}
	return turns;
}

interface PolicyReplayResult {
	policy: string;
	inputCostUsd: number;
	inputEquivTokens: number;
	flushes: number;
	foldedItems: number;
	tokenCacheHitPct: number;
	rewriteSpendSharePct: number;
	prefillQuadWorkB: number;
	decodeKvAreaB: number;
	peakCtxK: number;
}

function replayPolicy(
	turns: readonly ReplayTurn[],
	regime: ProviderRegime,
	mode: "none" | PagingSchedulingPolicy,
): PolicyReplayResult {
	const dir = mkdtempSync(join(tmpdir(), `replay-${mode}-`));
	try {
		const eng = mode === "none" ? null : new VirtualPagingEngine(dir, { schedulingPolicy: mode });
		const lcp = new OwnCacheLcpMeter();
		const history: PagingMessageLike[] = [];
		const calls: CallCacheSample[] = [];
		let peakCtx = 0;
		let flushes = 0;
		let foldedItems = 0;

		for (const turn of turns) {
			for (const msg of turn.messages) {
				if (eng && msg.role === "toolResult" && msg.toolCallId) {
					eng.recordAndWrapToolResult({
						toolCallId: msg.toolCallId,
						toolName: msg.toolName ?? "tool",
						input: turn.toolInputs[msg.toolCallId],
						content: msg.content,
						isError: msg.isError,
					});
				}
				history.push(msg);
			}

			let projected: readonly PagingMessageLike[] = history;
			let mutatedThisCall = false;
			if (eng) {
				const res = eng.projectMessages(history, {
					contextWindow: regime.contextWindow,
					cachePriceRatio: regime.cacheReadRatio,
					cacheWriteMultiplier: regime.cacheWriteMultiplier,
					headSnapshotCache: regime.headSnapshotCache,
				});
				projected = res.messages;
				if (res.didFlush) {
					flushes += 1;
					foldedItems += res.foldedInBatch;
					mutatedThisCall = true;
				}
			}

			const m = lcp.measure(projected, { headSnapshotCache: regime.headSnapshotCache });
			const totalTok = m.promptTokens;
			if (totalTok > peakCtx) peakCtx = totalTok;
			const cacheRead = Math.min(totalTok, m.lcpTokens);
			const uncached = Math.max(0, totalTok - cacheRead);
			const isExplicit = regime.cacheWriteMultiplier > 1.0;
			const cacheWrite = isExplicit ? uncached : 0;
			const input = isExplicit ? 0 : uncached;
			calls.push({
				input,
				cacheRead,
				cacheWrite,
				output: turn.outputTokens,
				expectedWarmPrefixTokens: calls.length > 0 ? calls[calls.length - 1]!.input + calls[calls.length - 1]!.cacheRead + calls[calls.length - 1]!.cacheWrite : 0,
				prefixMutatedByClient: mutatedThisCall,
			});
		}

		const attr = computeFramesCacheAttribution(calls, {
			cacheReadRatio: regime.cacheReadRatio,
			cacheWriteMultiplier: regime.cacheWriteMultiplier,
		});
		const inputEquivTokens = calls.reduce(
			(s, c) => s + c.input + regime.cacheWriteMultiplier * c.cacheWrite + regime.cacheReadRatio * c.cacheRead,
			0,
		);
		const inputCostUsd = (inputEquivTokens / 1_000_000) * regime.inputPricePerM;

		return {
			policy: mode,
			inputCostUsd: Math.round(inputCostUsd * 1000) / 1000,
			inputEquivTokens: Math.round(inputEquivTokens),
			flushes,
			foldedItems,
			tokenCacheHitPct: attr.tokenCacheHitPct ?? 0,
			rewriteSpendSharePct: attr.rewriteSpendSharePct ?? 0,
			prefillQuadWorkB: Math.round(attr.prefillQuadWork / 1e7) / 100,
			decodeKvAreaB: Math.round(attr.decodeKvArea / 1e7) / 100,
			peakCtxK: Math.round(peakCtx / 100) / 10,
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function runScenario(label: string, turns: readonly ReplayTurn[]): void {
	console.log(`\n=== ${label} (${turns.length} turns) ===`);
	console.log(
		["Regime", "None $", "v4.2 $", "v4.3 $", "v4.3 vs v4.2", "v4.3 vs None", "Flushes(4.2/4.3)", "rw$%(4.2/4.3)", "PrefillQuad Δ", "DecodeKV Δ"].join(" | "),
	);
	for (const reg of REGIMES) {
		const rNone = replayPolicy(turns, reg, "none");
		const r42 = replayPolicy(turns, reg, "fixed_horizon");
		const r43 = replayPolicy(turns, reg, "lazysweep");
		const d42 = r42.inputEquivTokens > 0 ? ((r43.inputEquivTokens / r42.inputEquivTokens - 1) * 100).toFixed(1) + "%" : "0.0%";
		const dNone = rNone.inputEquivTokens > 0 ? ((r43.inputEquivTokens / rNone.inputEquivTokens - 1) * 100).toFixed(1) + "%" : "0.0%";
		const dQuad = r42.prefillQuadWorkB > 0 ? ((r43.prefillQuadWorkB / r42.prefillQuadWorkB - 1) * 100).toFixed(1) + "%" : "0.0%";
		const dDec = r42.decodeKvAreaB > 0 ? ((r43.decodeKvAreaB / r42.decodeKvAreaB - 1) * 100).toFixed(1) + "%" : "0.0%";
		console.log(
			[
				reg.name.padEnd(36),
				"$" + rNone.inputCostUsd.toFixed(3),
				"$" + r42.inputCostUsd.toFixed(3),
				"$" + r43.inputCostUsd.toFixed(3),
				d42.padStart(8),
				dNone.padStart(8),
				`${r42.flushes}/${r43.flushes}`.padStart(7),
				`${r42.rewriteSpendSharePct}%/${r43.rewriteSpendSharePct}%`,
				dQuad.padStart(7),
				dDec.padStart(7),
			].join(" | "),
		);
	}
}

const realTurns = loadRealHindcastTurns("test/fixtures/hindcast-real-v3.jsonl");
const toolHeavy120 = buildToolHeavyCodingTurns(120, 42);
const toolHeavy40 = buildToolHeavyCodingTurns(40, 7);

runScenario("1. Real Recorded Trace (test/fixtures/hindcast-real-v3.jsonl)", realTurns);
runScenario("2. Tool-Heavy Coding (120 turns, seed=42)", toolHeavy120);
runScenario("3. Medium Coding Session (40 turns, seed=7)", toolHeavy40);

// Also report exact O(T^2) DP OPT optimality gap on the 120-turn trace dead-segment stream
const dpSteps: DeadSegmentStep[] = [];
let liveAcc = 4_000;
for (const turn of toolHeavy120) {
	let deadTok = 0;
	for (const m of turn.messages) {
		if (m.role === "toolResult" && !m.isError) deadTok += Math.max(0, estimateMessageTokens(m) - 35);
		else liveAcc += estimateMessageTokens(m);
	}
	dpSteps.push({ newDeadTokens: deadTok, liveTokens: liveAcc });
}
console.log("\n=== 4. Exact O(T^2) Hindsight DP Optimality Gap (120-turn dead-segment stream) ===");
for (const reg of REGIMES) {
	const dp = computeHindsightOptimalFullSweepDP(dpSteps, { cacheReadRatio: reg.cacheReadRatio, cacheWriteMultiplier: reg.cacheWriteMultiplier });
	const savingsVsNever = ((1 - dp.lazySweepCostTokens / dp.neverSweepCostTokens) * 100).toFixed(1);
	console.log(
		`${reg.name.padEnd(36)} | OPT=${Math.round(dp.optCostTokens / 1e3)}k | LazySweep=${Math.round(dp.lazySweepCostTokens / 1e3)}k (gap +${dp.lazySweepOptimalityGapPct}%, ${dp.lazySweepTurns.length} sweeps vs OPT ${dp.optSweepTurns.length}) | vs NeverSweep: -${savingsVsNever}%`,
	);
}

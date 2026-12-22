#!/usr/bin/env node
/**
 * Tier 1 Counterfactual Replay Benchmark (MEASUREMENT.md):
 * Replays v4.2 (fixed_horizon) vs v4.3 (LazySweep) vs no-paging vs exact hindsight DP OPT
 * on immutable real recorded traces (test/fixtures/hindcast-real-v3.jsonl) and synthetic
 * tool-heavy coding sessions across provider cache geometries (LCP & head-snapshot).
 *
 * Cost = $0, LLM variance = 0%.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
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
		const sigCache = new WeakMap<PagingMessageLike, { sig: string; tokens: number }>();
		const getSig = (m: PagingMessageLike) => {
			let e = sigCache.get(m);
			if (!e) {
				e = {
					sig: JSON.stringify({ role: m.role, toolCallId: m.toolCallId, content: m.content }),
					tokens: estimateMessageTokens(m, 3.8),
				};
				sigCache.set(m, e);
			}
			return e;
		};
		let prevSigs: string[] = [];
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

			let totalTok = 0;
			const curSigs: string[] = new Array(projected.length);
			const curToks: number[] = new Array(projected.length);
			for (let i = 0; i < projected.length; i++) {
				const e = getSig(projected[i]!);
				curSigs[i] = e.sig;
				curToks[i] = e.tokens;
				totalTok += e.tokens;
			}
			let matchCount = 0;
			const lim = Math.min(prevSigs.length, curSigs.length);
			while (matchCount < lim && prevSigs[matchCount] === curSigs[matchCount]) matchCount += 1;
			const prefixBroken = prevSigs.length > 0 && matchCount < prevSigs.length;
			let lcpTok = 0;
			if (!(regime.headSnapshotCache && prefixBroken)) {
				for (let i = 0; i < matchCount; i++) lcpTok += curToks[i]!;
			}
			prevSigs = curSigs;
			if (totalTok > peakCtx) peakCtx = totalTok;
			const cacheRead = Math.min(totalTok, lcpTok);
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

interface ScenarioRegimeMetric {
	regime: string;
	none: PolicyReplayResult;
	v42: PolicyReplayResult;
	v43: PolicyReplayResult;
	delta42Pct: number;
	deltaNonePct: number;
	prefillDeltaPct: number;
	decodeDeltaPct: number;
}

interface ScenarioMetric {
	label: string;
	turns: number;
	regimes: ScenarioRegimeMetric[];
}

function runScenario(label: string, turns: readonly ReplayTurn[], emitText = true): ScenarioMetric {
	if (emitText) {
		console.log(`\n=== ${label} (${turns.length} turns) ===`);
		console.log(
			["Regime", "None $", "v4.2 $", "v4.3 $", "v4.3 vs v4.2", "v4.3 vs None", "Flushes(4.2/4.3)", "rw$%(4.2/4.3)", "PrefillQuad Δ", "DecodeKV Δ"].join(" | "),
		);
	}
	const regimes: ScenarioRegimeMetric[] = [];
	for (const reg of REGIMES) {
		const rNone = replayPolicy(turns, reg, "none");
		const r42 = replayPolicy(turns, reg, "fixed_horizon");
		const r43 = replayPolicy(turns, reg, "lazysweep");
		const pct = (a: number, b: number): number => (b > 0 ? ((a / b - 1) * 100) : 0);
		const delta42Pct = pct(r43.inputEquivTokens, r42.inputEquivTokens);
		const deltaNonePct = pct(r43.inputEquivTokens, rNone.inputEquivTokens);
		const prefillDeltaPct = pct(r43.prefillQuadWorkB, r42.prefillQuadWorkB);
		const decodeDeltaPct = pct(r43.decodeKvAreaB, r42.decodeKvAreaB);
		regimes.push({ regime: reg.name, none: rNone, v42: r42, v43: r43, delta42Pct, deltaNonePct, prefillDeltaPct, decodeDeltaPct });
		if (emitText) {
			console.log(
				[
					reg.name.padEnd(36),
					"$" + rNone.inputCostUsd.toFixed(3),
					"$" + r42.inputCostUsd.toFixed(3),
					"$" + r43.inputCostUsd.toFixed(3),
					delta42Pct.toFixed(1) + "%",
					deltaNonePct.toFixed(1) + "%",
					`${r42.flushes}/${r43.flushes}`.padStart(7),
					`${r42.rewriteSpendSharePct}%/${r43.rewriteSpendSharePct}%`,
					prefillDeltaPct.toFixed(1) + "%",
					decodeDeltaPct.toFixed(1) + "%",
				].join(" | "),
			);
		}
	}
	return { label, turns: turns.length, regimes };
}

function collectJsonlFiles(dir: string, out: Array<{ path: string; size: number; mtimeMs: number }> = []): Array<{ path: string; size: number; mtimeMs: number }> {
	for (const ent of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, ent.name);
		if (ent.isDirectory()) collectJsonlFiles(p, out);
		else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
			const st = statSync(p);
			if (st.size >= 50_000 && st.size <= 5_000_000) out.push({ path: p, size: st.size, mtimeMs: st.mtimeMs });
		}
	}
	return out;
}

function quantile(sorted: readonly number[], q: number): number {
	if (sorted.length === 0) return 0;
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))));
	return sorted[idx]!;
}

function twoSidedSignTestP(wins: number, losses: number): number {
	const n = wins + losses;
	if (n === 0) return 1;
	const k = Math.min(wins, losses);
	// Exact binomial tail sum 2 * sum_{i=0..k} C(n, i) / 2^n
	let log2Pow = n;
	let prob = 0;
	let comb = 1;
	for (let i = 0; i <= k; i++) {
		if (i > 0) comb = (comb * (n - i + 1)) / i;
		prob += comb / 2 ** log2Pow;
	}
	return Math.min(1, 2 * prob);
}

function runCorpusReplay(corpusDir: string, limit: number): void {
	const files = collectJsonlFiles(corpusDir).sort((a, b) => b.mtimeMs - a.mtimeMs);
	const sessions: Array<{ name: string; turns: ReplayTurn[]; toolCount: number }> = [];
	for (const f of files) {
		if (sessions.length >= limit) break;
		const turns = loadRealHindcastTurns(f.path);
		const toolCount = turns.reduce((s, t) => s + t.messages.filter((m) => m.role === "toolResult").length, 0);
		if (turns.length < 15 || turns.length > 250 || toolCount < 10) continue;
		sessions.push({ name: f.path.split("/").slice(-2).join("/"), turns, toolCount });
	}
	const shortN = sessions.filter((s) => s.turns.length < 40).length;
	const medN = sessions.filter((s) => s.turns.length >= 40 && s.turns.length < 80).length;
	const longN = sessions.filter((s) => s.turns.length >= 80).length;
	console.log(`\n=== Real Session Corpus Replay (${sessions.length} sessions: ${shortN} short <40t, ${medN} med 40-79t, ${longN} long 80+t) ===`);
	console.log(["Regime", "Tot None", "Tot v4.2", "Tot v4.3", "Weighted Δ", "Median Δ", "P10 / P90", "W / T / L", "Sign p", "Active(4.2/4.3)"].join(" | "));
	for (const reg of REGIMES) {
		let totNone = 0, tot42 = 0, tot43 = 0;
		let wins = 0, ties = 0, losses = 0;
		let act42 = 0, act43 = 0;
		const deltas: number[] = [];
		const byBucket: Record<string, { d42: number; d43: number; n: number; w: number; l: number }> = {
			short: { d42: 0, d43: 0, n: 0, w: 0, l: 0 },
			med: { d42: 0, d43: 0, n: 0, w: 0, l: 0 },
			long: { d42: 0, d43: 0, n: 0, w: 0, l: 0 },
		};
		for (const s of sessions) {
			const rNone = replayPolicy(s.turns, reg, "none");
			const r42 = replayPolicy(s.turns, reg, "fixed_horizon");
			const r43 = replayPolicy(s.turns, reg, "lazysweep");
			totNone += rNone.inputCostUsd;
			tot42 += r42.inputCostUsd;
			tot43 += r43.inputCostUsd;
			if (r42.flushes > 0) act42 += 1;
			if (r43.flushes > 0) act43 += 1;
			const pct = r42.inputEquivTokens > 0 ? (r43.inputEquivTokens / r42.inputEquivTokens - 1) * 100 : 0;
			deltas.push(pct);
			const b = s.turns.length < 40 ? byBucket.short! : s.turns.length < 80 ? byBucket.med! : byBucket.long!;
			b.d42 += r42.inputCostUsd;
			b.d43 += r43.inputCostUsd;
			b.n += 1;
			if (pct < -0.05) { wins += 1; b.w += 1; }
			else if (pct > 0.05) { losses += 1; b.l += 1; }
			else ties += 1;
		}
		const sorted = [...deltas].sort((a, b) => a - b);
		const wDelta = tot42 > 0 ? ((tot43 / tot42 - 1) * 100).toFixed(2) + "%" : "0.00%";
		const med = quantile(sorted, 0.5).toFixed(2) + "%";
		const p10 = quantile(sorted, 0.1).toFixed(1) + "%";
		const p90 = quantile(sorted, 0.9).toFixed(1) + "%";
		const pVal = twoSidedSignTestP(wins, losses);
		console.log(
			[
				reg.name.padEnd(36),
				"$" + totNone.toFixed(2).padStart(6),
				"$" + tot42.toFixed(2).padStart(6),
				"$" + tot43.toFixed(2).padStart(6),
				wDelta.padStart(8),
				med.padStart(8),
				`${p10}/${p90}`.padStart(12),
				`${wins}/${ties}/${losses}`.padStart(9),
				(pVal < 0.001 ? "<0.001" : pVal.toFixed(3)).padStart(6),
				`${act42}/${act43}`.padStart(7),
			].join(" | "),
		);
		const bLine = (["short", "med", "long"] as const)
			.map((k) => {
				const b = byBucket[k]!;
				const d = b.d42 > 0 ? ((b.d43 / b.d42 - 1) * 100).toFixed(2) : "0.00";
				return `${k}(n=${b.n}): ${d}% (${b.w}W/${b.l}L)`;
			})
			.join(" | ");
		console.log(`   └─ ${bLine}`);
	}
}

const corpusIdx = process.argv.indexOf("--corpus");
if (corpusIdx >= 0 && process.argv[corpusIdx + 1]) {
	const limIdx = process.argv.indexOf("--limit");
	const limit = limIdx >= 0 ? Math.max(1, Number(process.argv[limIdx + 1]) || 40) : 40;
	runCorpusReplay(process.argv[corpusIdx + 1]!, limit);
	process.exit(0);
}

const asJson = process.argv.includes("--json");
const realTurns = loadRealHindcastTurns("test/fixtures/hindcast-real-v3.jsonl");
const toolHeavy120 = buildToolHeavyCodingTurns(120, 42);
const toolHeavy40 = buildToolHeavyCodingTurns(40, 7);

const scenarios = [
	runScenario("1. Real Recorded Trace (test/fixtures/hindcast-real-v3.jsonl)", realTurns, !asJson),
	runScenario("2. Tool-Heavy Coding (120 turns, seed=42)", toolHeavy120, !asJson),
	runScenario("3. Medium Coding Session (40 turns, seed=7)", toolHeavy40, !asJson),
];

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
if (!asJson) console.log("\n=== 4. Exact O(T^2) Hindsight DP Optimality Gap (120-turn dead-segment stream) ===");
const dpMetrics = REGIMES.map((reg) => {
	const dp = computeHindsightOptimalFullSweepDP(dpSteps, { cacheReadRatio: reg.cacheReadRatio, cacheWriteMultiplier: reg.cacheWriteMultiplier });
	const savingsVsNeverPct = (1 - dp.lazySweepCostTokens / dp.neverSweepCostTokens) * 100;
	if (!asJson) {
		console.log(
			`${reg.name.padEnd(36)} | OPT=${Math.round(dp.optCostTokens / 1e3)}k | LazySweep=${Math.round(dp.lazySweepCostTokens / 1e3)}k (gap +${dp.lazySweepOptimalityGapPct}%, ${dp.lazySweepTurns.length} sweeps vs OPT ${dp.optSweepTurns.length}) | vs NeverSweep: -${savingsVsNeverPct.toFixed(1)}%`,
		);
	}
	return {
		regime: reg.name,
		optCostTokens: dp.optCostTokens,
		lazySweepCostTokens: dp.lazySweepCostTokens,
		lazySweepOptimalityGapPct: dp.lazySweepOptimalityGapPct,
		sweeps43: dp.lazySweepTurns.length,
		sweepsOpt: dp.optSweepTurns.length,
		savingsVsNeverPct: Math.round(savingsVsNeverPct * 100) / 100,
	};
});
if (asJson) console.log(JSON.stringify({ scenarios, dp: dpMetrics }, null, 2));

#!/usr/bin/env node
/**
 * Experiment D — offline knob sweep of the SHIPPING LazySweep gate (extensions/paging-gate.ts).
 *
 * Goal: erase the +2-3% v4.3(lazysweep)-vs-v4.2(fixed_horizon) input-cost regression on the
 * REAL VirtualPagingEngine gate, robustly across 3 scenarios x 5 provider cache geometries.
 * Cost = $0, LLM variance = 0%, deterministic. Faithful clone of scripts/replay-lazysweep.ts
 * replayPolicy (LCP cost + wire-issue detection), parameterized by PagingConfig.
 *
 * ADOPTION RULE (no N=1 overfit): a candidate is adoptable only if, vs the current default
 * lazysweep config, it (a) has wireIssues==0 on every scenario x regime, (b) does not regress
 * ANY scenario's aggregate cost, (c) strictly improves the grand total, and (d) matches or beats
 * fixed_horizon (v4.2) on the two regression scenarios (real-94 + tool-heavy-120). Otherwise we
 * report the current default as near-optimal and adopt nothing.
 *
 * Usage: node scripts/sweep-lazysweep-gate.ts [--refs-only] [--json] [--out PATH]
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	estimateMessageTokens,
	VirtualPagingEngine,
	type PagingMessageLike,
} from "../extensions/v4-paging.ts";
import { DEFAULT_PAGING_CONFIG, type PagingConfig } from "../extensions/paging-contracts.ts";
import { computeFramesCacheAttribution, type CallCacheSample } from "./metrics.ts";
import { loadRealHindcastTurns, REAL_HINDCAST_FIXTURE, type ReplayTurn } from "./replay-traces.ts";

interface ProviderRegime {
	name: string;
	contextWindow: number;
	cacheReadRatio: number;
	cacheWriteMultiplier: number;
	headSnapshotCache: boolean;
	inputPricePerM: number;
}

export const REGIMES: ProviderRegime[] = [
	{ name: "Claude-5m", contextWindow: 200_000, cacheReadRatio: 0.10, cacheWriteMultiplier: 1.25, headSnapshotCache: false, inputPricePerM: 3.0 },
	{ name: "OpenAI/Sol", contextWindow: 200_000, cacheReadRatio: 0.05, cacheWriteMultiplier: 1.0, headSnapshotCache: false, inputPricePerM: 2.5 },
	{ name: "Qwen4-Max", contextWindow: 1_000_000, cacheReadRatio: 0.05, cacheWriteMultiplier: 1.0, headSnapshotCache: false, inputPricePerM: 1.6 },
	{ name: "DeepSeek-v4.1", contextWindow: 128_000, cacheReadRatio: 0.02, cacheWriteMultiplier: 1.0, headSnapshotCache: false, inputPricePerM: 0.28 },
	{ name: "Gemini-4-Neon", contextWindow: 1_048_576, cacheReadRatio: 0.05, cacheWriteMultiplier: 1.0, headSnapshotCache: true, inputPricePerM: 2.0 },
];

// Verbatim builder from scripts/replay-lazysweep.ts (run-on-import module, cannot import).
export function buildToolHeavyCodingTurns(turnCount: number, seed = 42): ReplayTurn[] {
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

interface ReplayResult {
	inputCostUsd: number;
	inputEquivTokens: number;
	flushes: number;
	foldedItems: number;
	wireIssues: number;
	peakCtxK: number;
}

// Faithful clone of replayPolicy, parameterized by full PagingConfig; adds wireIssues counter.
export function replayConfig(turns: readonly ReplayTurn[], regime: ProviderRegime, config: PagingConfig | null): ReplayResult {
	const dir = mkdtempSync(join(tmpdir(), "sweep-lazysweep-"));
	try {
		const eng = config ? new VirtualPagingEngine(dir, config) : null;
		const sigCache = new WeakMap<PagingMessageLike, { sig: string; tokens: number }>();
		const getSig = (m: PagingMessageLike) => {
			let e = sigCache.get(m);
			if (!e) {
				e = { sig: JSON.stringify({ role: m.role, toolCallId: m.toolCallId, content: m.content }), tokens: estimateMessageTokens(m, 3.8) };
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
		let wireIssues = 0;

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
			if (prefixBroken && !mutatedThisCall) wireIssues += 1;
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
		computeFramesCacheAttribution(calls, { cacheReadRatio: regime.cacheReadRatio, cacheWriteMultiplier: regime.cacheWriteMultiplier });
		const inputEquivTokens = calls.reduce(
			(s, c) => s + c.input + regime.cacheWriteMultiplier * c.cacheWrite + regime.cacheReadRatio * c.cacheRead,
			0,
		);
		const inputCostUsd = (inputEquivTokens / 1_000_000) * regime.inputPricePerM;
		return { inputCostUsd, inputEquivTokens, flushes, foldedItems, wireIssues, peakCtxK: Math.round(peakCtx / 100) / 10 };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

interface Scenario { name: string; turns: ReplayTurn[]; }
export const SCENARIOS: Scenario[] = [
	{ name: "real-94", turns: loadRealHindcastTurns(REAL_HINDCAST_FIXTURE) },
	{ name: "tool-heavy-120", turns: buildToolHeavyCodingTurns(120, 42) },
	{ name: "medium-40", turns: buildToolHeavyCodingTurns(40, 7) },
];

interface Cell { scenario: string; regime: string; res: ReplayResult; }
interface ConfigEval {
	id: string;
	config: PagingConfig | null;
	cells: Cell[];
	perScenarioCost: Record<string, number>;   // sum inputCostUsd over 5 regimes
	perScenarioWire: Record<string, number>;
	totalCost: number;
	totalWire: number;
}

export function evalConfig(id: string, config: PagingConfig | null): ConfigEval {
	const cells: Cell[] = [];
	const perScenarioCost: Record<string, number> = {};
	const perScenarioWire: Record<string, number> = {};
	let totalCost = 0;
	let totalWire = 0;
	for (const sc of SCENARIOS) {
		let cost = 0;
		let wire = 0;
		for (const rg of REGIMES) {
			const res = replayConfig(sc.turns, rg, config);
			cells.push({ scenario: sc.name, regime: rg.name, res });
			cost += res.inputCostUsd;
			wire += res.wireIssues;
		}
		perScenarioCost[sc.name] = cost;
		perScenarioWire[sc.name] = wire;
		totalCost += cost;
		totalWire += wire;
	}
	return { id, config, cells, perScenarioCost, perScenarioWire, totalCost, totalWire };
}

const f = (n: number) => (Math.round(n * 1000) / 1000).toFixed(3);
const pct = (a: number, b: number) => (b === 0 ? "0.0" : (((a - b) / b) * 100).toFixed(1));

function main() {
	const argv = process.argv.slice(2);
	const refsOnly = argv.includes("--refs-only");
	const asJson = argv.includes("--json");
	const outIdx = argv.indexOf("--out");
	const outPath = outIdx >= 0 ? argv[outIdx + 1] : undefined;

	// Baseline pinned to the PRE-iter5 shipping default (hotWindowTurns=8) for reproducibility,
	// independent of the current DEFAULT_PAGING_CONFIG (which iter5 sets to 4).
	const base: PagingConfig = { ...DEFAULT_PAGING_CONFIG, hotWindowTurns: 8 };
	const fixed: PagingConfig = { ...base, schedulingPolicy: "fixed_horizon" };

	const refs = {
		none: evalConfig("none", null),
		fixed_horizon: evalConfig("fixed_horizon", fixed),
		lazysweep_default: evalConfig("lazysweep_default", base),
	};

	if (!asJson) {
		console.log("=== REFERENCES (sum inputCostUsd over 5 regimes; wire) ===");
		console.log("scenario".padEnd(16), "none".padStart(10), "v4.2-fixed".padStart(12), "v4.3-default".padStart(14), "v43-vs-v42%".padStart(12), "wire".padStart(6));
		for (const sc of SCENARIOS) {
			const n = refs.none.perScenarioCost[sc.name]!;
			const fx = refs.fixed_horizon.perScenarioCost[sc.name]!;
			const lz = refs.lazysweep_default.perScenarioCost[sc.name]!;
			const w = refs.lazysweep_default.perScenarioWire[sc.name]! + refs.fixed_horizon.perScenarioWire[sc.name]!;
			console.log(sc.name.padEnd(16), f(n).padStart(10), f(fx).padStart(12), f(lz).padStart(14), (pct(lz, fx) + "%").padStart(12), String(w).padStart(6));
		}
		console.log("TOTAL".padEnd(16), f(refs.none.totalCost).padStart(10), f(refs.fixed_horizon.totalCost).padStart(12), f(refs.lazysweep_default.totalCost).padStart(14));
	}
	if (refsOnly) {
		if (asJson) console.log(JSON.stringify({ refs }, null, 2));
		return;
	}

	// --- Knob grid: single-knob coordinate scans + targeted combos ---
	const candidates: { id: string; patch: Partial<PagingConfig> }[] = [];
	for (const v of [20, 30, 40, 65, 80, 100]) candidates.push({ id: `maxPayback=${v}`, patch: { maxPaybackTurns: v } });
	for (const v of [8000, 12000, 16000, 28000, 40000]) candidates.push({ id: `minBatch=${v}`, patch: { minBatchTokens: v } });
	for (const v of [0.60, 0.70, 0.90]) candidates.push({ id: `hardCeil=${v}`, patch: { hardCeilingRatio: v } });
	for (const v of [4, 6, 12, 16]) candidates.push({ id: `hotWin=${v}`, patch: { hotWindowTurns: v } });
	for (const v of [6, 20, 30]) candidates.push({ id: `estRemain=${v}`, patch: { estimatedRemainingTurns: v } });
	// targeted combos (lower payback cap + smaller batch = flush sooner/cheaper rent)
	candidates.push({ id: "combo:payback30+batch12k", patch: { maxPaybackTurns: 30, minBatchTokens: 12000 } });
	candidates.push({ id: "combo:payback30+batch16k", patch: { maxPaybackTurns: 30, minBatchTokens: 16000 } });
	candidates.push({ id: "combo:payback40+batch16k", patch: { maxPaybackTurns: 40, minBatchTokens: 16000 } });
	candidates.push({ id: "combo:payback30+ceil0.70", patch: { maxPaybackTurns: 30, hardCeilingRatio: 0.70 } });
	candidates.push({ id: "combo:batch12k+hot6", patch: { minBatchTokens: 12000, hotWindowTurns: 6 } });
	candidates.push({ id: "combo:payback30+batch12k+hot6", patch: { maxPaybackTurns: 30, minBatchTokens: 12000, hotWindowTurns: 6 } });

	const evals: ConfigEval[] = candidates.map((c) => evalConfig(c.id, { ...base, ...c.patch }));

	const def = refs.lazysweep_default;
	const fx = refs.fixed_horizon;
	const scNames = SCENARIOS.map((s) => s.name);
	const regressionScenarios = ["real-94", "tool-heavy-120"];

	// Robust adoption filter.
	function adoptable(e: ConfigEval): { ok: boolean; reasons: string[] } {
		const reasons: string[] = [];
		if (e.totalWire !== 0) reasons.push(`wire=${e.totalWire}`);
		for (const sc of scNames) {
			if (e.perScenarioCost[sc]! > def.perScenarioCost[sc]! + 1e-9) reasons.push(`regresses ${sc}`);
		}
		if (!(e.totalCost < def.totalCost - 1e-9)) reasons.push("no strict total gain vs default");
		for (const sc of regressionScenarios) {
			if (e.perScenarioCost[sc]! > fx.perScenarioCost[sc]! + 1e-9) reasons.push(`still > v4.2 on ${sc}`);
		}
		return { ok: reasons.length === 0, reasons };
	}

	const ranked = [...evals].sort((a, b) => a.totalCost - b.totalCost);
	const adoptableList = ranked.filter((e) => adoptable(e).ok);

	if (!asJson) {
		console.log("\n=== CANDIDATE SWEEP (sorted by total cost; Δ vs default lazysweep) ===");
		console.log("id".padEnd(34), "total$".padStart(9), "Δdef%".padStart(8), "real94".padStart(9), "heavy120".padStart(9), "med40".padStart(9), "wire".padStart(5), "adopt".padStart(6));
		for (const e of ranked) {
			const a = adoptable(e);
			console.log(
				e.id.padEnd(34),
				f(e.totalCost).padStart(9),
				(pct(e.totalCost, def.totalCost) + "%").padStart(8),
				f(e.perScenarioCost["real-94"]!).padStart(9),
				f(e.perScenarioCost["tool-heavy-120"]!).padStart(9),
				f(e.perScenarioCost["medium-40"]!).padStart(9),
				String(e.totalWire).padStart(5),
				(a.ok ? "YES" : "no").padStart(6),
			);
		}
		console.log("\n=== ADOPTION ===");
		if (adoptableList.length === 0) {
			console.log("NO robust candidate. Current DEFAULT_PAGING_CONFIG is near-optimal; adopt nothing.");
			const best = ranked[0]!;
			console.log(`Best raw total: ${best.id} (${f(best.totalCost)}, ${pct(best.totalCost, def.totalCost)}% vs default) — rejected: ${adoptable(best).reasons.join("; ")}`);
		} else {
			const win = adoptableList[0]!;
			console.log(`ADOPT candidate: ${win.id}`);
			console.log(`  total ${f(def.totalCost)} -> ${f(win.totalCost)} (${pct(win.totalCost, def.totalCost)}% vs default; ${pct(win.totalCost, fx.totalCost)}% vs v4.2)`);
			for (const sc of scNames) {
				console.log(`  ${sc}: default ${f(def.perScenarioCost[sc]!)} -> ${f(win.perScenarioCost[sc]!)} (${pct(win.perScenarioCost[sc]!, def.perScenarioCost[sc]!)}%); v4.2 ${f(fx.perScenarioCost[sc]!)}; wire ${win.perScenarioWire[sc]}`);
			}
			console.log("  config patch:", JSON.stringify({ ...win.config }));
		}
	}

	const report = {
		generatedAt: new Date().toISOString(),
		scenarios: scNames,
		regimes: REGIMES.map((r) => r.name),
		refs: {
			none: { perScenarioCost: refs.none.perScenarioCost, totalCost: refs.none.totalCost, totalWire: refs.none.totalWire },
			fixed_horizon: { perScenarioCost: fx.perScenarioCost, totalCost: fx.totalCost, totalWire: fx.totalWire },
			lazysweep_default: { perScenarioCost: def.perScenarioCost, totalCost: def.totalCost, totalWire: def.totalWire, config: def.config },
		},
		candidates: ranked.map((e) => ({ id: e.id, config: e.config, perScenarioCost: e.perScenarioCost, perScenarioWire: e.perScenarioWire, totalCost: e.totalCost, totalWire: e.totalWire, adoptable: adoptable(e).ok, rejectReasons: adoptable(e).reasons })),
		adopted: adoptableList.length ? adoptableList[0]!.id : null,
		adoptedConfig: adoptableList.length ? adoptableList[0]!.config : null,
	};
	const json = JSON.stringify(report, null, 2);
	if (outPath) writeFileSync(outPath, json);
	if (asJson) console.log(json);
	else if (outPath) console.log(`\nWrote ${outPath}`);
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) main();

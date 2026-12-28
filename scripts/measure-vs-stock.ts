#!/usr/bin/env node
/**
 * measure-vs-stock.ts — Fair, calibrated Sawtooth vs Stock Pi counterfactual benchmark.
 *
 * Offline replay only ($0 live API spend). Supports single or multi-session evaluation
 * plus --calibrate mode to verify simulator accuracy on real Stock Pi sessions.
 *
 * Methodology (fixes blended-price, thinking-inflation, fake-32k-summary, & overhead biases):
 *   1. Exact per-turn model pricing from each turn's billed usage.cost (per-model catalog fallback).
 *   2. True context growth delta from observed ctx[t] - ctx[t-1] on normal non-shrink turns
 *      (prevents reasoning/thinking token inflation and Gemini cache-block tail double-counting).
 *   3. Expands Sawtooth EPR receipts and v4-paging stubs back to original byte size for Stock Pi,
 *      strips [m]/[sawtooth] footers, and skips pure Sawtooth overhead turns (standalone
 *      compact_context / read_ref) when simulating Stock Pi.
 *   4. Replays observed provider cache misses (model switches, idle TTL expiry) identically.
 *   5. Compares against 4 Stock Pi baselines: Default (90%), Tuned (20%), Matched (15%), Optimal (10%),
 *      plus a Coordinated Economic Sawtooth counterfactual (model-aware EOQ + tighter landing floor).
 *
 * Usage:
 *   node scripts/measure-vs-stock.ts <session1.jsonl> [session2.jsonl ...] [--window 1000000] [--json] [--calibrate]
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";

interface PriceRates {
	inRate: number;
	crRate: number;
	cwRate: number;
	outRate: number;
}

interface ParsedTurn {
	model: string;
	provider: string;
	ts: number;
	ctx: number;
	inp: number;
	cr: number;
	cw: number;
	out: number;
	cost: number;
	rates: PriceRates;
	cacheHitRatio: number;
	toolNames: string[];
	isPureSawtoothOverhead: boolean;
	isCompactTurn: boolean;
	restoreTok: number;
	footerTok: number;
	prevHadCompaction: boolean;
	textDeltaTok: number;
}

interface BaselineResult {
	label: string;
	threshPct: number;
	cost: number;
	compactions: number;
	avgCtx: number;
	peakCtx: number;
	savingsPctVsBaseline: number;
}

interface SessionSummary {
	file: string;
	turns: number;
	overheadTurnsSkipped: number;
	actualCost: number;
	actualAvgCtx: number;
	actualPeakCtx: number;
	actualFolds: number;
	actualMedianLanding: number;
	baselines: BaselineResult[];
	coordinatedEconCost: number;
	coordinatedEconFolds: number;
	coordinatedEconAvgCtx: number;
	calibration?: {
		simActualCompactionsCost: number;
		errorPct: number;
	};
}

interface RawUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
}

interface RawContentBlock {
	type?: string;
	text?: string;
	name?: string;
	arguments?: { code?: string };
}

interface RawEntry {
	type?: string;
	timestamp?: number | string;
	message?: {
		role?: string;
		model?: string;
		provider?: string;
		timestamp?: number | string;
		usage?: RawUsage;
		content?: string | RawContentBlock[];
	};
}

const DEFAULT_KEEP_RECENT = 25_000;
const STOCK_COMPACTION_SUMMARY_OUT = 2_500;
const RESERVE_TOKENS = 16_384;
const IDLE_GAP_MS = 5 * 60 * 1000;

function parseArgs(argv: string[]): { files: string[]; window: number; json: boolean; calibrate: boolean } {
	const files: string[] = [];
	let window = 1_048_576;
	let json = false;
	let calibrate = false;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		if (a === "--json") json = true;
		else if (a === "--calibrate") calibrate = true;
		else if (a === "--window" && argv[i + 1]) {
			window = Number(argv[++i]) || window;
		} else if (/^\d+$/.test(a) && files.length === 1) {
			// Backwards-compatible positional window arg: measure-vs-stock.ts <file> [window]
			window = Number(a) || window;
		} else if (!a.startsWith("-")) {
			files.push(a);
		}
	}
	return { files, window, json, calibrate };
}

function toMs(ts: number | string | undefined): number {
	if (typeof ts === "number" && Number.isFinite(ts)) return ts;
	if (typeof ts === "string") {
		const p = Date.parse(ts);
		if (Number.isFinite(p)) return p;
	}
	return 0;
}

function extractText(content: string | RawContentBlock[] | undefined): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let out = "";
	for (const b of content) {
		if (b && b.type === "text" && typeof b.text === "string") out += b.text + "\n";
	}
	return out;
}

function estimateStubRestoreTokens(text: string): number {
	let restoreBytes = 0;
	const eprRe = /\[EPR receipt [^\]]*?:\s*\d+\s+lines?,\s*(\d+)B/g;
	for (const m of text.matchAll(eprRe)) {
		const orig = Number(m[1]) || 0;
		restoreBytes += Math.max(0, orig - Math.min(orig, text.length));
	}
	const pageRe = /\[Paged out #(?:obs|call)_\d+[^\]]*?\|\s*[^|]*\|\s*\d+\s+lines?,\s*([\d.]+)(KB|B)/g;
	for (const m of text.matchAll(pageRe)) {
		const val = Number(m[1]) || 0;
		const orig = m[2] === "KB" ? Math.round(val * 1024) : val;
		restoreBytes += Math.max(0, orig - 140);
	}
	return Math.round(restoreBytes / 4);
}

function estimateFooterTokens(text: string): number {
	let chars = 0;
	for (const line of text.split("\n")) {
		if (line.startsWith("[m] ") || line.startsWith("[sawtooth] ")) chars += line.length + 1;
	}
	return Math.round(chars / 4);
}

function parseSession(filePath: string): { turns: ParsedTurn[]; modelRates: Map<string, PriceRates> } {
	const rawLines = readFileSync(filePath, "utf8").split("\n").filter(Boolean);
	const entries: RawEntry[] = [];
	for (const line of rawLines) {
		try {
			entries.push(JSON.parse(line) as RawEntry);
		} catch {
			// skip malformed line
		}
	}

	// Pass 1: derive median/weighted per-model unit prices from billed usage.cost
	const modelSums = new Map<string, { inC: number; inT: number; crC: number; crT: number; cwC: number; cwT: number; outC: number; outT: number }>();
	for (const e of entries) {
		if (e.type !== "message" || e.message?.role !== "assistant") continue;
		const m = e.message;
		const model = m.model || "unknown";
		const u = m.usage;
		if (!u?.cost) continue;
		let acc = modelSums.get(model);
		if (!acc) {
			acc = { inC: 0, inT: 0, crC: 0, crT: 0, cwC: 0, cwT: 0, outC: 0, outT: 0 };
			modelSums.set(model, acc);
		}
		acc.inC += u.cost.input || 0;
		acc.inT += u.input || 0;
		acc.crC += u.cost.cacheRead || 0;
		acc.crT += u.cacheRead || 0;
		acc.cwC += u.cost.cacheWrite || 0;
		acc.cwT += u.cacheWrite || 0;
		acc.outC += u.cost.output || 0;
		acc.outT += u.output || 0;
	}

	const modelRates = new Map<string, PriceRates>();
	for (const [model, s] of modelSums) {
		const inRate = s.inT > 0 ? s.inC / s.inT : 0;
		const crRate = s.crT > 0 ? s.crC / s.crT : inRate * 0.1;
		const cwRate = s.cwT > 0 ? s.cwC / s.cwT : inRate;
		const outRate = s.outT > 0 ? s.outC / s.outT : inRate * 4;
		modelRates.set(model, { inRate, crRate, cwRate, outRate });
	}

	// Pass 2: build turn sequence with exact deltas and overhead flags
	const turns: ParsedTurn[] = [];
	let pendingRestoreTok = 0;
	let pendingFooterTok = 0;
	let pendingTextTok = 0;
	let sawCompactionBeforeTurn = false;

	for (const e of entries) {
		if (e.type === "compaction") {
			sawCompactionBeforeTurn = true;
			continue;
		}
		if (e.type !== "message" || !e.message) continue;
		const m = e.message;
		if (m.role === "user" || m.role === "toolResult") {
			const txt = extractText(m.content);
			pendingRestoreTok += estimateStubRestoreTokens(txt);
			pendingFooterTok += estimateFooterTokens(txt);
			pendingTextTok += Math.round(txt.length / 4);
			continue;
		}
		if (m.role !== "assistant") continue;
		const u = m.usage;
		const inp = u?.input || 0;
		const cr = u?.cacheRead || 0;
		const cw = u?.cacheWrite || 0;
		const out = u?.output || 0;
		const ctx = inp + cr + cw;
		if (ctx <= 0 && out <= 0) continue;

		const model = m.model || "unknown";
		const fallback = modelRates.get(model) ?? { inRate: 0, crRate: 0, cwRate: 0, outRate: 0 };
		const rates: PriceRates = {
			inRate: inp > 0 && (u?.cost?.input || 0) > 0 ? (u!.cost!.input! / inp) : fallback.inRate,
			crRate: cr > 0 && (u?.cost?.cacheRead || 0) > 0 ? (u!.cost!.cacheRead! / cr) : fallback.crRate,
			cwRate: cw > 0 && (u?.cost?.cacheWrite || 0) > 0 ? (u!.cost!.cacheWrite! / cw) : fallback.cwRate,
			outRate: out > 0 && (u?.cost?.output || 0) > 0 ? (u!.cost!.output! / out) : fallback.outRate,
		};
		const cost = u?.cost?.total ?? (inp * rates.inRate + cr * rates.crRate + cw * rates.cwRate + out * rates.outRate);

		const blocks = Array.isArray(m.content) ? m.content : [];
		const toolNames: string[] = [];
		let hasCompactCall = false;
		let hasOnlySawtoothCalls = false;
		const toolBlocks = blocks.filter((b) => b && (b.type === "toolCall" || b.type === "tool_use"));
		if (toolBlocks.length > 0) {
			hasOnlySawtoothCalls = true;
			for (const tb of toolBlocks) {
				const name = tb.name || "";
				toolNames.push(name);
				if (name === "compact_context") {
					hasCompactCall = true;
				} else if (name === "read_ref") {
					// sawtooth recall
				} else if (name === "codemode") {
					const code = typeof tb.arguments?.code === "string" ? tb.arguments.code : "";
					const calls = Array.from(code.matchAll(/\btools\.(\w+)\s*\(/g)).map((x) => x[1]!);
					if (calls.includes("compact_context")) hasCompactCall = true;
					if (calls.length === 0 || calls.some((c) => c !== "compact_context" && c !== "read_ref")) {
						hasOnlySawtoothCalls = false;
					}
				} else {
					hasOnlySawtoothCalls = false;
				}
			}
		}

		turns.push({
			model,
			provider: m.provider || "",
			ts: toMs(m.timestamp ?? e.timestamp),
			ctx,
			inp,
			cr,
			cw,
			out,
			cost,
			rates,
			cacheHitRatio: ctx > 0 ? cr / ctx : 0,
			toolNames,
			isPureSawtoothOverhead: hasOnlySawtoothCalls,
			isCompactTurn: hasCompactCall,
			restoreTok: pendingRestoreTok,
			footerTok: pendingFooterTok,
			prevHadCompaction: sawCompactionBeforeTurn,
			textDeltaTok: pendingTextTok,
		});
		pendingRestoreTok = 0;
		pendingFooterTok = 0;
		pendingTextTok = 0;
		sawCompactionBeforeTurn = false;
	}

	return { turns, modelRates };
}

function median(values: number[]): number {
	if (values.length === 0) return 0;
	const sorted = values.slice().sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/** Compute per-turn true prompt growth delta from observed ctx[t]-ctx[t-1] on non-shrink turns. */
function computeGrowthDeltas(turns: readonly ParsedTurn[]): number[] {
	const normalDeltas: number[] = [];
	for (let i = 1; i < turns.length; i++) {
		const d = turns[i]!.ctx - turns[i - 1]!.ctx;
		if (d > 0 && d < 80_000 && turns[i]!.model === turns[i - 1]!.model && !turns[i]!.prevHadCompaction) {
			normalDeltas.push(d);
		}
	}
	const medDelta = median(normalDeltas) || 1_800;

	const deltas: number[] = [];
	for (let i = 0; i < turns.length; i++) {
		if (i === 0) {
			deltas.push(Math.max(4_000, turns[0]!.ctx - turns[0]!.footerTok));
			continue;
		}
		const cur = turns[i]!;
		const prev = turns[i - 1]!;
		const rawDelta = cur.ctx - prev.ctx;
		let baseGrowth: number;
		if (rawDelta >= 0 && rawDelta < 80_000 && cur.model === prev.model && !cur.prevHadCompaction) {
			baseGrowth = rawDelta;
		} else {
			// Context shrank (fold/sweep/compaction) or model switched: estimate turn's own growth from text delta bounded by median.
			baseGrowth = cur.textDeltaTok > 0 ? Math.min(40_000, Math.max(250, cur.textDeltaTok)) : medDelta;
		}
		deltas.push(Math.max(150, baseGrowth - cur.footerTok));
	}
	return deltas;
}

function simulateStockPi(
	turns: readonly ParsedTurn[],
	deltas: readonly number[],
	window: number,
	threshPct: number,
	replayObservedCompactions = false,
): { cost: number; compactions: number; avgCtx: number; peakCtx: number; skipped: number } {
	const threshold = Math.min(window - RESERVE_TOKENS, Math.floor((window * threshPct) / 100));
	const keepRecent = Math.min(Math.max(DEFAULT_KEEP_RECENT, Math.floor(window * 0.03)), Math.floor(threshold * 0.35));

	let ctx = 0;
	let prevModel = "";
	let prevTs = 0;
	let totalCost = 0;
	let compactions = 0;
	let ctxSum = 0;
	let peakCtx = 0;
	let ran = 0;
	let skipped = 0;

	for (let i = 0; i < turns.length; i++) {
		const t = turns[i]!;
		if (!replayObservedCompactions && t.isPureSawtoothOverhead) {
			skipped++;
			continue;
		}

		const growth = deltas[i]! + (replayObservedCompactions ? 0 : t.restoreTok);
		ctx = ran === 0 ? Math.max(4_000, growth) : ctx + growth;

		const modelSwitched = ran > 0 && t.model !== prevModel;
		const idleMiss = ran > 0 && t.ts > 0 && prevTs > 0 && t.ts - prevTs > IDLE_GAP_MS;
		const observedProviderMiss = ran > 0 && t.cacheHitRatio < 0.25 && turns[i - 1]!.ctx <= t.ctx * 1.1;

		const shouldCompact = replayObservedCompactions ? t.prevHadCompaction : ctx >= threshold;
		let busted = ran === 0 || modelSwitched || idleMiss || observedProviderMiss;
		if (shouldCompact) {
			// Stock Pi compaction LLM call reads cached ctx and outputs ~2.5k summary tokens, then lands at keepRecent + summary.
			const compRead = busted ? 0 : Math.max(0, ctx - growth);
			const compIn = ctx - compRead;
			totalCost += compRead * t.rates.crRate + compIn * t.rates.inRate + STOCK_COMPACTION_SUMMARY_OUT * t.rates.outRate;
			ctx = keepRecent + STOCK_COMPACTION_SUMMARY_OUT + Math.min(growth, 8_000);
			compactions++;
			busted = true;
		}

		const cachedTokens = busted ? 0 : Math.max(0, ctx - growth);
		const uncachedTokens = ctx - cachedTokens;
		totalCost += cachedTokens * t.rates.crRate + uncachedTokens * t.rates.inRate + t.out * t.rates.outRate;

		ctxSum += ctx;
		if (ctx > peakCtx) peakCtx = ctx;
		prevModel = t.model;
		prevTs = t.ts;
		ran++;
	}

	return {
		cost: totalCost,
		compactions,
		avgCtx: ran > 0 ? Math.round(ctxSum / ran) : 0,
		peakCtx,
		skipped,
	};
}

/** Simulate Coordinated Economic Sawtooth (model-aware EOQ B* = P + sqrt(2*P*G*pen) + tighter landing P). */
function simulateCoordinatedEconSawtooth(
	turns: readonly ParsedTurn[],
	deltas: readonly number[],
	window: number,
): { cost: number; folds: number; avgCtx: number } {
	const landingP = 24_000; // tighter PROTECTED_TAIL_CHARS=32k (~8k hot tail) + system/dossier (~16k)
	let ctx = 0;
	let prevModel = "";
	let prevTs = 0;
	let growthEma = 2_500;
	let totalCost = 0;
	let folds = 0;
	let ctxSum = 0;
	let ran = 0;

	for (let i = 0; i < turns.length; i++) {
		const t = turns[i]!;
		if (t.isPureSawtoothOverhead) continue; // piggybacked folds + zero EPR boomerangs

		const growth = deltas[i]!;
		growthEma = 0.2 * Math.min(20_000, growth) + 0.8 * growthEma;
		ctx = ran === 0 ? Math.max(4_000, growth) : ctx + growth;

		const h = t.rates.inRate > 0 ? Math.min(0.95, Math.max(0.01, t.rates.crRate / t.rates.inRate)) : 0.05;
		const pen = (1 - h) / h;
		const rawEoq = Math.round(landingP + Math.sqrt(2 * landingP * growthEma * pen));
		const trigger = Math.max(landingP + 25_000, Math.min(Math.round(window * 0.25), rawEoq));

		const modelSwitched = ran > 0 && t.model !== prevModel;
		const idleMiss = ran > 0 && t.ts > 0 && prevTs > 0 && t.ts - prevTs > IDLE_GAP_MS;
		let busted = ran === 0 || modelSwitched || idleMiss;

		if (ctx >= trigger) {
			ctx = landingP + Math.min(growth, 6_000);
			folds++;
			busted = true;
		}

		const cachedTokens = busted ? 0 : Math.max(0, ctx - growth);
		const uncachedTokens = ctx - cachedTokens;
		totalCost += cachedTokens * t.rates.crRate + uncachedTokens * t.rates.inRate + t.out * t.rates.outRate;
		ctxSum += ctx;
		prevModel = t.model;
		prevTs = t.ts;
		ran++;
	}

	return { cost: totalCost, folds, avgCtx: ran > 0 ? Math.round(ctxSum / ran) : 0 };
}

function evaluateSession(filePath: string, window: number, calibrate: boolean): SessionSummary {
	const { turns } = parseSession(filePath);
	const deltas = computeGrowthDeltas(turns);

	const actualCost = turns.reduce((s, t) => s + t.cost, 0);
	const actualAvgCtx = turns.length > 0 ? Math.round(turns.reduce((s, t) => s + t.ctx, 0) / turns.length) : 0;
	const actualPeakCtx = turns.reduce((m, t) => Math.max(m, t.ctx), 0);
	const actualFolds = turns.filter((t) => t.isCompactTurn).length;

	const landings: number[] = [];
	for (let i = 1; i < turns.length; i++) {
		if (turns[i - 1]!.ctx - turns[i]!.ctx >= 25_000) landings.push(turns[i]!.ctx);
	}

	const configs = [
		{ label: "Stock Default (90%)", threshPct: 90 },
		{ label: "Stock Tuned (20%)", threshPct: 20 },
		{ label: "Stock Matched (15%)", threshPct: 15 },
		{ label: "Stock Optimal (10%)", threshPct: 10 },
	];

	let overheadSkipped = 0;
	const baselines: BaselineResult[] = configs.map((cfg) => {
		const r = simulateStockPi(turns, deltas, window, cfg.threshPct, false);
		overheadSkipped = r.skipped;
		const savingsPct = r.cost > 0 ? ((r.cost - actualCost) / r.cost) * 100 : 0;
		return {
			label: cfg.label,
			threshPct: cfg.threshPct,
			cost: r.cost,
			compactions: r.compactions,
			avgCtx: r.avgCtx,
			peakCtx: r.peakCtx,
			savingsPctVsBaseline: savingsPct,
		};
	});

	const econ = simulateCoordinatedEconSawtooth(turns, deltas, window);
	const summary: SessionSummary = {
		file: basename(filePath),
		turns: turns.length,
		overheadTurnsSkipped: overheadSkipped,
		actualCost,
		actualAvgCtx,
		actualPeakCtx,
		actualFolds,
		actualMedianLanding: median(landings),
		baselines,
		coordinatedEconCost: econ.cost,
		coordinatedEconFolds: econ.folds,
		coordinatedEconAvgCtx: econ.avgCtx,
	};

	if (calibrate) {
		const cal = simulateStockPi(turns, deltas, window, 90, true);
		summary.calibration = {
			simActualCompactionsCost: cal.cost,
			errorPct: actualCost > 0 ? ((cal.cost - actualCost) / actualCost) * 100 : 0,
		};
	}
	return summary;
}

function fmtUsd(v: number): string {
	return `$${v.toFixed(2)}`;
}

function fmtPct(v: number): string {
	return `${v >= 0 ? "-" : "+"}${Math.abs(v).toFixed(1)}%`;
}

const args = parseArgs(process.argv.slice(2));
if (args.files.length === 0) {
	console.error("Usage: node scripts/measure-vs-stock.ts <session.jsonl> [...] [--window 1048576] [--json] [--calibrate]");
	process.exit(1);
}

const results = args.files.map((f) => evaluateSession(f, args.window, args.calibrate));

if (args.json) {
	console.log(JSON.stringify({ window: args.window, sessions: results }, null, 2));
	process.exit(0);
}

for (const r of results) {
	console.log(`\n=== ${r.file} (${r.turns} turns, ${r.overheadTurnsSkipped} overhead skipped, ${r.actualFolds} folds, median landing ${(r.actualMedianLanding / 1000).toFixed(1)}k) ===`);
	console.log(`  Actual Sawtooth      : ${fmtUsd(r.actualCost).padStart(8)}  (avg ${(r.actualAvgCtx / 1000).toFixed(1)}k, peak ${(r.actualPeakCtx / 1000).toFixed(1)}k)`);
	for (const b of r.baselines) {
		console.log(`  ${b.label.padEnd(21)}: ${fmtUsd(b.cost).padStart(8)}  (${fmtPct(b.savingsPctVsBaseline).padStart(6)} vs baseline, ${b.compactions} compactions, avg ${(b.avgCtx / 1000).toFixed(1)}k)`);
	}
	const econGain = r.actualCost > 0 ? ((r.actualCost - r.coordinatedEconCost) / r.actualCost) * 100 : 0;
	console.log(`  Coord. Econ Sawtooth : ${fmtUsd(r.coordinatedEconCost).padStart(8)}  (${fmtPct(econGain).padStart(6)} vs actual, ${r.coordinatedEconFolds} folds, avg ${(r.coordinatedEconAvgCtx / 1000).toFixed(1)}k)`);
	if (r.calibration) {
		console.log(`  [Calibration] Replaying actual compactions: ${fmtUsd(r.calibration.simActualCompactionsCost)} vs ${fmtUsd(r.actualCost)} actual (err ${r.calibration.errorPct >= 0 ? "+" : ""}${r.calibration.errorPct.toFixed(1)}%)`);
	}
}

if (results.length > 1) {
	const totActual = results.reduce((s, r) => s + r.actualCost, 0);
	const totTurns = results.reduce((s, r) => s + r.turns, 0);
	const totEcon = results.reduce((s, r) => s + r.coordinatedEconCost, 0);
	console.log(`\n=== COMBINED (${results.length} sessions, ${totTurns} turns) ===`);
	console.log(`  Actual Sawtooth      : ${fmtUsd(totActual).padStart(8)}`);
	for (let bi = 0; bi < results[0]!.baselines.length; bi++) {
		const label = results[0]!.baselines[bi]!.label;
		const totBase = results.reduce((s, r) => s + r.baselines[bi]!.cost, 0);
		const pct = totBase > 0 ? ((totBase - totActual) / totBase) * 100 : 0;
		const econPct = totBase > 0 ? ((totBase - totEcon) / totBase) * 100 : 0;
		console.log(`  ${label.padEnd(21)}: ${fmtUsd(totBase).padStart(8)}  (actual ${fmtPct(pct)}, coord-econ ${fmtPct(econPct)})`);
	}
	console.log(`  Coord. Econ Sawtooth : ${fmtUsd(totEcon).padStart(8)}  (${fmtPct(((totActual - totEcon) / totActual) * 100)} vs actual)`);
}

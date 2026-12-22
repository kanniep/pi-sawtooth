#!/usr/bin/env node
/**
 * Compare two `scripts/replay-lazysweep.ts --json` outputs and emit an advisory
 * Markdown report for PR comments / CI step summaries. No API spend; always exits 0
 * unless inputs are missing/invalid (advisory, non-blocking).
 */
import { readFileSync } from "node:fs";

interface PolicyMetric {
	inputCostUsd: number;
	inputEquivTokens: number;
	flushes: number;
	rewriteSpendSharePct: number;
	prefillQuadWorkB: number;
	decodeKvAreaB: number;
}
interface RegimeMetric {
	regime: string;
	none: PolicyMetric;
	v42: PolicyMetric;
	v43: PolicyMetric;
	delta42Pct: number;
	deltaNonePct: number;
	prefillDeltaPct: number;
	decodeDeltaPct: number;
}
interface ScenarioMetric { label: string; turns: number; regimes: RegimeMetric[]; }
interface DpMetric {
	regime: string;
	optCostTokens: number;
	lazySweepCostTokens: number;
	lazySweepOptimalityGapPct: number;
	sweeps43: number;
	sweepsOpt: number;
	savingsVsNeverPct: number;
}
interface OfflineJson { scenarios: ScenarioMetric[]; dp: DpMetric[]; }

function arg(name: string): string {
	const i = process.argv.indexOf(name);
	if (i < 0 || !process.argv[i + 1]) throw new Error("missing " + name);
	return process.argv[i + 1]!;
}

function pct(a: number, b: number): string {
	if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) return "n/a";
	const d = (a / b - 1) * 100;
	return (d >= 0 ? "+" : "") + d.toFixed(1) + "%";
}

const base = JSON.parse(readFileSync(arg("--base"), "utf8")) as OfflineJson;
const head = JSON.parse(readFileSync(arg("--head"), "utf8")) as OfflineJson;
const warnings: string[] = [];
const rows: string[] = [];

for (const hs of head.scenarios) {
	const bs = base.scenarios.find((s) => s.label === hs.label);
	for (const hr of hs.regimes) {
		const br = bs?.regimes.find((r) => r.regime === hr.regime);
		const costDelta = br ? pct(hr.v43.inputCostUsd, br.v43.inputCostUsd) : "n/a";
		if (br && hr.v43.inputCostUsd > br.v43.inputCostUsd * 1.02) {
			warnings.push(`${hs.label} / ${hr.regime}: v4.3 cost ${costDelta} vs baseline`);
		}
		rows.push(
			[
				hs.label.replace(/^\d+\.\s*/, ""),
				hr.regime,
				pct(hr.v43.inputEquivTokens, hr.v42.inputEquivTokens),
				pct(hr.v43.inputEquivTokens, hr.none.inputEquivTokens),
				costDelta,
				hr.prefillDeltaPct.toFixed(1) + "%",
				hr.decodeDeltaPct.toFixed(1) + "%",
				`${hr.v42.rewriteSpendSharePct}% → ${hr.v43.rewriteSpendSharePct}%`,
			].join(" | "),
		);
	}
}

const dpRows = head.dp.map((hd) => {
	const bd = base.dp.find((d) => d.regime === hd.regime);
	const gapDelta = bd ? (hd.lazySweepOptimalityGapPct - bd.lazySweepOptimalityGapPct) : null;
	return `| ${hd.regime} | +${hd.lazySweepOptimalityGapPct.toFixed(2)}% | ${gapDelta == null ? "n/a" : (gapDelta >= 0 ? "+" : "") + gapDelta.toFixed(2) + "pp"} | −${hd.savingsVsNeverPct.toFixed(1)}% |`;
});

const out: string[] = [
	"## Offline measurement report (advisory, $0 API spend)",
	"",
	"Deterministic replay on pinned fixture + synthetic streams. Not a required gate.",
	"",
	"| Scenario | Regime | v4.3 vs v4.2 | v4.3 vs none | v4.3 cost vs baseline | PrefillQuad Δ | DecodeKV Δ | rw$% (v4.2 → v4.3) |",
	"|---|---|---:|---:|---:|---:|---:|---:|",
	...rows.map((r) => "| " + r + " |"),
	"",
	"### Hindsight DP OPT gap (120-turn dead-segment stream)",
	"| Regime | LazySweep gap | Δ vs baseline | LazySweep vs NeverSweep |",
	"|---|---:|---:|---:|",
	...dpRows,
	"",
	warnings.length > 0
		? `**Advisory warning:** v4.3 cost regressed >2% vs baseline in ${warnings.length} case(s):\n` + warnings.map((w) => "- " + w).join("\n")
		: "**No >2% v4.3 cost regression vs baseline.**",
	"",
];

console.log(out.join("\n"));

/**
 * A/B analysis: paired (randomized-complete-block) inference on REAL billed cost.
 * Primary = cost-per-solved-task (paired delta + ratio bootstrap when solve < 100%);
 * Guardrail = solve-rate Newcombe/Tango paired score non-inferiority + small-N zero-regression;
 * Exact sign-flip permutation p-values, paired Student-t CIs at N < 15 (avoiding naive
 * small-N percentile bootstrap undercoverage), Holm-Bonferroni multiplicity adjustment,
 * unbiased finite-sample pass@k / pass^k, and achieved 80%-power MDE.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRng, type ArmName, type RunResult } from "./protocol.ts";

export interface ArmSummary {
	arm: ArmName; n: number; solved: number; solveRatePct: number;
	passAtK: number; passPowK: number;
	meanCostUsd: number; costPerSolvedUsd: number | null; meanTurns: number;
	meanCacheHitPct: number; meanPeakK: number; meanTokenTurnAreaK: number;
	meanWallSec: number; abortedCount: number; summarizerCostUsd: number;
	meanMilestonePct: number | null; meanStandingRulePct: number | null;
	meanFolds: number; meanNativeCompactions: number; meanCompactCalls: number; meanRecalls: number; meanReReads: number;
}
export interface PairedComparison {
	arm: ArmName; baseline: ArmName; blocks: number;
	meanDeltaUsd: number; meanDeltaPct: number; sdDeltaUsd: number;
	ci95: [number, number]; ciMethod: "paired-t" | "cluster-bootstrap";
	pOneSided: number; pHolm: number; mde80Pct: number | null;
	costPerSolvedDeltaUsd: number | null; costPerSolvedCi95: [number, number] | null;
	solveArmPct: number; solveBasePct: number; solveDeltaPp: number;
	solveCi95Pp: [number, number];
	mcnemarB: number; mcnemarC: number; mcnemarP: number;
	zeroRegression: boolean; formalNonInferior: boolean; nonInferior: boolean;
}
export interface AnalysisReport {
	blocks: number; arms: ArmSummary[]; comparisons: PairedComparison[];
	byTask: Record<string, ArmSummary[]>; marginPp: number;
	analyzeSha256: string;
}

let cachedAnalyzeSha256: string | null = null;
/** SHA-256 of `scripts/ab/analyze.ts` for pre-registration pinning (MEASUREMENT.md §5.2 #1). */
export function getAnalyzeSha256(): string {
	if (!cachedAnalyzeSha256) {
		cachedAnalyzeSha256 = createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex");
	}
	return cachedAnalyzeSha256;
}

const mean = (a: readonly number[]): number => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const r2 = (x: number): number => Math.round(x * 100) / 100;
const r3 = (x: number): number => Math.round(x * 1000) / 1000;
const r4 = (x: number): number => Math.round(x * 10000) / 10000;

function sampleSd(a: readonly number[]): number {
	if (a.length < 2) return 0;
	const m = mean(a);
	const ss = a.reduce((s, x) => s + (x - m) ** 2, 0);
	return Math.sqrt(ss / (a.length - 1));
}

/** Unbiased finite-sample pass@k = 1 - C(n - c, k) / C(n, k). */
export function unbiasedPassAtK(n: number, c: number, k: number): number {
	if (n <= 0 || k <= 0) return 0;
	const kk = Math.min(k, n);
	if (c <= 0) return 0;
	if (n - c < kk) return 1;
	let prod = 1;
	for (let i = 0; i < kk; i++) prod *= (n - c - i) / (n - i);
	return r4(1 - prod);
}

/** Unbiased finite-sample pass^k = C(c, k) / C(n, k). */
export function unbiasedPassPowK(n: number, c: number, k: number): number {
	if (n <= 0 || k <= 0) return 0;
	const kk = Math.min(k, n);
	if (c < kk) return 0;
	let prod = 1;
	for (let i = 0; i < kk; i++) prod *= (c - i) / (n - i);
	return r4(prod);
}

// Student-t upper quantiles for df = 1..30 at one-sided alpha = 0.025 (95% 2-sided), 0.05 (one-sided 5%), 0.20 (80% power)
const T_025 = [0, 12.7062, 4.3027, 3.1824, 2.7764, 2.5706, 2.4469, 2.3646, 2.3060, 2.2622, 2.2281, 2.2010, 2.1788, 2.1604, 2.1448, 2.1314, 2.1199, 2.1098, 2.1009, 2.0930, 2.0860, 2.0796, 2.0739, 2.0687, 2.0639, 2.0595, 2.0555, 2.0518, 2.0484, 2.0452, 2.0423];
const T_050 = [0, 6.3138, 2.9200, 2.3534, 2.1318, 2.0150, 1.9432, 1.8946, 1.8595, 1.8331, 1.8125, 1.7959, 1.7823, 1.7709, 1.7613, 1.7531, 1.7459, 1.7396, 1.7341, 1.7291, 1.7247, 1.7207, 1.7171, 1.7139, 1.7109, 1.7081, 1.7056, 1.7033, 1.7011, 1.6991, 1.6973];
const T_200 = [0, 1.3764, 1.0607, 0.9785, 0.9410, 0.9195, 0.9057, 0.8960, 0.8889, 0.8834, 0.8791, 0.8755, 0.8726, 0.8702, 0.8681, 0.8662, 0.8647, 0.8633, 0.8620, 0.8610, 0.8600, 0.8591, 0.8583, 0.8575, 0.8569, 0.8562, 0.8557, 0.8551, 0.8546, 0.8542, 0.8538];

export function studentTCrit(df: number, oneSidedAlpha: 0.025 | 0.05 | 0.20): number {
	const d = Math.max(1, Math.floor(df));
	const tbl = oneSidedAlpha === 0.025 ? T_025 : oneSidedAlpha === 0.05 ? T_050 : T_200;
	if (d < tbl.length) return tbl[d]!;
	const z = oneSidedAlpha === 0.025 ? 1.959964 : oneSidedAlpha === 0.05 ? 1.644854 : 0.841621;
	// Cornish-Fisher expansion for df > 30
	return z + (z ** 3 + z) / (4 * d) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * d * d);
}

/**
 * Newcombe (1998) Method 10 paired Wilson-score 95% CI for p_arm - p_base (in [0,1] scale).
 * Table: a = both solve, b = arm solves & base fails, c = arm fails & base solves, d = both fail.
 */
export function pairedScoreDiffCi95(a: number, b: number, c: number, d: number): [number, number] {
	const n = a + b + c + d;
	if (n === 0) return [-1, 1];
	const z = 1.959964;
	const z2 = z * z;
	const wilson = (k: number): [number, number] => {
		const p = k / n;
		const denom = 1 + z2 / n;
		const center = (p + z2 / (2 * n)) / denom;
		const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
		return [Math.max(0, center - half), Math.min(1, center + half)];
	};
	const p1 = (a + b) / n;
	const p2 = (a + c) / n;
	const [l1, u1] = wilson(a + b);
	const [l2, u2] = wilson(a + c);
	const denom = Math.sqrt((a + b) * (c + d) * (a + c) * (b + d));
	let phi = 0;
	if (denom > 0) {
		const num = a * d - b * c;
		const adj = num > n / 2 ? num - n / 2 : num < -n / 2 ? num + n / 2 : 0;
		phi = Math.max(-1, Math.min(1, adj / denom));
	}
	const e1 = p1 - l1, e2 = u2 - p2;
	const f1 = u1 - p1, f2 = p2 - l2;
	const lo = Math.max(-1, (p1 - p2) - Math.sqrt(Math.max(0, e1 * e1 - 2 * phi * e1 * e2 + e2 * e2)));
	const hi = Math.min(1, (p1 - p2) + Math.sqrt(Math.max(0, f1 * f1 - 2 * phi * f1 * f2 + f2 * f2)));
	return [r4(lo), r4(hi)];
}

/**
 * Exact paired sign-flip permutation p-value for H0: E[delta] >= 0 vs H1: E[delta] < 0.
 * Enumerates all 2^N sign assignments when N <= 16 (avoiding small-N bootstrap p=0 artifacts:
 * at N=5 all-negative blocks, exact p = 1/32 = 0.03125); uses Phipson & Smyth (2010)
 * (count + 1) / (B + 1) Monte Carlo sign flips when N > 16.
 */
export function exactSignFlipPOneSided(deltas: readonly number[], rng?: () => number, B = 10_000): number {
	const n = deltas.length;
	if (n === 0) return 1;
	const obsSum = deltas.reduce((s, x) => s + x, 0);
	const abs = deltas.map((x) => Math.abs(x));
	if (n <= 16) {
		const total = 1 << n;
		let extreme = 0;
		for (let mask = 0; mask < total; mask++) {
			let sum = 0;
			for (let i = 0; i < n; i++) sum += (mask & (1 << i)) !== 0 ? abs[i]! : -abs[i]!;
			if (sum <= obsSum + 1e-12) extreme++;
		}
		return r4(extreme / total);
	}
	const draw = rng ?? createRng(20261218);
	let extreme = 0;
	for (let b = 0; b < B; b++) {
		let sum = 0;
		for (let i = 0; i < n; i++) sum += draw() < 0.5 ? -abs[i]! : abs[i]!;
		if (sum <= obsSum + 1e-12) extreme++;
	}
	return r4((extreme + 1) / (B + 1));
}

function binomCdf(k: number, n: number, p: number): number {
	let sum = 0, logP = Math.log(p), log1p = Math.log(1 - p);
	let logChoose = 0;
	for (let i = 0; i <= k; i++) {
		if (i > 0) logChoose += Math.log(n - i + 1) - Math.log(i);
		sum += Math.exp(logChoose + i * logP + (n - i) * log1p);
	}
	return Math.min(1, sum);
}

function summarize(arm: ArmName, rs: RunResult[]): ArmSummary {
	const n = rs.length;
	const solved = rs.filter((r) => r.success).length;
	const cost = rs.reduce((s, r) => s + r.totalCostUsd, 0);
	const withMs = rs.filter((r) => typeof r.milestonesTotal === "number" && r.milestonesTotal > 0);
	const withRules = rs.filter((r) => typeof r.standingRulesTotal === "number" && r.standingRulesTotal > 0);
	const areaOf = (r: RunResult): number =>
		typeof r.tokenTurnArea === "number"
			? r.tokenTurnArea
			: r.calls.reduce((s, c) => s + c.usage.input + c.usage.cacheRead + c.usage.cacheWrite, 0);
	return {
		arm, n, solved, solveRatePct: r2((solved / Math.max(1, n)) * 100),
		passAtK: unbiasedPassAtK(n, solved, n),
		passPowK: unbiasedPassPowK(n, solved, n),
		meanCostUsd: r3(mean(rs.map((r) => r.totalCostUsd))),
		costPerSolvedUsd: solved > 0 ? r3(cost / solved) : null,
		meanTurns: r2(mean(rs.map((r) => r.turns))),
		meanCacheHitPct: r2(mean(rs.map((r) => r.cacheHitPct))),
		meanPeakK: r2(mean(rs.map((r) => r.peakCtxTokens / 1000))),
		meanTokenTurnAreaK: r2(mean(rs.map((r) => areaOf(r) / 1000))),
		meanWallSec: r2(mean(rs.map((r) => r.wallMs / 1000))),
		abortedCount: rs.filter((r) => r.aborted || r.timedOut).length,
		summarizerCostUsd: r3(rs.reduce((s, r) => s + r.summarizerCostUsd, 0)),
		meanMilestonePct: withMs.length
			? r2(mean(withMs.map((r) => ((r.milestonesPassed ?? 0) / (r.milestonesTotal ?? 1)) * 100)))
			: null,
		meanStandingRulePct: withRules.length
			? r2(mean(withRules.map((r) => ((r.standingRulesPassed ?? 0) / (r.standingRulesTotal ?? 1)) * 100)))
			: null,
		meanFolds: r2(mean(rs.map((r) => (r.compactionCount ?? 0) + (r.compactCalls ?? 0)))),
		meanNativeCompactions: r2(mean(rs.map((r) => r.compactionCount ?? 0))),
		meanCompactCalls: r2(mean(rs.map((r) => r.compactCalls ?? 0))),
		meanRecalls: r2(mean(rs.map((r) => r.recallCalls ?? 0))),
		meanReReads: r2(mean(rs.map((r) => r.reReadCalls ?? 0))),
	};
}

export function analyze(
	results: readonly RunResult[],
	opts: { baseline?: ArmName; bootstrap?: number; seed?: number; marginPp?: number; scenarioOf?: (taskId: string) => string } = {},
): AnalysisReport {
	const baseline = opts.baseline ?? "baseline-none";
	const B = opts.bootstrap ?? 2000;
	const marginPp = opts.marginPp ?? 2;
	const rng = createRng(opts.seed ?? 20261217);

	const byBlockArm = new Map<string, RunResult>();
	for (const r of results) byBlockArm.set(r.blockId + "|" + r.arm, r);
	const blocks = [...new Set(results.map((r) => r.blockId))];
	const armsPresent = [...new Set(results.map((r) => r.arm))];

	const arms: ArmSummary[] = armsPresent.map((a) => summarize(a, results.filter((r) => r.arm === a)));

	const comparisons: PairedComparison[] = [];
	for (const arm of armsPresent) {
		if (arm === baseline) continue;
		const paired = blocks
			.map((b) => ({ a: byBlockArm.get(b + "|" + arm), base: byBlockArm.get(b + "|" + baseline) }))
			.filter((x): x is { a: RunResult; base: RunResult } => !!x.a && !!x.base);
		if (paired.length === 0) continue;
		const n = paired.length;
		const deltas = paired.map((x) => x.a.totalCostUsd - x.base.totalCostUsd);
		const baseCosts = paired.map((x) => x.base.totalCostUsd);
		const meanDelta = mean(deltas);
		const meanBase = mean(baseCosts);
		const sdDelta = sampleSd(deltas);

		// Use paired Student-t CI at N < 15 to avoid naive small-N percentile bootstrap undercoverage;
		// cluster bootstrap over blocks for N >= 15.
		let lo = meanDelta, hi = meanDelta;
		const ciMethod: "paired-t" | "cluster-bootstrap" = n < 15 ? "paired-t" : "cluster-bootstrap";
		if (n < 15) {
			if (n >= 2) {
				const half = studentTCrit(n - 1, 0.025) * (sdDelta / Math.sqrt(n));
				lo = meanDelta - half;
				hi = meanDelta + half;
			}
		} else {
			const boot: number[] = [];
			for (let i = 0; i < B; i++) {
				let sum = 0;
				for (let j = 0; j < n; j++) sum += deltas[Math.floor(rng() * n)]!;
				boot.push(sum / n);
			}
			boot.sort((x, y) => x - y);
			lo = boot[Math.floor(0.025 * (B - 1))]!;
			hi = boot[Math.floor(0.975 * (B - 1))]!;
		}

		const pOneSided = exactSignFlipPOneSided(deltas, rng, Math.max(B, 10_000));
		const mde80Pct = n >= 2 && meanBase > 1e-9
			? r2(((studentTCrit(n - 1, 0.05) + studentTCrit(n - 1, 0.20)) * (sdDelta / Math.sqrt(n)) / meanBase) * 100)
			: null;

		// Paired cost-per-solved ratio delta + ratio bootstrap when either arm has unsolved runs
		const solvedArmCnt = paired.filter((x) => x.a.success).length;
		const solvedBaseCnt = paired.filter((x) => x.base.success).length;
		const cpsArm = solvedArmCnt > 0 ? paired.reduce((s, x) => s + x.a.totalCostUsd, 0) / solvedArmCnt : null;
		const cpsBase = solvedBaseCnt > 0 ? paired.reduce((s, x) => s + x.base.totalCostUsd, 0) / solvedBaseCnt : null;
		const costPerSolvedDeltaUsd = cpsArm !== null && cpsBase !== null ? r3(cpsArm - cpsBase) : null;
		let costPerSolvedCi95: [number, number] | null = null;
		if (costPerSolvedDeltaUsd !== null) {
			if (solvedArmCnt === n && solvedBaseCnt === n) {
				costPerSolvedCi95 = [r3(lo), r3(hi)];
			} else {
				const rboot: number[] = [];
				for (let i = 0; i < B; i++) {
					let ca = 0, sa = 0, cb = 0, sb = 0;
					for (let j = 0; j < n; j++) {
						const p = paired[Math.floor(rng() * n)]!;
						ca += p.a.totalCostUsd; if (p.a.success) sa++;
						cb += p.base.totalCostUsd; if (p.base.success) sb++;
					}
					if (sa > 0 && sb > 0) rboot.push(ca / sa - cb / sb);
				}
				if (rboot.length >= 20) {
					rboot.sort((x, y) => x - y);
					costPerSolvedCi95 = [r3(rboot[Math.floor(0.025 * (rboot.length - 1))]!), r3(rboot[Math.floor(0.975 * (rboot.length - 1))]!)];
				}
			}
		}

		let a = 0, b = 0, c = 0, d = 0;
		for (const x of paired) {
			if (x.a.success && x.base.success) a++;
			else if (x.a.success && !x.base.success) b++;
			else if (!x.a.success && x.base.success) c++;
			else d++;
		}
		const disc = b + c;
		const mcnemarP = disc === 0 ? 1 : r3(Math.min(1, 2 * binomCdf(Math.min(b, c), disc, 0.5)));
		const solveArm = (solvedArmCnt / n) * 100;
		const solveBase = (solvedBaseCnt / n) * 100;
		const solveDeltaPp = r2(solveArm - solveBase);
		const [sLo, sHi] = pairedScoreDiffCi95(a, b, c, d);
		const solveCi95Pp: [number, number] = [r2(sLo * 100), r2(sHi * 100)];
		const charterArm = paired.reduce((s, x) => s + (x.a.standingRulesPassed ?? 0), 0);
		const charterBase = paired.reduce((s, x) => s + (x.base.standingRulesPassed ?? 0), 0);
		const zeroRegression = solvedArmCnt >= solvedBaseCnt && charterArm >= charterBase;
		const formalNonInferior = solveCi95Pp[0] >= -marginPp;
		comparisons.push({
			arm, baseline, blocks: n,
			meanDeltaUsd: r3(meanDelta), meanDeltaPct: r2((meanDelta / Math.max(1e-9, meanBase)) * 100),
			sdDeltaUsd: r3(sdDelta),
			ci95: [r3(lo), r3(hi)], ciMethod,
			pOneSided, pHolm: pOneSided, mde80Pct,
			costPerSolvedDeltaUsd, costPerSolvedCi95,
			solveArmPct: r2(solveArm), solveBasePct: r2(solveBase), solveDeltaPp,
			solveCi95Pp,
			mcnemarB: b, mcnemarC: c, mcnemarP,
			zeroRegression, formalNonInferior, nonInferior: formalNonInferior,
		});
	}

	// Holm-Bonferroni multiplicity adjustment across comparisons
	if (comparisons.length > 1) {
		const order = comparisons.map((c, idx) => ({ idx, p: c.pOneSided })).sort((x, y) => x.p - y.p);
		let runningMax = 0;
		for (let rank = 0; rank < order.length; rank++) {
			const adj = Math.min(1, (order.length - rank) * order[rank]!.p);
			runningMax = Math.max(runningMax, adj);
			comparisons[order[rank]!.idx]!.pHolm = r4(runningMax);
		}
	}

	const byTask: Record<string, ArmSummary[]> = {};
	const groupKey = opts.scenarioOf ?? ((t: string) => t);
	const groups = [...new Set(results.map((r) => groupKey(r.taskId)))];
	for (const g of groups) {
		const rs = results.filter((r) => groupKey(r.taskId) === g);
		byTask[g] = [...new Set(rs.map((r) => r.arm))].map((a) => summarize(a, rs.filter((r) => r.arm === a)));
	}

	return { blocks: blocks.length, arms, comparisons, byTask, marginPp, analyzeSha256: getAnalyzeSha256() };
}

export function formatReport(rep: AnalysisReport): string {
	const L: string[] = [];
	L.push("=== A/B RESULTS (real provider billing; block = task x seed) ===");
	L.push("blocks=" + rep.blocks + "  non-inferiority margin=" + rep.marginPp + "pp  analyze.ts sha256=" + rep.analyzeSha256.slice(0, 16));
	L.push("\narm              | n | solved | pass^k | ms%   | rules% | mean$  | $/solved | turns | hit%  | peakK | areaM | folds(n+cc) | recalls | reReads | summ$");
	for (const a of rep.arms) {
		const msStr = a.meanMilestonePct !== null ? a.meanMilestonePct + "%" : "-";
		const rlStr = a.meanStandingRulePct !== null ? a.meanStandingRulePct + "%" : "-";
		const cpsStr = a.costPerSolvedUsd !== null ? "$" + a.costPerSolvedUsd.toFixed(3) : "N/A";
		L.push([a.arm.padEnd(16), String(a.n).padEnd(2), String(a.solved).padEnd(6), (r2(a.passPowK * 100) + "%").padEnd(6),
			msStr.padEnd(5), rlStr.padEnd(6),
			("$" + a.meanCostUsd.toFixed(3)).padEnd(6), cpsStr.padEnd(8),
			String(a.meanTurns).padEnd(5), (a.meanCacheHitPct + "%").padEnd(5), String(a.meanPeakK).padEnd(5),
			(a.meanTokenTurnAreaK / 1000).toFixed(2).padEnd(5),
			(a.meanFolds + "(" + a.meanNativeCompactions + "+" + a.meanCompactCalls + ")").padEnd(11), String(a.meanRecalls).padEnd(7), String(a.meanReReads).padEnd(7),
			"$" + a.summarizerCostUsd.toFixed(3)].join(" | "));
	}
	L.push("\n--- paired vs baseline (paired-t CI for N<15; cluster bootstrap for N>=15; exact sign-flip p + Holm) ---");
	L.push("arm              | N  | meanD$  | meanD%  | 95% CI            | p(1s)  | pHolm  | MDE80% | solveDpp (95% CI)       | guardrail");
	for (const c of rep.comparisons) {
		const guard = c.formalNonInferior ? "FORMAL-NI" : c.zeroRegression ? "0-REG(N=" + c.blocks + ")" : "VIOLATION";
		const mdeStr = c.mde80Pct !== null ? c.mde80Pct + "%" : "-";
		const sCi = (c.solveDeltaPp >= 0 ? "+" : "") + c.solveDeltaPp + " [" + c.solveCi95Pp[0] + "," + c.solveCi95Pp[1] + "]";
		L.push([c.arm.padEnd(16), String(c.blocks).padEnd(2), (c.meanDeltaUsd >= 0 ? "+" : "") + c.meanDeltaUsd.toFixed(3),
			(c.meanDeltaPct >= 0 ? "+" : "") + c.meanDeltaPct + "%",
			("[" + c.ci95[0].toFixed(3) + "," + c.ci95[1].toFixed(3) + "]").padEnd(17),
			String(c.pOneSided).padEnd(6), String(c.pHolm).padEnd(6), mdeStr.padEnd(6),
			sCi.padEnd(23), guard].join(" | "));
	}
	L.push("\nReading: meanD%<0 with 95% CI entirely <0 and pHolm<0.05 => real cost savings (check MDE80% for power).");
	L.push("guardrail: FORMAL-NI => paired score CI lower bound >= -margin; 0-REG(N) => zero solve/charter loss at small N.");
	return L.join("\n");
}

function main(): void {
	const argv = process.argv.slice(2);
	const i = argv.indexOf("--in");
	const file = i >= 0 && argv[i + 1] ? argv[i + 1]! : "scripts/ab/results.jsonl";
	const bi = argv.indexOf("--baseline");
	const baseline = bi >= 0 && argv[bi + 1] ? (argv[bi + 1]! as ArmName) : undefined;
	const results = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as RunResult);
	console.log(formatReport(analyze(results, { baseline })));
}

if (process.argv[1] && process.argv[1].endsWith("analyze.ts")) main();

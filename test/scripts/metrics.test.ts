import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	auditSummaryIdentifierHallucinations,
	computeFramesCacheAttribution,
	computeHindsightOptimalFullSweepDP,
} from "../../scripts/metrics.ts";

describe("v4.3 Measurement Primitives (LazySweep DP OPT, Frames, Hallucination Audit)", () => {
	it("computes exact O(T^2) hindsight OPT and verifies LazySweep stays within 2x competitive bound", () => {
		const steps = Array.from({ length: 60 }, (_, t) => ({
			newDeadTokens: 3_000,
			liveTokens: 30_000 + t * 200,
		}));
		const res = computeHindsightOptimalFullSweepDP(steps, { cacheReadRatio: 0.05, cacheWriteMultiplier: 1.0 });
		assert.ok(res.optCostTokens > 0);
		assert.ok(res.optCostTokens < res.neverSweepCostTokens, "sweeping must beat never-sweeping on 60-turn trace");
		assert.ok(res.lazySweepCostTokens >= res.optCostTokens - 1e-6, "online policy cannot beat hindsight OPT");
		assert.ok(
			res.lazySweepOptimalityGapPct < 15,
			`expected LazySweep near OPT on steady trace, got gap ${res.lazySweepOptimalityGapPct}%`,
		);
		assert.ok(res.optSweepTurns.length >= 2);
		assert.ok(res.lazySweepTurns.length >= 2);
	});

	it("never sweeps on a short session where rent never pays off", () => {
		const shortSteps = Array.from({ length: 5 }, () => ({ newDeadTokens: 1_000, liveTokens: 40_000 }));
		const res = computeHindsightOptimalFullSweepDP(shortSteps, { cacheReadRatio: 0.05, cacheWriteMultiplier: 1.0 });
		assert.deepEqual(res.optSweepTurns, []);
		assert.deepEqual(res.lazySweepTurns, []);
		assert.equal(res.lazySweepOptimalityGapPct, 0);
	});

	it("exposes the Frames hit-rate illusion (90% token CH% -> 69% rewrite dollar share) and splits rewrite vs eviction", () => {
		const attr = computeFramesCacheAttribution(
			[
				{ input: 10_000, cacheRead: 90_000, cacheWrite: 0, output: 1_000, expectedWarmPrefixTokens: 90_000 },
				{ input: 35_000, cacheRead: 10_000, cacheWrite: 0, output: 1_000, expectedWarmPrefixTokens: 40_000, prefixMutatedByClient: true },
				{ input: 50_000, cacheRead: 0, cacheWrite: 0, output: 1_000, expectedWarmPrefixTokens: 45_000, prefixMutatedByClient: false },
			],
			{ cacheReadRatio: 0.05, cacheWriteMultiplier: 1.0 },
		);
		assert.equal(attr.deltaNewTokens, 20_000);
		assert.equal(attr.missRewriteTokens, 30_000);
		assert.equal(attr.missEvictionTokens, 45_000);
		assert.ok(attr.prefillQuadWork > 0);
		assert.ok(attr.decodeKvArea > 0);

		const illusion = computeFramesCacheAttribution(
			[{ input: 10_000, cacheRead: 90_000, cacheWrite: 0, output: 500 }],
			{ cacheReadRatio: 0.05, cacheWriteMultiplier: 1.0 },
		);
		assert.equal(illusion.tokenCacheHitPct, 90);
		assert.equal(illusion.rewriteSpendSharePct, 69);
	});

	it("detects hallucinated file paths, symbols, and flags in compaction summaries (arXiv:2612.22551)", () => {
		const rawSpan = "Edited extensions/v4-paging.ts and ran evaluateLazySweepGate with --dry-run (paid_rent_map updated).";
		const cleanSummary = "Updated extensions/v4-paging.ts: added evaluateLazySweepGate, verified --dry-run and paid_rent_map.";
		const badSummary = "Updated extensions/v4-paging.ts and src/phantomCache.ts: called nonexistent_helper with --turbo-mode.";

		const clean = auditSummaryIdentifierHallucinations(cleanSummary, rawSpan);
		assert.equal(clean.hallucinatedIdentifiers.length, 0);
		assert.equal(clean.hallucinationRatePct, 0);
		assert.equal(clean.groundedCount, clean.totalIdentifiers);

		const bad = auditSummaryIdentifierHallucinations(badSummary, rawSpan);
		assert.deepEqual(bad.hallucinatedIdentifiers, ["--turbo-mode", "nonexistent_helper", "src/phantomCache.ts"]);
		assert.ok(bad.hallucinationRatePct > 50);
	});
});

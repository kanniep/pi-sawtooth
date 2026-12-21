import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	computeEoqSoftBudget,
	enrichSummaryWithFolioL2,
	estimateLandingTokens,
	extractFolioL2Manifest,
	reduceBulkyShellOutput,
	shouldFoldOnColdCacheWritePremium,
	shouldTriggerSkiRental,
} from "../extensions/v3-mechanisms.ts";
import type { ActiveEntry } from "../extensions/transcript.ts";

function mkEntry(id: number, role: "user" | "assistant" | "toolResult", content: unknown): ActiveEntry {
	return {
		id,
		record: { id, role, content } as any,
		message: { role, content } as any,
	};
}

describe("v3 Mechanism 1: EOQ / Ski-Rental Trigger + w-Aware Cold-Cache Rule", () => {
	it("computes window-independent EOQ soft budget: lowers 1M over-holding and fixes 200k premature folding", () => {
		const landing = estimateLandingTokens({ retainedHotTailTokens: 20_000 }); // 27.5k
		// 1M Gemini/Qwen (h=0.05, w=1.0, g=3.2k): EOQ ~ 90k << 157k (15% of 1.05M)
		const neon = computeEoqSoftBudget({
			contextWindow: 1_048_576,
			landingTokens: landing,
			growthPerTurn: 3_200,
			cacheDiscount: 0.05,
			cacheWriteRatio: 1.0,
			hasModelPricing: true,
		});
		assert.ok(neon.softBudgetTokens >= 75_000 && neon.softBudgetTokens <= 110_000, `expected ~90k EOQ on 1M, got ${neon.softBudgetTokens}`);
		assert.ok(neon.softBudgetTokens < 157_000, "1M EOQ budget must be tighter than static 15% (157k)");

		// 200k Claude (h=0.05, w=1.25, g=3.2k): EOQ ~ 96k >> 30k (static 15% of 200k)
		const claude = computeEoqSoftBudget({
			contextWindow: 200_000,
			landingTokens: landing,
			growthPerTurn: 3_200,
			cacheDiscount: 0.05,
			cacheWriteRatio: 1.25,
			hasModelPricing: true,
		});
		assert.ok(claude.softBudgetTokens >= 80_000 && claude.softBudgetTokens <= 110_000, `expected ~96k EOQ on 200k Claude, got ${claude.softBudgetTokens}`);

		// Explicit PI_AB_SOFT_BUDGET override bypasses EOQ
		const ov = computeEoqSoftBudget({
			contextWindow: 1_048_576,
			landingTokens: landing,
			growthPerTurn: 3_200,
			cacheDiscount: 0.05,
			cacheWriteRatio: 1.0,
			softOverrideRatio: 0.12,
		});
		assert.equal(ov.source, "override");
		assert.equal(ov.softBudgetTokens, Math.round(1_048_576 * 0.12));
	});

	it("fires 2-competitive online ski-rental trigger once h * excessRent >= A", () => {
		assert.equal(
			shouldTriggerSkiRental({
				accumulatedExcessRentTokens: 200_000,
				currentCtxTokens: 80_000,
				landingTokens: 28_000,
				cacheDiscount: 0.05,
				foldRewriteCostTokens: 30_000,
			}),
			false,
		);
		assert.equal(
			shouldTriggerSkiRental({
				accumulatedExcessRentTokens: 650_000,
				currentCtxTokens: 80_000,
				landingTokens: 28_000,
				cacheDiscount: 0.05,
				foldRewriteCostTokens: 30_000,
			}),
			true,
		);
	});

	it("applies ContextPilot Proposition 6 w-aware cold-cache rule only on write-premium providers (w > 1)", () => {
		// Implicit caches (w = 1.0: Gemini, Qwen, OpenAI): NEVER fire on single miss
		assert.equal(
			shouldFoldOnColdCacheWritePremium({ ctxTokens: 180_000, landingTokens: 28_000, cacheWriteRatio: 1.0 }),
			false,
		);
		// Explicit write-premium (w = 1.25 Anthropic 5m): 0.25 * 180k = 45k > 1.25 * 28k + 2k = 37k -> TRUE
		assert.equal(
			shouldFoldOnColdCacheWritePremium({ ctxTokens: 180_000, landingTokens: 28_000, cacheWriteRatio: 1.25 }),
			true,
		);
		// Below break-even on w = 1.25: 0.25 * 80k = 20k < 37k -> FALSE
		assert.equal(
			shouldFoldOnColdCacheWritePremium({ ctxTokens: 80_000, landingTokens: 28_000, cacheWriteRatio: 1.25 }),
			false,
		);
	});
});

describe("v3 Mechanism 2: Folio L2 Deterministic Manifest + Persistent [Dossier]", () => {
	it("extracts touched files and standing rules and appends missing anchors to multi-entry fold summaries", () => {
		const entries: ActiveEntry[] = [
			mkEntry(1, "user", "Standing rule: all endpoints must include X-Tenant-Audit header.\nDo not create stray temp files in src/."),
			mkEntry(2, "assistant", [{ type: "toolCall", name: "edit", arguments: { path: "src/gateway.js" } }]),
			mkEntry(3, "toolResult", "Updated src/gateway.js and test/gateway.test.js successfully"),
		];
		const m = extractFolioL2Manifest(entries, [1, 3]);
		assert.ok(m.files.includes("src/gateway.js"));
		assert.ok(m.files.includes("test/gateway.test.js"));
		assert.ok(m.dossierRules.some((r) => r.includes("X-Tenant-Audit")));

		const enriched = enrichSummaryWithFolioL2("Completed milestone 1 routing.", entries, [1, 3])!;
		assert.ok(enriched.includes("[L2 files]"), enriched);
		assert.ok(enriched.includes("src/gateway.js"), enriched);
		assert.ok(enriched.includes("[Dossier]"), enriched);
		assert.ok(enriched.includes("X-Tenant-Audit"), enriched);

		// Single-entry [id,id] trim is left untouched
		assert.equal(enrichSummaryWithFolioL2("trimmed", entries, [3, 3]), "trimmed");
	});
});

describe("v3 Mechanism 3: Pre-Insertion Verified Deterministic Log Reduction (EPR-lite)", () => {
	it("compresses bulky >=4KiB bash logs losslessly to disk while preserving head, signal lines, and tail", () => {
		const dir = mkdtempSync(join(tmpdir(), "epr-test-"));
		try {
			const lines = ["=== Starting test suite ==="];
			for (let i = 0; i < 180; i++) {
				lines.push(`[info] compiling module_${i} with standard flags and verbose metadata padding ${"x".repeat(40)}`);
			}
			lines.push("AssertionError: expected 200 received 500 at src/auth.js:42");
			lines.push("not ok 14 - auth token refresh");
			for (let i = 0; i < 40; i++) {
				lines.push(`[info] cleanup step ${i} ${"y".repeat(40)}`);
			}
			lines.push("Tests: 13 passed, 1 failed, 14 total");
			const raw = lines.join("\n");

			const res = reduceBulkyShellOutput("bash", raw, { archiveDir: dir });
			assert.ok(res !== null, "expected EPR receipt for bulky verbose bash output");
			assert.ok(res.receiptBytes < res.rawBytes * 0.6, "must achieve >=40% reduction");
			assert.ok(res.receiptText.includes("AssertionError: expected 200 received 500"));
			assert.ok(res.receiptText.includes("Tests: 13 passed, 1 failed"));
			assert.ok(res.archivePath && existsSync(res.archivePath), "full raw log must be archived on disk");
			assert.equal(readFileSync(res.archivePath, "utf8"), raw);

			// Never touches read or codemode outputs
			assert.equal(reduceBulkyShellOutput("read", raw, { archiveDir: dir }), null);
			assert.equal(reduceBulkyShellOutput("codemode", raw, { archiveDir: dir }), null);
			// Small outputs (<4KiB) untouched
			assert.equal(reduceBulkyShellOutput("bash", "ok\n", { archiveDir: dir }), null);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

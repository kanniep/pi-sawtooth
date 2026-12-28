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
	reduceBulkyCodemodeOutput,
	reduceBulkyShellOutput,
	shouldFoldOnColdCacheWritePremium,
	shouldTriggerSkiRental,
} from "../extensions/v3-mechanisms.ts";
import type { ActiveEntry } from "../extensions/transcript.ts";
import { computeCachePenaltyFactor, computeEffectiveCacheDiscount, isImplicitCacheModel } from "../extensions/index.ts";

function mkEntry(id: number, role: "user" | "assistant" | "toolResult", content: unknown): ActiveEntry {
	return {
		id,
		record: { id, role, content } as any,
		message: { role, content } as any,
	};
}

describe("v3 Mechanism 1: EOQ / Ski-Rental Trigger + w-Aware Cold-Cache Rule", () => {
	it("computes EOQ soft budget: enforces 15% floor on 1M (avoiding premature 110k folds) and fixes 200k premature folding", () => {
		const landing = estimateLandingTokens({ retainedHotTailTokens: 20_000 }); // ~25k (3k static + 20k tail + 2k dossier)
		// 1M Gemini/Qwen (h=0.05, w=1.0, g=3.2k): raw EOQ ~ 90k, floored at 15% (157,286) to avoid extra fold overhead
		const neon = computeEoqSoftBudget({
			contextWindow: 1_048_576,
			landingTokens: landing,
			growthPerTurn: 3_200,
			cacheDiscount: 0.05,
			cacheWriteRatio: 1.0,
			hasModelPricing: true,
		});
		assert.ok(neon.eoqOptimumTokens >= 75_000 && neon.eoqOptimumTokens <= 110_000, `expected ~90k raw EOQ on 1M, got ${neon.eoqOptimumTokens}`);
		assert.equal(neon.softBudgetTokens, Math.round(1_048_576 * 0.15), "1M EOQ budget must enforce 15% floor (157k)");
		// A includes summary output + refetch + overhead (ContextPilot o*sigma_o term), not just w*s.
		assert.ok(neon.foldRewriteCostTokens >= 30_000, `A must include summary/refetch terms, got ${neon.foldRewriteCostTokens}`);
		assert.ok(neon.breakEvenCalls >= 8 && neon.breakEvenCalls <= 14, `expected ~10-call break-even, got ${neon.breakEvenCalls}`);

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

		// Finite-horizon guard defers a late fold by raising the budget to 80% of the window.
		const deferred = computeEoqSoftBudget({
			contextWindow: 1_048_576,
			landingTokens: landing,
			growthPerTurn: 3_200,
			cacheDiscount: 0.05,
			cacheWriteRatio: 1.0,
			hasModelPricing: true,
			expectedRemainingCalls: 2,
		});
		assert.equal(deferred.foldDeferred, true);
		assert.ok(deferred.softBudgetTokens >= 800_000, `deferred budget must not be clamped to 15%, got ${deferred.softBudgetTokens}`);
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
		// Finite-horizon guard suppresses a ski-rental fold that cannot amortize.
		assert.equal(
			shouldTriggerSkiRental({
				accumulatedExcessRentTokens: 650_000,
				currentCtxTokens: 80_000,
				landingTokens: 28_000,
				cacheDiscount: 0.05,
				foldRewriteCostTokens: 30_000,
				expectedRemainingCalls: 2,
			}),
			false,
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

	it("models implicit caches (Qwen/Gemini) with no write surcharge and keeps Anthropic explicit write premium", () => {
		const qwen = { id: "qwen4-max", provider: "alibaba-maas", api: "openai-completions", cost: { input: 1.5, output: 4.5, cacheRead: 0.075, cacheWrite: 1.875 } };
		assert.equal(isImplicitCacheModel(qwen), true);
		assert.ok(Math.abs(computeEffectiveCacheDiscount(qwen) - 0.05) < 1e-9, "Qwen implicit bust is 1.0x input, so h=0.075/1.5=0.05");
		assert.ok(computeCachePenaltyFactor(qwen) > 15, "Qwen penalty must use input as bust price, not nominal cacheWrite");

		const gemini = { id: "gemini-4-neon", provider: "google", api: "google-generative-ai", cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 } };
		assert.equal(isImplicitCacheModel(gemini), true);
		assert.ok(Math.abs(computeEffectiveCacheDiscount(gemini) - 0.05) < 1e-9);

		const claude = { id: "claude-sonnet-4-5", provider: "amazon-bedrock", api: "bedrock-converse-stream", cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } };
		assert.equal(isImplicitCacheModel(claude), false);
		assert.ok(Math.abs(computeEffectiveCacheDiscount(claude) - 0.08) < 1e-9, "Claude explicit write 1.25x gives h=0.3/3.75=0.08");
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
			// Receipt advertises read_ref (not raw filesystem path) to prevent boomerang tools.read dumps
			assert.ok(res.receiptText.includes(`read_ref({id:"epr_${res.sha8}"})`), res.receiptText);
			assert.ok(!res.receiptText.includes("full log:"), "EPR receipt must not advertise raw archivePath");

			// Small outputs (<4KiB) untouched
			assert.equal(reduceBulkyShellOutput("bash", "ok\n", { archiveDir: dir }), null);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("skips structured JSON, JSONL, and unique report/table outputs to prevent EPR boomerang re-reads", () => {
		const dir = mkdtempSync(join(tmpdir(), "epr-struct-"));
		try {
			// Pretty-printed JSON array (>4KB, >=36 lines) -> must return null
			const jsonArr = JSON.stringify(
				Array.from({ length: 60 }, (_, i) => ({ id: i, merchant: `Vendor_${i}`, amount: i * 12.5, category: "tax" })),
				null,
				2,
			);
			assert.ok(Buffer.byteLength(jsonArr, "utf8") > 4096 && jsonArr.split("\n").length >= 36);
			assert.equal(reduceBulkyShellOutput("bash", jsonArr, { archiveDir: dir }), null);

			// JSONL export (>4KB, >=36 lines) -> must return null
			const jsonl = Array.from({ length: 50 }, (_, i) =>
				JSON.stringify({ row: i, account: `acct_${i}`, memo: `detailed ledger description for entry ${i} with unique text` }),
			).join("\n");
			assert.ok(Buffer.byteLength(jsonl, "utf8") > 4096);
			assert.equal(reduceBulkyShellOutput("bash", jsonl, { archiveDir: dir }), null);

			// Unique markdown/prose report (<16KB, <200 lines, no log noise) -> must return null
			const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet"];
			const prose = Array.from({ length: 55 }, (_, i) =>
				`## Section ${words[i % 10]}_${words[Math.floor(i / 10)]}: Summary of filing item with bespoke legal notes and tax basis details for client record.`,
			).join("\n");
			assert.ok(Buffer.byteLength(prose, "utf8") > 4096 && Buffer.byteLength(prose, "utf8") < 16384);
			assert.equal(reduceBulkyShellOutput("bash", prose, { archiveDir: dir }), null);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reduces >=1KiB codemode returns into key-indexed lossless archives with inline small keys", () => {
		const dir = mkdtempSync(join(tmpdir(), "epr-cm-"));
		try {
			const payload = {
				status: "ok",
				summary: "3 routes inspected, 0 syntax errors",
				hugeFile: Array.from({ length: 420 }, (_, i) => `export function routeHandler_${i}(ctx: Context) { return ctx.json({ ok: true, id: ${i} }); }`).join("\n"),
			};
			const raw = `Script completed\nWall time 0.3 seconds\nOutput:\n${JSON.stringify(payload)}`;
			assert.ok(Buffer.byteLength(raw, "utf8") >= 24_576);

			const res = reduceBulkyCodemodeOutput(raw, { archiveDir: dir });
			assert.ok(res !== null, "expected mega codemode JSON payload to produce structured EPR receipt");
			assert.ok(res.receiptBytes < res.rawBytes * 0.6, `must compress >=40%, got ${res.receiptBytes}/${res.rawBytes}`);
			assert.ok(res.receiptText.includes("3 routes inspected, 0 syntax errors"), "small keys must stay inline");
			assert.ok(res.receiptText.includes(`read_ref({id:"cm_${res.sha8}"`), "must include cm_ read_ref hint");
			assert.ok(res.archivePath && existsSync(res.archivePath), "archive file must be persisted");
			const archived = readFileSync(res.archivePath, "utf8");
			assert.ok(archived.split("\n").length > 4, "single-line JSON must be pretty-printed in archive for line-range slicing");
			assert.ok(archived.includes("routeHandler_419"), "archive must preserve full payload losslessly");

			// Error outputs and <512B outputs are never reduced
			assert.equal(reduceBulkyCodemodeOutput(`Script failed\nOutput:\n${"x".repeat(30_000)}`, { archiveDir: dir }), null);
			assert.equal(reduceBulkyCodemodeOutput(raw, { archiveDir: dir, isError: true }), null);
			assert.equal(reduceBulkyCodemodeOutput(`Script completed\nOutput:\n${"x".repeat(400)}`, { archiveDir: dir }), null);
			// v6.14: 512B-24KB outputs now also EPR'd (lowered threshold for deeper savings)
			const midRes = reduceBulkyCodemodeOutput(`Script completed\nOutput:\n${"x".repeat(12_000)}`, { archiveDir: dir });
			assert.ok(midRes !== null, "12KB output must now be EPR'd at 512B threshold");

			// v6.11: multi-line strings inside JSON objects expand to real unescaped sliceable lines (no single-line L5-5 bug)
			assert.ok(archived.includes("=== [bigFile] (") || archived.includes("=== ["), "archive must render readable key section headers");
			assert.ok(archived.split("\n").length > 300, `multi-line string value must expand to real lines, got ${archived.split("\n").length}`);
			assert.ok(!/\[[a-zA-Z0-9_]+\] \(L(\d+)-\1, [5-9]\d{3,}B/.test(res.receiptText), "multi-line bulky key must not collapse to a 1-line range");

			// v6.11: Pi-Bolt 'Warning: truncated output' + mid-string truncated JSON still extracts keys & multi-line archive
			const truncLines = Array.from({ length: 600 }, (_, i) => `line ${i}: export function item_${i}() { return ${i}; }`).join("\n");
			const truncRaw =
				"Script completed\nWall time 0.9 seconds\nOutput:\n\nWarning: truncated output (original token count: 15322)\nTotal output lines: 1\n\n" +
				JSON.stringify({ first: "short-val", doc: truncLines }).slice(0, -120);
			const truncRes = reduceBulkyCodemodeOutput(truncRaw, { archiveDir: dir });
			assert.ok(truncRes, "truncated mega codemode JSON must still reduce cleanly");
			assert.ok(truncRes!.receiptText.includes("[first]") && truncRes!.receiptText.includes("short-val"));
			assert.ok(truncRes!.receiptText.includes("[doc]") && truncRes!.receiptText.includes("truncated"));
			const truncArchive = readFileSync(truncRes!.archivePath!, "utf8");
			assert.ok(truncArchive.split("\n").length > 250, "truncated JSON archive must expand \\n into real sliceable lines");

			// v6.11: explicit [Ref #...] page-in outputs must never be re-EPR'd
			const refPageIn = `Script completed\nWall time 0.2 seconds\nOutput:\n\n[Ref #cm_0fecd180 | codemode | lines 1-300 of 300]\n${truncLines}`;
			assert.equal(reduceBulkyCodemodeOutput(refPageIn, { archiveDir: dir }), null, "read_ref page-in output must not recursively EPR");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

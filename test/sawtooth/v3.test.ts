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
	reduceBulkyReadOutput,
	reduceBulkyShellOutput,
	shouldFoldOnColdCacheWritePremium,
	shouldTriggerSkiRental,
} from "../../extensions/v3-mechanisms.ts";
import type { ActiveEntry } from "../../extensions/transcript.ts";
import { computeCachePenaltyFactor, computeEffectiveCacheDiscount, isImplicitCacheModel } from "../../extensions/index.ts";

function mkEntry(id: number, role: "user" | "assistant" | "toolResult", content: unknown): ActiveEntry {
	return {
		id,
		record: { id, role, content } as any,
		message: { role, content } as any,
	};
}

describe("v3 Mechanism 1: EOQ / Ski-Rental Trigger + w-Aware Cold-Cache Rule", () => {
	it("computes EOQ soft budget: tracks true model-aware EOQ on 1M (~65k GLM, ~85-95k Gemini/Qwen, ~110-130k DeepSeek) and fixes 200k premature folding", () => {
		const landing = estimateLandingTokens({ retainedHotTailTokens: 20_000 }); // ~25k (3k static + 20k tail + 2k dossier)
		// 1M Gemini/Qwen (h=0.05, w=1.0, g=3.2k): EOQ ~ 85-95k (not clamped up to 157k)
		const neon = computeEoqSoftBudget({
			contextWindow: 1_048_576,
			landingTokens: landing,
			growthPerTurn: 3_200,
			cacheDiscount: 0.05,
			cacheWriteRatio: 1.0,
			hasModelPricing: true,
		});
		assert.ok(neon.eoqOptimumTokens >= 75_000 && neon.eoqOptimumTokens <= 110_000, `expected ~90k raw EOQ on 1M, got ${neon.eoqOptimumTokens}`);
		assert.equal(neon.softBudgetTokens, neon.eoqOptimumTokens, "1M EOQ budget must track economic optimum instead of clamping to 157k");

		// 1M GLM (h=0.186, weak cache discount) folds earlier (~65k floor) than DeepSeek (h=0.02, strong cache discount ~125k)
		const glm = computeEoqSoftBudget({
			contextWindow: 1_048_576,
			landingTokens: landing,
			growthPerTurn: 3_200,
			cacheDiscount: 0.186,
			cacheWriteRatio: 1.0,
			hasModelPricing: true,
		});
		const deepseek = computeEoqSoftBudget({
			contextWindow: 1_048_576,
			landingTokens: landing,
			growthPerTurn: 3_200,
			cacheDiscount: 0.02,
			cacheWriteRatio: 1.0,
			hasModelPricing: true,
		});
		assert.ok(glm.softBudgetTokens < neon.softBudgetTokens, `GLM (${glm.softBudgetTokens}) must fold earlier than Gemini (${neon.softBudgetTokens})`);
		assert.ok(neon.softBudgetTokens < deepseek.softBudgetTokens, `Gemini (${neon.softBudgetTokens}) must fold earlier than DeepSeek (${deepseek.softBudgetTokens})`);
		// A includes summary output + refetch + overhead (ContextPilot o*sigma_o term), not just w*s.
		assert.ok(neon.foldRewriteCostTokens >= 28_000, `A must include summary/refetch terms, got ${neon.foldRewriteCostTokens}`);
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

			// Pi-Bolt "Wall time ..." envelope around JSON must NOT break JSON detection
			const wrappedJson = `Wall time 1.2 seconds\nOutput:\n${jsonArr}`;
			assert.equal(reduceBulkyShellOutput("bash", wrappedJson, { archiveDir: dir }), null, "Pi-Bolt Wall time prefix must not defeat JSON skip");

			// ketch scrape / YAML frontmatter markdown + tables must skip EPR
			const scrapedMd = [
				"---",
				"url: https://example.com/filing-2026",
				"title: Q4 Report",
				"words: 1200",
				"---",
				"# Annual Filing",
				...Array.from({ length: 85 }, (_, i) => `| Item ${i} | ${(i * 123.45).toFixed(2)} | Category ${i % 7} | Notes for line ${i} |`),
			].join("\n");
			assert.ok(Buffer.byteLength(scrapedMd, "utf8") > 4096);
			assert.equal(reduceBulkyShellOutput("bash", scrapedMd, { archiveDir: dir }), null, "scraped markdown with frontmatter/tables must skip EPR");

			// Unified git diff must skip EPR
			const gitDiff = [
				"diff --git a/src/a.ts b/src/a.ts",
				"@@ -1,20 +1,22 @@",
				...Array.from({ length: 80 }, (_, i) => `+const line_${i} = computeValue(${i}, "delta payload text for diff");`),
				"diff --git a/src/b.ts b/src/b.ts",
				"@@ -10,5 +10,6 @@",
				"+export const ok = true;",
			].join("\n");
			assert.ok(Buffer.byteLength(gitDiff, "utf8") > 4096);
			assert.equal(reduceBulkyShellOutput("bash", gitDiff, { archiveDir: dir }), null, "git diff must skip EPR");

			// UTF-8 multi-byte (Thai) short output (<3500 chars despite >6KB UTF-8 bytes) must skip EPR
			const thaiShort = Array.from({ length: 45 }, (_, i) => `[info] บันทึกรายการที่ ${i}: ตรวจสอบข้อมูลการเงินและภาษีสำหรับรอบบัญชี`).join("\n");
			assert.ok(Buffer.byteLength(thaiShort, "utf8") > 6000 && thaiShort.length < 3500);
			assert.equal(reduceBulkyShellOutput("bash", thaiShort, { archiveDir: dir }), null, "short UTF-8 Thai output must skip EPR");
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

			// Error outputs and <16KiB outputs are never reduced (prevents codemode boomerangs)
			assert.equal(reduceBulkyCodemodeOutput(`Script failed\nOutput:\n${"x".repeat(30_000)}`, { archiveDir: dir }), null);
			assert.equal(reduceBulkyCodemodeOutput(raw, { archiveDir: dir, isError: true }), null);
			assert.equal(reduceBulkyCodemodeOutput(`Script completed\nOutput:\n${"x".repeat(400)}`, { archiveDir: dir }), null);
			assert.equal(reduceBulkyCodemodeOutput(`Script completed\nOutput:\n${"x".repeat(12_000)}`, { archiveDir: dir }), null, "12KB codemode output must stay raw verbatim below 16KiB floor");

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

describe("iter6: reduceBulkyReadOutput — byte-cap for bulky read results (>= 16 KiB)", () => {
	it("reduces bulky multi-line read to head/tail with lossless archive, slice hint, and read_ref recall", () => {
		const dir = mkdtempSync(join(tmpdir(), "epr-read-"));
		try {
			const lines: string[] = [];
			for (let i = 0; i < 300; i++) lines.push(`line ${i} ${"z".repeat(60)}`);
			const raw = lines.join("\n");
			const res = reduceBulkyReadOutput(raw, { path: "/repo/big.ts", archiveDir: dir });
			assert.ok(res !== null, "expected receipt for >=16KiB read");
			assert.ok(res.receiptBytes < res.rawBytes * 0.6, ">=40% reduction");
			assert.ok(res.receiptText.startsWith("[EPR receipt read #"));
			assert.ok(res.receiptText.includes("line 0 "), "head anchor preserved");
			assert.ok(res.receiptText.includes("line 299 "), "tail anchor preserved");
			assert.ok(res.receiptText.includes(`read_ref({id:"epr_${res.sha8}"})`), "advertises read_ref recall");
			assert.ok(res.receiptText.includes('full file: /repo/big.ts'), "source path advertised for slicing");
			assert.ok(/slice: read\(\{path:"\/repo\/big\.ts", offset:\d+, limit:\d+\}\)/.test(res.receiptText), "slice hint present");
			assert.ok(res.archivePath && existsSync(res.archivePath), "archive on disk");
			assert.equal(readFileSync(res.archivePath, "utf8"), raw, "archive lossless (no secrets)");
			assert.ok(!res.receiptText.includes(res.archivePath!), "must not advertise raw archive path");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("leaves reads below 16 KiB untouched", () => {
		const raw = "x".repeat(16_383);
		assert.equal(reduceBulkyReadOutput(raw, { path: "/a.ts" }), null);
	});

	it("caps minified single-line payloads and still advertises the source file", () => {
		const dir = mkdtempSync(join(tmpdir(), "epr-read-min-"));
		try {
			const raw = `{"k":"${"v".repeat(50_000)}"}`;
			const res = reduceBulkyReadOutput(raw, { path: "/repo/bundle.min.js", archiveDir: dir });
			assert.ok(res !== null);
			assert.ok(res.receiptBytes < res.rawBytes * 0.1, "minified payload shrinks dramatically");
			assert.ok(res.receiptText.includes("full file: /repo/bundle.min.js"));
			assert.equal(readFileSync(res.archivePath!, "utf8"), raw);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("returns null when head/tail already cover the payload (verifier fallback)", () => {
		const raw = "short line\n".repeat(10);
		assert.equal(reduceBulkyReadOutput(raw, { path: "/a.ts", minBytes: 10 }), null);
	});

	it("honours a caller-supplied offset in the slice hint", () => {
		const dir = mkdtempSync(join(tmpdir(), "epr-read-off-"));
		try {
			const lines: string[] = [];
			for (let i = 0; i < 300; i++) lines.push(`row ${i} ${"q".repeat(60)}`);
			const res = reduceBulkyReadOutput(lines.join("\n"), { path: "/repo/t.log", offset: 500, archiveDir: dir });
			assert.ok(res !== null);
			const m = res.receiptText.match(/offset:(\d+), limit:(\d+)/);
			assert.ok(m, "slice hint present");
			assert.ok(Number(m![1]) >= 500, "offset shifted by caller offset");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("redacts secrets in both preview and archive", () => {
		const dir = mkdtempSync(join(tmpdir(), "epr-read-sec-"));
		try {
			const secret = "AKIAIOSFODNN7EXAMPLE";
			const lines = [`aws_key=${secret}`];
			for (let i = 0; i < 300; i++) lines.push(`pad ${i} ${"w".repeat(60)}`);
			const raw = lines.join("\n");
			const res = reduceBulkyReadOutput(raw, { path: "/repo/creds.txt", archiveDir: dir });
			assert.ok(res !== null);
			assert.ok(!res.receiptText.includes(secret), "preview redacted");
			assert.ok(!readFileSync(res.archivePath!, "utf8").includes(secret), "archive redacted");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("is deterministic: identical input yields identical sha8 and receipt", () => {
		const raw = Array.from({ length: 300 }, (_, i) => `det ${i} ${"d".repeat(60)}`).join("\n");
		const a = reduceBulkyReadOutput(raw, { path: "/x.ts" });
		const b = reduceBulkyReadOutput(raw, { path: "/x.ts" });
		assert.ok(a && b);
		assert.equal(a.sha8, b.sha8);
		assert.equal(a.receiptText, b.receiptText);
	});
});


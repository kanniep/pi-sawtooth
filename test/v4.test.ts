import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	applyHsaEmptyWrapper,
	computeAdaptiveMinBatchTokens,
	computeHotStartIndex,
	evaluateBatchPagingGate,
	evaluateLazySweepGate,
	OwnCacheLcpMeter,
	VirtualPagingEngine,
	type PagingMessageLike,
} from "../extensions/v4-paging.ts";

describe("v4 Hybrid: Batch Break-Even Gate (R * c * B > (w - c) * S)", () => {
	it("blocks below minBatchTokens and unprofitable flushes, fires on break-even and hard ceiling", () => {
		const below = evaluateBatchPagingGate({
			coldTokensB: 3_000,
			suffixTokensS: 1_000,
			totalTokens: 50_000,
			contextWindow: 1_000_000,
			cachePriceRatio: 0.10,
			cacheWriteMultiplier: 1.0,
			estimatedRemainingTurns: 12,
			minBatchTokens: 4_000,
			hardCeilingRatio: 0.80,
		});
		assert.equal(below.shouldFlush, false);
		assert.equal(below.reason, "below_min_batch");

		// DeepSeek 50x (c=0.02, w=1.0): R*c*B = 12*0.02*20k = 4.8k vs (w-c)*S = 0.98*40k = 39.2k -> NOT profitable
		const unprof = evaluateBatchPagingGate({
			coldTokensB: 20_000,
			suffixTokensS: 40_000,
			totalTokens: 80_000,
			contextWindow: 1_000_000,
			cachePriceRatio: 0.02,
			cacheWriteMultiplier: 1.0,
			estimatedRemainingTurns: 12,
			minBatchTokens: 10_000,
			hardCeilingRatio: 0.80,
		});
		assert.equal(unprof.shouldFlush, false);
		assert.equal(unprof.reason, "not_profitable");

		// Profitable batch: R=12, c=0.10, B=30k -> 36k > (1.0 - 0.10) * 30k = 27k
		const prof = evaluateBatchPagingGate({
			coldTokensB: 30_000,
			suffixTokensS: 30_000,
			totalTokens: 70_000,
			contextWindow: 1_000_000,
			cachePriceRatio: 0.10,
			cacheWriteMultiplier: 1.0,
			estimatedRemainingTurns: 12,
			minBatchTokens: 10_000,
			hardCeilingRatio: 0.80,
		});
		assert.equal(prof.shouldFlush, true);
		assert.equal(prof.reason, "break_even");

		// Late-session horizon R=2 blocks the same flush
		const late = evaluateBatchPagingGate({
			coldTokensB: 30_000,
			suffixTokensS: 30_000,
			totalTokens: 70_000,
			contextWindow: 1_000_000,
			cachePriceRatio: 0.10,
			cacheWriteMultiplier: 1.0,
			estimatedRemainingTurns: 2,
			minBatchTokens: 10_000,
			hardCeilingRatio: 0.80,
		});
		assert.equal(late.shouldFlush, false);
		assert.equal(late.reason, "not_profitable");

		// Hard ceiling override (>= 80% window with >= minBatch)
		const ceil = evaluateBatchPagingGate({
			coldTokensB: 12_000,
			suffixTokensS: 150_000,
			totalTokens: 170_000,
			contextWindow: 200_000,
			cachePriceRatio: 0.02,
			cacheWriteMultiplier: 1.25,
			estimatedRemainingTurns: 2,
			minBatchTokens: 8_000,
			hardCeilingRatio: 0.80,
		});
		assert.equal(ceil.shouldFlush, true);
		assert.equal(ceil.reason, "hard_ceiling");

		assert.equal(computeAdaptiveMinBatchTokens(40_000), 14_000);
		assert.equal(computeAdaptiveMinBatchTokens(1_048_576), 20_000);
	});
});

describe("v4 Hybrid: L3/L2 Tool Paging, Error Exemption, Monotonic Fold & Fault Pinning", () => {
	it("pages out cold non-error tool outputs, exempts errors/hot window, and pins on read_ref without mutating history", () => {
		const dir = mkdtempSync(join(tmpdir(), "v4-paging-test-"));
		try {
			const eng = new VirtualPagingEngine(dir, {
				schedulingPolicy: "fixed_horizon",
				hotWindowTurns: 2,
				minHotWindowTurns: 2,
				minBatchTokens: 4_000,
				estimatedRemainingTurns: 12,
			});

			const msgs: PagingMessageLike[] = [{ role: "user", content: "Refactor gateway" }];
			const bigOk = Array.from({ length: 300 }, (_, i) => `line ${i}: export const value_${i} = "${"x".repeat(40)}";`).join("\n");
			const bigErr = "Error: test suite failed\ncommand exited with code 1\n" + "trace line\n".repeat(200);

			// Turn 1: cold normal file read (eligible)
			eng.recordAndWrapToolResult({
				toolCallId: "tc1",
				toolName: "read",
				input: { path: "src/gateway.js" },
				content: [{ type: "text", text: bigOk }],
			});
			msgs.push({ role: "assistant", content: "reading gateway" });
			msgs.push({ role: "toolResult", toolCallId: "tc1", toolName: "read", content: [{ type: "text", text: bigOk }] });

			// Turn 2: cold shell error output (MUST be exempt from folding)
			eng.recordAndWrapToolResult({
				toolCallId: "tc2",
				toolName: "bash",
				input: { command: "npm test" },
				content: [{ type: "text", text: bigErr }],
			});
			msgs.push({ role: "assistant", content: "running tests" });
			msgs.push({ role: "toolResult", toolCallId: "tc2", toolName: "bash", content: [{ type: "text", text: bigErr }] });

			// Turn 3: another cold read to exceed minBatchTokens
			eng.recordAndWrapToolResult({
				toolCallId: "tc3",
				toolName: "read",
				input: { path: "src/router.js" },
				content: [{ type: "text", text: bigOk }],
			});
			msgs.push({ role: "assistant", content: "reading router" });
			msgs.push({ role: "toolResult", toolCallId: "tc3", toolName: "read", content: [{ type: "text", text: bigOk }] });

			// Turns 4 & 5: hot recency window (protected)
			for (let t = 4; t <= 5; t++) {
				const id = `tc${t}`;
				eng.recordAndWrapToolResult({
					toolCallId: id,
					toolName: "read",
					input: { path: `src/hot${t}.js` },
					content: [{ type: "text", text: "hot payload ".repeat(100) }],
				});
				msgs.push({ role: "assistant", content: `hot turn ${t}` });
				msgs.push({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "hot payload ".repeat(100) }] });
			}

			const hotIdx = computeHotStartIndex(msgs, 2);
			assert.ok(hotIdx > 5, `expected hot window to start after cold turns, got ${hotIdx}`);

			// Project on LCP cache with generous c=0.10 -> triggers single batch flush for tc1 + tc3 ONLY
			const proj = eng.projectMessages(msgs, {
				contextWindow: 200_000,
				cachePriceRatio: 0.10,
				cacheWriteMultiplier: 1.0,
				headSnapshotCache: false,
			});
			assert.equal(proj.didFlush, true, JSON.stringify(proj.gateDecision));
			assert.equal(proj.foldedInBatch, 2, "only tc1 and tc3 should be paged out");
			assert.ok(proj.reclaimedTokens >= 4_000);

			// Verify tc1 and tc3 replaced by compact handles; tc2 (error) and tc4/tc5 (hot) untouched
			const m1 = proj.messages.find((m) => m.toolCallId === "tc1")!;
			const m2 = proj.messages.find((m) => m.toolCallId === "tc2")!;
			const m3 = proj.messages.find((m) => m.toolCallId === "tc3")!;
			const m4 = proj.messages.find((m) => m.toolCallId === "tc4")!;
			assert.ok(JSON.stringify(m1.content).includes("[Paged out #obs_001"));
			assert.ok(JSON.stringify(m2.content).includes("command exited with code 1"), "error payload must never fold");
			assert.ok(JSON.stringify(m3.content).includes("[Paged out #obs_003"));
			assert.ok(JSON.stringify(m4.content).includes("hot payload"), "hot window must stay intact");

			// L3 disk persistence verified
			const refFile = join(dir, "refs", "obs_001.txt");
			assert.ok(existsSync(refFile));
			assert.equal(readFileSync(refFile, "utf8"), bigOk);

			// Manifest lookup
			const manifestRes = eng.pageInAndPin("manifest");
			assert.equal(manifestRes.found, true);
			assert.ok(manifestRes.text.includes("obs_001 [folded]"));
			assert.ok(manifestRes.text.includes("obs_002 [error]"));

			// Fault-driven tail page-in via read_ref pins artifactKey WITHOUT mutating historical foldedMap
			const pagedIn = eng.pageInAndPin("obs_001", 1, 5);
			assert.equal(pagedIn.found, true);
			assert.equal(pagedIn.pinned, true);
			assert.equal(pagedIn.faultRecorded, true);
			assert.ok(pagedIn.text.includes("line 0: export const value_0"));

			// Monotonic invariant: re-projecting keeps obs_001 folded in history (no prefix cache bust!)
			const proj2 = eng.projectMessages(msgs, {
				contextWindow: 200_000,
				cachePriceRatio: 0.10,
				cacheWriteMultiplier: 1.0,
				headSnapshotCache: false,
			});
			assert.equal(proj2.didFlush, false);
			assert.ok(JSON.stringify(proj2.messages.find((m) => m.toolCallId === "tc1")!.content).includes("[Paged out #obs_001"));

			// Checkpoint reload preserves foldedMap and pinnedArtifacts
			const reloaded = new VirtualPagingEngine(dir);
			assert.equal(reloaded.getStats().foldedCount, 2);
			assert.equal(reloaded.getStats().pinnedCount, 1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("v4 Hybrid: HSA Empty-Result Envelopes & Own-Cache LCP Meter", () => {
	it("wraps silent empty non-error search/lookup results in EMPTY_RESULT envelopes", () => {
		const e1 = applyHsaEmptyWrapper("grep", [{ type: "text", text: "" }], false);
		assert.equal(e1.wrapped, true);
		assert.ok(e1.content![0]!.text.includes("[EMPTY_RESULT tool=grep status=ok]"));

		const e2 = applyHsaEmptyWrapper("find", [{ type: "text", text: "[]" }], false);
		assert.equal(e2.wrapped, true);

		// Errors and non-empty outputs are untouched
		assert.equal(applyHsaEmptyWrapper("grep", [{ type: "text", text: "" }], true).wrapped, false);
		assert.equal(applyHsaEmptyWrapper("grep", [{ type: "text", text: "src/a.ts:1: match" }], false).wrapped, false);
		assert.equal(applyHsaEmptyWrapper("edit", [{ type: "text", text: "" }], false).wrapped, false);
	});

	it("tracks own-cache LCP H_t = min(P_t, LCP_t) across append-only and mutated prefixes", () => {
		const m = new OwnCacheLcpMeter();
		const m1: PagingMessageLike = { role: "user", content: "a".repeat(4000) };
		const m2: PagingMessageLike = { role: "assistant", content: "b".repeat(4000) };
		const m3: PagingMessageLike = { role: "user", content: "c".repeat(2000) };

		const r1 = m.measure([m1, m2]);
		assert.equal(r1.lcpTokens, 0);
		assert.equal(r1.prefixBroken, false);

		// Pure append -> 100% of prior prefix preserved
		const r2 = m.measure([m1, m2, m3]);
		assert.equal(r2.prefixBroken, false);
		assert.ok(r2.hitRatio > 0.75, `expected high LCP hit on append, got ${r2.hitRatio}`);

		// Mutate m2 on LCP cache -> m1 prefix still hits
		const r3 = m.measure([m1, { role: "assistant", content: "short" }, m3], { headSnapshotCache: false });
		assert.equal(r3.prefixBroken, true);
		assert.ok(r3.lcpTokens > 900, `LCP mode should retain m1 tokens, got ${r3.lcpTokens}`);

		// Mutate m2 on head-snapshot cache -> dynamic LCP drops to 0
		const mHead = new OwnCacheLcpMeter();
		mHead.measure([m1, m2], { headSnapshotCache: true });
		const h2 = mHead.measure([m1, { role: "assistant", content: "short" }, m3], { headSnapshotCache: true });
		assert.equal(h2.prefixBroken, true);
		assert.equal(h2.lcpTokens, 0);
	});
});

describe("v4.3 LazySweep: Parameter-Free Rent-or-Buy Scheduler (arXiv:2612.28038)", () => {
	it("sweeps deepest qualifying suffix on LCP and collapses to full batch on head-snapshot", () => {
		const partial = evaluateLazySweepGate({
			candidates: [
				{ toolCallId: "c0", savingsTokens: 1_000, paidRentTokens: 0, retainedAfterTokens: 50_000 },
				{ toolCallId: "c1", savingsTokens: 10_000, paidRentTokens: 0, retainedAfterTokens: 1_000 },
			],
			totalTokens: 61_000,
			contextWindow: 1_000_000,
			cachePriceRatio: 0.10,
			cacheWriteMultiplier: 1.0,
			hardCeilingRatio: 0.80,
		});
		assert.equal(partial.shouldFlush, true);
		assert.equal(partial.reason, "lazysweep_rent");
		assert.equal(partial.sweepStartCandidateIdx, 1);
		assert.equal(partial.coldTokensB, 10_000);

		const headSnap = evaluateLazySweepGate({
			candidates: [
				{ toolCallId: "c0", savingsTokens: 1_000, paidRentTokens: 0, retainedAfterTokens: 50_000 },
				{ toolCallId: "c1", savingsTokens: 10_000, paidRentTokens: 0, retainedAfterTokens: 50_000 },
			],
			totalTokens: 61_000,
			contextWindow: 1_000_000,
			cachePriceRatio: 0.10,
			cacheWriteMultiplier: 1.0,
			hardCeilingRatio: 0.80,
		});
		assert.equal(headSnap.shouldFlush, false);
		assert.equal(headSnap.reason, "rent_accruing");

		// Forward payback cap (maxPaybackTurns=20) blocks late tiny-batch sweeps whose payback K/(r*B) > 20 turns,
		// even after cumulative rent exceeds K, while hardCeilingRatio still overrides.
		const blockedByPayback = evaluateLazySweepGate({
			candidates: [{ toolCallId: "c_tiny", savingsTokens: 1_000, paidRentTokens: 25_000, retainedAfterTokens: 20_000 }],
			totalTokens: 21_000,
			contextWindow: 1_000_000,
			cachePriceRatio: 0.05,
			cacheWriteMultiplier: 1.0,
			hardCeilingRatio: 0.80,
			maxPaybackTurns: 20,
		});
		assert.equal(blockedByPayback.shouldFlush, false);
		assert.equal(blockedByPayback.reason, "rent_accruing");
	});

	it("accrues rent across turns in VirtualPagingEngine, persists paidRent, and sweeps once R_t >= K_t", () => {
		const dir = mkdtempSync(join(tmpdir(), "v43-lazysweep-"));
		try {
			const eng = new VirtualPagingEngine(dir, { hotWindowTurns: 1, minHotWindowTurns: 1 });
			assert.equal(eng.config.schedulingPolicy, "lazysweep");

			const bigPayload = "export const line = 'payload_data_block_0123456789';\n".repeat(250);
			const hotPayload = "hot context token ".repeat(400);
			eng.recordAndWrapToolResult({
				toolCallId: "tc_dead",
				toolName: "read",
				input: { path: "src/big.ts" },
				content: [{ type: "text", text: bigPayload }],
			});
			eng.recordAndWrapToolResult({
				toolCallId: "tc_hot",
				toolName: "read",
				input: { path: "src/hot.ts" },
				content: [{ type: "text", text: hotPayload }],
			});

			const msgs: PagingMessageLike[] = [
				{ role: "user", content: "Refactor" },
				{ role: "assistant", content: "read big" },
				{ role: "toolResult", toolCallId: "tc_dead", toolName: "read", content: [{ type: "text", text: bigPayload }] },
				{ role: "assistant", content: "read hot" },
				{ role: "toolResult", toolCallId: "tc_hot", toolName: "read", content: [{ type: "text", text: hotPayload }] },
			];

			const runtime = { contextWindow: 200_000, cachePriceRatio: 0.10, cacheWriteMultiplier: 1.0, headSnapshotCache: false };
			const first = eng.projectMessages(msgs, runtime);
			assert.equal(first.didFlush, false);
			assert.equal(first.gateDecision.reason, "rent_accruing");

			const eng2 = new VirtualPagingEngine(dir, { hotWindowTurns: 1, minHotWindowTurns: 1 });
			let flushedTurn = -1;
			for (let t = 2; t <= 12; t++) {
				const res = eng2.projectMessages(msgs, runtime);
				if (res.didFlush) {
					flushedTurn = t;
					assert.equal(res.gateDecision.reason, "lazysweep_rent");
					assert.equal(res.foldedInBatch, 1);
					break;
				}
			}
			assert.ok(flushedTurn >= 2 && flushedTurn <= 12, `expected LazySweep to fire once rent>=price, got turn ${flushedTurn}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("assigns distinct artifactKeys and readable targets to codemode/generic tools without global pin collapse", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v4-cm-"));
		try {
			const eng = new VirtualPagingEngine(dir, {
				schedulingPolicy: "fixed_horizon",
				minFoldableTokens: 50,
				minBatchTokens: 100,
				hotWindowTurns: 1,
				minHotWindowTurns: 1,
			});
			const bigA = Array.from({ length: 120 }, (_, i) => `A-line-${i}`).join("\n");
			const bigB = Array.from({ length: 120 }, (_, i) => `B-line-${i}`).join("\n");
			const hot = "hot-output";

			const rA = eng.recordAndWrapToolResult({
				toolCallId: "cm_1",
				toolName: "codemode",
				input: { code: "// @options: {}\nconst x = await tools.read({ path: 'a.ts' });\nreturn x;" },
				content: [{ type: "text", text: bigA }],
			});
			const rB = eng.recordAndWrapToolResult({
				toolCallId: "cm_2",
				toolName: "codemode",
				input: { code: "const y = await tools.grep({ pattern: 'foo' });\nreturn y;" },
				content: [{ type: "text", text: bigB }],
			});
			const rGen1 = eng.recordAndWrapToolResult({
				toolCallId: "gen_1",
				toolName: "custom_tool",
				input: { query: "alpha" },
				content: [{ type: "text", text: bigA }],
			});
			const rGen2 = eng.recordAndWrapToolResult({
				toolCallId: "gen_2",
				toolName: "custom_tool",
				input: { query: "beta" },
				content: [{ type: "text", text: bigB }],
			});
			eng.recordAndWrapToolResult({
				toolCallId: "cm_hot",
				toolName: "codemode",
				input: { code: "return 'hot';" },
				content: [{ type: "text", text: hot }],
			});

			assert.notEqual(rA.refRecord?.artifactKey, rB.refRecord?.artifactKey);
			assert.notEqual(rA.refRecord?.artifactKey, "tool:codemode");
			assert.ok(rA.refRecord?.summaryTarget.includes("tools.read"), rA.refRecord?.summaryTarget);
			assert.notEqual(rGen1.refRecord?.artifactKey, rGen2.refRecord?.artifactKey);

			// Pinning cm_1 via read_ref must NOT pin cm_2.
			eng.pageInAndPin(rA.refRecord!.refId, 1, 5);
			const msgs: PagingMessageLike[] = [
				{ role: "user", content: "Run scripts" },
				{ role: "assistant", content: "call A" },
				{ role: "toolResult", toolCallId: "cm_1", toolName: "codemode", content: [{ type: "text", text: bigA }] },
				{ role: "assistant", content: "call B" },
				{ role: "toolResult", toolCallId: "cm_2", toolName: "codemode", content: [{ type: "text", text: bigB }] },
				{ role: "assistant", content: "call hot" },
				{ role: "toolResult", toolCallId: "cm_hot", toolName: "codemode", content: [{ type: "text", text: hot }] },
			];
			const proj = eng.projectMessages(msgs, {
				contextWindow: 200_000,
				cachePriceRatio: 0.1,
				cacheWriteMultiplier: 1.0,
				headSnapshotCache: false,
			});
			assert.equal(proj.didFlush, true);
			assert.equal(proj.foldedInBatch, 1, "cm_2 must fold even though cm_1 was pinned");

			// Re-running the EXACT same folded script B must trigger a fault; a brand-new script C must NOT.
			const rC = eng.recordAndWrapToolResult({
				toolCallId: "cm_3",
				toolName: "codemode",
				input: { code: "return await tools.ls({ path: '.' });" },
				content: [{ type: "text", text: bigB }],
			});
			assert.equal(rC.detectedFault, false);
			const rBRepeat = eng.recordAndWrapToolResult({
				toolCallId: "cm_2_repeat",
				toolName: "codemode",
				input: { code: "const y = await tools.grep({ pattern: 'foo' });\nreturn y;" },
				content: [{ type: "text", text: bigB }],
			});
			assert.equal(rBRepeat.detectedFault, true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("prunes stale paidRent entries when toolCallIds disappear after LLM folds/compaction", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v4-rentprune-"));
		try {
			const eng = new VirtualPagingEngine(dir, { hotWindowTurns: 1, minHotWindowTurns: 1 });
			const bigPayload = Array.from({ length: 180 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n");
			const hotPayload = Array.from({ length: 400 }, (_, i) => `hot ${i} ${"h".repeat(36)}`).join("\n");
			eng.recordAndWrapToolResult({
				toolCallId: "tc_folded_by_llm",
				toolName: "read",
				input: { path: "src/old.ts" },
				content: [{ type: "text", text: bigPayload }],
			});
			eng.recordAndWrapToolResult({
				toolCallId: "tc_hot",
				toolName: "read",
				input: { path: "src/hot.ts" },
				content: [{ type: "text", text: hotPayload }],
			});
			const msgsBefore: PagingMessageLike[] = [
				{ role: "user", content: "Inspect" },
				{ role: "assistant", content: "read old" },
				{ role: "toolResult", toolCallId: "tc_folded_by_llm", toolName: "read", content: [{ type: "text", text: bigPayload }] },
				{ role: "assistant", content: "read hot" },
				{ role: "toolResult", toolCallId: "tc_hot", toolName: "read", content: [{ type: "text", text: hotPayload }] },
			];
			const runtime = { contextWindow: 200_000, cachePriceRatio: 0.05, cacheWriteMultiplier: 1.0, headSnapshotCache: false, turn: 1, deferRentCheckpoint: true };
			eng.projectMessages(msgsBefore, runtime);
			assert.equal(eng.flushCheckpointIfDirty(), true);
			const cp1 = JSON.parse(readFileSync(join(dir, "v4-paging.json"), "utf8"));
			assert.ok(cp1.paidRent.tc_folded_by_llm > 0, "rent should accrue while message is live");

			// Simulate LLM fold removing tc_folded_by_llm from messages.
			const msgsAfter: PagingMessageLike[] = [
				{ role: "user", content: "[Summary of old work]" },
				{ role: "assistant", content: "read hot" },
				{ role: "toolResult", toolCallId: "tc_hot", toolName: "read", content: [{ type: "text", text: hotPayload }] },
			];
			eng.projectMessages(msgsAfter, { ...runtime, turn: 2 });
			assert.equal(eng.flushCheckpointIfDirty(), true, "pruning stale rent must mark checkpoint dirty");
			const cp2 = JSON.parse(readFileSync(join(dir, "v4-paging.json"), "utf8"));
			assert.equal(cp2.paidRent.tc_folded_by_llm, undefined, "stale paidRent key must be pruned");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

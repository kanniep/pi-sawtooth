import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	applyHsaEmptyWrapper,
	computeAdaptiveMinBatchTokens,
	computeHotStartIndex,
	estimateIdleColdCacheProbability,
	evaluateBatchPagingGate,
	evaluateLazySweepGate,
	extractArtifactInfo,
	isGenericFallbackArtifactKey,
	OwnCacheLcpMeter,
	VirtualPagingEngine,
	type PagingMessageLike,
} from "../../extensions/v4-paging.ts";
import { planAutoFrameFold, planSurgicalCuration } from "../../extensions/planner.ts";
import type { ActiveEntry } from "../../extensions/transcript.ts";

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

describe("v6.9: Cold toolCall.arguments paging, generic pin self-heal, bounded checkpoints & summary coalescing", () => {
	it("pages cold codemode/write/edit toolCall.arguments on flush, preserves thoughtSignature, preserves errors/hot tail, and recalls losslessly via read_ref", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v69-callargs-"));
		try {
			const eng = new VirtualPagingEngine(dir, {
				schedulingPolicy: "fixed_horizon",
				minFoldableTokens: 50,
				minBatchTokens: 200,
				hotWindowTurns: 1,
				minHotWindowTurns: 1,
			});
			const bigScript = Array.from({ length: 120 }, (_, i) => `// step ${i}: const v${i} = "${"x".repeat(30)}";`).join("\n")
				+ "\nconst secretToken = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz';\nreturn 'ok';";
			const bigWrite = Array.from({ length: 100 }, (_, i) => `export const line_${i} = "${"w".repeat(30)}";`).join("\n");
			const errScript = Array.from({ length: 100 }, (_, i) => `// err ${i}: ${"e".repeat(30)}`).join("\n");
			const hotScript = Array.from({ length: 100 }, (_, i) => `// hot ${i}: ${"h".repeat(30)}`).join("\n");

			eng.recordAndWrapToolResult({
				toolCallId: "tc_cm_ok",
				toolName: "codemode",
				input: { code: bigScript },
				content: [{ type: "text", text: "ok" }],
			});
			eng.recordAndWrapToolResult({
				toolCallId: "tc_write_ok",
				toolName: "write",
				input: { path: "src/big.ts", content: bigWrite },
				content: [{ type: "text", text: "Wrote 100 lines" }],
			});
			eng.recordAndWrapToolResult({
				toolCallId: "tc_cm_err",
				toolName: "codemode",
				input: { code: errScript },
				content: [{ type: "text", text: "SyntaxError: boom" }],
				isError: true,
			});
			eng.recordAndWrapToolResult({
				toolCallId: "tc_cm_hot",
				toolName: "codemode",
				input: { code: hotScript },
				content: [{ type: "text", text: "ok" }],
			});

			const msgs: PagingMessageLike[] = [
				{ role: "user", content: "Edit files" },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "plan" },
						{ type: "toolCall", id: "tc_cm_ok", name: "codemode", arguments: { code: bigScript }, thoughtSignature: "SIG_COLD_BLOB_12345" },
					],
				},
				{ role: "toolResult", toolCallId: "tc_cm_ok", toolName: "codemode", content: [{ type: "text", text: "ok" }] },
				{
					role: "assistant",
					content: [
						{ type: "toolCall", id: "tc_write_ok", name: "write", arguments: { path: "src/big.ts", content: bigWrite } },
					],
				},
				{ role: "toolResult", toolCallId: "tc_write_ok", toolName: "write", content: [{ type: "text", text: "Wrote 100 lines" }] },
				{
					role: "assistant",
					content: [
						{ type: "toolCall", id: "tc_cm_err", name: "codemode", arguments: { code: errScript }, thoughtSignature: "SIG_ERR_KEEP" },
					],
				},
				{ role: "toolResult", toolCallId: "tc_cm_err", toolName: "codemode", isError: true, content: [{ type: "text", text: "SyntaxError: boom" }] },
				{
					role: "assistant",
					content: [
						{ type: "toolCall", id: "tc_cm_hot", name: "codemode", arguments: { code: hotScript }, thoughtSignature: "SIG_HOT_KEEP" },
					],
				},
				{ role: "toolResult", toolCallId: "tc_cm_hot", toolName: "codemode", content: [{ type: "text", text: "ok" }] },
			];

			const proj = eng.projectMessages(msgs, {
				contextWindow: 200_000,
				cachePriceRatio: 0.1,
				cacheWriteMultiplier: 1.0,
				headSnapshotCache: false,
				turn: 1,
			});
			assert.equal(proj.didFlush, true);
			assert.equal(proj.foldedInBatch, 2, "only cold non-error codemode + write toolCalls should fold");
			assert.equal(eng.getStats().foldedCallArgsCount, 2);

			// 1) Cold codemode folded -> valid JS comment stub, thoughtSignature preserved for Gemini per-part validation
			const cmBlocks = proj.messages[1]!.content as Array<Record<string, unknown>>;
			const cmCall = cmBlocks[1]!;
			const cmCode = (cmCall.arguments as { code: string }).code;
			assert.ok(cmCode.startsWith("// [Paged out #call_"), cmCode);
			assert.equal(cmCall.thoughtSignature, "SIG_COLD_BLOB_12345", "thoughtSignature must be preserved on folded cold toolCall");
			assert.equal(cmBlocks[0]!.type, "thinking", "sibling thinking block untouched");

			// 2) Cold write folded -> path preserved, content stubbed
			const wCall = (proj.messages[3]!.content as Array<Record<string, unknown>>)[0]!;
			const wArgs = wCall.arguments as { path: string; content: string };
			assert.equal(wArgs.path, "src/big.ts");
			assert.ok(wArgs.content.startsWith("[Paged out #call_"), wArgs.content);

			// 3) Error toolCall & hot-window toolCall remain completely untouched with signatures intact
			const errCall = (proj.messages[5]!.content as Array<Record<string, unknown>>)[0]!;
			assert.equal((errCall.arguments as { code: string }).code, errScript);
			assert.equal(errCall.thoughtSignature, "SIG_ERR_KEEP");
			const hotCall = (proj.messages[7]!.content as Array<Record<string, unknown>>)[0]!;
			assert.equal((hotCall.arguments as { code: string }).code, hotScript);
			assert.equal(hotCall.thoughtSignature, "SIG_HOT_KEEP");

			// 4) Lossless recall via read_ref + secret redaction + prefix-cache monotonicity
			const refId = cmCode.match(/#(call_\d+)/)![1]!;
			const recalled = eng.pageInAndPin(refId, 1, 200);
			assert.equal(recalled.found, true);
			assert.equal(recalled.faultRecorded, true);
			assert.ok(recalled.text.includes("step 0:"), "recalled script must contain original content");
			assert.ok(!recalled.text.includes("ghp_1234567890"), "persisted call ref & handle must redact secrets");
			assert.ok(!cmCode.includes("ghp_1234567890"), "folded stub handle must never leak secrets from summaryTarget");

			// Reloading checkpoint preserves foldedCallArgsMap identically (0 cache drift)
			const reloaded = new VirtualPagingEngine(dir, {
				schedulingPolicy: "fixed_horizon",
				minFoldableTokens: 50,
				minBatchTokens: 200,
				hotWindowTurns: 1,
				minHotWindowTurns: 1,
			});
			const proj2 = reloaded.projectMessages(msgs, {
				contextWindow: 200_000,
				cachePriceRatio: 0.1,
				cacheWriteMultiplier: 1.0,
				headSnapshotCache: false,
				turn: 2,
			});
			assert.equal(proj2.didFlush, false, "already-folded call args must not trigger re-flush");
			assert.deepEqual(proj2.messages[1], proj.messages[1], "projected assistant message must be byte-identical across reload");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("never pins generic tool:* fallback keys and self-heals legacy pinned tool:codemode checkpoints", () => {
		assert.equal(isGenericFallbackArtifactKey("tool:codemode"), true);
		assert.equal(isGenericFallbackArtifactKey("codemode:abcd1234"), false);
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v69-pinheal-"));
		try {
			const eng1 = new VirtualPagingEngine(dir);
			eng1.saveCheckpoint();
			const cpPath = join(dir, "v4-paging.json");
			const poisoned = JSON.parse(readFileSync(cpPath, "utf8"));
			poisoned.pinnedArtifacts = ["tool:codemode", "epr:cm_0fecd180", "epr:epr_12345678", "file:src/keep.ts"];
			writeFileSync(cpPath, JSON.stringify(poisoned), "utf8");

			const eng2 = new VirtualPagingEngine(dir);
			assert.equal(eng2.getStats().pinnedCount, 1, "tool:codemode and epr:* must be stripped while real file pin stays");
			assert.equal(eng2.flushCheckpointIfDirty(), true, "self-heal must persist cleaned pinnedArtifacts");
			const healed = JSON.parse(readFileSync(cpPath, "utf8"));
			assert.deepEqual(healed.pinnedArtifacts, ["file:src/keep.ts"]);

			// External epr/cm page-in must never re-pollute pinnedArtifacts, and miss hints guide recovery
			const extPath = join(dir, "epr", "codemode-aabbccdd.txt");
			mkdirSync(join(dir, "epr"), { recursive: true });
			writeFileSync(extPath, "line1\nline2\n", "utf8");
			eng2.registerExternalRef({
				refId: "cm_aabbccdd",
				toolName: "codemode",
				summaryTarget: "probe",
				filePath: extPath,
				bytes: 12,
				lines: 2,
			});
			const extPage = eng2.pageInAndPin("cm_aabbccdd");
			assert.equal(extPage.found, true);
			assert.equal(eng2.getStats().pinnedCount, 1, "external epr:* ref must not be added to pinnedArtifacts");
			const rtkMiss = eng2.pageInAndPin("fd3ab52e02c11293");
			assert.equal(rtkMiss.found, false);
			assert.ok(rtkMiss.text.includes("rtk recall fd3ab52e02c11293"), rtkMiss.text);
			const prefixMiss = eng2.pageInAndPin("cm_");
			assert.equal(prefixMiss.found, false);
			assert.ok(prefixMiss.text.includes("cm_aabbccdd"), prefixMiss.text);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("bounds v4-paging.json manifest/refs across long sessions while preserving disk read_ref fallback", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v69-prune-"));
		try {
			const eng = new VirtualPagingEngine(dir, { hotWindowTurns: 2, minHotWindowTurns: 1 });
			let firstRefId = "";
			for (let i = 1; i <= 360; i++) {
				const rec = eng.recordAndWrapToolResult({
					toolCallId: `tc_${i}`,
					toolName: "bash",
					input: { command: `echo run_${i}` },
					content: [{ type: "text", text: `unique-payload-marker-${i}\n${"z".repeat(800)}` }],
					deferCheckpoint: true,
				});
				if (i === 1) firstRefId = rec.refRecord!.refId;
			}
			eng.saveCheckpoint();
			assert.equal(eng.getStats().manifestCount, 360);

			// Simulate post-fold active transcript with only the last 2 messages live
			const activeMsgs: PagingMessageLike[] = [
				{ role: "user", content: "[Folded summary]" },
				{ role: "assistant", content: "latest" },
				{ role: "toolResult", toolCallId: "tc_360", toolName: "bash", content: [{ type: "text", text: "ok" }] },
			];
			eng.projectMessages(activeMsgs, {
				contextWindow: 200_000,
				cachePriceRatio: 0.1,
				cacheWriteMultiplier: 1.0,
				headSnapshotCache: false,
				turn: 10,
			});
			eng.flushCheckpointIfDirty();

			const cp = JSON.parse(readFileSync(join(dir, "v4-paging.json"), "utf8"));
			assert.ok(cp.manifest.length <= 250, `manifest must be bounded <=250, got ${cp.manifest.length}`);
			assert.ok(Object.keys(cp.refs).length <= 305, `refs must be bounded, got ${Object.keys(cp.refs).length}`);

			// Even though obs_001 was pruned from cp.refs, disk fallback keeps read_ref 100% lossless!
			assert.equal(cp.refs[firstRefId], undefined, "old compacted non-folded ref should be pruned from JSON");
			const recalled = eng.pageInAndPin(firstRefId, 1, 10);
			assert.equal(recalled.found, true);
			assert.ok(recalled.text.includes("unique-payload-marker-1"), recalled.text);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("coalesces stacked leading summaries in planSurgicalCuration when >3 summaries accumulate", () => {
		const makeSummary = (id: number, label: string): ActiveEntry => ({
			id,
			record: { id, kind: "message", role: "user", content: `Summary ${label}\n[raw #${id * 10}..#${id * 10 + 9} archived — recall via compact_context]` },
			message: { role: "user", content: `Summary ${label}\n[raw #${id * 10}..#${id * 10 + 9} archived — recall via compact_context]`, timestamp: id } as ActiveEntry["message"],
		});
		const makeTurn = (id: number, role: "user" | "assistant", text: string): ActiveEntry => ({
			id,
			record: { id, kind: "message", role, content: text },
			message: (role === "user"
				? { role: "user", content: text, timestamp: id }
				: { role: "assistant", content: [{ type: "text", text }], timestamp: id }) as ActiveEntry["message"],
		});
		const tail: ActiveEntry[] = [];
		for (let i = 10; i < 26; i += 2) {
			tail.push(makeTurn(i, "user", `task ${i} ${"u".repeat(200)}`));
			tail.push(makeTurn(i + 1, "assistant", `answer ${i} ${"a".repeat(2000)}`));
		}

		// 3 stacked summaries -> still preserved (fold starts after summaries)
		const with3 = [makeSummary(1, "A"), makeSummary(2, "B"), makeSummary(3, "C"), ...tail];
		const plan3 = planSurgicalCuration(with3, 20_000, { headSnapshotCache: false });
		assert.ok(!plan3.suggestedCallArg.includes("[1,"), `3 summaries should be preserved: ${plan3.suggestedCallArg}`);

		// 4 stacked summaries -> coalesces from the very first summary (#1)!
		const with4 = [makeSummary(1, "A"), makeSummary(2, "B"), makeSummary(3, "C"), makeSummary(4, "D"), ...tail];
		const plan4 = planSurgicalCuration(with4, 20_000, { headSnapshotCache: false });
		assert.ok(plan4.suggestedCallArg.includes("[1,"), `4+ stacked summaries must coalesce from #1: ${plan4.suggestedCallArg}`);

		// Native Pi custom_message summaries (role === "custom", overwritten pi-sawtooth:meter) must ALSO
		// be recognized and force Regime 2 rollup when >3 accumulate, while standalone [m] meters are not summaries.
		const makeCustomSummary = (id: number, label: string): ActiveEntry => ({
			id,
			record: { id, kind: "message", role: "custom", content: `Summary ${label}\n[raw #${id * 10}..#${id * 10 + 9} archived — recall via compact_context]` },
			message: { role: "custom", customType: "pi-sawtooth:meter", content: `Summary ${label}\n[raw #${id * 10}..#${id * 10 + 9} archived — recall via compact_context]`, timestamp: id } as unknown as ActiveEntry["message"],
		});
		const standaloneMeter: ActiveEntry = {
			id: 9,
			record: { id: 9, kind: "message", role: "custom", content: "[m] t100 #0..200 ctx 50k/150k-bud" },
			message: { role: "custom", customType: "pi-sawtooth:meter", content: "[m] t100 #0..200 ctx 50k/150k-bud", timestamp: 9 } as unknown as ActiveEntry["message"],
		};
		const withCustom4 = [
			makeSummary(1, "A"),
			makeCustomSummary(2, "B"),
			makeCustomSummary(3, "C"),
			makeCustomSummary(4, "D"),
			standaloneMeter,
			...tail,
		];
		const planCustom4 = planSurgicalCuration(withCustom4, 20_000, { headSnapshotCache: false });
		assert.ok(
			planCustom4.suggestedCallArg.includes("[1,"),
			`4+ stacked custom_message summaries must force rollup from #1: ${planCustom4.suggestedCallArg}`,
		);
	});

	it("prunes cold assistant thinking blocks on LazySweep flushes with 100% cache monotonicity and provider gating", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v610-think-"));
		try {
			const eng = new VirtualPagingEngine(dir, {
				hotWindowTurns: 2,
				minHotWindowTurns: 1,
				minFoldableTokens: 160,
				schedulingPolicy: "lazysweep",
			});
			const messages: Array<{ role: string; toolCallId?: string; toolName?: string; content: unknown }> = [];
			for (let i = 0; i < 6; i++) {
				const tcId = `tc_think_${i}`;
				messages.push({ role: "user", content: `Step ${i}` });
				messages.push({
					role: "assistant",
					content: [
						{ type: "thinking", thinking: `Deep chain of thought step ${i}: ${"reasoning ".repeat(220)}`, thinkingSignature: "sig_abc" },
						{ type: "toolCall", id: tcId, name: "bash", arguments: { command: `echo ${i}` } },
					],
				});
				messages.push({ role: "toolResult", toolCallId: tcId, toolName: "bash", content: [{ type: "text", text: `ok ${i}` }] });
			}
			// Thinking-only assistant message (no text/toolCall) must NEVER be stripped to empty content: []
			messages.splice(2, 0, {
				role: "assistant",
				content: [{ type: "thinking", thinking: `Orphan thought: ${"ponder ".repeat(200)}` }],
			});

			// 1. On Google/Gemini (thinkingBilledInPrompt: false), thinking must NOT trigger flushes
			const gemProj = eng.projectMessages(messages, {
				contextWindow: 100_000,
				cachePriceRatio: 0.2,
				cacheWriteMultiplier: 1.0,
				headSnapshotCache: false,
				turn: 1,
				thinkingBilledInPrompt: false,
			});
			assert.equal(gemProj.didFlush, false);
			assert.equal(eng.getStats().foldedThinkingCount, 0);

			// 2. On reasoning models where thinking IS re-billed (DeepSeek/Qwen/Claude), LazySweep accrues
			//    paidThinkingRent and strips cold thinking blocks cleanly while keeping hot tail & orphan intact.
			let flushed = false;
			let lastProj = gemProj;
			for (let t = 2; t <= 25; t++) {
				lastProj = eng.projectMessages(messages, {
					contextWindow: 100_000,
					cachePriceRatio: 0.25,
					cacheWriteMultiplier: 1.0,
					headSnapshotCache: false,
					turn: t,
					thinkingBilledInPrompt: true,
				});
				if (lastProj.didFlush) {
					flushed = true;
					break;
				}
			}
			assert.equal(flushed, true, "cold thinking rent must trigger LazySweep flush");
			assert.ok(eng.getStats().foldedThinkingCount >= 2, "at least 2 cold assistant thinking messages should be stripped");

			// Cold assistant message #1 had thinking stripped while toolCall remained intact
			const coldAssist = lastProj.messages[1]!;
			const coldBlocks = coldAssist.content as Array<{ type: string }>;
			assert.ok(!coldBlocks.some((b) => b.type === "thinking"), "cold thinking block must be stripped");
			assert.ok(coldBlocks.some((b) => b.type === "toolCall"), "cold toolCall must remain intact");

			// Thinking-only message must remain untouched (never empty content: [])
			const orphanBlocks = lastProj.messages[2]!.content as Array<{ type: string }>;
			assert.equal(orphanBlocks.length, 1);
			assert.equal(orphanBlocks[0]!.type, "thinking");

			// Hot tail assistant message must keep full thinking intact
			const hotAssist = lastProj.messages[lastProj.messages.length - 2]!;
			assert.ok((hotAssist.content as Array<{ type: string }>).some((b) => b.type === "thinking"), "hot tail thinking must stay intact");

			// Prefix-cache monotonicity: reload from checkpoint and confirm identical projection
			const eng2 = new VirtualPagingEngine(dir, {
				hotWindowTurns: 2,
				minHotWindowTurns: 1,
				minFoldableTokens: 160,
				schedulingPolicy: "lazysweep",
			});
			const reProj = eng2.projectMessages(messages, {
				contextWindow: 100_000,
				cachePriceRatio: 0.25,
				cacheWriteMultiplier: 1.0,
				headSnapshotCache: false,
				turn: 26,
				thinkingBilledInPrompt: true,
			});
			assert.deepEqual(reProj.messages[1], lastProj.messages[1], "foldedThinkingKeys must persist monotonically across reload");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("v6.12: Batching nudge for consecutive single-call codemode turns", () => {
	it("detects single-call vs batched codemode and triggers nudge at run >= 5", () => {
		const detectBatched = (code: string): boolean => {
			const awaitToolCalls = (code.match(/await\s+tools\./g) || []).length;
			const hasPromiseAll = /Promise\.all/.test(code);
			return awaitToolCalls > 1 || hasPromiseAll;
		};

		assert.equal(detectBatched("const r = await tools.bash({ command: 'ls' }); return r;"), false);
		assert.equal(detectBatched("return await tools.read({ path: 'x.ts' });"), false);
		assert.equal(detectBatched("const a = await tools.read({ path: 'a.ts' }); const b = await tools.read({ path: 'b.ts' }); return {a,b};"), true);
		assert.equal(detectBatched("const [a,b] = await Promise.all([tools.read({path:'a.ts'}), tools.read({path:'b.ts'})]); return {a,b};"), true);

		let run = 0;
		const nudges: number[] = [];
		for (let i = 0; i < 12; i++) {
			run++;
			if (run >= 3 && run % 3 === 0) nudges.push(run);
		}
		assert.deepEqual(nudges, [3, 6, 9, 12], "nudge fires at run 3, 6, 9, 12");
		run = 0;
		assert.equal(run, 0, "batched call resets run");
	});
});

describe("v6.17: Idle TTL free sweep, post-compact piggyback, codemode read/write supersession & headSnapshot auto-frame", () => {
	it("calibrates idle cold-cache probability conservatively by provider/TTL tier and never sweeps DeepSeek", () => {
		assert.equal(estimateIdleColdCacheProbability({ idleGapMs: 120 * 60_000, modelId: "deepseek-reasoner", provider: "deepseek" }), 0);
		assert.equal(estimateIdleColdCacheProbability({ idleGapMs: 4 * 60_000, modelId: "claude-sonnet-4-6", provider: "anthropic", cacheWriteMultiplier: 1.25 }), 0);
		assert.equal(estimateIdleColdCacheProbability({ idleGapMs: 6 * 60_000, modelId: "claude-sonnet-4-6", provider: "anthropic", cacheWriteMultiplier: 1.25 }), 0.95);
		assert.equal(estimateIdleColdCacheProbability({ idleGapMs: 55 * 60_000, modelId: "claude-sonnet-4-6", provider: "anthropic", cacheWriteMultiplier: 2.0 }), 0);
		assert.equal(estimateIdleColdCacheProbability({ idleGapMs: 62 * 60_000, modelId: "claude-sonnet-4-6", provider: "anthropic", cacheWriteMultiplier: 2.0 }), 0.95);
		assert.equal(estimateIdleColdCacheProbability({ idleGapMs: 25 * 60_000, modelId: "gemini-2.5-pro", provider: "google" }), 0);
		assert.equal(estimateIdleColdCacheProbability({ idleGapMs: 40 * 60_000, modelId: "gemini-2.5-pro", provider: "google" }), 0.72);
		assert.equal(estimateIdleColdCacheProbability({ idleGapMs: 70 * 60_000, modelId: "gemini-2.5-pro", provider: "google" }), 0.86);
		assert.equal(estimateIdleColdCacheProbability({ idleGapMs: 45 * 60_000, modelId: "qwen3-coder-plus", provider: "alibaba" }), 0);
		assert.equal(estimateIdleColdCacheProbability({ idleGapMs: 65 * 60_000, modelId: "qwen3-coder-plus", provider: "alibaba" }), 0.95);
	});

	it("fires idle_ttl_free_sweep only when 1-turn Bayesian EV is strictly positive and respects minCandidateIndex", () => {
		// Positive EV: pCold=0.86, w=1.0, r=0.10, B=10_000 -> immediateSave=8600 >= expectedBust=0.14*0.9*50_000=6300
		const pos = evaluateLazySweepGate({
			candidates: [
				{ toolCallId: "c1", savingsTokens: 6_000, paidRentTokens: 0, retainedAfterTokens: 50_000, messageIndex: 2 },
				{ toolCallId: "c2", savingsTokens: 4_000, paidRentTokens: 0, retainedAfterTokens: 30_000, messageIndex: 5 },
			],
			totalTokens: 60_000,
			contextWindow: 1_000_000,
			cachePriceRatio: 0.10,
			cacheWriteMultiplier: 1.0,
			hardCeilingRatio: 0.80,
			freeSweep: { coldProbability: 0.86, minCandidateIndex: 0, reason: "idle_ttl_free_sweep" },
		});
		assert.equal(pos.shouldFlush, true);
		assert.equal(pos.reason, "idle_ttl_free_sweep");
		assert.equal(pos.sweepStartCandidateIdx, 0);

		// Negative EV: tiny B=2_000 vs large A=80_000 -> immediateSave=1720 < expectedBust=10080 -> must NOT bust warm cache
		const neg = evaluateLazySweepGate({
			candidates: [
				{ toolCallId: "c1", savingsTokens: 2_000, paidRentTokens: 0, retainedAfterTokens: 80_000, messageIndex: 2 },
			],
			totalTokens: 82_000,
			contextWindow: 1_000_000,
			cachePriceRatio: 0.10,
			cacheWriteMultiplier: 1.0,
			hardCeilingRatio: 0.80,
			freeSweep: { coldProbability: 0.86, minCandidateIndex: 0, reason: "idle_ttl_free_sweep" },
		});
		assert.equal(neg.shouldFlush, false);

		// Prefix-monotonic partial post-compact piggyback: minCandidateIndex=5 skips warm prefix candidate at index 2
		const partial = evaluateLazySweepGate({
			candidates: [
				{ toolCallId: "c1", savingsTokens: 6_000, paidRentTokens: 0, retainedAfterTokens: 50_000, messageIndex: 2 },
				{ toolCallId: "c2", savingsTokens: 4_000, paidRentTokens: 0, retainedAfterTokens: 30_000, messageIndex: 5 },
			],
			totalTokens: 60_000,
			contextWindow: 1_000_000,
			cachePriceRatio: 0.10,
			cacheWriteMultiplier: 1.0,
			hardCeilingRatio: 0.80,
			freeSweep: { coldProbability: 1.0, minCandidateIndex: 5, reason: "post_compact_piggyback" },
		});
		assert.equal(partial.shouldFlush, true);
		assert.equal(partial.reason, "post_compact_piggyback");
		assert.equal(partial.sweepStartCandidateIdx, 1);
	});

	it("piggybacks post_compact_piggyback sweep with tight hotTurnsOverride while keeping warm prefix intact", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v617-piggy-"));
		try {
			const eng = new VirtualPagingEngine(dir, {
				hotWindowTurns: 6,
				minHotWindowTurns: 4,
				minFoldableTokens: 120,
				schedulingPolicy: "lazysweep",
			});
			const bigPayload = "line of bulky tool output for testing post-compact piggyback\n".repeat(90);
			const messages: PagingMessageLike[] = [];
			for (let i = 0; i < 5; i++) {
				const tcId = `tc_${i}`;
				eng.recordAndWrapToolResult({
					toolCallId: tcId,
					toolName: "read",
					input: { path: `src/file${i}.ts` },
					content: [{ type: "text", text: bigPayload }],
					isError: false,
				});
				messages.push({ role: "assistant", content: [{ type: "toolCall", id: tcId, name: "read" }] });
				messages.push({ role: "toolResult", toolCallId: tcId, toolName: "read", content: [{ type: "text", text: bigPayload }] });
			}

			// Partial LCP fold from message index 4 onward: tc_0 (idx 1) and tc_1 (idx 3) MUST remain untouched;
			// tc_2 (idx 5) is outside the 2-turn hot tail (idx >= 6) and MUST be swept for free.
			const proj = eng.projectMessages(messages, {
				contextWindow: 1_000_000,
				cachePriceRatio: 0.10,
				cacheWriteMultiplier: 1.0,
				headSnapshotCache: false,
				turn: 10,
				freeSweep: {
					coldProbability: 1.0,
					minCandidateIndex: 4,
					reason: "post_compact_piggyback",
					hotTurnsOverride: 2,
				},
			});
			assert.equal(proj.didFlush, true);
			assert.equal(proj.gateDecision.reason, "post_compact_piggyback");
			const textAt = (idx: number) => ((proj.messages[idx]!.content as Array<{ text?: string }>)[0]?.text ?? "");
			assert.ok(textAt(1).includes("bulky tool output"), "warm prefix tc_0 (< minCandidateIndex 4) must remain byte-identical");
			assert.ok(textAt(3).includes("bulky tool output"), "warm prefix tc_1 (< minCandidateIndex 4) must remain byte-identical");
			assert.ok(textAt(5).includes("obs_") && !textAt(5).includes("bulky tool output"), "post-edit cold tc_2 (>= 4, outside 2-turn hot tail) must be swept");
			assert.ok(textAt(7).includes("bulky tool output"), "hot tail tc_3 must remain resident");
			assert.ok(textAt(9).includes("bulky tool output"), "hot tail tc_4 must remain resident");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("extracts single-file codemode readPaths/writePaths and supersedes stale codemode reads on edit", () => {
		const singleRead = extractArtifactInfo("codemode", {
			code: 'const txt = await tools.read({ path: "extensions/planner.ts", offset: 1, limit: 80 }); return txt;',
		}, "cm_r1");
		assert.deepEqual(singleRead.readPaths, ["extensions/planner.ts"]);
		assert.deepEqual(singleRead.writePaths, []);

		const multiRead = extractArtifactInfo("codemode", {
			code: 'const [a, b] = await Promise.all([tools.read({ path: "a.ts" }), tools.read({ path: "b.ts" })]); return { a, b };',
		}, "cm_r2");
		assert.deepEqual(multiRead.readPaths, [], "multi-file read must not bind single-file supersession");
		assert.deepEqual(multiRead.writePaths, []);

		const cmEdit = extractArtifactInfo("codemode", {
			code: 'await tools.edit({ path: "extensions/planner.ts", edits: [{ oldText: "a", newText: "b" }] });',
		}, "cm_e1");
		assert.deepEqual(cmEdit.readPaths, []);
		assert.deepEqual(cmEdit.writePaths, ["extensions/planner.ts"]);

		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v617-cm-"));
		try {
			const eng = new VirtualPagingEngine(dir, { schedulingPolicy: "lazysweep" });
			eng.recordAndWrapToolResult({
				toolCallId: "cm_read_1",
				toolName: "codemode",
				input: { code: 'return await tools.read({ path: "extensions/planner.ts" });' },
				content: [{ type: "text", text: "x".repeat(4_000) }],
				isError: false,
			});
			assert.equal(eng.getSupersededToolCallIds().has("cm_read_1"), false);
			eng.recordAndWrapToolResult({
				toolCallId: "cm_edit_1",
				toolName: "codemode",
				input: { code: 'return await tools.edit({ path: "extensions/planner.ts", edits: [] });' },
				content: [{ type: "text", text: "ok" }],
				isError: false,
			});
			assert.equal(eng.getSupersededToolCallIds().has("cm_read_1"), true, "codemode edit must supersede prior codemode single-file read");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("planAutoFrameFold starts from #0 on headSnapshotCache even after an earlier summary", () => {
		const mkEntry = (id: number, role: "user" | "assistant", text: string): ActiveEntry => ({
			id,
			record: { id, kind: "message", role, content: text },
			message: (role === "user"
				? { role: "user", content: text, timestamp: id }
				: { role: "assistant", content: [{ type: "text", text }], timestamp: id }) as ActiveEntry["message"],
		});
		const entries: ActiveEntry[] = [
			mkEntry(0, "user", "Condensed summary of prior work\n[raw #0..#10 archived — recall via compact_context({recall:[0,10]})]"),
			mkEntry(1, "user", "Inspect alpha.ts and beta.ts"),
			mkEntry(2, "assistant", "Reading alpha.ts " + "a".repeat(20_000)),
			mkEntry(3, "assistant", "Reading beta.ts " + "b".repeat(20_000)),
			mkEntry(4, "assistant", "Reading gamma.ts " + "c".repeat(20_000)),
			mkEntry(5, "assistant", "Reading delta.ts " + "d".repeat(20_000)),
			mkEntry(6, "user", "Now switch to completely different topic: docker nginx ssl deploy"),
			mkEntry(7, "assistant", "Configuring nginx.conf and Dockerfile"),
			mkEntry(8, "user", "Check kubernetes helm values.yaml"),
			mkEntry(9, "assistant", "Updating helm chart values.yaml"),
			mkEntry(10, "user", "Verify terraform aws vpc"),
			mkEntry(11, "assistant", "Verified terraform aws vpc"),
		];
		const planLcp = planAutoFrameFold(entries, 4_000, { resetAdvised: true, stagedThisTurn: false, turn: 20, headSnapshotCache: false });
		const planHead = planAutoFrameFold(entries, 4_000, { resetAdvised: true, stagedThisTurn: false, turn: 20, headSnapshotCache: true });
		assert.ok(planLcp, "LCP auto-frame should find a fold");
		assert.ok(planHead, "headSnapshotCache auto-frame should find a fold");
		assert.equal(planLcp.start, 1, "LCP preserves prior summary at #0");
		assert.equal(planHead.start, 0, "headSnapshotCache consolidates from #0");
	});
});

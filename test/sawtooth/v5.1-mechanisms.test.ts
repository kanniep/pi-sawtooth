import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { renderSawtoothFooter } from "../../extensions/footer.ts";
import {
	computeCachePenaltyFactor,
	computeEffectiveCacheDiscount,
	extractFolioL2Manifest,
	findUnverifiedSummaryPaths,
	hasBilledCacheWrite,
	isMutatingShellCommand,
	LivelockProgressMonitor,
	normalizeRepoPath,
	planSurgicalCuration,
	VirtualPagingEngine,
} from "../../extensions/index.ts";
import { analyze, getAnalyzeSha256 } from "../../scripts/ab/analyze.ts";
import { createInitialMeta } from "../../extensions/meter.ts";
import type { ActiveEntry } from "../../extensions/transcript.ts";

function bigText(tag: string, lines = 90): string {
	return Array.from({ length: lines }, (_, i) => `${tag} line ${i}: deterministic body text padding for token floor`).join("\n");
}

function makeEntry(id: number, role: "user" | "assistant" | "toolResult", content: unknown, extra: Record<string, unknown> = {}): ActiveEntry {
	const msg = { role, content, ...extra } as ActiveEntry["message"];
	return {
		id,
		record: { id, kind: "message", role, content },
		message: msg,
	};
}

describe("v5.1 Fault Hygiene, Supersession & Codemode Provenance", () => {
	it("normalizes absolute vs relative repo paths consistently", () => {
		assert.equal(normalizeRepoPath("/repo/src/a.ts", "/repo"), "src/a.ts");
		assert.equal(normalizeRepoPath("./src/a.ts", "/repo"), "src/a.ts");
		assert.equal(normalizeRepoPath("src\\a.ts", "/repo"), "src/a.ts");
	});

	it("separates read vs edit/write artifactKeys, prevents post-edit false faults, and preserves folded handle monotonicity", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v51-edit-"));
		try {
			const pe = new VirtualPagingEngine(dir, {
				cwd: "/repo",
				hotWindowTurns: 2,
				minHotWindowTurns: 1,
				supersededHotTurns: 1,
				minBatchTokens: 500,
				minFoldableTokens: 50,
			});

			const read1 = bigText("read_v1");
			pe.recordAndWrapToolResult({
				toolCallId: "tc_read1",
				toolName: "read",
				input: { path: "/repo/src/app.ts" },
				content: [{ type: "text", text: read1 }],
			});

			const msgs: Array<{ role: string; toolCallId?: string; toolName?: string; content: unknown }> = [
				{ role: "user", content: "edit src/app.ts" },
				{ role: "assistant", content: [{ type: "toolCall", id: "tc_read1", name: "read", arguments: { path: "/repo/src/app.ts" } }] },
				{ role: "toolResult", toolCallId: "tc_read1", toolName: "read", content: [{ type: "text", text: read1 }] },
				{ role: "assistant", content: "step 1" },
				{ role: "assistant", content: "step 2" },
				{ role: "assistant", content: "step 3" },
			];

			// Sweep read1 into foldedMap
			const p1 = pe.projectMessages(msgs, { contextWindow: 100_000, cachePriceRatio: 0.1, cacheWriteMultiplier: 1.0, turn: 1 });
			const p2 = pe.projectMessages(msgs, { contextWindow: 100_000, cachePriceRatio: 0.1, cacheWriteMultiplier: 1.0, turn: 2 });
			const p3 = pe.projectMessages(msgs, { contextWindow: 100_000, cachePriceRatio: 0.1, cacheWriteMultiplier: 1.0, turn: 3 });
			const p4 = pe.projectMessages(msgs, { contextWindow: 100_000, cachePriceRatio: 0.1, cacheWriteMultiplier: 1.0, turn: 4 });
			const foldedHandle = ((p4.messages[2]!.content as Array<{ text: string }>)[0]!.text);
			assert.ok(foldedHandle.startsWith("[Paged out #obs_001"), `expected folded handle, got: ${foldedHandle}`);
			assert.ok(p1 && p2 && p3);

			// Now edit ./src/app.ts — MUST NOT trigger fault, MUST NOT mutate foldedHandle
			const editRes = pe.recordAndWrapToolResult({
				toolCallId: "tc_edit1",
				toolName: "edit",
				input: { path: "./src/app.ts", oldText: "old", newText: "new" },
				content: [{ type: "text", text: "Successfully replaced 1 block" }],
			});
			assert.equal(editRes.detectedFault, false);
			assert.equal(pe.getStats().faultCount, 0);

			// Re-reading post-edit src/app.ts MUST NOT fault either (pre-edit read was superseded)
			const read2 = bigText("read_v2");
			const read2Res = pe.recordAndWrapToolResult({
				toolCallId: "tc_read2",
				toolName: "read",
				input: { path: "src/app.ts" },
				content: [{ type: "text", text: read2 }],
			});
			assert.equal(read2Res.detectedFault, false);
			assert.equal(pe.getStats().faultCount, 0);

			// Folded handle MUST remain byte-identical (prefix-cache monotonicity)
			const p5 = pe.projectMessages(msgs, { contextWindow: 100_000, cachePriceRatio: 0.1, cacheWriteMultiplier: 1.0, turn: 5 });
			assert.equal(((p5.messages[2]!.content as Array<{ text: string }>)[0]!.text), foldedHandle);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("hashes full bash commands beyond 64 chars and isolates post-edit cmd re-runs via workspaceEpoch", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v51-cmd-"));
		try {
			const pe = new VirtualPagingEngine(dir, {
				hotWindowTurns: 2,
				minHotWindowTurns: 1,
				minBatchTokens: 400,
				minFoldableTokens: 50,
			});
			const sharedPrefix = "node --experimental-strip-types scripts/run-very-long-verification-harness.ts --suite ";
			const cmdA = sharedPrefix + "alpha";
			const cmdB = sharedPrefix + "beta";
			const outA = bigText("outA");
			const outB = bigText("outB");

			const rA = pe.recordAndWrapToolResult({
				toolCallId: "tc_cmdA",
				toolName: "bash",
				input: { command: cmdA },
				content: [{ type: "text", text: outA }],
			});
			const rB = pe.recordAndWrapToolResult({
				toolCallId: "tc_cmdB",
				toolName: "bash",
				input: { command: cmdB },
				content: [{ type: "text", text: outB }],
			});
			assert.notEqual(rA.refRecord!.artifactKey, rB.refRecord!.artifactKey);

			// Fold cmdA
			const msgs = [
				{ role: "user", content: "run tests" },
				{ role: "toolResult", toolCallId: "tc_cmdA", toolName: "bash", content: [{ type: "text", text: outA }] },
				{ role: "assistant", content: "t1" },
				{ role: "assistant", content: "t2" },
				{ role: "assistant", content: "t3" },
			];
			for (let t = 1; t <= 6; t++) {
				pe.projectMessages(msgs, { contextWindow: 80_000, cachePriceRatio: 0.1, cacheWriteMultiplier: 1.0, turn: t });
			}
			assert.equal(pe.getStats().foldedCount, 1);

			// Edit a file (bumps workspaceEpoch) -> re-running EXACT same cmdA MUST NOT fault
			pe.recordAndWrapToolResult({
				toolCallId: "tc_edit",
				toolName: "edit",
				input: { path: "src/foo.ts" },
				content: [{ type: "text", text: "edited" }],
			});
			const rA2 = pe.recordAndWrapToolResult({
				toolCallId: "tc_cmdA_post_edit",
				toolName: "bash",
				input: { command: cmdA },
				content: [{ type: "text", text: bigText("outA_after_edit") }],
			});
			assert.equal(rA2.detectedFault, false);
			assert.equal(pe.getStats().faultCount, 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("supersedes unfolded pre-edit reads & sweeps them after supersededHotTurns=2 while keeping live reads hot", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v51-sup-"));
		try {
			const pe = new VirtualPagingEngine(dir, {
				cwd: "/repo",
				hotWindowTurns: 8,
				minHotWindowTurns: 2,
				supersededHotTurns: 2,
				minBatchTokens: 400,
				minFoldableTokens: 50,
			});

			const liveBody = bigText("live_file", 100);
			const staleBody = bigText("stale_file", 100);
			pe.recordAndWrapToolResult({
				toolCallId: "tc_live",
				toolName: "read",
				input: { path: "src/live.ts" },
				content: [{ type: "text", text: liveBody }],
			});
			pe.recordAndWrapToolResult({
				toolCallId: "tc_stale",
				toolName: "read",
				input: { path: "src/stale.ts" },
				content: [{ type: "text", text: staleBody }],
			});
			// Edit src/stale.ts -> marks tc_stale superseded
			pe.recordAndWrapToolResult({
				toolCallId: "tc_edit_stale",
				toolName: "edit",
				input: { path: "src/stale.ts" },
				content: [{ type: "text", text: "edited" }],
			});

			const msgs = [
				{ role: "user", content: "work" },
				{ role: "toolResult", toolCallId: "tc_live", toolName: "read", content: [{ type: "text", text: liveBody }] },
				{ role: "toolResult", toolCallId: "tc_stale", toolName: "read", content: [{ type: "text", text: staleBody }] },
				{ role: "assistant", content: "turn 1" },
				{ role: "assistant", content: "turn 2" },
				{ role: "assistant", content: "turn 3" },
			];

			// Run enough turns for LazySweep to pay off the superseded entry; live entry stays inside 8-turn hot window!
			let lastProj = pe.projectMessages(msgs, { contextWindow: 80_000, cachePriceRatio: 0.1, cacheWriteMultiplier: 1.0, turn: 1 });
			for (let t = 2; t <= 12; t++) {
				lastProj = pe.projectMessages(msgs, { contextWindow: 80_000, cachePriceRatio: 0.1, cacheWriteMultiplier: 1.0, turn: t });
			}
			const liveText = (lastProj.messages[1]!.content as Array<{ text: string }>)[0]!.text;
			const staleText = (lastProj.messages[2]!.content as Array<{ text: string }>)[0]!.text;
			assert.ok(liveText.startsWith("live_file"), "live read within 8-turn hot window must remain resident");
			assert.ok(staleText.includes("(superseded by edit)"), `superseded read should sweep after 2t: ${staleText}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("v5.1 Livelock Governor (arXiv:2612.29384)", () => {
	it("classifies read-only vs mutating shell commands accurately", () => {
		assert.equal(isMutatingShellCommand("rg -n foo extensions/"), false);
		assert.equal(isMutatingShellCommand("git status --short"), false);
		assert.equal(isMutatingShellCommand("cat package.json | head -n 20"), false);
		assert.equal(isMutatingShellCommand("npm run test"), true);
		assert.equal(isMutatingShellCommand("sed -i 's/a/b/' foo.ts"), true);
		assert.equal(isMutatingShellCommand("echo hi > out.txt"), true);
	});

	it("escalates healthy -> relief (2 stalled epochs) -> breaker (3 stalled epochs) and resets on write or user prompt", () => {
		const mon = new LivelockProgressMonitor();
		// Epoch 0 initializes baseline
		const e0 = mon.onCompactionEpoch({ turn: 10, tokensBefore: 160_000, softBudgetTokens: 150_000, contextWindow: 1_000_000 });
		assert.equal(e0.stage, "healthy");

		// New read output -> progressed, stays healthy
		assert.equal(mon.recordReadLikeOutput("read", "unique content alpha"), true);
		const e1 = mon.onCompactionEpoch({ turn: 15, tokensBefore: 160_000, softBudgetTokens: 150_000, contextWindow: 1_000_000 });
		assert.equal(e1.stage, "healthy");

		// Duplicate read only -> stalled epoch #1 (still healthy, no false alarm)
		assert.equal(mon.recordReadLikeOutput("read", "unique content alpha"), false);
		const e2 = mon.onCompactionEpoch({ turn: 20, tokensBefore: 170_000, softBudgetTokens: 150_000, contextWindow: 1_000_000 });
		assert.equal(e2.stage, "healthy");
		assert.equal(e2.consecutiveStalledEpochs, 1);

		// Stalled epoch #2 -> Stage 1 budget relief
		const e3 = mon.onCompactionEpoch({ turn: 25, tokensBefore: 180_000, softBudgetTokens: 150_000, contextWindow: 1_000_000 });
		assert.equal(e3.stage, "relief");
		assert.ok(e3.budgetReliefTokens >= 225_000);
		assert.equal(mon.getActiveBudgetRelief(30), e3.budgetReliefTokens);
		assert.equal(mon.getActiveBudgetRelief(38), 0); // expires after 12 turns

		// Stalled epoch #3 -> Stage 2 loop breaker
		const e4 = mon.onCompactionEpoch({ turn: 28, tokensBefore: 185_000, softBudgetTokens: 150_000, contextWindow: 1_000_000 });
		assert.equal(e4.stage, "breaker");
		assert.equal(mon.isLivelockWarningActive(), true);
		assert.equal(mon.isBreakerGraceActive(30), true);
		assert.match(e4.note ?? "", /LIVELOCK WARNING/);

		// New successful write clears breaker immediately
		assert.equal(mon.recordWriteLikeAction("edit", { path: "src/fix.ts" }, false), true);
		assert.equal(mon.isLivelockWarningActive(), false);

		// User prompt also clears breaker (1 progressed epoch after the write + 3 stalled epochs)
		mon.onCompactionEpoch({ turn: 35, tokensBefore: 180_000, softBudgetTokens: 150_000, contextWindow: 1_000_000 });
		mon.onCompactionEpoch({ turn: 38, tokensBefore: 180_000, softBudgetTokens: 150_000, contextWindow: 1_000_000 });
		mon.onCompactionEpoch({ turn: 40, tokensBefore: 180_000, softBudgetTokens: 150_000, contextWindow: 1_000_000 });
		mon.onCompactionEpoch({ turn: 42, tokensBefore: 180_000, softBudgetTokens: 150_000, contextWindow: 1_000_000 });
		assert.equal(mon.isLivelockWarningActive(), true);
		mon.recordUserPrompt();
		assert.equal(mon.isLivelockWarningActive(), false);
	});
});

describe("v5.1 Runtime Cache-Write Promotion, Codemode L2 Manifest & Footer Badge", () => {
	it("promotes implicit-listed models to billed write surcharge when observedBilledWrite=true", () => {
		const geminiExtended = {
			id: "gemini-4-hydrogen",
			provider: "google",
			cost: { input: 2.0, output: 12.0, cacheRead: 0.2, cacheWrite: 2.5 },
		};
		assert.equal(hasBilledCacheWrite(geminiExtended, false), false);
		assert.equal(hasBilledCacheWrite(geminiExtended, true), true);
		assert.equal(computeEffectiveCacheDiscount(geminiExtended, false), 0.1);
		assert.equal(computeEffectiveCacheDiscount(geminiExtended, true), 0.08);
		assert.equal(computeCachePenaltyFactor(geminiExtended, false), 9);
		assert.equal(computeCachePenaltyFactor(geminiExtended, true), 11.5);
	});

	it("extracts nested codemode details.calls into Folio L2 manifest and flags unverified summary paths", () => {
		const entries: ActiveEntry[] = [
			makeEntry(1, "user", "update paging engine"),
			makeEntry(2, "toolResult", [{ type: "text", text: "Script completed" }], {
				toolName: "codemode",
				details: {
					calls: [
						{ name: "read", args: { path: "extensions/v4-paging.ts" } },
						{ name: "bash", args: { command: "npm run check" } },
					],
				},
			}),
		];
		const manifest = extractFolioL2Manifest(entries, [1, 2]);
		assert.ok(manifest.files.includes("extensions/v4-paging.ts"));
		assert.ok(manifest.commands.includes("npm run check"));

		const unverified = findUnverifiedSummaryPaths(
			"Updated extensions/v4-paging.ts and invented extensions/nonexistent-ghost.ts",
			entries,
			[1, 2],
		);
		assert.deepEqual(unverified, ["extensions/nonexistent-ghost.ts"]);
	});

	it("renders LL! footer badge only when livelockActive is true", () => {
		const meta = createInitialMeta(1_000_000);
		const paint = (_kind: string, text: string) => text;
		const off = renderSawtoothFooter({ width: 120, cwd: "/repo", meta, softRatio: 0.15, hardRatio: 0.2, foldCount: 0, pinCount: 0, paint, livelockActive: false }).join("\n");
		const on = renderSawtoothFooter({ width: 120, cwd: "/repo", meta, softRatio: 0.15, hardRatio: 0.2, foldCount: 0, pinCount: 0, paint, livelockActive: true }).join("\n");
		assert.equal(off.includes("LL!"), false);
		assert.equal(on.includes("LL!"), true);
	});

	it("prioritizes superseded toolResult entries in planSurgicalCuration and exposes getSupersededToolCallIds", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v51-plan-"));
		try {
			const pe = new VirtualPagingEngine(dir, { cwd: "/repo" });
			pe.recordAndWrapToolResult({
				toolCallId: "tc_old_read",
				toolName: "read",
				input: { path: "src/app.ts" },
				content: [{ type: "text", text: "x".repeat(6_000) }],
			});
			pe.recordAndWrapToolResult({
				toolCallId: "tc_edit_app",
				toolName: "edit",
				input: { path: "src/app.ts" },
				content: [{ type: "text", text: "ok" }],
			});
			const supIds = pe.getSupersededToolCallIds();
			assert.ok(supIds.has("tc_old_read"));

			const entries: ActiveEntry[] = [
				makeEntry(1, "user", "a".repeat(60_000)),
				makeEntry(2, "assistant", [{ type: "text", text: "reading files" }]),
				makeEntry(3, "toolResult", [{ type: "text", text: "L".repeat(16_000) }], { toolCallId: "tc_live_big" }),
				makeEntry(4, "toolResult", [{ type: "text", text: "S".repeat(6_000) }], { toolCallId: "tc_old_read" }),
				makeEntry(5, "assistant", [{ type: "text", text: "turn 1" }]),
				makeEntry(6, "assistant", [{ type: "text", text: "turn 2" }]),
				makeEntry(7, "assistant", [{ type: "text", text: "turn 3" }]),
				makeEntry(8, "assistant", [{ type: "text", text: "turn 4" }]),
			];
			const plan = planSurgicalCuration(entries, 10_000, { supersededToolCallIds: supIds });
			assert.equal(plan.outputs[0]?.id, 4);
			assert.equal(plan.outputs[0]?.superseded, true);
			assert.ok(plan.landmarks.includes("superseded"));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("pins scripts/ab/analyze.ts SHA-256 on every AnalysisReport", () => {
		const sha = getAnalyzeSha256();
		assert.match(sha, /^[0-9a-f]{64}$/);
		const rep = analyze([]);
		assert.equal(rep.analyzeSha256, sha);
	});
});

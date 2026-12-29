import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { reduceBulkyShellOutput } from "../../extensions/v3-mechanisms.ts";
import { extractShellMutationPaths, VirtualPagingEngine } from "../../extensions/v4-paging.ts";

function bigText(tag: string, lines = 90): string {
	return Array.from({ length: lines }, (_, i) => `${tag} line ${i}: deterministic body text padding for token floor`).join("\n");
}

type Msg = { role: string; toolCallId?: string; toolName?: string; content: unknown };

describe("v5.2 Phase A hardening", () => {
	it("extractShellMutationPaths: deterministic path extraction for common mutating forms", () => {
		assert.deepEqual(extractShellMutationPaths("sed -i 's/a/b/' src/x.ts"), ["src/x.ts"]);
		assert.deepEqual(extractShellMutationPaths("perl -i.bak -pe 's/a/b/' lib/y.pm"), ["lib/y.pm"]);
		assert.deepEqual(extractShellMutationPaths("echo hi > out.txt"), ["out.txt"]);
		assert.deepEqual(extractShellMutationPaths("cat a >> logs/run.log"), ["logs/run.log"]);
		assert.deepEqual(extractShellMutationPaths("make build 2>&1 | tee build.log"), ["build.log"]);
		assert.deepEqual(extractShellMutationPaths("rm -rf build/ tmp.log"), ["build/", "tmp.log"]);
		assert.deepEqual(extractShellMutationPaths("mv src/a.ts src/b.ts"), ["src/a.ts", "src/b.ts"]);
		// Non-mutating / verification commands extract nothing.
		assert.deepEqual(extractShellMutationPaths("npm run test"), []);
		assert.deepEqual(extractShellMutationPaths("rg -n foo src/"), []);
		assert.deepEqual(extractShellMutationPaths("git checkout main"), []);
		assert.deepEqual(extractShellMutationPaths("tsc --noEmit"), []);
	});

	it("sed -i supersedes only the targeted read; git checkout supersedes all live file reads", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v52-shell-"));
		try {
			const pe = new VirtualPagingEngine(dir, {
				cwd: "/repo",
				hotWindowTurns: 2,
				minHotWindowTurns: 1,
				supersededHotTurns: 1,
				minBatchTokens: 500,
				minFoldableTokens: 50,
			});
			pe.recordAndWrapToolResult({
				toolCallId: "tc_readA",
				toolName: "read",
				input: { path: "/repo/src/a.ts" },
				content: [{ type: "text", text: bigText("a") }],
			});
			pe.recordAndWrapToolResult({
				toolCallId: "tc_readB",
				toolName: "read",
				input: { path: "/repo/src/b.ts" },
				content: [{ type: "text", text: bigText("b") }],
			});
			pe.recordAndWrapToolResult({
				toolCallId: "tc_sed",
				toolName: "bash",
				input: { command: "sed -i 's/old/new/' src/a.ts" },
				content: [{ type: "text", text: "ok" }],
			});
			let superseded = pe.getSupersededToolCallIds();
			assert.ok(superseded.has("tc_readA"), "sed -i must supersede the targeted read");
			assert.ok(!superseded.has("tc_readB"), "sed -i must not touch unrelated reads");

			pe.recordAndWrapToolResult({
				toolCallId: "tc_git",
				toolName: "bash",
				input: { command: "git checkout feature-branch" },
				content: [{ type: "text", text: "Switched to branch 'feature-branch'" }],
			});
			superseded = pe.getSupersededToolCallIds();
			assert.ok(superseded.has("tc_readB"), "git checkout must supersede all live file reads");
			// Folded-map monotonicity: supersession never unfolds or mutates folded handles.
			assert.equal(pe.getStats().faultCount, 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("npm install advances epoch + clears cmd pins; npm run test preserves build-log fault pinning", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v52-epoch-"));
		try {
			const pe = new VirtualPagingEngine(dir, {
				cwd: "/repo",
				hotWindowTurns: 2,
				minHotWindowTurns: 1,
				supersededHotTurns: 1,
				minBatchTokens: 500,
				minFoldableTokens: 50,
			});
			const buildOut = bigText("build", 400);
			pe.recordAndWrapToolResult({
				toolCallId: "tc_build1",
				toolName: "bash",
				input: { command: "make build" },
				content: [{ type: "text", text: buildOut }],
			});
			const msgs: Msg[] = [
				{ role: "user", content: "build it" },
				{ role: "assistant", content: [{ type: "toolCall", id: "tc_build1", name: "bash", arguments: { command: "make build" } }] },
				{ role: "toolResult", toolCallId: "tc_build1", toolName: "bash", content: [{ type: "text", text: buildOut }] },
				{ role: "assistant", content: "step 1" },
				{ role: "assistant", content: "step 2" },
				{ role: "assistant", content: "step 3" },
			];
			let folded = false;
			for (let turn = 1; turn <= 4; turn++) {
				const p = pe.projectMessages(msgs, { contextWindow: 8_000, cachePriceRatio: 0.1, cacheWriteMultiplier: 1.0, turn });
				if (p.didFlush) folded = true;
			}
			assert.ok(folded, "hard ceiling must fold the bulky build log");

			// Pure verification run must NOT advance the epoch: folded build log still faults.
			pe.recordAndWrapToolResult({
				toolCallId: "tc_test",
				toolName: "bash",
				input: { command: "npm run test" },
				content: [{ type: "text", text: "all tests passed" }],
			});
			const rerun1 = pe.recordAndWrapToolResult({
				toolCallId: "tc_build2",
				toolName: "bash",
				input: { command: "make build" },
				content: [{ type: "text", text: buildOut }],
			});
			assert.equal(rerun1.detectedFault, true, "npm run test must not kill legit build-log fault pinning");
			assert.equal(pe.getStats().faultCount, 1);

			// Dependency install advances epoch + clears cmd pins -> stale log no longer faults.
			pe.recordAndWrapToolResult({
				toolCallId: "tc_install",
				toolName: "bash",
				input: { command: "npm install" },
				content: [{ type: "text", text: "added 42 packages" }],
			});
			const rerun2 = pe.recordAndWrapToolResult({
				toolCallId: "tc_build3",
				toolName: "bash",
				input: { command: "make build" },
				content: [{ type: "text", text: buildOut }],
			});
			assert.equal(rerun2.detectedFault, false, "post-install re-run must not fault against stale epoch");
			assert.equal(pe.getStats().faultCount, 1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("EPR prioritizes failure lines over passing lines; external ref roundtrips via pageInAndPin", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v52-epr-"));
		try {
			const lines: string[] = [];
			for (let i = 0; i < 10; i++) lines.push(`head ${i}: setup output padding text for the reducer`);
			for (let i = 0; i < 40; i++) lines.push(`✔ pass test ${i}: deterministic padding body text for token floor`);
			for (let i = 0; i < 5; i++) lines.push(`✖ fail assertion ${i}: expected true received false in suite`);
			for (let i = 0; i < 30; i++) lines.push(`filler line ${i}: neutral padding text without signal words`);
			for (let i = 0; i < 14; i++) lines.push(`tail ${i}: closing summary padding text for the reducer`);
			const raw = lines.join("\n");
			const receipt = reduceBulkyShellOutput("bash", raw, { archiveDir: dir });
			assert.ok(receipt, "bulky log must produce an EPR receipt");
			for (let i = 0; i < 5; i++) {
				assert.ok(receipt!.receiptText.includes(`✖ fail assertion ${i}`), `failure line ${i} must survive the 20-line signal budget`);
			}
			assert.ok(receipt!.receiptText.includes(`read_ref({id:"epr_${receipt!.sha8}"})`), "header must carry the recall hint");
			assert.ok(receipt!.archivePath);

			const pe = new VirtualPagingEngine(dir, { cwd: "/repo" });
			pe.registerExternalRef({
				refId: `epr_${receipt!.sha8}`,
				toolName: "bash",
				summaryTarget: "npm test",
				filePath: receipt!.archivePath!,
				bytes: receipt!.rawBytes,
				lines: receipt!.rawLines,
			});
			const r = pe.pageInAndPin(`epr_${receipt!.sha8}`);
			assert.equal(r.found, true);
			assert.equal(r.pinned, true);
			assert.equal(r.faultRecorded, false, "external refs are never folded -> no fault");
			assert.ok(r.text.includes("✖ fail assertion 0"), "archive recall must be lossless");
			assert.equal(pe.getStats().faultCount, 0);
			assert.ok(pe.getManifest().some((e) => e.refId === `epr_${receipt!.sha8}` && e.status === "pinned"));

			// External registration must not consume the monotonic obs_NNN sequence.
			pe.recordAndWrapToolResult({
				toolCallId: "tc_r",
				toolName: "read",
				input: { path: "/repo/x.ts" },
				content: [{ type: "text", text: bigText("x", 60) }],
			});
			assert.ok(pe.getManifest().some((e) => e.refId === "obs_001"));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("superseded early-exit band never solo-flushes below 2x adaptive min-batch, but piggybacks on regular cold sweeps", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v52-band-"));
		try {
			const cfg = {
				cwd: "/repo",
				hotWindowTurns: 8,
				minHotWindowTurns: 2,
				supersededHotTurns: 2,
				minBatchTokens: 4_000,
				minFoldableTokens: 50,
			};
			const staleText = bigText("stale", 100);

			// Solo band: superseded ref inside the normal hot window, no regular candidates.
			const peSolo = new VirtualPagingEngine(dir, cfg);
			peSolo.recordAndWrapToolResult({
				toolCallId: "tc_stale",
				toolName: "read",
				input: { path: "/repo/src/stale.ts" },
				content: [{ type: "text", text: staleText }],
			});
			peSolo.recordAndWrapToolResult({
				toolCallId: "tc_edit",
				toolName: "edit",
				input: { path: "/repo/src/stale.ts", oldText: "old", newText: "new" },
				content: [{ type: "text", text: "Successfully replaced 1 block" }],
			});
			const soloMsgs: Msg[] = [
				{ role: "user", content: "work" },
				{ role: "assistant", content: [{ type: "toolCall", id: "tc_stale", name: "read", arguments: { path: "/repo/src/stale.ts" } }] },
				{ role: "toolResult", toolCallId: "tc_stale", toolName: "read", content: [{ type: "text", text: staleText }] },
				{ role: "assistant", content: "step 1" },
				{ role: "assistant", content: "step 2" },
				{ role: "assistant", content: "step 3" },
				{ role: "assistant", content: "step 4" },
			];
			for (let turn = 1; turn <= 15; turn++) {
				const p = peSolo.projectMessages(soloMsgs, { contextWindow: 200_000, cachePriceRatio: 0.1, cacheWriteMultiplier: 1.0, turn });
				assert.equal(p.didFlush, false, `solo superseded band must not micro-flush at turn ${turn}`);
			}

			// With a regular cold candidate present, the band piggybacks on the same sweep.
			const peBoth = new VirtualPagingEngine(dir, cfg);
			const oldText = bigText("old", 100);
			peBoth.recordAndWrapToolResult({
				toolCallId: "tc_old",
				toolName: "read",
				input: { path: "/repo/src/old.ts" },
				content: [{ type: "text", text: oldText }],
			});
			peBoth.recordAndWrapToolResult({
				toolCallId: "tc_stale",
				toolName: "read",
				input: { path: "/repo/src/stale.ts" },
				content: [{ type: "text", text: staleText }],
			});
			peBoth.recordAndWrapToolResult({
				toolCallId: "tc_edit",
				toolName: "edit",
				input: { path: "/repo/src/stale.ts", oldText: "old", newText: "new" },
				content: [{ type: "text", text: "Successfully replaced 1 block" }],
			});
			const bothMsgs: Msg[] = [
				{ role: "user", content: "work" },
				{ role: "assistant", content: [{ type: "toolCall", id: "tc_old", name: "read", arguments: { path: "/repo/src/old.ts" } }] },
				{ role: "toolResult", toolCallId: "tc_old", toolName: "read", content: [{ type: "text", text: oldText }] },
				...Array.from({ length: 6 }, (_, i) => ({ role: "assistant", content: `mid ${i}` })),
				{ role: "assistant", content: [{ type: "toolCall", id: "tc_stale", name: "read", arguments: { path: "/repo/src/stale.ts" } }] },
				{ role: "toolResult", toolCallId: "tc_stale", toolName: "read", content: [{ type: "text", text: staleText }] },
				{ role: "assistant", content: "step 1" },
				{ role: "assistant", content: "step 2" },
				{ role: "assistant", content: "step 3" },
				{ role: "assistant", content: "step 4" },
			];
			let flushed = false;
			let last: ReturnType<VirtualPagingEngine["projectMessages"]> | null = null;
			for (let turn = 1; turn <= 25; turn++) {
				last = peBoth.projectMessages(bothMsgs, { contextWindow: 200_000, cachePriceRatio: 0.1, cacheWriteMultiplier: 1.0, turn });
				if (last.didFlush) flushed = true;
			}
			assert.ok(flushed, "regular cold candidate + band must eventually sweep");
			const oldHandle = (last!.messages[2]!.content as Array<{ text: string }>)[0]!.text;
			const staleHandle = (last!.messages[10]!.content as Array<{ text: string }>)[0]!.text;
			assert.ok(oldHandle.startsWith("[Paged out"), "regular cold ref folded");
			assert.ok(staleHandle.startsWith("[Paged out"), "superseded band ref folded in same sweep");
			assert.ok(staleHandle.includes("superseded"), "superseded handle keeps its tag");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("head-snapshot sweeps price partial suffixes exactly: coldTokensB + suffixTokensS === totalTokens", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v52-headsnap-"));
		try {
			const pe = new VirtualPagingEngine(dir, {
				cwd: "/repo",
				hotWindowTurns: 2,
				minHotWindowTurns: 1,
				supersededHotTurns: 1,
				minBatchTokens: 500,
				minFoldableTokens: 50,
			});
			const t1 = bigText("c1", 200);
			const t2 = bigText("c2", 200);
			pe.recordAndWrapToolResult({ toolCallId: "tc_c1", toolName: "read", input: { path: "/repo/src/c1.ts" }, content: [{ type: "text", text: t1 }] });
			pe.recordAndWrapToolResult({ toolCallId: "tc_c2", toolName: "read", input: { path: "/repo/src/c2.ts" }, content: [{ type: "text", text: t2 }] });
			const msgs: Msg[] = [
				{ role: "user", content: "read both" },
				{ role: "assistant", content: [{ type: "toolCall", id: "tc_c1", name: "read", arguments: { path: "/repo/src/c1.ts" } }] },
				{ role: "toolResult", toolCallId: "tc_c1", toolName: "read", content: [{ type: "text", text: t1 }] },
				{ role: "assistant", content: [{ type: "toolCall", id: "tc_c2", name: "read", arguments: { path: "/repo/src/c2.ts" } }] },
				{ role: "toolResult", toolCallId: "tc_c2", toolName: "read", content: [{ type: "text", text: t2 }] },
				{ role: "assistant", content: "step 1" },
				{ role: "assistant", content: "step 2" },
				{ role: "assistant", content: "step 3" },
			];
			let sawFlush = false;
			for (let turn = 1; turn <= 6; turn++) {
				const p = pe.projectMessages(msgs, { contextWindow: 8_000, cachePriceRatio: 0.1, cacheWriteMultiplier: 1.0, headSnapshotCache: true, turn });
				if (p.didFlush) {
					sawFlush = true;
					const g = p.gateDecision;
					assert.equal(g.coldTokensB + g.suffixTokensS, g.totalTokens, "head-snapshot flush must rewrite exactly the non-cold remainder");
					assert.equal(g.sweepStartCandidateIdx ?? 0, 0, "partial suffixes are never cheaper on head-snapshot caches");
				}
			}
			assert.ok(sawFlush, "hard ceiling must trigger the head-snapshot sweep");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

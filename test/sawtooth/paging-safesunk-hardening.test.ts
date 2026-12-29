import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import * as v4 from "../../extensions/v4-paging.ts";
import * as gate from "../../extensions/paging-gate.ts";
import * as prov from "../../extensions/paging-provenance.ts";
import { sanitizeTerminalInlineText, safeRenderLines, safeTuiComponent } from "../../extensions/tui-safe.ts";
import { auditSettingsPin } from "../../scripts/check-install-pin.ts";

function makeTmpSessionDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "sawtooth-safesunk-test-"));
}

test("Stage 1 modularization: v4-paging re-exports paging-gate and paging-provenance symbols identically", () => {
	assert.equal(v4.computeAdaptiveMinBatchTokens, gate.computeAdaptiveMinBatchTokens);
	assert.equal(v4.evaluateBatchPagingGate, gate.evaluateBatchPagingGate);
	assert.equal(v4.evaluateLazySweepGate, gate.evaluateLazySweepGate);
	assert.equal(v4.estimateIdleColdCacheProbability, gate.estimateIdleColdCacheProbability);
	assert.equal(v4.computeHotStartIndex, gate.computeHotStartIndex);
	assert.equal(v4.extractArtifactInfo, prov.extractArtifactInfo);
	assert.equal(v4.extractFoldableCallArg, prov.extractFoldableCallArg);
	assert.equal(v4.extractFoldableAssistantThinking, prov.extractFoldableAssistantThinking);
	assert.equal(v4.formatPagedOutHandle, prov.formatPagedOutHandle);
});

test("Stage 1 TUI hardening: sanitizeTerminalInlineText strips ANSI/OSC/C0/C1/bidi and safeRenderLines/safeTuiComponent catch throws", () => {
	const dirty = "ok\x1b[31mRED\x1b[0m\x1b]8;;https://evil.example\x07LINK\x1b]8;;\x07\r\n\t\u202eSPOOF\u200b!";
	const clean = sanitizeTerminalInlineText(dirty);
	assert.equal(clean, "okREDLINK   SPOOF!");
	assert.ok(!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\u200b-\u200f]/.test(clean));

	const directFallback = safeRenderLines(() => {
		throw new Error("boom");
	}, "[demo-widget fallback]", 16);
	assert.equal(directFallback.length, 1);
	assert.ok(directFallback[0]!.length <= 16);
	assert.ok(directFallback[0]!.includes("demo-widget"));

	const safeComp = safeTuiComponent(
		() => ({
			invalidate() {
				throw new Error("inv boom");
			},
			render() {
				throw new Error("render boom");
			},
		}),
		"[comp-fallback]",
	);
	safeComp.invalidate();
	const compLines = safeComp.render(12);
	assert.equal(compLines.length, 1);
	assert.ok(compLines[0]!.length <= 12);
});

test("Stage 1 install-pin check: auditSettingsPin distinguishes local_path, pinned_git, and unpinned_git", () => {
	const tmpDir = makeTmpSessionDir();
	try {
		const settingsFile = path.join(tmpDir, "settings.json");
		fs.writeFileSync(
			settingsFile,
			JSON.stringify({
				packages: [
					"/home/dev/pi-sawtooth",
					"git:github.com/kanniep/pi-sawtooth@v6.20",
					{ source: "git:github.com/kanniep/pi-sawtooth" },
				],
			}),
		);
		const res = auditSettingsPin(settingsFile);
		assert.equal(res.found, true);
		assert.deepEqual(
			res.entries.map((e) => e.status),
			["local_path", "pinned_git", "unpinned_git"],
		);
		assert.ok(res.entries[2]!.recommendation?.includes("@"));
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("Stage 2 provenance: stableStringify/extractArtifactInfo are canonical across nested key permutations & ask_user_question is never foldable", () => {
	const s1 = prov.stableStringify({ outer: 1, nested: { z: [1, { b: 2, a: 1 }], a: "hi" } });
	const s2 = prov.stableStringify({ nested: { a: "hi", z: [1, { a: 1, b: 2 }] }, outer: 1 });
	assert.equal(s1, s2);

	const k1 = prov.extractArtifactInfo("custom_query", { b: 2, a: { y: 1, x: 0 } }).artifactKey;
	const k2 = prov.extractArtifactInfo("custom_query", { a: { x: 0, y: 1 }, b: 2 }).artifactKey;
	assert.equal(k1, k2);

	assert.equal(
		prov.extractFoldableCallArg({
			type: "toolCall",
			id: "tc_auq",
			name: "ask_user_question",
			arguments: { questions: [{ header: "Choice", question: "Pick?".repeat(300) }] },
		}),
		null,
	);

	const tmpDir = makeTmpSessionDir();
	try {
		const engine = new v4.VirtualPagingEngine(tmpDir, { minFoldableTokens: 80 });
		const bigAnswer = JSON.stringify({ answers: { Choice: "Selected option with details ".repeat(40) } });
		const out = engine.recordAndWrapToolResult({
			toolCallId: "tc_auq",
			toolName: "ask_user_question",
			input: { questions: [{ header: "Choice", question: "Pick?" }] },
			content: [{ type: "text", text: bigAnswer }],
			isError: false,
		});
		assert.ok(out.refRecord);
		assert.equal(out.refRecord.foldable, false);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("Stage 2 cmd:<650B zero-fault guard keeps non-superseded compact shell output resident while >=650B sweeps", () => {
	const tmpDir = makeTmpSessionDir();
	try {
		const engine = new v4.VirtualPagingEngine(tmpDir, {
			minFoldableTokens: 80,
			minBatchTokens: 200,
			hotWindowTurns: 2,
		});
		const smallOut = "BUILD OK\n" + "line of build summary output\n".repeat(16); // ~473B (<650B)
		const largeOut = "BUILD OK\n" + "line of build summary output\n".repeat(80); // ~2329B (>=650B)
		assert.ok(Buffer.byteLength(smallOut) >= 400 && Buffer.byteLength(smallOut) < 650);
		assert.ok(Buffer.byteLength(largeOut) >= 650);

		engine.recordAndWrapToolResult({
			toolCallId: "tc_small",
			toolName: "bash",
			input: { command: "npm run check:fast" },
			content: [{ type: "text", text: smallOut }],
		});
		engine.recordAndWrapToolResult({
			toolCallId: "tc_large",
			toolName: "bash",
			input: { command: "npm run check:verbose" },
			content: [{ type: "text", text: largeOut }],
		});

		const msgs: v4.PagingMessageLike[] = [
			{ role: "user", content: "turn 0" },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "tc_small", name: "bash", arguments: { command: "npm run check:fast" } },
					{ type: "toolCall", id: "tc_large", name: "bash", arguments: { command: "npm run check:verbose" } },
				],
			},
			{ role: "toolResult", toolCallId: "tc_small", toolName: "bash", content: [{ type: "text", text: smallOut }] },
			{ role: "toolResult", toolCallId: "tc_large", toolName: "bash", content: [{ type: "text", text: largeOut }] },
			{ role: "user", content: "turn 1" },
			{ role: "assistant", content: [{ type: "text", text: "ok 1" }] },
			{ role: "user", content: "turn 2" },
			{ role: "assistant", content: [{ type: "text", text: "ok 2" }] },
			{ role: "user", content: "turn 3" },
		];

		const runtime: v4.PagingRuntimeInfo = {
			contextWindow: 128_000,
			cachePriceRatio: 0.1,
			cacheWriteMultiplier: 1.0,
			estimatedRemainingTurns: 30,
			freeSweep: { coldProbability: 1.0, reason: "post_compact_piggyback" },
		};
		const res = engine.projectMessages(msgs, runtime);
		assert.equal(res.didFlush, true);
		const smallText = (res.messages[2]!.content as any[])[0].text as string;
		const largeText = (res.messages[3]!.content as any[])[0].text as string;
		assert.equal(smallText, smallOut, "cmd:<650B output must remain inline");
		assert.ok(largeText.startsWith("[Paged out #obs_"), "cmd:>=650B output should fold normally");
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("Stage 2 HeadSnap inline EPR: sub-3KB raw guard, monotonic across turns & checkpoint, and honest fault accounting", () => {
	const tmpDir = makeTmpSessionDir();
	try {
		const engine = new v4.VirtualPagingEngine(tmpDir, { minFoldableTokens: 80, hotWindowTurns: 8 });
		const compact2k = Array.from({ length: 50 }, (_, i) => `mod-${i}: ${"x".repeat(38)}`).join("\n");
		const huge60k = Array.from({ length: 1200 }, (_, i) => `row-${i}: ${"y".repeat(45)}`).join("\n");
		assert.ok(Buffer.byteLength(compact2k) < 3_072);

		const recMod = engine.recordAndWrapToolResult({
			toolCallId: "tc_mod",
			toolName: "bash",
			input: { command: "cat moderate.log" },
			content: [{ type: "text", text: compact2k }],
		});
		const recHuge = engine.recordAndWrapToolResult({
			toolCallId: "tc_huge",
			toolName: "bash",
			input: { command: "cat huge.log" },
			content: [{ type: "text", text: huge60k }],
		});
		assert.ok(recMod.refRecord && recHuge.refRecord);

		const hsRuntime: v4.PagingRuntimeInfo = {
			contextWindow: 1_000_000,
			cachePriceRatio: 0.05,
			cacheWriteMultiplier: 1.0,
			headSnapshotCache: true,
			estimatedRemainingTurns: 24,
			turn: 1,
		};

		const msgs: v4.PagingMessageLike[] = [
			{ role: "user", content: "inspect logs" },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "tc_mod", name: "bash", arguments: { command: "cat moderate.log" } },
					{ type: "toolCall", id: "tc_huge", name: "bash", arguments: { command: "cat huge.log" } },
				],
			},
			{ role: "toolResult", toolCallId: "tc_mod", toolName: "bash", content: [{ type: "text", text: compact2k }] },
			{ role: "toolResult", toolCallId: "tc_huge", toolName: "bash", content: [{ type: "text", text: huge60k }] },
		];

		const proj1 = engine.projectMessages(msgs, hsRuntime).messages;
		const modProj1 = (proj1[2]!.content as any[])[0].text as string;
		const hugeProj1 = (proj1[3]!.content as any[])[0].text as string;
		assert.equal(modProj1, compact2k, "HeadSnap keeps sub-3KB shell output raw inline");
		assert.ok(hugeProj1.length < huge60k.length / 3, "HeadSnap shrinks massive 60KB output on Turn 1");
		assert.ok(hugeProj1.includes(recHuge.refRecord.refId), "Inline EPR receipt points directly to obs_NNN refId");

		// Monotonic across subsequent hot turns
		msgs.push({ role: "user", content: "turn 2" });
		const proj2 = engine.projectMessages(msgs, { ...hsRuntime, turn: 2 }).messages;
		assert.equal((proj2[3]!.content as any[])[0].text, hugeProj1, "Inline EPR preview must remain byte-identical across turns");

		// Checkpoint persistence round-trip preserves inlinePreviewMap + seenToolResultIds
		engine.saveCheckpoint();
		const engine2 = new v4.VirtualPagingEngine(tmpDir, { minFoldableTokens: 80, hotWindowTurns: 8 });
		const projRestored = engine2.projectMessages(msgs, { ...hsRuntime, turn: 3 }).messages;
		assert.equal((projRestored[3]!.content as any[])[0].text, hugeProj1, "Restored engine preserves byte-identical inline EPR");

		// Recalling an inline-shrunk ref before flush increments faultCount honestly
		assert.equal(engine.getStats().faultCount, 0);
		const recalled = engine.pageInAndPin(recHuge.refRecord.refId, 1, 20);
		assert.equal(recalled.found, true);
		assert.equal(recalled.faultRecorded, true);
		assert.equal(engine.getStats().faultCount, 1);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("Stage 2 SafeSunk: HeadSnap piggybacks sunk thinking (age>=1) and call args (age>=4) across full prefix while preserving hot toolResults (age<8)", () => {
	const tmpDir = makeTmpSessionDir();
	try {
		const engine = new v4.VirtualPagingEngine(tmpDir, {
			minFoldableTokens: 80,
			minBatchTokens: 400,
			hotWindowTurns: 8,
		});

		const msgs: v4.PagingMessageLike[] = [];
		for (let t = 0; t <= 10; t++) {
			msgs.push({ role: "user", content: `turn ${t}` });
			const callId = `tc_${t}`;
			const bigCodeArg = t === 5 ? "const payload = " + JSON.stringify("z".repeat(1800)) + ";" : `echo ${t}`;
			const toolName = t === 5 ? "codemode" : "bash";
			const toolArgs = t === 5 ? { code: bigCodeArg } : { command: bigCodeArg };
			const thinkingText = "reasoning step ".repeat(90) + `#${t}`;
			msgs.push({
				role: "assistant",
				content: [
					{ type: "thinking", thinking: thinkingText },
					{ type: "toolCall", id: callId, name: toolName, arguments: toolArgs },
				],
			});
			const outText =
				t === 0
					? "COLD_OLD_TR\n" + "a".repeat(64000)
					: t === 5
						? "HOT_MID_TR\n" + "c".repeat(2400)
						: "ok";
			engine.recordAndWrapToolResult({
				toolCallId: callId,
				toolName,
				input: toolArgs,
				content: [{ type: "text", text: outText }],
			});
			msgs.push({
				role: "toolResult",
				toolCallId: callId,
				toolName,
				content: [{ type: "text", text: outText }],
			});
		}

		const hsRuntime: v4.PagingRuntimeInfo = {
			contextWindow: 120_000,
			cachePriceRatio: 0.05,
			cacheWriteMultiplier: 1.0,
			headSnapshotCache: true,
			thinkingBilledInPrompt: true,
			estimatedRemainingTurns: 40,
			freeSweep: { coldProbability: 1.0, reason: "idle_ttl_free_sweep" },
			turn: 11,
		};

		const res = engine.projectMessages(msgs, hsRuntime);
		assert.equal(res.didFlush, true, "Cold Turn-0 16KB toolResult should trigger flush on Turn 10");

		// Turn 0 toolResult (index 2, age 10 >= 8) folded
		assert.ok(((res.messages[2]!.content as any[])[0].text as string).startsWith("[Paged out #obs_"));

		// Turn 5 codemode call arg (assistant msg index 1 + 5*3 = 16, age 5 >= 4) piggyback-folded via SafeSunk!
		const turn5Call = (res.messages[16]!.content as any[]).find((b: any) => b.type === "toolCall");
		assert.ok(turn5Call.arguments.code.includes("[Paged out #call_"), "Age-5 call arg folded at Call4 threshold");

		// Turn 9 assistant thinking (assistant msg index 1 + 9*3 = 28, age 1 >= 1 on HeadSnap) stripped via SafeSunk!
		const turn9Thinking = (res.messages[28]!.content as any[]).find((b: any) => b.type === "thinking");
		assert.equal(turn9Thinking, undefined, "Age-1 historical thinking block pruned on HeadSnap sweep");

		// Turn 5 toolResult (index 2 + 5*3 = 17, age 5 < 8) MUST remain hot inline (0 fault-window compression)!
		assert.ok(((res.messages[17]!.content as any[])[0].text as string).startsWith("HOT_MID_TR"), "Hot age-5 toolResult preserved");
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

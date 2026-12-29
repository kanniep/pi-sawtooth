import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { VirtualPagingEngine, type PagingMessageLike, type PagingRuntimeInfo } from "../../extensions/v4-paging.ts";
import { textBlockKey } from "../../extensions/paging-provenance.ts";

const BASE_RUNTIME: PagingRuntimeInfo = {
	contextWindow: 1_000_000,
	cachePriceRatio: 0.1,
	cacheWriteMultiplier: 1.0,
	headSnapshotCache: false,
	turn: 10,
	thinkingBilledInPrompt: true,
};

describe("assistant text blocks are never folded into paging handles", () => {
	it("keeps long assistant text intact across a LazySweep flush while still folding cold thinking", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-assistant-text-"));
		try {
			const eng = new VirtualPagingEngine(dir, {
				hotWindowTurns: 6,
				minHotWindowTurns: 4,
				minFoldableTokens: 120,
				schedulingPolicy: "lazysweep",
			});
			const bigPayload = "line of bulky tool output for testing assistant text no fold\n".repeat(60);
			const assistantTexts = Array.from(
				{ length: 5 },
				(_, i) => `Final answer with important prose and instructions (turn ${i}). ` + "keep this exact text. ".repeat(60),
			);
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
				messages.push({
					role: "assistant",
					content: [
						{ type: "thinking", thinking: `Cold thought ${i}: ${"reason ".repeat(220)}` },
						{ type: "text", text: assistantTexts[i]! },
						{ type: "toolCall", id: tcId, name: "read" },
					],
				});
				messages.push({
					role: "toolResult",
					toolCallId: tcId,
					toolName: "read",
					content: [{ type: "text", text: bigPayload }],
				});
			}

			const proj = eng.projectMessages(messages, {
				...BASE_RUNTIME,
				freeSweep: {
					coldProbability: 1.0,
					minCandidateIndex: 0,
					reason: "post_compact_piggyback",
					hotTurnsOverride: 2,
				},
			});
			assert.equal(proj.didFlush, true, JSON.stringify(proj.gateDecision));

			for (let i = 0; i < 5; i++) {
				const assistant = proj.messages[i * 2]!;
				const blocks = assistant.content as Array<{ type: string; text?: string }>;
				const textBlock = blocks.find((b) => b.type === "text");
				assert.equal(textBlock?.text, assistantTexts[i], `assistant text turn ${i} must remain byte-identical`);
				assert.ok(!textBlock?.text?.includes("[Paged out"), "assistant text must never be replaced by a paging handle");
			}
			// Cold thinking in the swept band still folds normally.
			const coldBlocks = proj.messages[2]!.content as Array<{ type: string }>;
			assert.ok(!coldBlocks.some((b) => b.type === "thinking"), "cold thinking block must still be folded");

			assert.ok(!JSON.stringify(proj.messages).includes("assistant_text"), "no assistant_text handles in projection");
			assert.ok(!eng.getManifest().some((entry) => entry.toolName === "assistant_text"), "no assistant_text manifest refs");
			const checkpoint = readFileSync(join(dir, "v4-paging.json"), "utf8");
			assert.ok(!checkpoint.includes("foldedTextBlocks"), "checkpoint must not persist foldedTextBlocks");
			assert.ok(!checkpoint.includes("assistant_text"), "checkpoint must not persist assistant_text refs");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("ignores legacy foldedTextBlocks state from pre-fix checkpoints", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-assistant-text-legacy-"));
		try {
			const legacyText = "Legacy assistant answer that must stay visible. ".repeat(40);
			const handle = "[Paged out #call_001 | assistant_text legacy | 2 lines, 1900B | read_ref({\"id\":\"call_001\"})]";
			writeFileSync(
				join(dir, "v4-paging.json"),
				JSON.stringify({
					version: 1,
					nextRefSeq: 2,
					foldedMap: {},
					pinnedArtifacts: [],
					refs: {},
					toolCallToRef: {},
					manifest: [],
					flushCount: 0,
					faultCount: 0,
					tokensSavedTotal: 0,
					foldedTextBlocks: { [textBlockKey(legacyText)]: handle },
				}),
			);
			const eng = new VirtualPagingEngine(dir, {
				hotWindowTurns: 2,
				minHotWindowTurns: 1,
				minFoldableTokens: 160,
				schedulingPolicy: "lazysweep",
			});
			assert.equal(eng.loadCheckpoint(), true, "legacy checkpoint should load");
			const proj = eng.projectMessages(
				[{ role: "assistant", content: [{ type: "text", text: legacyText }] }],
				{ ...BASE_RUNTIME, turn: 1 },
			);
			const blocks = proj.messages[0]!.content as Array<{ type: string; text?: string }>;
			assert.equal(blocks[0]?.text, legacyText, "legacy foldedTextBlocks must not rewrite assistant text");
			assert.ok(!JSON.stringify(proj.messages).includes("assistant_text"), "legacy handle must not leak into projection");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

/**
 * Wire-contract regression for the v6.25 thought_signature 400 (fixed in 873ec2e).
 *
 * Failure chain: applyFoldedCallArgToBlock stripped thoughtSignature from folded cold
 * toolCall blocks, betting on pi-ai's skip_thought_signature_validator sentinel. That
 * sentinel lives in google-interactions.js and only covers CURRENT-TURN unsigned calls.
 * The generative-ai send path (google-shared.js convertMessages) forwards per-part
 * thoughtSignature only when present on the block — no sentinel fallback — so replayed
 * folded history 400'd: INVALID_ARGUMENT "Function call is missing a thought_signature
 * in functionCall parts" (position 15).
 *
 * These tests cross the actual provider-serialization boundary with pi-ai's real
 * convertMessages ($0, offline) so a future fold rewrite cannot silently drop
 * signature-bearing fields again. Upstream contract (google-shared.js protocol note):
 * "When persisting/replaying model outputs, signature-bearing parts must be preserved
 * as-is; do not merge/move signatures across parts."
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { convertMessages } from "@earendil-works/pi-ai/api/google-shared";
import type { Model } from "@earendil-works/pi-ai";
import { applyFoldedCallArgToBlock } from "../../extensions/paging-provenance.ts";
import type { FoldedCallArgEntry, FoldedCallArgField } from "../../extensions/paging-contracts.ts";

// Valid base64 (resolveThoughtSignature drops non-base64 signatures even when present).
const SIG = Buffer.from("gemini-cold-thought-signature-blob").toString("base64");
const model = {
	provider: "google",
	id: "gemini-4-neon",
	api: "google-generative-ai",
	input: ["text"],
	contextWindow: 1_048_576,
	cost: { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 },
} as unknown as Model<"google-generative-ai">;

const entry: FoldedCallArgEntry = {
	refId: "call_0001",
	toolName: "codemode",
	handle: '[Paged out #call_0001 | codemode | 40 lines, 2.1KB | read_ref({id:"call_0001"})]',
	field: "code",
};

function coldCall(): Record<string, unknown> {
	return {
		type: "toolCall",
		id: "tc_cold",
		name: "codemode",
		namespace: "default_api",
		arguments: { code: "return 1;\n".repeat(200) },
		thoughtSignature: SIG,
	};
}

function transcript(assistantContent: unknown[]) {
	return {
		messages: [
			{ role: "user", content: "run the script", timestamp: 999 },
			{
				role: "assistant",
				provider: "google",
				model: "gemini-4-neon",
				api: "google-generative-ai",
				content: assistantContent,
				timestamp: 1000,
				stopReason: "toolUse",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			},
			{ role: "toolResult", toolCallId: "tc_cold", toolName: "codemode", content: [{ type: "text", text: "ok" }], timestamp: 1001 },
		],
	} as unknown as Parameters<typeof convertMessages>[1];
}

function functionCallPart(contents: ReturnType<typeof convertMessages>): Record<string, unknown> {
	for (const c of contents) {
		for (const p of (c as { parts?: Array<Record<string, unknown>> }).parts ?? []) {
			if (p.functionCall) return p;
		}
	}
	throw new Error("no functionCall part emitted");
}

describe("folded toolCall wire contract (Gemini thought_signature)", () => {
	it("folded cold toolCall replays through pi-ai convertMessages with its thoughtSignature intact", () => {
		const folded = applyFoldedCallArgToBlock(coldCall(), entry);
		const part = functionCallPart(convertMessages(model, transcript([folded])));
		assert.equal(part.thoughtSignature, SIG, "generative-ai send path must echo the per-part signature on replayed history");
		assert.equal((part.functionCall as { name: string }).name, "codemode");
		assert.ok(String((part.functionCall as { args: { code: string } }).args.code).startsWith("// [Paged out #call_"));
	});

	it("negative control: stripping the signature (the pre-873ec2e bug) yields an unsigned functionCall part", () => {
		const folded = applyFoldedCallArgToBlock(coldCall(), entry);
		const stripped = { ...folded };
		delete stripped.thoughtSignature;
		const part = functionCallPart(convertMessages(model, transcript([stripped])));
		assert.equal(part.thoughtSignature, undefined, "this is exactly the wire shape Gemini 3/4 rejects with INVALID_ARGUMENT at replay");
	});

	it("folding mutates ONLY arguments — every other block field survives, for all 5 fold fields", () => {
		const fields: FoldedCallArgField[] = ["code", "command", "content", "edits", "edit_flat"];
		for (const field of fields) {
			const block: Record<string, unknown> = { ...coldCall(), providerMeta: { opaque: true } }; // hypothetical future opaque field
			const folded = applyFoldedCallArgToBlock(block, { ...entry, field });
			const { arguments: _before, ...restBefore } = block;
			const { arguments: _after, ...restAfter } = folded;
			assert.deepEqual(restAfter, restBefore, `field=${field}: fold must not touch id/name/namespace/thoughtSignature/opaque fields`);
			assert.notDeepEqual(folded.arguments, block.arguments, `field=${field}: arguments must actually fold`);
		}
	});

	it("sibling text block with textSignature is untouched by call-arg folding and replays signed", () => {
		const textBlock = { type: "text", text: "done", textSignature: SIG };
		const folded = applyFoldedCallArgToBlock(coldCall(), entry);
		const contents = convertMessages(model, transcript([textBlock, folded]));
		const part = functionCallPart(contents);
		assert.equal(part.thoughtSignature, SIG);
		const modelContent = contents.find((c) => (c as { role?: string }).role === "model") as { parts: Array<Record<string, unknown>> };
		const textPart = modelContent.parts.find((p) => p.text !== undefined);
		assert.equal(textPart?.thoughtSignature, SIG, "textSignature-bearing parts must be preserved as-is (upstream protocol note)");
	});
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { decideFrameFold } from "../../extensions/index.ts";
import type { ActiveEntry } from "../../extensions/transcript.ts";
import {
	enrichSummaryWithFolioL2,
	extractFolioL2Manifest,
	findUnverifiedSummarySymbols,
} from "../../extensions/v3-mechanisms.ts";
import { VirtualPagingEngine } from "../../extensions/v4-paging.ts";

function makeEntry(
	id: number,
	role: "user" | "assistant" | "toolResult",
	content: unknown,
	extra: Record<string, unknown> = {},
): ActiveEntry {
	const msg = { role, content, ...extra } as ActiveEntry["message"];
	return { id, record: { id, kind: "message", role, content }, message: msg };
}

describe("v5.2 Phase B capabilities", () => {
	it("cold-image paging: multimodal toolResult folds to a handle and pages back losslessly", () => {
		const dir = mkdtempSync(join(tmpdir(), "sawtooth-v52-img-"));
		try {
			const pe = new VirtualPagingEngine(dir, {
				cwd: "/repo",
				hotWindowTurns: 2,
				minHotWindowTurns: 1,
				supersededHotTurns: 1,
				minBatchTokens: 500,
				minFoldableTokens: 50,
			});
			const imgData = Buffer.from("deterministic-fake-png-bytes").toString("base64");
			const content = [{ type: "image", data: imgData, mimeType: "image/png" }];
			pe.recordAndWrapToolResult({
				toolCallId: "tc_img",
				toolName: "read",
				input: { path: "/repo/shot.png" },
				content,
			});
			const man = pe.getManifest();
			assert.equal(man.length, 1);
			const refId = man[0]!.refId;

			const msgs = [
				{ role: "user", content: "screenshot" },
				{ role: "assistant", content: [{ type: "toolCall", id: "tc_img", name: "read", arguments: { path: "/repo/shot.png" } }] },
				{ role: "toolResult", toolCallId: "tc_img", toolName: "read", content },
				{ role: "assistant", content: "step 1" },
				{ role: "assistant", content: "step 2" },
				{ role: "assistant", content: "step 3" },
			];
			let flushed = false;
			let handle = "";
			for (let turn = 1; turn <= 4; turn++) {
				const p = pe.projectMessages(msgs, { contextWindow: 1_000, cachePriceRatio: 0.1, cacheWriteMultiplier: 1.0, turn });
				if (p.didFlush) {
					flushed = true;
					handle = (p.messages[2]!.content as unknown as Array<{ text: string }>)[0]!.text;
				}
			}
			assert.ok(flushed, "cold image must be swept under hard ceiling");
			assert.ok(handle.startsWith("[Paged out"), "image replaced by text handle");
			assert.ok(handle.includes("1 image(s)"), "handle advertises the archived image");

			const r = pe.pageInAndPin(refId);
			assert.equal(r.found, true);
			assert.equal(r.pinned, true);
			assert.ok(r.imageBlock, "page-in must return the image block");
			assert.equal(r.imageBlock!.data, imgData, "image bytes roundtrip losslessly");
			assert.equal(r.imageBlock!.mimeType, "image/png");

			// Re-reading the same image file faults (working-set pin) without unfolding.
			const rerun = pe.recordAndWrapToolResult({
				toolCallId: "tc_img2",
				toolName: "read",
				input: { path: "/repo/shot.png" },
				content,
			});
			assert.equal(rerun.detectedFault, true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("F2 symbol guard flags invented identifiers but passes real ones", () => {
		const entries = [
			makeEntry(0, "user", "refactor the parser"),
			makeEntry(1, "assistant", "export function parseHeader() { return realSymbol; }"),
		];
		const invented = findUnverifiedSummarySymbols(
			"uses `parseHeader` and `ghostSymbol` plus `FakeClassName`",
			entries,
			[0, 1],
		);
		assert.ok(invented.includes("ghostSymbol"));
		assert.ok(invented.includes("FakeClassName"));
		assert.ok(!invented.includes("parseHeader"));
		assert.deepEqual(findUnverifiedSummarySymbols("short `abc` word", entries, [0, 1]), []);
		assert.deepEqual(findUnverifiedSummarySymbols(undefined, entries, [0, 1]), []);
	});

	it("F2 plan continuity: fold enrichment preserves DECISION/NEXT STEP anchors", () => {
		const entries = [
			makeEntry(0, "user", "DECISION: use append-only log because prefix cache monotonicity\nNEXT STEP: implement the gate"),
			makeEntry(1, "assistant", "working on it"),
		];
		const manifest = extractFolioL2Manifest(entries, [0, 1]);
		assert.ok(manifest.planAnchors.some((a) => a.startsWith("DECISION: use append-only log")));
		assert.ok(manifest.planAnchors.some((a) => a.startsWith("NEXT STEP: implement the gate")));
		const enriched = enrichSummaryWithFolioL2("folded the exploration", entries, [0, 1]);
		assert.ok(enriched!.includes("[L2 plan] DECISION: use append-only log"));
		assert.ok(enriched!.includes("[L2 plan] NEXT STEP: implement the gate"));
		// Already-present anchors are not duplicated.
		const again = enrichSummaryWithFolioL2(enriched, entries, [0, 1]);
		assert.equal(again!.split("[L2 plan] DECISION").length, 2);
	});

	it("/frame fold decision respects the hot-tail cutoff (cache-safe batch boundary)", () => {
		const entries: ActiveEntry[] = [];
		for (let i = 0; i < 12; i++) {
			if (i % 2 === 0) {
				entries.push(
					makeEntry(i, "assistant", [{ type: "toolCall", id: `tc${i}`, name: "read", arguments: { path: "x.ts" } }]),
				);
			} else {
				entries.push(
					makeEntry(i, "toolResult", [{ type: "text", text: `turn ${i} output padding text` }], { toolCallId: `tc${i - 1}`, toolName: "read" }),
				);
			}
		}
		// Early span fully inside curatable prefix -> fold now.
		assert.equal(decideFrameFold(entries, 0, 2), true);
		// Span crossing the protected cutoff or reaching into the hot tail -> queue.
		assert.equal(decideFrameFold(entries, 0, 4), false);
		assert.equal(decideFrameFold(entries, 8, 11), false);
		assert.equal(decideFrameFold(entries, 5, 3), false);
		assert.equal(decideFrameFold([], 0, 0), false);
	});
});

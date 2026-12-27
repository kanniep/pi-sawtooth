/**
 * Unit tests for the two-row sawtooth footer renderer (stock pi layout mirror).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createInitialMeta, recordTurnUsage, type SawtoothMeta } from "../extensions/meter.ts";
import { formatCwdForFooter, formatFooterTokens, parseGitStatus, renderSawtoothFooter, type FooterPaintKind } from "../extensions/footer.ts";

const USAGE = {
	input: 320,
	cacheRead: 14_200,
	cacheWrite: 3_900,
	output: 640,
	totalTokens: 19_060,
	cost: { input: 0.001, output: 0.01, cacheRead: 0.004, cacheWrite: 0.015, total: 0.03 },
};

function baseMeta(window: number | null = 1_000_000): SawtoothMeta {
	const meta = createInitialMeta(window, 1_700_000_000_000);
	recordTurnUsage(meta, USAGE, window);
	return meta;
}

function baseInput(meta: SawtoothMeta, width = 120) {
	return {
		width,
		cwd: "/home/u/proj",
		home: "/home/u",
		branch: "main",
		meta,
		softRatio: 0.15,
		hardRatio: 0.2,
		foldCount: 1,
		pinCount: 2,
		modelId: "test-model",
		reasoning: true,
		thinkingLevel: "high",
	};
}

describe("Sawtooth two-row footer", () => {
	it("mirrors stock layout with budget-denominated context and slim v5.5 counters", () => {
		const lines = renderSawtoothFooter(baseInput(baseMeta()));
		assert.equal(lines.length, 2);
		const left1 = "~/proj (main)";
		const right1 = "🪚 ⟲1";
		assert.equal(lines[0], left1 + " ".repeat(120 - left1.length - right1.length) + right1);
		const left2 = "↑320 ↓640 R14k W3.9k CH77.1% $0.030 12%/150k-bud";
		const right2 = "test-model • high";
		assert.equal(lines[1], left2 + " ".repeat(120 - left2.length - right2.length) + right2);
		const idle = renderSawtoothFooter({ ...baseInput(baseMeta()), foldCount: 0, pinCount: 0 });
		assert.ok(idle[0]!.endsWith("🪚"));
	});

	it("escalates budget fill with ! and !! flags and paint kinds", () => {
		const kinds: FooterPaintKind[] = [];
		const paint = (kind: FooterPaintKind, text: string) => { kinds.push(kind); return text; };
		const warn = baseMeta();
		warn.lastContextTokens = 90_000;
		assert.ok(renderSawtoothFooter({ ...baseInput(warn), paint })[1]!.includes("60%/150k-bud"));
		assert.ok(kinds.includes("warn"));
		const over = baseMeta();
		over.lastContextTokens = 160_000;
		assert.ok(renderSawtoothFooter({ ...baseInput(over), paint })[1]!.includes("107%/150k-bud!"));
		const hard = baseMeta();
		hard.lastContextTokens = 210_000;
		assert.ok(renderSawtoothFooter({ ...baseInput(hard), paint })[1]!.includes("140%/150k-bud!!"));
		assert.ok(kinds.includes("bad"));
	});

	it("unifies fold/edit counters and shows provider only with multiple providers", () => {
		const meta = baseMeta();
		meta.transcriptEdits = 3;
		meta.editedPending = true;
		const lines = renderSawtoothFooter({ ...baseInput(meta), providerCount: 2, modelProvider: "acme" });
		assert.ok(lines[0]!.endsWith("🪚 ⟲3"));
		assert.ok(!lines[0]!.includes("⚠pending"), "noisy pending badge removed in v5.5");
		assert.ok(lines[1]!.endsWith("(acme) test-model • high"));
	});

	it("truncates on narrow terminals keeping counters and dropping the right model side", () => {
		const lines = renderSawtoothFooter(baseInput(baseMeta(), 30));
		assert.ok(visibleWidth(lines[0]!) <= 30);
		assert.ok(lines[0]!.includes("🪚 ⟲1"));
		assert.ok(visibleWidth(lines[1]!) <= 30);
		assert.ok(!lines[1]!.includes("test-model"));
	});

	it("appends other extensions statuses sorted on a third row", () => {
		const lines = renderSawtoothFooter({
			...baseInput(baseMeta()),
			extensionStatuses: new Map([["zebra", "z1"], ["alpha", "a1\nb2"]]),
		});
		assert.equal(lines.length, 3);
		assert.equal(lines[2], "a1 b2 z1");
	});

	it("renders unified v5.5 memory counter and active emergency/livelock badges only", () => {
		const painted: Array<{ kind: FooterPaintKind; text: string }> = [];
		const paint = (kind: FooterPaintKind, text: string) => {
			painted.push({ kind, text });
			return text;
		};
		const clean = renderSawtoothFooter({
			...baseInput(baseMeta()),
			memoryCount: 4,
			memoryStaleCount: 0,
			handoffPending: true,
			paint,
		});
		assert.ok(clean[0]!.endsWith("🪚 ⟲1 M4"));
		assert.ok(painted.some((p) => p.kind === "dim" && p.text === "M4"));
		assert.ok(!clean[0]!.includes("HO") && !clean[0]!.includes("⚑"));

		painted.length = 0;
		const meta = baseMeta();
		meta.editedPending = true;
		const alerted = renderSawtoothFooter({
			...baseInput(meta),
			memoryCount: 6,
			memoryStaleCount: 1,
			resetAdvised: true,
			emergencySweeps: 1,
			livelockActive: true,
			paint,
		});
		assert.ok(alerted[0]!.endsWith("🪚 ⟲1 M6!1 EMG:1 LL!"));
		assert.ok(painted.some((p) => p.kind === "warn" && p.text === "!1"));
		assert.ok(painted.some((p) => p.kind === "bad" && p.text === "EMG:1"));
		assert.ok(painted.some((p) => p.kind === "bad" && p.text === "LL!"));
		assert.ok(visibleWidth(alerted[0]!) <= 120);
	});

	it("renders colored tinymemory sync suffixes alongside M<n>[!<stale>]", () => {
		const painted: Array<{ kind: FooterPaintKind; text: string }> = [];
		const paint = (kind: FooterPaintKind, text: string) => {
			painted.push({ kind, text });
			return text;
		};
		const off = renderSawtoothFooter({ ...baseInput(baseMeta()), memoryCount: 0, memorySyncState: "off", paint });
		assert.ok(off[0]!.endsWith("M:off"));

		const dirty = renderSawtoothFooter({ ...baseInput(baseMeta()), memoryCount: 4, memorySyncState: "dirty", paint });
		assert.ok(dirty[0]!.endsWith("M4*"));
		assert.ok(painted.some((p) => p.kind === "warn" && p.text === "*"));

		painted.length = 0;
		const ahead = renderSawtoothFooter({ ...baseInput(baseMeta()), memoryCount: 4, memorySyncState: "ahead", memorySyncCount: 2, paint });
		assert.ok(ahead[0]!.endsWith("M4↑2"));
		assert.ok(painted.some((p) => p.kind === "warn" && p.text === "↑2"));

		painted.length = 0;
		const err = renderSawtoothFooter({ ...baseInput(baseMeta()), memoryCount: 4, memoryStaleCount: 1, memorySyncState: "error", paint });
		assert.ok(err[0]!.endsWith("M4!1✗"));
		assert.ok(painted.some((p) => p.kind === "warn" && p.text === "!1"));
		assert.ok(painted.some((p) => p.kind === "bad" && p.text === "✗"));
	});

	it("falls back to raw ctx when the window is unknown and formats tokens like stock", () => {
		const lines = renderSawtoothFooter(baseInput(baseMeta(null)));
		assert.ok(lines[1]!.includes("ctx 18k"));
		assert.equal(formatFooterTokens(8_800), "8.8k");
		assert.equal(formatFooterTokens(202_400), "202k");
		assert.equal(formatCwdForFooter("/home/u", "/home/u"), "~");
		assert.equal(formatCwdForFooter("/etc/x", "/home/u"), "/etc/x");
	});
});

describe("Footer git status", () => {
	it("parses porcelain v2 branch output", () => {
		const out = [
			"# branch.oid abc123",
			"# branch.head main",
			"# branch.upstream origin/main",
			"# branch.ab +2 -1",
			"1 A. N... 100644 100644 100644 aaa bbb staged.txt",
			"1 .M N... 100644 100644 100644 aaa bbb mod.txt",
			"? untracked.txt",
		].join("\n");
		assert.deepEqual(parseGitStatus(out), { dirty: true, ahead: 2, behind: 1, conflicts: 0 });
		const conflict = parseGitStatus("# branch.ab +0 -0\nu UU N... 1 2 3 4 a b c both.txt\n");
		assert.equal(conflict.conflicts, 1);
		assert.equal(conflict.dirty, true);
		assert.equal(parseGitStatus("# branch.head main\n").dirty, false);
	});

	it("renders dirty/ahead/behind and conflicts next to the branch", () => {
		const meta = baseMeta();
		const dirty = renderSawtoothFooter({ ...baseInput(meta), gitStatus: { dirty: true, ahead: 2, behind: 1, conflicts: 0 } });
		assert.ok(dirty[0]!.startsWith("~/proj (main* ↑2 ↓1)"));
		const conf = renderSawtoothFooter({ ...baseInput(meta), branch: "feat", gitStatus: { dirty: true, ahead: 0, behind: 0, conflicts: 2 } });
		assert.ok(conf[0]!.startsWith("~/proj (feat ✗2)"));
		const clean = renderSawtoothFooter({ ...baseInput(meta), gitStatus: { dirty: false, ahead: 0, behind: 0, conflicts: 0 } });
		assert.ok(clean[0]!.startsWith("~/proj (main)"));
		const noGit = renderSawtoothFooter({ ...baseInput(meta), gitStatus: null });
		assert.ok(noGit[0]!.startsWith("~/proj (main)"));
	});
});


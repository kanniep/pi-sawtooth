import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	formatLedgerSummary,
	formatSearchSummary,
	renderMemoryUiLines,
	shouldEmitMemoryUiEvent,
	type MemoryUiColorKind,
	type MemoryUiEvent,
	type MemoryUiStyle,
} from "../../extensions/memory-ui.ts";
import { readMemorySyncStamp } from "../../extensions/memory-sync.ts";

function makeRecordingStyle() {
	const calls: Array<{ op: string; kind?: MemoryUiColorKind; text: string }> = [];
	const style: MemoryUiStyle = {
		fg(kind, text) {
			calls.push({ op: "fg", kind, text });
			return `<${kind}>${text}</${kind}>`;
		},
		bold(text) {
			calls.push({ op: "bold", text });
			return `<b>${text}</b>`;
		},
	};
	return { style, calls };
}

describe("memory-ui renderer", () => {
	it("renders aligned icon-based collapsed save line and expands details", () => {
		const { style, calls } = makeRecordingStyle();
		const event: MemoryUiEvent = {
			kind: "save",
			label: "↑ saved",
			summary: 'DECISION · "use in-process bridge"',
			badge: "VERIFIED-CURRENT",
			details: {
				id: "d_abc123",
				why: "20x faster than binary",
				files: "extensions/memory-store.ts",
			},
			ts: 1,
		};
		const collapsed = renderMemoryUiLines(event, { expanded: false }, style);
		assert.equal(collapsed.length, 1);
		assert.ok(collapsed[0]!.includes("<accent>[mem]</accent>"));
		assert.ok(collapsed[0]!.includes("<success><b>↑ saved   </b></success>"));
		assert.ok(collapsed[0]!.includes("<success>[VERIFIED]</success>"));
		assert.ok(calls.some((c) => c.op === "bold" && c.text.startsWith("↑ saved")));

		const expanded = renderMemoryUiLines(event, { expanded: true }, style);
		assert.equal(expanded.length, 4);
		assert.ok(expanded[1]!.includes("id:"));
		assert.ok(expanded[2]!.includes("20x faster than binary"));
		assert.ok(expanded[3]!.includes("extensions/memory-store.ts"));
	});

	it("colors sync errors red and stderr details red", () => {
		const { style } = makeRecordingStyle();
		const lines = renderMemoryUiLines(
			{
				kind: "sync_error",
				label: "✗ sync",
				summary: "push rejected",
				details: { stderr: "Permission denied (publickey)" },
				ts: 1,
			},
			{ expanded: true },
			style,
		);
		assert.equal(lines.length, 2);
		assert.ok(lines[0]!.includes("<error><b>✗ sync    </b></error>"));
		assert.ok(lines[0]!.includes("<error>push rejected</error>"));
		assert.ok(lines[1]!.includes("<error>Permission denied (publickey)</error>"));
	});

	it("colors warning/muted verification badges correctly", () => {
		const { style } = makeRecordingStyle();
		const sym = renderMemoryUiLines({ kind: "fault_in", label: "⚡ hint", summary: "1 note", badge: "MODIFIED-SYMBOL-PRESENT", ts: 1 }, { expanded: false }, style);
		assert.ok(sym[0]!.includes("<accent><b>⚡ hint    </b></accent>"));
		assert.ok(sym[0]!.includes("<warning>[~sym]</warning>"));
		const stale = renderMemoryUiLines({ kind: "recall", label: "↓ ledger", summary: "2 stale (0 current)", badge: "STALE", ts: 1 }, { expanded: false }, style);
		assert.ok(stale[0]!.includes("<error>[STALE]</error>"));
		const dup = renderMemoryUiLines({ kind: "dup", label: "= dup", summary: "already saved", ts: 1 }, { expanded: false }, style);
		assert.ok(dup[0]!.includes("<muted><b>= dup     </b></muted>"));
	});

	it("formats ledger and search summaries without zero-count noise", () => {
		assert.equal(formatLedgerSummary(0, 0), "empty");
		assert.equal(formatLedgerSummary(1, 0), "1 memory");
		assert.equal(formatLedgerSummary(2, 0), "2 memories");
		assert.equal(formatLedgerSummary(2, 2), "2 stale (0 current)");
		assert.equal(formatLedgerSummary(4, 1), "1 stale (3 current)");

		assert.equal(formatSearchSummary("foo", { ledger: 0, tm: 1, sessions: 5 }), '"foo" → 1 note, 5 shards');
		assert.equal(formatSearchSummary("foo", { ledger: 2, tm: 0, sessions: 0 }), '"foo" → 2 notes');
		assert.equal(formatSearchSummary("foo", { ledger: 0, tm: 0, sessions: 1 }), '"foo" → 1 shard');
		assert.equal(formatSearchSummary("foo", { ledger: 0, tm: 0, sessions: 0 }), '"foo" → no hits');
	});

	it("respects verbosity modes", () => {
		const normal: MemoryUiEvent = { kind: "save", label: "↑ saved", summary: "x", ts: 1 };
		const verbose: MemoryUiEvent = { kind: "fault_in", label: "⚡ hint", summary: "0 hits", verboseOnly: true, ts: 1 };
		assert.equal(shouldEmitMemoryUiEvent(normal, "off"), false);
		assert.equal(shouldEmitMemoryUiEvent(normal, "events"), true);
		assert.equal(shouldEmitMemoryUiEvent(verbose, "events"), false);
		assert.equal(shouldEmitMemoryUiEvent(verbose, "all"), true);
	});
});

describe("readMemorySyncStamp", () => {
	it("parses JSON ok, JSON error + .sync.err, legacy epoch, and missing files", () => {
		const dir = mkdtempSync(join(tmpdir(), "mem-stamp-"));
		try {
			assert.equal(readMemorySyncStamp(dir), null);

			writeFileSync(join(dir, ".sync.stamp"), JSON.stringify({ ts: 1000, ok: true, mode: "push", committed: 1, pushed: true }) + "\n");
			const ok = readMemorySyncStamp(dir);
			assert.equal(ok?.ok, true);
			assert.equal(ok?.committed, 1);
			assert.equal(ok?.pushed, true);
			assert.equal(ok?.error, null);

			writeFileSync(join(dir, ".sync.stamp"), JSON.stringify({ ts: 2000, ok: false, mode: "push" }) + "\n");
			writeFileSync(join(dir, ".sync.err"), "fatal: Could not read from remote\n");
			const err = readMemorySyncStamp(dir);
			assert.equal(err?.ok, false);
			assert.equal(err?.error, "fatal: Could not read from remote");

			writeFileSync(join(dir, ".sync.stamp"), "1700000000\n");
			const legacy = readMemorySyncStamp(dir);
			assert.equal(legacy?.ts, 1700000000 * 1000);
			assert.equal(legacy?.ok, false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

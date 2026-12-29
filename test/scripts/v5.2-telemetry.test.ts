import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { aggregateEvents, PRICE_TABLE_VERSION, type AggregateMeta } from "../../scripts/ab/protocol.ts";
import { computeTaskHash, gradeProbes, type ProbeDef, type TaskDef } from "../../scripts/ab/tasks.ts";

const baseMeta: AggregateMeta = {
	taskId: "t", seed: 1, arm: "sawtooth", blockId: "b", orderIdx: 0,
	model: "m", thinking: "off", startedAt: 0, rawEventsFile: null,
	success: true, successDetail: "ok",
};

describe("v5.2 telemetry subset", () => {
	it("computes thinkingTokens, aux metrics, failedReason and priceTableVersion from events", () => {
		const events = [
			{ type: "message_end", timestamp: 10, message: { role: "assistant", usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } }, content: [{ type: "thinking", thinking: "x".repeat(38) }, { type: "text", text: "hi" }] } },
			{ type: "compaction_end", reason: "threshold", result: { tokensBefore: 1000, estimatedTokensAfter: 200, usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.005 } } }, aborted: false },
			{ type: "agent_settled", aborted: false },
		];
		const r = aggregateEvents(events, { ...baseMeta, taskHash: "abc123" });
		assert.equal(r.thinkingTokens, 10); // ceil(38/3.8)
		assert.equal(r.auxCallCount, 1);
		assert.equal(r.auxCostUsd, 0.005);
		assert.equal(r.failedReason, null);
		assert.equal(r.priceTableVersion, PRICE_TABLE_VERSION);
		assert.equal(r.taskHash, "abc123");
	});

	it("derives failedReason for timeout / aborted / check_failed", () => {
		assert.equal(aggregateEvents([], { ...baseMeta, timedOut: true, success: false }).failedReason, "timeout");
		assert.equal(aggregateEvents([{ type: "agent_settled", aborted: true }], { ...baseMeta, success: false }).failedReason, "aborted");
		assert.equal(aggregateEvents([], { ...baseMeta, success: false }).failedReason, "check_failed");
	});

	it("computeTaskHash is stable and content-sensitive", () => {
		const mk = (prompt: string): TaskDef => ({
			id: "x", scenario: "s", long: false, prompt,
			setup() {}, check() { return { success: true, detail: "ok" }; },
		});
		const a = computeTaskHash(mk("p1"));
		assert.equal(a, computeTaskHash(mk("p1")));
		assert.notEqual(a, computeTaskHash(mk("p2")));
		assert.match(a, /^[0-9a-f]{16}$/);
	});

	it("gradeProbes counts passes and collects failures (incl. crashes)", () => {
		const dir = mkdtempSync(join(tmpdir(), "v52-probes-"));
		try {
			const probes: ProbeDef[] = [
				{ id: "ok", check: () => ({ success: true, detail: "ok" }) },
				{ id: "bad", check: () => ({ success: false, detail: "nope" }) },
				{ id: "crash", check: () => { throw new Error("boom"); } },
			];
			const g = gradeProbes(dir, probes);
			assert.equal(g.passed, 1);
			assert.equal(g.total, 3);
			assert.equal(g.failures.length, 2);
			assert.ok(g.failures[0]!.startsWith("bad:"));
			assert.ok(g.failures[1]!.includes("boom"));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

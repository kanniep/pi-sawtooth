import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decideFrameFold, evaluateLazySweepGate, planAutoFrameFold } from "../../extensions/index.ts";
import type { ActiveEntry } from "../../extensions/transcript.ts";

function makeEntry(
	id: number,
	role: "user" | "assistant" | "toolResult",
	content: unknown,
	extra: Record<string, unknown> = {},
): ActiveEntry {
	const msg = { role, content, ...extra } as ActiveEntry["message"];
	return { id, record: { id, kind: "message", role, content }, message: msg };
}

/** A cold exploration span (id1..) behind a condensed summary (id0), with a hot tail. */
function coldSpanEntries(): ActiveEntry[] {
	const entries: ActiveEntry[] = [
		makeEntry(0, "user", "[Condensed summary] prior exploration; recall via compact_context"),
	];
	for (let i = 1; i <= 13; i++) {
		entries.push(makeEntry(i, "assistant", [{ type: "text", text: "exploration step " + i + " padding text reading files and reasoning" }]));
	}
	return entries;
}

const fresh = { resetAdvised: true, stagedThisTurn: false, turn: 20, lastAutoFrameTurn: undefined as number | undefined };

describe("v5.3 headless automation: conservative auto-frame planner", () => {
	it("folds a cold exploration span from the summary boundary, cutoff-safe", () => {
		const entries = coldSpanEntries();
		const plan = planAutoFrameFold(entries, 1, fresh);
		assert.ok(plan, "expected a fold plan for a cold span on topic shift");
		assert.equal(plan!.start, 1, "span starts after the condensed summary");
		assert.ok(plan!.end >= plan!.start);
		assert.equal(decideFrameFold(entries, plan!.start, plan!.end), true, "auto-fold must stay at/before the safe hot-tail cutoff");
	});

	it("starts at 0 when no condensed summary exists", () => {
		const entries = coldSpanEntries().slice(1);
		const plan = planAutoFrameFold(entries, 1, fresh);
		assert.ok(plan);
		assert.equal(plan!.start, 0);
	});

	it("does nothing without a topic-shift signal (resetAdvised=false)", () => {
		assert.equal(planAutoFrameFold(coldSpanEntries(), 1, { ...fresh, resetAdvised: false }), null);
	});

	it("does nothing when a curation is already staged this turn", () => {
		assert.equal(planAutoFrameFold(coldSpanEntries(), 1, { ...fresh, stagedThisTurn: true }), null);
	});

	it("respects the cooldown (no repeat auto-fold within 8 turns)", () => {
		assert.equal(planAutoFrameFold(coldSpanEntries(), 1, { ...fresh, lastAutoFrameTurn: 18 }), null);
		assert.ok(planAutoFrameFold(coldSpanEntries(), 1, { ...fresh, lastAutoFrameTurn: 10 }), "folds once cooldown elapsed");
	});

	it("never micro-folds: span below 2x min-batch floor is skipped", () => {
		assert.equal(planAutoFrameFold(coldSpanEntries(), 1_000_000, fresh), null);
	});

	it("never folds a tiny transcript (<=3 entries)", () => {
		const tiny = [makeEntry(0, "user", [{ type: "text", text: "hi" }]), makeEntry(1, "assistant", [{ type: "text", text: "hello" }]), makeEntry(2, "assistant", [{ type: "text", text: "ok" }])];
		assert.equal(planAutoFrameFold(tiny, 1, fresh), null);
	});

	it("returned plan is always prefix-cache-safe (end <= cutoff) across span sizes", () => {
		for (const n of [6, 10, 14, 20, 30]) {
			const entries: ActiveEntry[] = [makeEntry(0, "user", "[Condensed] recall via compact_context")];
			for (let i = 1; i <= n; i++) entries.push(makeEntry(i, "assistant", [{ type: "text", text: "cold exploration padding " + i }]));
			const plan = planAutoFrameFold(entries, 1, fresh);
			if (plan) {
				assert.equal(decideFrameFold(entries, plan.start, plan.end), true, "n=" + n + " must be cutoff-safe");
				assert.ok(plan.end < entries[entries.length - 1]!.id, "n=" + n + " must leave a hot tail");
			}
		}
	});

	it("blocks premature auto-frame cache busts via break-even & low-fill gates on head-snapshot models", () => {
		// Reproduces turn-1309 bug: 29.8k ctx on Gemini (19x penalty, headSnapshotCache=true, 90k softBudget)
		const entries: ActiveEntry[] = [makeEntry(0, "user", "[Condensed] prior")];
		for (let i = 1; i <= 12; i++) {
			entries.push(makeEntry(i, "assistant", [{ type: "text", text: "x".repeat(8_000) }])); // ~2k tok each -> ~24k total
		}
		// Low fill (<55% of 90k softBudget) -> must NOT bust cache
		assert.equal(
			planAutoFrameFold(entries, 1_000, {
				...fresh,
				penaltyFactor: 19,
				headSnapshotCache: true,
				softBudgetTokens: 90_000,
			}),
			null,
			"must not auto-frame below 55% of soft budget",
		);

		// High fill but terrible break-even (retained 40k, folding 10k at 19x -> break-even 76 turns > 15)
		const heavyTail: ActiveEntry[] = [makeEntry(0, "user", "[Condensed] prior")];
		for (let i = 1; i <= 5; i++) heavyTail.push(makeEntry(i, "assistant", [{ type: "text", text: "a".repeat(8_000) }])); // 10k cold
		for (let i = 6; i <= 12; i++) heavyTail.push(makeEntry(i, "assistant", [{ type: "text", text: "b".repeat(24_000) }])); // 42k hot tail
		assert.equal(
			planAutoFrameFold(heavyTail, 1_000, {
				...fresh,
				penaltyFactor: 19,
				headSnapshotCache: true,
				softBudgetTokens: 80_000,
			}),
			null,
			"must block auto-frame when head-snapshot break-even exceeds 15 turns",
		);
	});

	it("coordinates LazySweep with upcoming Sawtooth fold to prevent double cache-busts", () => {
		const cands = [
			{ toolCallId: "tc1", savingsTokens: 15_000, paidRentTokens: 80_000, retainedAfterTokens: 60_000 },
		];
		// Head-snapshot cache at 75% of 90k soft budget (68k) -> defer standalone sweep to the upcoming fold!
		const deferred = evaluateLazySweepGate({
			candidates: cands,
			totalTokens: 68_000,
			contextWindow: 1_048_576,
			cachePriceRatio: 0.05,
			cacheWriteMultiplier: 1.0,
			hardCeilingRatio: 0.85,
			softBudgetTokens: 90_000,
			growthPerTurn: 3_000,
			headSnapshotCache: true,
		});
		assert.equal(deferred.shouldFlush, false);
		assert.equal(deferred.reason, "deferred_near_fold");

		// Hard ceiling always bypasses fold deferral for safety
		const emergency = evaluateLazySweepGate({
			candidates: cands,
			totalTokens: 920_000,
			contextWindow: 1_048_576,
			cachePriceRatio: 0.05,
			cacheWriteMultiplier: 1.0,
			hardCeilingRatio: 0.85,
			softBudgetTokens: 90_000,
			growthPerTurn: 3_000,
			headSnapshotCache: true,
		});
		assert.equal(emergency.shouldFlush, true);
		assert.equal(emergency.reason, "hard_ceiling");
	});
});

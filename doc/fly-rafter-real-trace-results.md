# Fly-rafter composite winner — REAL-TRACE validation (iter 4)

**Date:** 2026-12-31 · **Prereg:** scripts/ab/prereg/2026-12-31-fly-rafter-real-trace.md · **Cost:** $0 offline
**Artifact:** doc/fly-rafter-real-trace-results.json · **Harness:** scripts/replay-fly-rafter.ts (`npm run measure:fly-rafter-real`)

## Question
Does the synthetic-sweep composite winner `{mask:none, trigger:opportunistic, checkpoint:true}`
(grounded prose fold + serveFrac=0.5) transfer its cost win to a **real recorded workload**, with wire==0?

## Workload
One real 94-turn session (`test/fixtures/hindcast-real-v3.jsonl`), adapted to WorkloadStep[] (one step per
toolResult, toolOutput verbatim, artifact locality from tool-arg recurrence >10-step lag). 5 archetypes + winner
× 3 models (qwen4-max, gemini-3.1-pro-preview, gemini-4-carbon) × 5 seeds = 15 paired runs/policy.

## Result — winner is Pareto-dominant

| policy | $/step | halluc% | cacheHit% | peakK | folds | wire |
|---|---|---|---|---|---|---|
| baseline-none (raw) | 0.02048 | 0.0 | 97.3 | 126.6 | 0.0 | 0 |
| masking-only | 0.03195 | 0.0 | 92.4 | 154.7 | 0.0 | 0 |
| reactive-15pct | 0.01709 | **90.5** | 90.6 | 70.7 | 3.0 | 0 |
| opportunistic-v2 | 0.01697 | **92.2** | 89.5 | 66.5 | 4.1 | 0 |
| lazy-gate-hugger | 0.01826 | **88.9** | 91.9 | 85.0 | 2.7 | 0 |
| **winner** | **0.01692** | **0.0** | 88.7 | **62.2** | 4.4 | 0 |

**Key finding:** every *ungrounded* fold archetype hallucinates ~89–92% on the real trace. The winner's
**grounded checkpoint fold** reaches the same (lowest) cost at **0% hallucination** and the **lowest peak
context** (62.2K vs 126.6K raw). It is the only policy that is simultaneously cheapest, hallucination-free,
and lowest-peak. baseline-none/masking-only are hallucination-free but cost 21–89% more and peak 2–2.5× higher.

## Paired statistics (winner vs, by model|seed, n=15)
- **vs baseline-none:** mean **−16.7%**, median **−12.2%**, CI95 ±4.0% → cost win transfers (CI excludes 0).
- **vs best archetype (opportunistic-v2):** mean −0.49%, median **−0.17%**, CI95 ±0.24% → beats best (CI excludes 0),
  but the *cost* edge over the best ungrounded archetype is marginal; the decisive advantage is **0% vs 92.2% hallucination**.
- **winner wire issues: 0** across all 15 runs.

## Verdict
`costWinTransfers=true · beatsBestArchetype=true · winnerWire=0 → recommendPort=true`.

## Pre-registered limitations (honest scope)
1. **N=1 real session** (94 turns): paired seeds give a CI on this workload, not a multi-session population.
2. **Post-paging stream**: captured under a curation policy → counterfactual re-curation of the recorded
   tool-output stream (Tier-1 replay methodology), not the original unpaged cost.
3. **Indicative correctness telemetry**: artifact locality from arg recurrence; no ground-truth summary
   annotations → hallucination/re-read rates indicative. **Cost is primary.** The 0%-vs-92% hallucination
   gap is large and structural (grounded vs ungrounded fold), but confirm on a second session before porting.

## Port design proposal (NOT implemented — gated on user go/no-go)
The shipping extension is paging-based, but **already folds**: `st.foldedMap` / `foldedCallArgsMap` /
`foldedThinkingKeys` + `paging-checkpoint.ts` (load/saveCheckpoint, flushCheckpointIfDirty). So the port is a
**bounded new scheduling policy**, not a rewrite:

1. **paging-contracts.ts:60** — extend `PagingSchedulingPolicy = "lazysweep" | "fixed_horizon" | "opportunistic_grounded"`
   (default stays "lazysweep"; opt-in, 0 startup bloat, 0 new tool schemas).
2. **paging-gate.ts** — add an opportunistic fold gate (trigger on milestone/idle rather than lazysweep rent-accrual),
   reusing existing gate reasons (`deferred_near_fold`, `post_compact_piggyback`).
3. **paging-flows.ts / paging-checkpoint.ts** — ground the fold prose in the actual folded tool outputs before
   writing `foldedMap` (the checkpoint:true behavior that drove hallucination to 0); apply serveFrac=0.5 on page-in.
4. Reuse `paging-refstore.ts` / `paging-provenance.ts` for recall + prefix-cache monotonicity (wire==0 invariant).

**Risk:** major behavior change to the shipping curation path; must keep wire==0 / 100% prefix-cache monotonicity
and pass the ratchet. **Recommendation:** implement as a separate gated iteration behind the opt-in policy flag,
with a second real session added to the fixture first to de-risk the N=1 limitation. Do NOT blind-flip the default.

## Verification (all green)
tsc --noEmit=0 · npm test **404 pass / 0 fail** · measure:ratchet **PASS** (best=winner, wire 0) ·
measure:offline real-trace **unchanged** (Qwen4-Max None $1.578 / v4.2 $0.934 / v4.3 $0.959 / −39.22%).
Bundle C: `measure:ratchet` wired into `npm run check`. Shared loader extracted to scripts/replay-traces.ts
(behavior-preserving; replay-lazysweep.ts spliced, real-trace rows identical).

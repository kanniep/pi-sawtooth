# Fly-Rafter Combination Experiment — Postmortem

**Date:** 2026-12-31 · **Base:** v6.30 (739ebac) + 3a9a84a · **Cost:** $0 (offline simulator only)
**Artifact:** `doc/fly-rafter-combination-results.json` (9 seeds) · **Repro:** `npm run measure:fly-rafter -- --seeds 9`

## 1. Question

Which combination of fly-rafter-inspired context-policy mechanisms minimizes
$/task-step across heterogeneous long-horizon workloads, without breaking the
prefix-cache monotonicity invariant or inflating summary hallucination?

## 2. Transferable ideas swept (and skipped)

| # | fly-rafter mechanism | pi-sawtooth knob | disposition |
|---|----------------------|------------------|-------------|
| 1 | structural observation masking / session-projection | `mask = none \| outlier \| pure-stub` | swept |
| 2 | projection-cache checkpoint serves reReads (no full-log re-read) | `checkpoint = bool` | swept |
| — | fold-trigger regime | `trigger = reactive \| opportunistic \| lazy-gate` | swept |
| 3 | byte-reproducible request derivation | `wireIssues === 0` | **invariant, not a toggle** |
| 4 | structural only-down ratchets + baseline JSON | `scripts/ratchet.ts` + `doc/measurement-baseline.json` | built (system improvement) |
| 5 | fail-closed defaults | ratchet exits 1 on regression; wire!=0 refuses --update | built |
| 7 | contract exceptions-first / pre-registration | `scripts/ab/prereg/2026-12-31-fly-rafter-combination.md` | built |
| 8 | committed postmortem | this file | built |

Skipped (non-transferable): Rust/plugin rewrite, agent-spec, musl static build, 5-entry layout.

## 3. Design

Full factorial **3 masks x 3 triggers x 2 checkpoint = 18 combos**, plus 5 named
archetypes as reference, each run on 3 scenarios x **9 seeds** = **621 runs** via the
real harness (`runSimulation`, real `extensions/index.ts` vs `KvPrefixCacheSimulator`).

- Scenarios: long-horizon-coding (240 steps, qwen4-max), tier-cliff (170, gemini-3.1-pro-preview), multi-model-chaos (130, gemini-4-carbon).
- Seeds: 1337 + i*7919, i in [0,9).
- **Primary rank key:** `crossScenarioCostPerStep` = equal-weight mean of per-scenario $/task-step.
- Disqualification: any `wireIssues > 0` sinks to the bottom (hard invariant).
- Significance: paired per-(scenario,seed) cost delta, 95% CI = 1.96*SE (n=27).

## 4. Result — BEST COMBO (iteration 2, 9 seeds)

```
mask=none | trigger=opportunistic | checkpoint=true
cross-scenario $/step = 0.0150  [LH 0.0075 / TC 0.0142 / MC 0.0231]
wire=0  halluc=0.0%  elong=1.7%  hit=89.7%  peak=64k
vs baseline-none:                 -50.6%  (CI95 ±1.1, n=27, significant)
vs best archetype (reactive-15pct): -7.3%  (CI95 ±2.1, n=27, significant)
```

Ranked grid (9 seeds; all 18 combos wire=0, halluc=0.0%):

| combo | $/step | elong% | hit% | peakK |
|-------|--------|--------|------|-------|
| **none / opportunistic / ckpt=1** | **0.0150** | **1.7** | **89.7** | **64** |
| none / opportunistic / ckpt=0 | 0.0151 | 3.4 | 89.8 | 64 |
| none / reactive / ckpt=1 | 0.0159 | 1.3 | 91.9 | 77 |
| none / reactive / ckpt=0 | 0.0161 | 2.9 | 91.9 | 77 |
| any / lazy-gate / ckpt=1 | 0.0174 | 1.2 | 91.7 | 81 |
| any / lazy-gate / ckpt=0 | 0.0175 | 2.1 | 91.6 | 81 |
| outlier\|pure-stub / opportunistic | 0.0277–0.0286 | 0.6–1.3 | ~91 | 132–141 |
| outlier\|pure-stub / reactive | 0.0283 | 0.5–1.3 | ~92 | 151–152 |

Named archetypes (reference; placeholder summaries): reactive-15pct 0.0161 (halluc **45.2%**),
opportunistic-v2 0.0174 (**42.8%**), lazy-gate-hugger 0.0176 (**54.4%**), baseline-none 0.0303
(no folds, audit vacuous 0%), masking-only 0.0310 (**23.8%**).

## 5. Findings

1. **Whole-prefix prose folding (mask=none) dominates observation masking.** Stubbing
   individual bulky observations leaves the cold prefix uncompressed -> ~1.9x worse $/step
   (0.0277–0.0286 vs 0.0150) and >2x peak context. Consolidating the entire cold prefix into
   one grounded prose summary is the decisive lever.
2. **opportunistic > reactive > lazy-gate.** Folding on soft-warnings + opportunistic/cold-cache
   signals beats waiting for the 20% hard gate; lazy-gate lets context balloon (peak 81k vs 64k).
3. **checkpoint=true halves elongation** (1.7% vs 3.4% opportunistic; 1.3% vs 2.9% reactive;
   1.2% vs 2.1% lazy) by serving working-set reReads from a warm projection instead of spawning
   full-log recovery turns; small cost win at every trigger.
4. **Grounded prose summaries eliminate cited-identifier hallucination: 0.0%** across all 621
   runs vs **42–54%** for the archetypes' placeholder summaries. Iteration 2 removed the last
   phantom (scaffolding token `read_ref`) by making the scaffolding prose-only.
5. **mask is irrelevant under lazy-gate** (all three masks tie at 0.0174/0.0175): the hard gate
   uses `suggestedArgs` prose regardless of mask. Mask only differentiates soft folds.
6. **Ranking is seed-stable:** iteration 1 (5 seeds) and iteration 2 (9 seeds) give the same
   winner and the same ordering of the top 4; CIs tightened (±1.4->±1.1, ±3.1->±2.1).

## 6. Measurement-system improvements shipped

- `scripts/fly-rafter-knobs.ts`: pure knob grid + grounded-summary builder (prose-only
  scaffolding) + equal-weight cross-scenario aggregation + paired-delta significance +
  wire-disqualifying rank.
- `scripts/fly-rafter-experiment.ts`: reproducible offline factorial sweep (`npm run measure:fly-rafter`).
- `scripts/ratchet.ts` + `doc/measurement-baseline.json`: structural **only-down** ratchet over
  {cost/step, hallucination%, elongation%, peakK} with wire==0 hard invariant; `--update`
  ratchets ceilings down, refuses on wire!=0 (`npm run measure:ratchet`).
  Ceilings after iteration 2: cost 0.014959, halluc **0**, elong 1.685, peakK 63.903.
- `summaryHallucinationRatePct` + `summaryFoldsAudited` in `SimRunTelemetry`; every prose fold
  audited against its archived source span (evidence-retention discipline).
- 12 pure tests in `test/scripts/fly-rafter-knobs.test.ts` (incl. zero-phantom assertions on
  empty/micro spans).

## 7. Iteration log

- **Iter 1 (5 seeds, 345 runs):** winner none/opportunistic/ckpt=1 at 0.0148 $/step; halluc 1.3%
  traced to scaffolding token `read_ref` (phantom identifier on every fold; 25% on a 4-identifier
  micro-span). Baseline ceilings set with headroom.
- **Iter 2 (9 seeds, 621 runs):** scaffolding made prose-only ("recallable on demand"); audit test
  tightened to require totalIdentifiers==groundedCount and 0% on empty/micro spans. Halluc ->
  **0.0%** everywhere; winner unchanged (0.0150 $/step, -50.6% / -7.3%, both significant);
  ratchet ceilings tightened only-down.

## 8. Limitations / future work

- Checkpoint serve fraction fixed at 0.5 (calibrated from the fly-rafter projection-cache
  postmortem); a sensitivity sweep over the fraction is deferred.
- Simulator cost model, not live API; relative ordering is the claim, absolute $ are estimates.
- CI is normal-approx (1.96*SE) at n=27 paired observations; adequate, not exact.
- Archetype hallucination rates are properties of their placeholder summaries, not of the
  triggers themselves; a grounded-summary variant of each archetype would isolate trigger effects.

## 9. Verdict

**ACCEPT** `mask=none | trigger=opportunistic | checkpoint=true`: -50.6% vs no-policy baseline
and -7.3% vs the best existing archetype (both significant, n=27), wire==0 across 621 runs,
**0.0%** summary hallucination. Recommendation: adopt whole-prefix grounded prose folding on
opportunistic triggers with a warm projection checkpoint as the default context policy.

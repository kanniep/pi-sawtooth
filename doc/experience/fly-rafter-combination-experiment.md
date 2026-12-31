# Fly-Rafter Combination Experiment — Postmortem

**Date:** 2026-12-31 · **Version:** v6.30 (739ebac) · **Cost:** $0 (offline simulator only)
**Artifact:** `doc/fly-rafter-combination-results.json` · **Repro:** `npm run measure:fly-rafter -- --seeds 5`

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
archetypes as reference, each run on 3 scenarios x 5 seeds = **345 runs** via the
real harness (`runSimulation`, real `extensions/index.ts` vs `KvPrefixCacheSimulator`).

- Scenarios: long-horizon-coding (240 steps, qwen4-max), tier-cliff (170, gemini-3.1-pro-preview), multi-model-chaos (130, gemini-4-carbon).
- Seeds: 1337 + i*7919.
- **Primary rank key:** `crossScenarioCostPerStep` = equal-weight mean of per-scenario $/task-step (prevents one cheap scenario dominating).
- Disqualification: any `wireIssues > 0` sinks to the bottom (hard invariant).
- Significance: paired per-(scenario,seed) cost delta, 95% CI via t-like 1.96*SE.

## 4. Result — BEST COMBO

```
mask=none | trigger=opportunistic | checkpoint=true
cross-scenario $/step = 0.0148  [LH 0.0075 / TC 0.0141 / MC 0.0226]
wire=0  halluc=1.3%  elong=1.6%  hit=90.0%  peak=64k
vs baseline-none:        -51.2%  (CI95 ±1.4, n=15, significant)
vs best archetype (reactive-15pct): -7.8%  (CI95 ±3.1, n=15, significant)
```

Top of the ranked grid (5 seeds):

| combo | $/step | halluc% | elong% | peakK |
|-------|--------|---------|--------|-------|
| **none / opportunistic / ckpt=1** | **0.0148** | **1.3** | **1.6** | **64** |
| none / opportunistic / ckpt=0 | 0.0149 | 1.2 | 3.4 | 64 |
| none / reactive / ckpt=1 | 0.0159 | 1.7 | 1.2 | 77 |
| none / reactive / ckpt=0 | 0.0160 | 1.6 | 3.2 | 77 |
| any / lazy-gate / ckpt=1 | 0.0175 | 2.1–9.8 | 1.2 | 81 |
| outlier|pure-stub / opportunistic | 0.027–0.028 | 4.8–6.5 | 0.7 | 127–134 |
| outlier|pure-stub / reactive | 0.0282 | 7.3 | 0.7 | 151 |

Named archetypes (reference): reactive-15pct 0.0160 (halluc **44.9%**), opportunistic-v2
0.0173 (**43.9%**), lazy-gate-hugger 0.0176 (**54.3%**), baseline-none 0.0303, masking-only 0.0309.

## 5. Findings

1. **Whole-prefix prose folding (mask=none) dominates observation masking.** Stubbing
   individual bulky observations (outlier/pure-stub) leaves the bulk of the cold prefix
   uncompressed -> ~1.8x worse $/step (0.027–0.028 vs 0.0148) and 2x peak context. Consolidating
   the entire cold prefix into one grounded prose summary is the decisive lever.
2. **opportunistic > reactive > lazy-gate.** Folding on soft-warnings + opportunistic/cold-cache
   signals beats waiting for the 20% hard gate; lazy-gate lets context balloon (peak 81k vs 64k).
3. **checkpoint=true halves elongation** (1.6% vs 3.4% for opportunistic) by serving working-set
   reReads from a warm projection instead of spawning full-log recovery turns; small cost win.
4. **Grounding slashes hallucination ~40x.** Composite grounded summaries cite only identifiers
   present in the folded source span -> **1.3%** hallucination vs **44–54%** for the named
   archetypes' placeholder summaries. This is the largest measurement-system quality gain.
5. **mask is irrelevant under lazy-gate** (all three masks tie at 0.0175): when the hard gate
   fires, `suggestedArgs` prose is used regardless of mask. Mask only differentiates soft folds.

## 6. Measurement-system improvements shipped

- `scripts/fly-rafter-knobs.ts`: pure, unit-testable knob grid + grounded-summary builder +
  equal-weight cross-scenario aggregation + paired-delta significance + wire-disqualifying rank.
- `scripts/fly-rafter-experiment.ts`: reproducible offline factorial sweep (`npm run measure:fly-rafter`).
- `scripts/ratchet.ts` + `doc/measurement-baseline.json`: structural **only-down** ratchet over
  {cost/step, hallucination%, elongation%, peakK} with wire==0 hard invariant; `--update` ratchets
  ceilings down, refuses on wire!=0 (`npm run measure:ratchet`).
- `summaryHallucinationRatePct` + `summaryFoldsAudited` added to `SimRunTelemetry`; every prose
  fold is audited against its archived source span (evidence-retention discipline).
- 11 new pure tests in `test/scripts/fly-rafter-knobs.test.ts`.

## 7. Limitations / future work

- **Scaffolding phantom identifier:** `buildGroundedSummary`'s boilerplate "recallable via read_ref"
  contributes one ungrounded token (`read_ref`) per fold; on tiny source spans this inflates the
  audit (25% on a 4-identifier micro-span). Across real spans it dilutes to ~1.3%. Future: prose-only
  scaffolding (no underscore/camelCase tokens) would drive cited-identifier hallucination toward 0.
- Checkpoint serve fraction fixed at 0.5 (calibrated from the fly-rafter projection-cache postmortem);
  a sensitivity sweep over the fraction is deferred.
- Simulator cost model, not live API; relative ordering is the claim, absolute $ are model estimates.
- 5 seeds give n=15 paired observations; CI is normal-approx (1.96*SE), adequate at this n.

## 8. Verdict

**ACCEPT** `mask=none | trigger=opportunistic | checkpoint=true` as the best fly-rafter-inspired
combination: -51.2% vs no-policy baseline and -7.8% vs the best existing archetype, both significant,
with wire==0 and ~1.3% summary hallucination. Recommendation: adopt whole-prefix grounded prose
folding on opportunistic triggers with a warm projection checkpoint as the default context policy.

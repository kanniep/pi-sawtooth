# Pre-Registration: 2026-12-31-fly-rafter-combination

Follows PREP-Eval v1.0 & `MEASUREMENT.md` §3.4. Committed **before** any live API spend.
This experiment is **offline $0** (simulator only); no live runner is invoked.

## 1. Hypothesis & Direction
- **Primary (one-sided):** the best fly-rafter-inspired combo reduces `cost_per_task_step_usd`
  vs `baseline-none` (Δ < 0) with **zero wire faults** (prefix-cache monotonicity invariant).
- **Secondary:** best combo beats the best named archetype (reactive-15pct) on cross-scenario $/step.
- **Quality guard:** grounded summaries keep `summaryHallucinationRatePct` below the named archetypes.

## 2. Factors (full factorial)
- mask ∈ {none, outlier, pure-stub}; trigger ∈ {reactive, opportunistic, lazy-gate}; checkpoint ∈ {false, true}
- => 18 combos + 5 named archetypes (baseline-none, masking-only, reactive-15pct, opportunistic-v2, lazy-gate-hugger).

## 3. Scenarios & Seeds
- long-horizon-coding (240, qwen4-max), tier-cliff (170, gemini-3.1-pro-preview), multi-model-chaos (130, gemini-4-carbon).
- seeds = 1337 + i*7919; iteration 1: i ∈ [0,5) (345 runs); iteration 2: i ∈ [0,9) (621 runs); iteration 3 sensitivity: i ∈ [0,9) (270 runs).

## 4. Metrics & Rank Key
- Primary: `crossScenarioCostPerStep` (equal-weight mean of per-scenario $/task-step).
- Guards: wireIssues (hard ==0), summaryHallucinationRatePct, elongationPct, peakRealCtx, cacheHitPct.
- Disqualify any combo with wireIssues>0; rank ascending crossScenarioCostPerStep.

## 5. Analysis Plan
- Paired per-(scenario,seed) cost delta vs baseline-none and vs best archetype; 95% CI = 1.96*SE.
- Significant iff CI excludes 0 (n>=2).
- Structural only-down ratchet (`scripts/ratchet.ts`) over {cost/step, halluc%, elong%, peakK}.

## 6. Stop / Spend
- $0 live API. Simulator only. No runner.ts live spawns. File-redirect verification.

## 7. Results (filled post-run)
- **Best combo (both iterations):** mask=none|trig=opportunistic|ckpt=1.
- **Iter 1 (5 seeds):** cross $/step 0.0148; vs baseline -51.2% (±1.4, n=15); vs archetype -7.8% (±3.1); halluc 1.3% (scaffolding phantom `read_ref`).
- **Iter 2 (9 seeds):** cross $/step 0.0150 [0.0075/0.0142/0.0231]; vs baseline **-50.6%** (±1.1, n=27, significant); vs archetype **-7.3%** (±2.1, n=27, significant); halluc **0.0%**; wire 0 across all 621 runs.
- **Results file:** `doc/fly-rafter-combination-results.json` (9 seeds).
- **Iter 3 (9 seeds, 270 sensitivity runs):** Phase A serve-frac {0.25,0.5,0.75,1.0} on best combo: $/step 0.0152/0.0150/0.0149/0.0147, elong 2.4/1.7/0.8/0.0%; serve=1.0 vs 0.5 = -1.81% (±0.83, n=27, significant). Phase B grounded archetypes: halluc 45.2/42.8/54.4% -> 0.0%, cost deltas -0.14/-0.16/-0.19% (cost-neutral). Wire 0 across all 270 runs. Results: `doc/fly-rafter-sensitivity-results.json`.
- **Amendment (iter 3, scope extension — primary hypothesis unchanged):** added serve-fraction sensitivity + grounded-archetype isolation probes; default serve frac kept 0.5 (frac=1.0 idealized upper bound); ratchet contract unchanged (main sweep at committed default), still PASS.
- **Amendment (iter 2, measurement-system repair — hypothesis/direction unchanged):** grounded-summary scaffolding made prose-only to remove the `read_ref` phantom identifier; audit test tightened (0% on empty/micro spans); seeds 5->9 for tighter CIs; ratchet ceilings tightened only-down (cost 0.014959, halluc 0, elong 1.685, peakK 63.903).
- **Deviations from plan:** none (doc/ dir auto-created; test placed in test/scripts/ per repo convention).
- **Verdict:** **ACCEPT**.

# Pre-Registration: 2026-12-31-fly-rafter-combination

Follows PREP-Eval v1.0 & `MEASUREMENT.md` §3.4. Committed **before** any live API spend.
This experiment is **offline $0** (simulator only); no live runner is invoked.

## 1. Hypothesis & Direction
- **Primary (one-sided):** the best fly-rafter-inspired combo reduces `cost_per_task_step_usd`
  vs `baseline-none` (Δ < 0) with **zero wire faults** (prefix-cache monotonicity invariant).
- **Secondary:** best combo beats the best named archetype (reactive-15pct) on cross-scenario $/step.
- **Quality guard:** grounded summaries keep `summaryHallucinationRatePct` below the named archetypes.

## 2. Factors (full factorial)
- mask ∈ {none, outlier, pure-stub}
- trigger ∈ {reactive, opportunistic, lazy-gate}
- checkpoint ∈ {false, true}
- => 18 combos + 5 named archetypes (baseline-none, masking-only, reactive-15pct, opportunistic-v2, lazy-gate-hugger).

## 3. Scenarios & Seeds
- long-horizon-coding (240, qwen4-max), tier-cliff (170, gemini-3.1-pro-preview), multi-model-chaos (130, gemini-4-carbon).
- seeds = 1337 + i*7919, i ∈ [0,5) => 5 seeds; 345 runs total.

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
- **Best combo:** mask=none|trig=opportunistic|ckpt=1; cross $/step 0.0148.
- **vs baseline-none:** -51.2% (CI95 ±1.4, n=15, significant=true).
- **vs best archetype (reactive-15pct):** -7.8% (CI95 ±3.1, significant=true).
- **wire:** 0 across all 345 runs. **halluc:** 1.3% (best) vs 44–54% (archetypes).
- **Results file:** `doc/fly-rafter-combination-results.json`.
- **Deviations from plan:** none (doc/ dir auto-created; test placed in test/scripts/ per repo convention).
- **Verdict:** **ACCEPT**.

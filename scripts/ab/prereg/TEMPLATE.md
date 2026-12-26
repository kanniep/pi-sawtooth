# Pre-Registration: <experiment-id>

Follows PREP-Eval v1.0 & `MEASUREMENT.md` §3.4. Committed **before** live API spend.

## 1. Hypothesis & Direction
- **Primary hypothesis (one-sided):** `<candidate>` reduces `cost_per_solved_usd` vs `<baseline>` (`Δ < 0`) with zero solve/charter regression.
- **Secondary contrasts (Holm-corrected):** `<list or none>`.

## 2. Frozen Artifacts & Configuration
- **Candidate git SHA:** `<sha>`
- **Analyzer SHA-256 (`scripts/ab/analyze.ts`):** `<sha256>`
- **Baseline / shipped reference:** `<arm / git sha>`
- **Model & thinking snapshot:** `<model>` (`--thinking <level>`)
- **Tasks:** `<task-id(s)>`
- **Arms:** `<arm1,arm2,...>` (randomized within each block via `--shuffle-seed <seed>`)
- **Blocks / seeds:** `N = <N>` (`--seeds <N> --seed-offset <offset>`)
- **Estimated API spend:** `~$<usd>`

## 3. Power, MDE & Stopping Rule
- **Pilot variance calibration:** `σ_d = $<sd>` (`<cv>%` of baseline mean)
- **Achievable 80%-power one-sided MDE at N:** `<mde>%` (exact sign-flip floor `p_min = 1/2^N`)
- **Stopping rule:** Fixed `N` (no peeking / early stopping).

## 4. Analysis & Decision Rule
- **Primary metric:** paired `cost_per_solved_usd` / paired block delta `d_b` via `scripts/ab/analyze.ts` (exact sign-flip one-sided `p`, paired Student-*t* 95% CI for `N < 15`, Holm-adjusted if >1 contrast).
- **Guardrail:** `zeroRegression = true` (at small `N`, solve + standing-rule charters `candidate >= baseline`; report Newcombe paired score 95% CI honestly).
- **Attrition policy:** Intention-to-treat (ITT) primary; all billed runs kept in `results-*.jsonl`.
- **Acceptance criteria:** `MEASUREMENT.md` §7 Decision Rule (a)-(e).

## 5. Post-Run Outcomes & Deviations (filled after run)
- **Results file:** `<scripts/ab/results-*.jsonl>`
- **Deviations from plan:** `<none or list>`
- **Verdict:** `<ACCEPT / REJECT / INCONCLUSIVE>`

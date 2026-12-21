# Measuring pi-sawtooth performance — evaluation research & protocol

Companion to `RESEARCH.md` (technique map), `TECHNICAL.md` (architecture/proofs), and `scripts/ab/README.md` (live A/B harness). This file answers one question: **how do we know a change is a real improvement and not noise, luck, or overfitting?**

---

## 1. Why agent-harness evaluation is hard (and what the literature says)

| Finding | Source | Implication for pi-sawtooth |
|---|---|---|
| **Accuracy-only benchmarks mislead; evaluate cost jointly with accuracy.** Cost-controlled evaluation, holdout sets to prevent shortcuts, standardized reporting; report **token counts alongside dollars** so future readers can recompute cost at new prices. Agent evals also suffer implementation bugs and lack standards (WebArena/HumanEval reproduction audit). | *AI Agents That Matter*, Kapoor et al., [arXiv:2407.01502](https://arxiv.org/abs/2407.01502), [agents.cs.princeton.edu](https://agents.cs.princeton.edu/) | Primary metric must be **cost per solved task** (or `$/score`), never raw cost. Always store token counts + price table version; never let a policy "save money" by failing. |
| **Single-run pass@1 is noisy even at temperature 0.** 60,000 trajectories on SWE-Bench-Verified (3 models × 2 scaffolds): single-run pass@1 varies **2.2–6.0 pp** depending on the run, std dev >1.5 pp at temp 0; trajectories diverge within first few % of tokens. Recommendations: multiple independent runs per task, **statistical power analysis**, report **pass@k** (optimistic) and **pass^k** (pessimistic) for k>1. | *On Randomness in Agentic Evals*, Bjarnason, Silva, Monperrus, [arXiv:2602.07150](https://arxiv.org/abs/2602.07150) | A 2–3 pp solve/charter difference from one run is not evidence. Pre-compute blocks needed for the expected effect size; report reliability over seeds. |
| **Separate execution noise from task heterogeneity.** Hierarchy: scenarios → instances → samples; exact finite-sample variances for pass@k / pass^k; hierarchical uncertainty propagation (coarse-graining). | *A Hierarchical Statistical Framework for Evaluating Agent Reliability*, Milletarì & Kundu, [arXiv:2611.19614](https://arxiv.org/abs/2611.19614) | Do **not** treat 22 milestones × 5 blocks = 110 as independent N. Cluster at session/block level; report milestone/charter rates with hierarchical/cluster uncertainty. |
| **pass^k measures reliability, not peak capability.** τ-bench introduced pass^k; state-of-art function-calling agents succeed <50% and are inconsistent (`pass^8 < 25%` retail). | τ-bench, Yao et al., [arXiv:2406.12045](https://arxiv.org/abs/2406.12045) | Report `pass^k` (all k seeds solve + pass charters) next to mean cost. A cheaper policy that adds occasional failures must lose. |
| **Outcome-only grading hides "Lucky Passes".** 2,614 OpenHands trajectories on 60 SWE-bench Verified tasks: **10.7%** of passing trajectories are lucky (regression cycles, blind retries, missing verification, disordered exploration); lucky rate **0.5–23.2%** across 8 backends; model rank can move up to 5 positions when scored by process quality. | AgentLens, Sahoo et al., [arXiv:2605.12925](https://arxiv.org/abs/2605.12925) | Add deterministic process checks (final tests actually verified, no repeated failed edits, re-read churn) and rerun stability; don't reward one lucky pass. |
| **Compaction damage is real and recurring-detail loss is measurable.** Paired full-history vs summary-only continuations from shared repo state: 5–64% task-preservation damage across 14 summarizers; LLM summaries retain **≤16.0%** of recurring details vs **79.1%** for mechanical extraction; production summaries 15.7% at first boundary. | Compact-Bench, Sun et al., [arXiv:2610.31710](https://arxiv.org/abs/2610.31710) | Measure **task continuation** and **recurring-detail retention** separately. Use paired forks from identical state before/after fold; plant exact facts in early milestones and probe them late. |
| **Production compaction & cache-boundary telemetry defines concrete observables.** CompactionBench (13.5M sessions / 760M calls): 7.8% compact yet consume 44.2% of tokens; median sync compaction takes **22% of turn time** (P90 34%), drops cache hit **99% → 27%**, median prompt drop 72.9%. Companion production trace study (819M conversations / 5.7B calls): KV hit averages **90% within-turn → 52% across turn boundaries → 6% after model switch**. | CompactionBench (APEC), Choukse et al., [DOI:10.20944/preprints202611.0780.v1](https://dx.doi.org/10.20944/preprints202611.0780.v1); *Agentic Coding in the Wild*, Liu et al., [arXiv:2608.00101](https://arxiv.org/abs/2608.00101) | Log fold latency/turn-time share, within-turn vs turn-boundary vs post-fold cache hit, and prompt reduction; ensure benchmark actually crosses compaction threshold. |
| **Measure every cost-model term from real usage counters.** ContextPilot reproduces real Claude Code bills within **0.8%** on 18 pilot + 12 held-out runs; steady-state savings are a ceiling, not an expectation (back-loaded growth); pre-registered 30-session dose-response with 95% CI; negative result on horizon predictors (≤2 pts even with oracle); flatness makes small trigger differences hard to detect. | ContextPilot, Seychal, [paper](https://anuhtole.github.io/contextpilot-paper.pdf) | Validate simulator/hindcast against real invoices; report **realized** (session-level) results, not steady-state extrapolation; pre-register dose/trigger experiments; don't chase sub-noise timing gains. |
| **Pre-registration and reporting protocol.** Phase 1 goals/objectives + success criteria and estimator uncertainty; Phase 2 methods + analysis specification; Phase 3 project plan + pre-register; Phase 4 pilots/data collection; Phase 5 planned analysis + uncertainty; Phase 6 conclusions + document deviations. | PREP-Eval v1.0, Carro et al., [prep-eval.github.io](https://prep-eval.github.io/prep-eval) | Store a time-stamped pre-registration per experiment (hypothesis, primary metric, arms, N, analysis, stopping rule, non-inferiority margin) and report deviations. |
| **Researcher degrees of freedom in AI-agent experiments**: model selection, prompt wording, settings, outcome-contingent redesign are easy to exploit and hard to detect when iteration is cheap. | *Preregistration for Experiments with AI Agents*, [arXiv:2606.11217](https://arxiv.org/abs/2606.11217) | Freeze candidate + config before final eval; no post-hoc prompt/task tweaks after seeing holdout results. |
| **Capability-constrained selection works.** 152 proposed directions → 4 surviving mechanisms; 51-task EdgeBench split into 11 acceptance / 40 final held-out tasks; 535 search environments; frozen candidate evaluated without feedback; report score + token traffic + `$/score`; add-one ablation + cross-backend transfer; activation telemetry (trigger rate/intensity). | SoL-Pi, NVlabs, [arXiv:2609.20519](https://arxiv.org/abs/2609.20519) | Predeclare capability-preservation criterion; evaluate frozen candidate on **held-out** task/provider/window; report add-one ablations and mechanism activation. |
| **Practical statistics layer**: paired design typically **3–10× cheaper** than unpaired; power planning (`plan`), variance-source audit (`check`), paired compare (`compare`), Holm-corrected candidate elimination (`decide`), sequential stopping (`seq`). Example: detecting a 5 pp delta at 55% baseline needs ~942 paired tasks / 1,534 unpaired runs per version. | evalsig, [github.com/HZDF-2026/evalsig](https://github.com/HZDF-2026/evalsig) | Keep paired blocks; add power/MDE calculation; use Holm for multi-arm; only stop early with a pre-registered sequential procedure. |
| **Black-box contract grading** avoids implementation-drift false failures; **standing-rule retention** must be audited behaviorally. | StaminaBench [arXiv:2606.19613](https://arxiv.org/abs/2606.19613); ConPACT [arXiv:2608.11242](https://arxiv.org/abs/2608.11242); [arXiv:2610.31778](https://arxiv.org/abs/2610.31778) | Already used by `platform-evolution` (black-box `createGateway()` tests + 3 charters). Extend with recurring-detail probes. |
| **Broad survey frame**: evaluation objectives (behavior, capabilities, reliability, safety) × process (interaction modes, benchmarks, metric computation, tooling); long-horizon reliability and realistic interactions often overlooked. | *Evaluation and Benchmarking of LLM Agents: A Survey*, [arXiv:2507.21504](https://arxiv.org/abs/2507.21504) | Keep separate axes for cost, capability, reliability, and retention; don't collapse them into one score. |

---

## 2. Metric taxonomy for pi-sawtooth

### 2.1 Primary decision metrics (must be pre-registered)
- **`cost_per_solved_usd`** = `Σ cost_i / #solved` across all runs (undefined / `∞` when `#solved = 0`). Primary metric; also report **`cost_per_score`** = `Σ cost_i / Σ score_i` (`= mean cost / mean normalized score`, reducing identically to `$/solved` when `score_i ∈ {0, 1}`) when partial credit matters.
- **Solve rate / pass@1 / pass^k** (reliability across `n ≥ k` independent seeds/blocks, estimated via unbiased finite-sample `pass@k = 1 − C(n−c, k)/C(n, k)` and `pass^k = C(c, k)/C(n, k)`, never biased plug-in `(c/n)^k`). Guardrail: **zero regression at small N** (`c_candidate ≥ c_baseline`, 0 charter/probe loss) or formal **paired score non-inferiority** when `N` is powered for the margin (see §4.1).
- **Standing-rule + recurring-detail retention** (`standingRulesPassed/Total`, exact-fact probes). Any drop is a capability regression even if cost falls.

### 2.2 Cost & usage metrics (report tokens *and* dollars)
- **Billed USD split**: input, cacheRead, cacheWrite, output, summarizer/auxiliary calls, total; **price table version** pinned.
- **Token split**: input / cacheRead / cacheWrite / output / total; **`tokens_per_solved`** (AI Agents That Matter: store token counts so costs can be recomputed later).
- **Context rent proxy**: **token-turn area** = `Σ prompt_tokens` over all calls (directly proportional to cache-read holding cost; more informative than peak context alone). Report peak, mean, and area.
- **Cache metrics**: aggregate hit% = cacheRead / prompt tokens; **within-turn vs across-turn-boundary vs post-fold** hit%; cold-miss events; model-switch events; fold wipe cost.
- **Fold/curation metrics**: folds per session, folds per 100 turns, fold landing context size, realized break-even turns, net tokens saved per fold, fold latency and % of turn time, `compactCalls`, `recallCalls`, `reReadCalls`, re-fetch tokens.
- **Process metrics**: turns, tool calls, tool errors, retries, wall time per session/milestone, first-failure milestone, failed-run/abort counts.

### 2.3 Quality / retention probes
- Milestone contract pass rate (black-box public facade; StaminaBench discipline).
- Standing charters injected chat-only early and audited behaviorally late (ConPACT).
- **Recurring-detail probes** (Compact-Bench): exact constants/IDs/endpoints/facts introduced in early milestones, checked on late endpoints or via deterministic assertions; report per-probe retention rate.
- **Process/lucky-pass checks**: final verification test actually executed and passed, no repeated failed edits/regression cycles, no blind retries; optionally Lucky/Solid/Ideal tiers.
- **Silent fact-loss audit**: probe facts whose loss would not fail a milestone contract (catches ContextPilot's 2/24 silent-loss failure mode).

### 2.4 Diagnostics (not decision metrics)
- Per-milestone pass curve, token attribution by prompt segment (static/tools/transcript/summary/meter), per-call usage time series, cache-miss timeline, arm-order effect, seed variance vs provider/time variance.

---

## 3. Experimental designs that produce defensible claims

### 3.1 Paired randomized complete blocks (current core design — keep)
- **Block = task × seed** (optionally × model/provider). Every arm runs on the same task, repo snapshot, prompt, and seed.
- **Randomize arm order within each block** with a recorded seed (controls provider load / wall-clock cache warmth).
- **Unit of randomization and analysis = block.** Never treat milestones or calls within a session as independent samples (pseudoreplication).
- Paired/common-random-numbers design reduces variance substantially; evalsig reports 3–10× sample-efficiency gain over unpaired.

### 3.2 Replication and reliability
- Use **n ≥ 5 independent seeds/blocks** per task for reliability; report unbiased **pass@k** and **pass^k**.
- For cost effects, estimate paired block-delta SD `σ_d` from a pilot, then compute **power / MDE** using the non-central paired-*t* formula (matching pre-registered test sidedness) plus the discrete permutation floor:
  - One-sided `α`: `MDE(N) ≈ (t_{N−1, 1−α} + t_{N−1, 1−β}) · σ_d / √N` (use `t_{N−1, 1−α/2}` for two-sided), subject to hard sign-flip resolution floor `N ≥ ⌈−log₂(α)⌉` (`N ≥ 5` one-sided `p_min = 1/32 = 0.03125`; `N ≥ 6` two-sided `p_min = 2/64 = 0.03125` — at `N = 5`, two-sided sign-flip `p ≥ 2/32 = 0.0625` can **never** reach `0.05`).
  - **Empirical calibration (`results-neon-5blocks.jsonl`, `platform-evolution`, Gemini):** observed paired `σ_d = $0.547` (`9.9%` of `$5.520` `baseline-none`) and `$0.773` (`14.6%` of `$5.283` `summary-only`). At 80% power (`α = 0.05` one-sided), `MDE` vs `baseline-none` / `summary-only` is **13.6% / 20.1% at `N = 5`**, **8.5% / 12.6% at `N = 10`**, and **5.7% / 8.5% at `N = 20`**; resolving a **5% cost improvement** requires **`N ≈ 26–55` paired blocks**.
- Report the achieved **MDE** alongside every result so readers see what effect sizes the experiment could and could not resolve.

### 3.3 Multi-arm discipline
- Predefine **one primary contrast** (candidate vs current shipped or baseline) before the run.
- Secondary arms/metrics get **Holm/Bonferroni correction**; do not pick the winner by raw p-value.
- Candidate elimination only when statistically separated (Holm-corrected), never from one block.
- Add **add-one / remove-one ablation arms** for new mechanisms to attribute gains and check activation (folds, recall calls > 0; otherwise dormant).

### 3.4 Pre-registration
Before a live run, commit `scripts/ab/prereg/<experiment-id>.md` containing:
- hypothesis + direction; candidate git SHA; task hash/version; model + thinking snapshot; arm list; block/seeds list; primary/secondary metrics; non-inferiority margin; power/MDE target; stopping rule (fixed N, or pre-registered sequential test); expected spend; analysis script version.
- After the run, record **deviations** and **negative results** (PREP-Eval Phase 6).

### 3.5 Held-out generalization (two-stage)
- **Stage 1 (development/acceptance):** tune/iterate on `platform-evolution` (Gemini) and small pilots.
- **Stage 2 (frozen final):** freeze extension/config; evaluate once on:
  - a **held-out task family** not used for tuning,
  - a **held-out provider/cache geometry** (head-snapshot Gemini vs LCP Qwen/Anthropic/OpenAI),
  - a **held-out context window size** (1M vs 128k–200k; trigger should be window-independent).
- Do not feed final-set results back into candidate design (SoL-Pi acceptance/final split).

### 3.6 Paired continuation for info-loss (Compact-Bench design)
- Snapshot the RPC session JSONL immediately before a fold boundary and spawn two matched continuations from that identical repo + transcript state: one full-history branch, one folded/summarized branch. (Note: `runner.ts` currently wires `--fork <sid8>` only in single-prompt `--mode json`, not persistent `--mode rpc`; mid-session RPC snapshot/branching must be added — see §5.2.)
- This isolates the causal information loss of a specific fold from earlier trajectory divergence and seed noise.

### 3.7 Cache-regime / idle-gap scenarios
- Warm multi-turn sessions (default) and interactive sessions with inter-turn idle > TTL (`--milestone-gap-sec`, `--gap-every`).
- Report separately; never pool cold-idle and warm sessions in one block. Verify cold-cache policy on providers with write premium (`w > 1`) and on `w = 1` implicit caching (where immediate post-idle fold is not free).

### 3.8 Simulator/hindcast discipline
- Digital-twin/simulator is for **policy sweeps and counterfactuals**, never sole evidence for a savings claim.
- Hindcast validation must reproduce real billed context/cost/cache hit within predeclared tolerances (e.g., ctx MAPE <15%, cost error <15%, hit error <5 pp) on **immutable pinned trace fixtures**, not live mutable session logs.

---

## 4. Statistical analysis rules

### 4.1 Primary inference
- **Primary cost metric (`$/solved` and paired Δ$):** paired per-block delta `d_b = cost_candidate(b) − cost_baseline(b)` (`d_b < 0` means savings) is identical to `Δ($/solved)` **only when both arms solve 100% of blocks**. Whenever solve rates `< 100%`, primary inference must be on the paired ratio `Σ cost_candidate / #solved_candidate − Σ cost_baseline / #solved_baseline` (or `Δ($/score)`), never raw `totalCostUsd` alone.
  - **Exact p-value:** paired sign-flip permutation test (one-sided only when direction is pre-registered; enumerate all `2^N` sign flips for `N ≤ 16`, Phipson & Smyth `(count+1)/(B+1)` Monte Carlo for `N > 16`).
  - **Small-N confidence intervals:** do **not** rely on naive percentile bootstrap at `N < 15` — resampling `N = 5` values is convex-bounded inside `[min(d_b), max(d_b)]` (`[-$1.705, -$0.847]` on Neon vs paired-*t* `[-$1.882, -$0.525]`), under-covering severely (~82–88% nominal 95% coverage) and always excluding `0` on `5/5` same-sign blocks even though two-sided exact sign-flip `p = 2/32 = 0.0625 > 0.05`. Report inverted permutation (Hodges-Lehmann) or paired Student-*t* CIs for `N < 15`, and cluster BCa/studentized bootstrap over blocks for `N ≥ 15`, matching CI sidedness to test sidedness.
- **Solve rate & non-inferiority:** McNemar's exact test on discordant pairs `(b, c)` tests **equality** (`H₀: p_cand = p_base`), **not** non-inferiority (`p = 1.0` at `5/5 vs 5/5` provides zero statistical proof of `−2 pp` non-inferiority). True non-inferiority (`H₀: p_cand − p_base ≤ −δ`) requires the lower 95% Tango/Newcombe paired score confidence bound to exceed `−δ` — note that even with `0` discordant pairs, ruling out `δ = 2 pp` at `α = 0.05` requires `N ≈ 149` paired blocks (`δ = 10 pp` requires `N ≈ 29`; at `N = 5` the 95% lower bound is `≈ −43 pp`). At small `N` (`5–15`), report the exact paired score CI and enforce a deterministic **zero-regression guardrail** (`solved_cand ≥ solved_base` and `charters_cand ≥ charters_base`) rather than claiming formal `−2 pp` statistical non-inferiority.
- **pass^k / charter retention / probe retention:** report unbiased finite-sample estimates + hierarchical/cluster CI over blocks (milestones nested within a session are correlated, never independent `N = 330`).

### 4.2 Multiplicity and sequential stopping
- Holm correction for all secondary contrasts/metrics; report raw and adjusted p.
- If early stopping is allowed, pre-register an alpha-spending / group-sequential / sequential procedure (e.g., `evalsig seq`); otherwise run fixed N and analyze once. Peeking without adjustment inflates false positives.

### 4.3 Missing data / failed runs
- Predefine **intention-to-treat (ITT)**: include all billed runs (including aborts/timeouts/API errors) in cost; unsolved runs count as failures in `$/solved`.
- Also report **per-protocol** sensitivity (excluding infrastructure failures with documented cause). Never silently drop failed runs.
- Record retries/timeouts and provider errors; report attrition count per arm.

### 4.4 Robustness checks
- Report median/trimmed mean alongside mean; inspect outliers and predefine outlier policy.
- Test arm-order effect (regress delta on order index) and time/provider drift.
- Cross-check billed `cost.total` against usage × pinned price table; report both.
- Record negative results and failed hypotheses; do not retune on holdout.

---

## 5. Audit of current `scripts/ab` harness

### 5.1 What is already solid
- **Real provider billing** from `pi --mode json` / `--mode rpc` usage events (main assistant calls + `compaction_end` summarizer usage; inner `codemode` tool executions surface `compact_context` and `read` events), strict-LF JSONL framing, raw per-run event files saved.
- **Paired randomized complete blocks**: identical task/repo/seed per block, seeded arm-order randomization, arm isolation via `-ne -nc -ns -np --no-themes --no-mcp` + `--session-dir` + `set_auto_compaction: false` on non-sawtooth RPC arms.
- **Exact small-N sign-flip permutation p-value** (`exactSignFlipPOneSided`, enumerating `2^N` for `N ≤ 16`, fixed in `2d7a848`) and `!isError`-gated `compactCalls`/`recallCalls` counting.
- **Long-horizon benchmark**: `platform-evolution` 22-milestone persistent RPC session with JIT docs, black-box contract grading (StaminaBench), 3 chat-only ConPACT charters audited late, hygiene check; 5-block Gemini confirmation + Qwen4-Max LCP pilot; offline dry-run tests.

### 5.2 Concrete bugs & methodological gaps in `scripts/ab` (in priority order)
0. **Three statistical bugs in `scripts/ab/analyze.ts`:**
   - **(a) Fake non-inferiority test (`analyze.ts:137-143`):** computes two-sided McNemar equality `mcnemarP`, then sets `nonInferior: solveDeltaPp >= -marginPp` on the **point estimate alone** (ignoring uncertainty; at `N = 5` the actual 95% paired score lower bound is `≈ −43 pp`, not `> −2 pp`).
   - **(b) Raw-cost delta vs `$/solved` + `0`-solve division bug (`analyze.ts:76, 121`):** `PairedComparison` tests raw `totalCostUsd` deltas rather than `Δ($/solved)` or `Δ($/score)` (masked on Gemini where all 15 runs solved 100%, exposed on Qwen where `summary-only` solved `0/1`); `summarize()` computes `cost / Math.max(1, solved)`, reporting `$4.249` instead of `∞ / null` when `solved === 0`.
   - **(c) Small-N percentile bootstrap undercoverage (`analyze.ts:124-131`):** naive percentile bootstrap over `N = 5` blocks produces narrow intervals strictly inside `[min(d_b), max(d_b)]` (~82–88% coverage) and claims a two-sided 95% exclusion of `0` where exact two-sided sign-flip `p = 0.0625` cannot.
1. **No pre-registration artifact / experiment record.** README says "pre-registered" but there is no committed prereg file per run; add template + store git SHA, task hash, model/thinking snapshot, arms, seeds, metrics, MDE, stopping rule.
2. **No power analysis / MDE reporting.** N=5 is enough for −20%/−50% effects, not 2–5% gains. Add `--power`/MDE calculation using pilot block variance; default block count based on target effect.
3. **Pseudoreplication risk.** Report milestones/330 as clustered within sessions; primary inference stays session/block level; use hierarchical/cluster bootstrap for milestone/charter/probe rates.
4. **Single task family / no held-out final set.** Add at least one held-out task family + held-out provider/window for frozen-candidate evaluation; split acceptance vs final like SoL-Pi.
5. **Missing recurring-detail probes.** Charters cover 3 standing rules; add Compact-Bench-style exact-fact probes introduced in M1–M3 and checked at M15–M22 (silent fact retention).
6. **Telemetry gaps & edge-case bugs (`protocol.ts`, `runner.ts`):**
   - Missing aggregates in `RunResult`/`analyze`: `tokenTurnArea` (`Σ promptTokens`), within-turn vs turn-boundary vs post-fold cache hit%, fold latency / turn-time share%, fold landing tokens, realized break-even turns, price-table version, git SHA / task hash, actual model snapshot ID.
   - `reReadCalls` (`protocol.ts:189`) increments on `tool_execution_start` before checking `!isError`, keys only on `path.replace(/^\.\//, "") + "#" + (offset ?? 1)` (missing `taskDir` absolute-vs-relative path aliases, overlapping line ranges, and `bash` `cat`/`sed` reads).
   - `wallMs` (`protocol.ts:154, 233`) derives `endedAt` solely from event timestamps rather than process-exit `Date.now()`, undercounting RPC events lacking top-level `timestamp` (e.g. `compaction_end`).
7. **RPC fork & compaction-trigger asymmetry (`runner.ts:120, 168, 340-358`).** `--fork <sid8>` is only wired into single-prompt `runLiveBlockArm`, not `runLiveRpcBlockArm` (and does not snapshot mid-session fold boundaries for Compact-Bench paired continuations). Also in RPC mode, `runner.ts` triggers `summary-only` `compact` *between* milestones (`runner.ts:340-358`) whereas `sawtooth` folds *intra-turn* via `compact_context` — document or align intra-turn triggering (`arms/summary-only.ts`).
8. **Auxiliary cost completeness & attrition policy.** Ensure every auxiliary LLM call (summarizer, keep-alive, reducer, judge) is billed into total cost + tokens; define ITT vs per-protocol explicitly and record timeouts/aborts.
9. **Order/cache contamination checks.** Regress block deltas on `orderIdx`; pin model snapshot/thinking; isolate `--session-dir` per run rather than sharing `runs/sessions` across arms.
10. **Hindcast fixture fragility (`test/sim.test.ts:189-200`).** **Resolved:** committed immutable anonymized real v3 trace `test/fixtures/hindcast-real-v3.jsonl`; CI now executes deterministically (`calls=94`, `actualHit=91.3%`, `simHit=92.5%`, `ctx MAPE=5.3%`, `cost error=-6.1%`). The earlier synthetic `hindcast-native-v2.jsonl` was removed; real-trace hindcast remains within predeclared tolerances.
11. **Multiplicity & candidate elimination.** Add Holm correction and predeclare primary contrast; avoid selecting winners from raw p-values.
12. **Process / lucky-pass metrics.** Add deterministic checks: final verification test passed, no repeated failed edits, re-read churn; optionally Lucky/Solid/Ideal tiers.
13. **Latency/UX secondary metrics.** Track wall time per session/milestone and fold overhead % of turn time (CompactionBench metric).
14. **pass^k reporting.** With k blocks, report both pass@k and pass^k (all k succeed).

---

## 6. Upgrade plan for `scripts/ab` (concrete)

### P0 — statistical validity + pre-registration
- Add `scripts/ab/prereg/TEMPLATE.md` and one prereg file per live experiment; reference from results report.
- Add power/MDE calculation + block-variance summary in `analyze.ts` (or helper script); report observed MDE and whether N is adequate.
- Fix `analyze.ts`: return `null`/`∞` for `$/solved` when `solved === 0`; run paired ratio inference on `$/solved` (and `$/score`) when solve `< 100%`; replace naive small-N percentile bootstrap with paired Student-*t* / Hodges-Lehmann permutation CI (BCa for `N ≥ 15`); replace point-estimate `nonInferior` check with Tango/Newcombe paired score lower bound + explicit small-N zero-regression flag; add Holm correction and unbiased `pass@k` / `pass^k`.
- Pin immutable trace fixtures for hindcast tests; make CI independent of local `~/.pi/agent/sessions`.

### P0 — telemetry for the metrics that matter
- Extend `RunResult`/`protocol.ts` with: `tokenTurnArea`, `cacheHitWithinTurnPct`, `cacheHitPostFoldPct`, `foldLatencyMs`, `foldTurnTimeSharePct`, `foldLandingTokens`, `realizedBreakEvenTurns`, `auxCallCount`, `auxCostUsd`, `priceTableVersion`, `gitSha`, `taskHash`, `modelId`, `aborted`, `timeout`, `failedReason`.
- Report tokens + dollars; include all auxiliary calls.

### P1 — held-out generalization + info-loss probes
- Add held-out task family + second provider/window (e.g., 200k-window model) for frozen final evaluation.
- Add recurring-detail / silent-fact probes to `platform-evolution` (or a sibling task) with per-probe reporting.
- Use `--fork` for paired full-history vs folded continuation retention tests.
- Add process/lucky-pass checks (verification-before-completion, regression cycles, re-read churn).

### P1 — sequential / multi-arm tooling
- Add optional pre-registered sequential stopping (alpha-spending or evalsig-style `seq`) if we want to stop expensive live runs early without p-hacking.
- Add candidate-elimination mode with Holm-corrected comparisons.

---

## 7. Reporting template (every live claim)

1. **Experiment record**: prereg link, git SHA, model + thinking snapshot, provider, task hash/version, price-table version, arms, blocks/seeds, run date, total spend.
2. **Table**: arm | n blocks | solved / pass@1 / pass^k | milestones% | charters% | probes% | mean cost | `$/solved` | tokens | cache hit% | turns | peak/area ctx | folds | recalls | reReads | aux$.
3. **Paired comparisons vs primary baseline**: mean Δ$, Δ%, 95% CI, exact p, solve Δ pp + McNemar p + non-inferiority verdict, Holm-adjusted p for secondary contrasts, MDE at achieved N.
4. **Mechanism activation**: folds/run, `compactCalls`, `recallCalls`, `reReadCalls`, fold landing sizes, realized break-even; or explicit "dormant (0 folds)".
5. **Generalization**: held-out task/provider/window result (or explicitly "development set only — not final evidence").
6. **Deviations, failures, negative results, limitations**.
7. **Raw artifacts**: `results-*.jsonl` path, `runs/<block>/<arm>.jsonl`, analysis script version.

### Decision rule (accept candidate only if all hold)
- (a) Primary cost delta `Δ = cost_per_solved(cand) − cost_per_solved(base) < 0` with 95% confidence upper bound `< 0` (or `< −X% · cost_base` when a minimum practical savings threshold `X%` is predeclared) and exact permutation `p < α` (Holm-adjusted if multi-arm).
- (b) Zero regression on solve rate + charter/probe retention at small `N` (`5–15`), or Tango/Newcombe paired score 95% lower bound `> −margin` when `N` is powered for formal non-inferiority.
- (c) Effect reproduces on held-out task/provider/window (for final claims).
- (d) Mechanism activated (or improvement explained by explicit dormant mechanism / cost reduction).
- (e) Not a single-block / lucky-pass / order-effect artifact; MDE adequate for claimed effect.

---

## 8. References

1. Kapoor, Stroebl, Siegel, Nadgir, Narayanan — *AI Agents That Matter* — arXiv:2407.01502 — https://agents.cs.princeton.edu/
2. Kapoor et al. — *Holistic Agent Leaderboard (HAL): The Missing Infrastructure for AI Agent Evaluation* — arXiv:2510.11977 — https://hal.cs.princeton.edu/
3. Bjarnason, Silva, Monperrus — *On Randomness in Agentic Evals* — arXiv:2602.07150
4. Milletarì & Kundu — *A Hierarchical Statistical Framework for Evaluating Agent Reliability* — arXiv:2611.19614
5. Yao, Shinn, Razavi, Narasimhan — *τ-bench: A Benchmark for Tool-Agent-User Interaction in Real-World Domains* — arXiv:2406.12045
6. Sahoo et al. — *AgentLens: Revealing The Lucky Pass Problem in SWE-Agent Evaluation* — arXiv:2605.12925
7. Sun et al. — *Compact-Bench: Measuring What Context Compaction Costs Long-Horizon Coding Agents* — arXiv:2610.31710
8. Choukse et al. (Microsoft Research) — *Benchmarking Long-Horizon Agent Context Compaction with CompactionBench* (APEC) — Preprints.org DOI:10.20944/preprints202611.0780.v1; Liu, Qiu, Goiri, Fonseca, Bianchini, Choukse — *Agentic Coding in the Wild: Characterizing GitHub Copilot Traces at Production Scale* — arXiv:2608.00101
9. Seychal — *When Should an Agent Compact? Cache-Aware Rent-or-Buy Timing for LLM Agent Context* (ContextPilot) — https://anuhtole.github.io/contextpilot-paper.pdf
10. Carro, Burnell, Mougan, Reuel, Schellaert, Salaudeen, Zhou, Paskov, Cohn, Hernandez-Orallo — *PREP-Eval v1.0: Pre-registration and REporting Protocol for AI Evaluations* — https://prep-eval.github.io/prep-eval
11. Vaccaro — *Preregistration for Experiments with AI Agents* (ICML 2026 Spotlight) — arXiv:2606.11217
12. Liu, Ye, Gao et al. (NVlabs) — *SoL-Pi: Recursively Scaling Auto-Research Loops for Efficient Agent Harness* — arXiv:2609.20519
13. *evalsig: Error bars and honest decisions for LLM / agent evaluation* — https://github.com/HZDF-2026/evalsig
14. Sobal, Yang, Zhang, Xia, Soatto — *StaminaBench* — arXiv:2606.19613; Wang, Zhang, Lee, Baracaldo, Yang — *Lost in Context Compaction (CONPACT)* — arXiv:2608.11242; Salle, Bhatnagar, Bethge, Abdelnabi, Andriushchenko — *Benchmarks Are Surprisingly Compaction-Friendly* — arXiv:2610.31778
15. Mohammadi, Li, Lo, Yip — *Evaluation and Benchmarking of LLM Agents: A Survey* — arXiv:2507.21504
16. pi-sawtooth A/B harness — `scripts/ab/`, raw evidence in `scripts/ab/results-neon-5blocks.jsonl`, `scripts/ab/results-qwen-pilot.jsonl`, `scripts/ab/results-neon-pilot.jsonl`, `scripts/ab/results.jsonl`

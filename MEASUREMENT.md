# Measuring pi-sawtooth performance — evaluation research & protocol

Companion to `RESEARCH.md` (technique map), `TECHNICAL.md` (architecture/proofs), and `scripts/ab/README.md` (live A/B harness). This file answers one question: **how do we know a change is a real improvement and not noise, luck, or overfitting?**

> **Active spend policy: no further live API spend.** All evaluation uses the zero-live-spend stack in §3.9. Existing live A/B results remain historical evidence; `scripts/ab/runner.ts` is fail-closed for non-dry-run executions and requires an explicit `--allow-live-spend` (or `PI_AB_ALLOW_LIVE_SPEND=1`) for an authorized, pre-registered exception. `npm run ab:dry` and all offline replay/hindcast/audit tools remain free.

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
| **Exact hindsight-optimal DP schedule (`OPT`) & quadratic engine-time calibration.** Exact offline optimal edit schedule computable in `O(T²)` (full sweeps) or `O(G·T³)` (partial LCP sweeps) across 7,215 sessions & 7 price ratios (`LazySweep` within **6.8%** of `OPT`). Live SWE-bench confirmation hashes analysis code pre-grading and reports the conservative bound of repository-stratified cluster bootstrap. Engine latency is quadratic in uncached×cached cross-terms plus context-scaled decode: `τ(c,u,o) = λc + αu + α₂u(c+u/2) + (β+γ(c+u))o`. | *Mark Now, Sweep Later (`LazySweep`)*, Jia, Yang, Liu & Luo, [arXiv:2612.28038](https://arxiv.org/abs/2612.28038) | Gate scheduler tweaks offline via **`optimality_gap = cost(policy)/cost(OPT) − 1`** (0% LLM noise, `$0` API spend; don't spend live A/B budget on `<2%` replay deltas below live MDE). Hash `analyze.ts` in prereg; log quadratic prefill `Σ u(c+u/2)` and decode KV-bandwidth `Σ (c+u)·o`. |
| **Token hit-rate illusion, cause-labelled reset ledgers & counterfactual replay gates.** Across 206,753 calls / 14,022 sessions, `89.9%` token `CH%` hid `9.3%` cache writes accounting for **54–68% of input dollar spend** (`59%` of write spend = warm prefixes the agent failed to read; only `15%` = idle expiry). Replay caught two money-losing intuitions: **keep-alive pings (`6.5×` cost of spared rewrites)** and **1h TTL on interactive threads (`+31%` write spend)**. Companion 19-harness `llm-d` study separates **rewrite misses** (client byte mutation, immune to infinite KV RAM) from **eviction misses**. | *Frames*, Dai & Liu, [arXiv:2612.25352](https://arxiv.org/abs/2612.25352); *Residency Is Not Enough*, Malvankar & Castro, [arXiv:2612.11419](https://arxiv.org/abs/2612.11419) | Pair token `CH%` with **`rewrite_spend_share_pct`** (`(input$ + cacheWrite$) / totalInput$`). Run an **infinite-cache byte-LCP oracle** per trace to partition non-cached tokens into `delta_new`, `miss_rewrite` (fold/sweep/churn), and `miss_eviction` (provider TTL/LRU/Gemini `<2,050`-delta). |
| **Pre-compaction frozen-snapshot fork continuity test (in Pi).** Forking `35` runs/arm from one snapshot cut *immediately before* first compaction (with an uncompacted `15/15` control arm) makes the compactor the *first* difference between arms and exposes **plan-direction reversal** into workarounds across reasoning/no-reasoning ablations and cross-model transfer. | *Wait... what was I doing?*, Woolford & Suzuki, [arXiv:2611.38421](https://arxiv.org/abs/2611.38421) | Use frozen pre-fold RPC snapshots (`K = 15–35` forks/arm + uncompacted control) to test F2 continuity without early-turn trajectory divergence noise; audit whether pre-fold architectural `why` survives. |
| **State-distortion, iso-savings evidence survival & thinking-effort confounding.** Ratio-controlled trajectory compaction (`CompAct-Bench`) shows summaries turn *unresolved hypotheses* into *settled claims*. Iso-savings evaluation (`Sokolov`) finds LLM summaries **hallucinate identifier names** absent from raw logs and flags **extended-thinking confounding** (one arm/model silently enabling thinking on every call). | *CompAct-Bench*, Chen et al., [arXiv:2611.25673](https://arxiv.org/abs/2611.25673); *Evidence-Retention Benchmark*, Sokolov, [arXiv:2612.22551](https://arxiv.org/abs/2612.22551) | Evaluate compactors at matched token-reduction ratios; audit fold summaries deterministically for **hallucinated identifiers** not in `#start..#end`; probe unresolved hypotheses post-fold; log `thinkingTokens` separately from visible `outputTokens`. |
| **Verification-stopping asymmetry, shallow-PR saturation & sealed process-rule transfer.** 15-month longitudinal study (`18.44 GiB` traces + `210` multi-repo runs) shows agents write `read_text()` pseudo-assertions co-edited in `54%` of fix commits and stop early on open-world claims; `DeeperSWE` (`SWE-Carve`) fixes localized 1–2-function PR saturation; process rules require **sealed held-out incident tasks** (`compliance × transfer × judge reliability`). | [arXiv:2612.31933](https://arxiv.org/abs/2612.31933); *DeeperSWE*, [arXiv:2612.30583](https://arxiv.org/abs/2612.30583); *Evaluating Process Rules*, [arXiv:2612.27948](https://arxiv.org/abs/2612.27948) | Grade strictly via external black-box test suites (forbid agent-editable test files from grading); include deep multi-module tasks and sealed held-out charter/incident probes. |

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
- **Cache & spend-attribution metrics**: aggregate token hit% = `cacheRead / promptTokens`; **`rewrite_spend_share_pct`** = `(uncachedInputUsd + cacheWriteUsd) / totalInputUsd` (Frames `2612.25352`); **within-turn vs across-turn-boundary vs post-fold** hit%; **infinite-cache LCP oracle split** (`delta_new_tokens`, `rewrite_miss_tokens` by cause, `eviction_miss_tokens`); cold-miss & `<2,050`-delta re-bill events; fold wipe cost.
- **Offline DP optimality & engine-latency proxies (`2612.28038`)**: **`optimality_gap_pct`** = `(policyInputCost / hindsightOptInputCost − 1) × 100` on recorded dead-segment traces; **quadratic prefill work** `Σ u_t(c_t + u_t/2)` and **output-weighted KV-bandwidth area** `Σ (c_t + u_t)·o_t` (separating KV-size speedup from provider queue jitter); separate `thinkingTokens` vs visible `outputTokens` (`2612.22551`).
- **Fold/curation metrics**: folds per session, folds per 100 turns, fold landing context size, realized break-even turns, net tokens saved per fold, fold latency and % of turn time, `compactCalls`, `recallCalls`, `reReadCalls`, re-fetch tokens.
- **Process metrics**: turns, tool calls, tool errors, retries, wall time per session/milestone, first-failure milestone, failed-run/abort counts.

### 2.3 Quality / retention probes
- Milestone contract pass rate (black-box public facade; StaminaBench discipline).
- Standing charters injected chat-only early and audited behaviorally late (ConPACT).
- **Recurring-detail probes** (Compact-Bench): exact constants/IDs/endpoints/facts introduced in early milestones, checked on late endpoints or via deterministic assertions; report per-probe retention rate.
- **Process/lucky-pass checks**: final verification test actually executed and passed, no repeated failed edits/regression cycles, no blind retries; optionally Lucky/Solid/Ideal tiers.
- **Silent fact-loss audit**: probe facts whose loss would not fail a milestone contract (catches ContextPilot's 2/24 silent-loss failure mode).
- **State-distortion, continuity & identifier-hallucination probes (`2611.25673`, `2611.38421`, `2612.22551`)**: (a) plant tentative/unverified hypotheses pre-fold and check the agent verifies rather than assumes them post-fold; (b) measure pre-fold architectural plan continuity vs workaround reversal on frozen pre-fold forks; (c) deterministically scan fold summaries against archived `#start..#end` raw entries to flag any **hallucinated file paths / symbols / flags** (`hallucinatedIdentifiersCount`).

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

### 3.9 Zero-live-spend measurement stack (default — active policy)
Use this stack for all evaluation. Live A/B spend is frozen; only re-enable it with an explicit pre-registered exception and a spend cap, for changes that survive offline replay and clear the live MDE bar (§3.2).
- **Offline counterfactual replay** (`scripts/replay-lazysweep.ts --corpus <dir>`; immutable fixture `test/fixtures/hindcast-real-v3.jsonl`): compare `none` / `fixed_horizon` / `lazysweep` / exact DP `OPT` across provider cache regimes. Report input-equivalent cost, `optimality_gap_pct`, `rewriteSpendSharePct` (`rw$%`), quadratic prefill/decode proxies, flushes, sign test, and P10/P90.
- **Hindcast validation** (`scripts/sim.ts` hindcast / `--real <sid8>`): check the calibrated digital twin against real provider invoices on pinned fixtures before trusting simulator sweeps.
- **Deterministic fold audits**: `auditSummaryIdentifierHallucinations` against archived `#start..#end` entries; F2 4-anchor checks (verified vs open, verbatim IDs, architectural `why`); frozen pre-fold fork continuity when snapshots exist.
- **Re-analysis of existing live results**: run `scripts/ab/analyze.ts` on `scripts/ab/results-*.jsonl` for paired deltas, exact sign-flip p, paired-t/Hodges-Lehmann CIs, MDE, Holm correction, `$/solved`, unbiased `pass@k`/`pass^k`, and non-inferiority bounds — zero new spend.
- **Memory-bridge benchmark (`v5.4`)** (`npm run bench:memory`): deterministic git fixture (10 prov-anchored memories, 5 mutated stale) comparing no-memory / stock pi-tinymemory per-turn `systemPrompt` recall blocks / sawtooth bridge. Reports both actual 10-fact recall rent (70,800 cached tok / 300 turns vs bridge 160 — **99.77%** reduction) and 6,000-char default recall budget saturation (450,000 vs 160 — **99.96%** reduction), static startup prompt delta vs `v5.3` (**−24 chars / −6 tok**), stale-memory suppression (stock surfaces 5/5 stale; bridge **0** — **100%**, computed across fault-in + search), recall latency (binary git-spawn CLI vs in-process load+verify + `mtimeMs` live-reload check), and prefix-cache breaks (**0**, tail-appended notes only). Zero live spend; end-to-end fault-in, stale suppression, fresh-install bootstrap, `read_ref` deduplication, fault-isolated fold harvest, and Machine A → Machine B git sync + `LEDGER` backfill are covered by `test/memory-bridge.test.ts` and `test/memory-bridge-sim.test.ts`.
- **Simulator policy sweeps** (`scripts/sim.ts`, `PI_AB_SOFT_BUDGET` env override): sensitivity and mechanism gating only, never sole evidence for a savings claim (§3.8).
- **Trace-derived process metrics**: token-turn area, fold landing/break-even, rewrite spend share, re-reads, tool errors, `thinkingTokens` vs visible output, clustered at session/block level.
- **v5.2 verified shipped-code replay** (`npm run bench:holdout`, 127 sessions, `$0`): vs `c9990bf`, 100-session holdout billed eq **−2.79%** Claude (`p=3.5e-6`, 31W/4L, faults `367→30`), **−3.17%** OpenAI, **−3.16%** Qwen, **−1.18%** Gemini (`p=0.013`), **−1.56%** DeepSeek (`p=0.039`); 27-session dev **−4.65% to −5.03%** Claude/OpenAI/Qwen. `159/159` tests, `tsc` clean; hotpath warm `0.273 ms/t` @200t (`9.93×`). Telemetry subset (`thinkingTokens`/`auxCallCount`/`auxCostUsd`/`failedReason`/`priceTableVersion`/`taskHash`) and recurring-detail probes RD1/RD2 are computed offline; the v5.2 live prereg (`scripts/ab/prereg/2026-12-26-v52-live.md`) is **FROZEN at `$0`**.
- **v6.12 batching nudge for 20% turn/cost reduction** (`$0` live API spend): `npm run check` **234/234** tests (73 suites); detects consecutive single-call codemode runs (1 `await tools.`, no `Promise.all`), fires tool-specific batching hint every 3rd turn after run >= 3, resets on batched calls. Research: arXiv:2607.12161 confirms token compression ≠ cost reduction when prefix-cache dominates (38.4% token cut → +6.8% cost); turn reduction is the lever. Offline analysis on marauder `01a2b52c` (963 turns, $4.81, 100% cache hit): **514 single-call turns (55%)**, **329 consecutive pairs**, **318/329 batchable (96.7%)**; at 60% nudge response → **190 turns saved = 19.7% turn reduction ≈ 20% cost reduction**. Herdr-director `01a2a336` already 100% batched via `Promise.all` (nudge inert, 0 gain). `bench:memory` gates unchanged.
- **v6.11 mega `codemode` EPR overhaul & checkpoint hygiene** (`$0` live API spend): `npm run check` **233/233** tests (72 suites); unescaped multi-line `=== [key] ===` `#cm_*` archives (fixing `L5-5` single-line escaped JSON strings) + Pi-Bolt `Warning: truncated output` truncated-JSON key unpacker + recursive `read_ref` exemption + strict `MAX_RESIDENT_REFS` checkpoint bound (excluding compacted historical `foldedMap` IDs while preserving `foldedMap` & lossless disk fallback) + `epr:*` pin guard & `loadCheckpoint()` self-heal + `read_ref` miss hints (`rtk recall` / bare prefixes); offline replay on 1,990-turn `01a2a336`: **3/24** recursive loops eliminated, giant >=4 KB lines **20/24 → 3/21** (max line **40,023 → 9,605 B, −76%**), `v4-paging.json` **606.6 → 370.4 KB (−38.9%)**, `cp.refs` **654 → 300**, `pinnedArtifacts` **23 → 5** (all 18 `epr:*` self-healed); `bench:memory` gates unchanged.
- **v6.10 live-session efficiency & anti-boomerang overhaul** (`$0` live API spend): `npm run check` **233/233** tests (72 suites); cold `thinking` pruning on LazySweep flushes (`paidThinkingRent`, monotonic `foldedThinkingKeys`, `thinkingBilledInPrompt: provider !== "google"`) + `custom_message` summary detection & `needsSummaryRollup` count check + anti-boomerang EPR (skips JSON/truncated-JSON/JSONL/unique reports, `read_ref`-first receipts) + conservative mega `codemode` (`>= 24 KiB`) structured EPR (`#cm_<sha8>`, pretty-printed lossless archive, per-key line ranges, inline small keys) + quiet `mode: "bg"` memory sync UI; replay on live `marauder` sessions: `01a2b52c` **24.5k tok/flush** (+85% vs v6.9, 21 cold `thinking` msgs) + **−365.5k tok** (`−89.2%`) mega `codemode` at 0 cache breaks, `01a2ba61` **5/15** JSON/report EPR logs kept verbatim + **−51.0k tok** (`−87.8%`) mega `codemode` at 0 cache breaks; `bench:memory` gates unchanged.
- **v6.9 context-bloat & L3 paging overhaul** (`$0` live API spend): `npm run check` **230/230** tests (72 suites); cold `toolCall.arguments` paging (`#call_NNN`, `paidCallArgRent`, Gemini `thoughtSignature` strip on folded cold blocks, pre-truncation `summaryTarget` secret redaction) + `tool:*` generic pin self-heal + bounded `v4-paging.json` checkpoints with disk `read_ref` fallback + `MAX_PRESERVED_SUMMARY_COUNT=3` summary coalescing; replay across 3 active ~1k-turn sessions reclaimed **12.1k–22.6k tok/flush** (up to **−33.4%** active ctx) and shrunk `v4-paging.json` **65–69%**; `bench:memory` gates unchanged.
- **v6.8 field-driven memory ergonomics & precision** (`$0` live API spend): `npm run check` **226/226** tests (71 suites); auto-symbol anchoring + same-session file-level supersession + `stemAscii` `-es` plural fix + session `!stale` exclusion + `RULE`/`SESSION` list badges + stale remediation hint + external-edit auto-sync + 8-file ledger cap; `bench:memory` gates unchanged.
- **v6.7 scrub .state coverage** (`$0` live API spend): `scrub` also redacts `sessions/<id>/.state/*` transcript snapshots; live re-scan 0 hits; `npm run check` 223/223 (70 suites).
- **v6.6 interrupt-resilient compaction + recall-artifact secret firewall** (`$0` live API spend): `npm run check` **223/223** tests (70 suites); aborted-tool pairing tolerance + write-time redaction of shards/refs/paging/EPR + `scrub` CLI; live scrub 74 files, re-scan 0 hits; bench gates unchanged.
- **v6.5 rewrite-safe multi-machine sync** (`$0` live API spend): `npm run check` **220/220** tests (69 suites); orphan-history rewrite simulation verifies local-only preservation, purge-deletion respect, and fast-forward push with **0** manual steps; bench gates unchanged.
- **v6.4 audit closure: usage-state GC + struggle-cue precision gate** (`$0` live API spend): `npm run check` **219/219** tests (68 suites); `bench:memory` gates unchanged (**−24 chars** startup, **100%** stale suppression, `v62Lifecycle` **4/4** incl. `remStruggleRecallHit`, **0** cache breaks, **0** binaries). Private memory-repo git history rewritten (`filter-branch` + force-push) to purge 13 synthetic `repo-*` test-fixture blobs (68 → 55 blobs); post-rewrite 12-rule secret re-scan: **0** hits.
- **v6.3 gap closure: verify/re-anchor, doctor diagnostics, user-prompt hook & CI invariant gates** (`$0` live API spend):
  - `npm run check`: **217/217** tests (67 suites) incl. new `v6.3 verify` (refresh `~sym` → `VERIFIED-CURRENT`, `git mv` follow, broken-STALE refusal + `--file` override, doctor unreadable-file detection) and `v6.3 CLI doctor & hook user-prompt` (relevant recall vs silent noise, prior-fold handoff heading) suites; `tsc --noEmit` clean.
  - `node scripts/bench-memory.ts`: unchanged gates — startup delta **−24 chars (−6 tok)** vs `v5.3`, token rent **−99.55% to −99.96%**, **100%** stale suppression, `v61Precision` **7/7**, `v62Lifecycle` **4/4**, **0** cache breaks, **0** external binaries; CI `memory` job now asserts these invariants on every push/PR plus `bench-hotpath` and a hermetic CLI smoke (`status`/`doctor`/`save`/`verify`/`hook session-start`/`hook user-prompt`).
- **v6.2 memory capture lifecycle, MemHouse/GovMem/REM & 5k-scale WeakMap caches** (`$0` live API spend):
  - `npm run bench:memory` (`v62Lifecycle` 4/4 + `v61Precision` 7/7): MemHouse stale-on-touch nudge **true**, GovMem staging without blind promotion **true**, REM milestone saved **true**, REM struggle-gate recall hit **true**; startup delta **−24 chars (−6 tok)** vs `v5.3`; **100%** stale suppression; **0** cache breaks; **0** external binaries.
  - 5,000-memory scale stress (`WeakMap` tokenized-field & path-index caches): warm `memoryFaultIn` **2.65 ms** (**10.6×** vs v6.1 `28 ms`), warm `searchMemories` **50.12 ms** (**3.7×** vs v6.1 `185 ms`), warm load **61.9 ms**; at N=500 warm: **0.32 ms** fault-in / **7.71 ms** search / **5.5 ms** load. `214/214` tests (67 suites), `tsc --noEmit` clean.
- **v6.1 retrieval precision, anti-crowding & slot/scope conflict hygiene** (`$0` live API spend):
  - `npm run bench:memory` (`v61Precision` deterministic suite): **100%** morphological/identifier recall (`retries`, `cached`, `rate_limit`, `rateLimit`), **0** false substring hits (`go`/`log`), AMIE crowding suppression **true** (unopened 6-impression fact yields to novel peer, 0.55× floor), Token-Jaccard MMR complementary selection **true**, deterministic `slot` supersession **true**, conditional `scope` isolation **true**, multi-fact `[conflict-check]` detection **true**. Startup delta **−24 chars (−6 tok)** vs `v5.3`; **0** external binaries; **100%** stale suppression; **0** cache breaks; secret scan **2.5 µs/call**.
  - `npm run bench:hotpath`: warm **0.432 ms/turn** @200t (**8.43×**) and **0.543 ms/turn** @300t (**7.91×**), **−95.3%** checkpoint bytes.
  - `npm run bench:lifecycle`: **0** mid-turn ref/checkpoint disk writes across 50/200/500 turns; `read_ref({query})` **2.126 ms p50**; `/handoff` **23.46 ms**. `210/210` tests (66 suites), `tsc --noEmit` clean.
- **v6.0 native zero-dependency memory engine** (`$0` live API spend):
  - `npm run bench:memory`: **0** external binaries spawned; startup prompt delta **−24 chars (−6 tok)** vs `v5.3`; token rent **99.55%–99.96%** lower than eager per-turn recall (35,700 → 160 actual / 450,000 → 160 at 6k cap); **100%** stale suppression (5/5); **0** prefix-cache breaks; **0** duplicate debt after 20 handoff updates; zero-LLM prune detects **5/5** stale facts; 12-rule secret scanner **24.53 µs/call**; CJK recall **true**; handoff freshness **182.13 µs/call**.
  - `npm run bench:hotpath`: warm **0.776 ms/turn** @200t (**10.98×**) and **0.994 ms/turn** @300t (**8.98×**), **−95.3%** checkpoint bytes.
  - `npm run bench:lifecycle`: **0** ref files and **0** checkpoints written mid-turn across 50/200/500 turns; `read_ref({query})` **1.656 ms p50**; `/handoff` **34.23 ms**. `203/203` tests (64 suites), `tsc --noEmit` clean.
- **v5.5 unified `tinymemory` continuity & hot-path I/O overhaul** (`$0` live API spend):
  - `npm run bench:lifecycle` (V8 warmed, 50/200/500-turn horizons): `session_start` **22.72 ms cold / 1.55 ms warm p50** (1.56 ms p95); 200-turn full hook cycle **1.259 ms/turn p50** (`tool_call` 0.274 ms, `tool_result` 0.230 ms p50 / 0.381 ms p95, `turn_end` 0.732 ms); **0** ref files and **0** checkpoints written mid-turn across 50/200/500 turns (foldable refs flushed once at `agent_end`; small non-foldable refs held in-memory only); `read_ref({query})` **0.823 ms p50**; `/handoff` **17.14 ms**.
  - `npm run bench:memory` v2: startup prompt delta **−24 chars (−6 tok)** vs v5.3; token rent **99.77%–99.96%** lower than stock per-turn recall blocks; **100%** stale suppression (5/5 vs 0/5 stock); **0** prefix-cache breaks; **0** `tinymemory dream` duplicate debt after 20 handoff updates (1 active, 19 archived); CJK query recall **true**; in-process load+verify **0.85 ms/call** (**29.2×** faster than CLI `24.85 ms/call`); `mtimeNs` live-reload check **53.27 µs/call**; handoff read + live git freshness **46.2 µs/call**.
  - `npm run bench:holdout` (bounded default 60 qualifying sessions, cap 120t, ~10 s; `--full` for full corpus): vs `c9990bf`, 30-session sealed holdout billed eq **−4.93%** Claude, **−5.78%** OpenAI, **−5.95%** Qwen, **−3.25%** Gemini, **−3.65%** DeepSeek; 30-session dev faults **−84.4% to −88.6%**; **0** regressions. `191/191` tests (58 suites), `tsc --noEmit` clean.
- **v5.3 headless automation** (`npm run bench:holdout`, 127 sessions, `$0`): the deterministic paging governor is **unchanged**, so the shipped-code replay is flat vs v5.2 — 100-session holdout billed eq **−2.72%** Claude (`p=3.47e-6`, 31W/4L, faults `367→30`, pins `129→5`), **−3.09%** OpenAI, **−3.07%** Qwen, **−1.15%** Gemini (`p=0.0127`), **−1.54%** DeepSeek (`p=0.0386`); 27-session dev **−4.65% to −5.03%** Claude/OpenAI/Qwen. The new `planAutoFrameFold` (transcript curation on topic shift) and shutdown auto-handoff run **off** the paging hot path: hotpath warm `0.259 ms/t` @200t (`9.61×`), `167/167` tests (`48` suites), `tsc` clean, **0** new tool schemas / **0** startup bloat. Auto-frame is cutoff-guarded (`decideFrameFold`), cooldown-gated (8t), and floored at `2× computeAdaptiveMinBatchTokens`; a pre-existing EMA-fragile gate invariant test was hardened to use a deterministically over-ceiling usage (`185k > 0.85×200k`).
- **Promotion rule**: freeze candidate and replay offline first. Live A/B is currently frozen; if explicitly re-enabled, only spend when the offline effect exceeds the pre-registered live MDE (e.g. 13.6% vs baseline at `N = 5` on `platform-evolution`) and a prereg + spend cap are in place.
- **CI**: `.github/workflows/ci.yml` runs `node scripts/replay-lazysweep.ts --json` as a free smoke in the `scripts` job and an advisory `offline-perf` PR job that compares the current run to `scripts/offline-baseline.json` via `scripts/offline-diff.ts` (step summary + optional PR comment + artifact; non-blocking, warns only on >2% v4.3 cost regression).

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
- **Fail-closed no-spend guard**: `runExperiment` refuses non-dry-run executions unless `allowLiveSpend` (`--allow-live-spend` / `PI_AB_ALLOW_LIVE_SPEND=1`) is explicitly set.

### 5.2 Concrete bugs & methodological gaps in `scripts/ab` (in priority order)
0. **Three statistical bugs in `scripts/ab/analyze.ts` — Resolved:** `analyze.ts` now returns `null` for `costPerSolvedUsd` at `0` solves, runs paired ratio inference on `$/solved`, uses paired Student-*t* CIs at `N < 15` (cluster bootstrap at `N ≥ 15`), separates `zeroRegression` from Newcombe/Tango `formalNonInferior`, applies Holm-Bonferroni (`pHolm`), and reports unbiased `pass@k`, `pass^k`, and `mde80Pct`.
1. **Pre-registration artifacts (`scripts/ab/prereg/`) — Resolved:** `TEMPLATE.md` includes the pre-run **SHA-256 hash of `scripts/ab/analyze.ts`** (`2612.28038` App. E), and `analyze.ts` emits `analyzeSha256` in every `AnalysisReport` and formatted summary.
2. **Offline DP hindsight-optimum (`OPT`) & cause-labelled cache replay — Resolved (`v4.3`):** `scripts/metrics.ts` implements `computeHindsightOptimalFullSweepDP`, `computeFramesCacheAttribution` (`rewriteSpendSharePct`, infinite-cache rewrite-vs-eviction oracle, quadratic prefill/decode proxies), and `auditSummaryIdentifierHallucinations`; wired into `scripts/report.ts` (`rewriteSpendSharePct`) and `scripts/replay-lazysweep.ts`; covered by `test/metrics.test.ts`.
3. **Pseudoreplication risk.** Report milestones/330 as clustered within sessions; primary inference stays session/block level; use hierarchical/cluster bootstrap for milestone/charter/probe rates.
4. **Single task family / no held-out final set.** Add at least one held-out task family + held-out provider/window for frozen-candidate evaluation; split acceptance vs final like SoL-Pi.
5. **Missing recurring-detail probes.** Charters cover 3 standing rules; add Compact-Bench-style exact-fact probes introduced in M1–M3 and checked at M15–M22 (silent fact retention).
6. **Telemetry gaps & edge-case bugs (`protocol.ts`, `runner.ts`) — Partially resolved:** `tokenTurnArea`, `cacheHitPostFoldPct`, `gitSha`, `timedOut`, and `wallMs` honoring `meta.endedAt` are implemented; `reReadCalls` now ignores failed reads and normalizes `taskDir`/`file_path`/string offsets. Still missing: within-turn vs turn-boundary hit%, fold latency / turn-time share%, fold landing tokens, realized break-even turns, price-table version, task hash, actual model snapshot ID, `thinkingTokens`, `auxCallCount`/`auxCostUsd` (summarizer cost exists), `failedReason`; `reReadCalls` still misses overlapping line ranges and `bash` `cat`/`sed` reads.
7. **RPC fork & compaction-trigger asymmetry (`runner.ts:120, 168, 340-358`).** `--fork <sid8>` is only wired into single-prompt `runLiveBlockArm`, not `runLiveRpcBlockArm` (and does not snapshot mid-session fold boundaries for Compact-Bench paired continuations). Also in RPC mode, `runner.ts` triggers `summary-only` `compact` *between* milestones (`runner.ts:340-358`) whereas `sawtooth` folds *intra-turn* via `compact_context` — document or align intra-turn triggering (`arms/summary-only.ts`).
8. **Auxiliary cost completeness & attrition policy.** Ensure every auxiliary LLM call (summarizer, keep-alive, reducer, judge) is billed into total cost + tokens; define ITT vs per-protocol explicitly and record timeouts/aborts.
9. **Order/cache contamination checks.** Regress block deltas on `orderIdx`; pin model snapshot/thinking; isolate `--session-dir` per run rather than sharing `runs/sessions` across arms.
10. **Hindcast fixture fragility (`test/sim.test.ts:189-200`).** **Resolved:** committed immutable anonymized real v3 trace `test/fixtures/hindcast-real-v3.jsonl`; CI now executes deterministically (`calls=94`, `actualHit=91.3%`, `simHit=92.5%`, `ctx MAPE=5.3%`, `cost error=-6.1%`). The earlier synthetic `hindcast-native-v2.jsonl` was removed; real-trace hindcast remains within predeclared tolerances.
11. **Multiplicity & candidate elimination — Resolved (Holm in `analyze.ts`):** `pHolm` adjusts across comparisons; predeclaring one primary contrast remains a prereg process requirement.
12. **Process / lucky-pass metrics.** Add deterministic checks: final verification test passed, no repeated failed edits, re-read churn; optionally Lucky/Solid/Ideal tiers.
13. **Latency/UX secondary metrics.** Track wall time per session/milestone and fold overhead % of turn time (CompactionBench metric).
14. **pass^k reporting — Resolved:** `analyze.ts` reports unbiased `pass@k` and `pass^k` (see §5.2 item 0).

---

## 6. Upgrade plan for `scripts/ab` (concrete)

### P0 — statistical validity + pre-registration
- `scripts/ab/prereg/TEMPLATE.md` pins the SHA-256 of `scripts/ab/analyze.ts` (and `analyze.ts` emits `analyzeSha256` on every report) for any future authorized run.
- `analyze.ts` now implements `null` `$/solved` at 0 solves, paired ratio inference, paired Student-*t* CIs for `N < 15` (cluster bootstrap for `N ≥ 15`), Tango/Newcombe paired score lower bound + small-N zero-regression flag, Holm correction, unbiased `pass@k`/`pass^k`, and MDE (see §5.2 item 0).
- Immutable trace fixture pinned (`test/fixtures/hindcast-real-v3.jsonl`); CI independent of local sessions (see §5.2 item 10).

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

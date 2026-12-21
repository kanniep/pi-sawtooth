# Pre-Registration Record: v3 Core 3 (EOQ/Ski-Rental + Folio L2 Dossier + Pre-Insertion EPR-lite)

- **Date:** 2026-12-19
- **Author:** pi-sawtooth maintainers
- **Git SHA (branch head under test):** `f285ec6` (`feat/research-v3-eoq-measurement`)
- **Comparison reference:** `baseline-none` (paired same-session block), plus historical shipped `main` (`e880294`, 5-block `gemini-4-neon` reference: `-21.8%`, mean `$4.316` vs baseline `$5.520`, 5/5 solved, 100% charters)
- **Workload:** `platform-evolution` (22 black-box API milestones + 3 standing ConPACT charters)
- **Primary model:** `gemini-4-neon` (Google, 1.0M window, head-snapshot implicit KV cache) — `N = 5` paired blocks (`seeds = 0..4`, randomized arm order per block)
- **Cross-provider transfer check:** `qwen4-max` (Alibaba MaaS, 1.0M window, LCP implicit KV cache) — `N = 1` paired block (`seed = 0`)
- **Arms:** `baseline-none,sawtooth`
- **Estimated budget:** ~$45–$50 USD total (~$42 Neon 5-block + ~$5 Qwen 1-block)

## Pre-Specified Hypotheses & Decision Rules
1. **Primary cost endpoint (`gemini-4-neon`, `N=5`):** Paired `meanDeltaUsd < 0` with 95% paired-t CI entirely `< 0` and exact one-sided sign-flip `p = 0.0313 < 0.05`.
2. **Quality & charter guardrail:** `0-REG(5)` — zero solve regression (`5/5` vs `5/5`, `pass^5 = 100%`) and zero standing-charter regression (`100%` ConPACT compliance). Note: per `MEASUREMENT.md` §2.4, formal `-2pp` non-inferiority cannot be proven at `N=5` (Newcombe lower bound `-43.5pp`); we explicitly report `0-REG(5)` rather than over-claiming formal NI.
3. **Secondary telemetry:** Report `tokenTurnArea`, `peakCtxTokens`, `cacheHitPct`, `compactCalls`, `recallCalls`, `reReadCalls`, `wallMs`, and `MDE80%`.
4. **Cross-provider transfer (`qwen4-max`, `N=1`):** Verify `sawtooth v3` reduces billed USD vs `baseline-none` on LCP cache geometry with `1/1` solve and `100%` standing-charter compliance (exploratory transfer check; `N=1` is not powered for inferential p-values).

## Output Artifacts
- `scripts/ab/results-v3-neon-5blocks.jsonl` (`gemini-4-neon`, 5 paired blocks, 10 runs; anonymized copy of original `/tmp` artifact)
- `scripts/ab/results-v3-qwen-1block.jsonl` (`qwen4-max`, 1 paired block, 2 runs; anonymized copy of original `/tmp` artifact)

## Observed Results (Uncensored, Real Provider Billing)

### 1. `gemini-4-neon` (Google 1.0M, head-snapshot implicit cache, `N = 5` paired blocks)
| Arm | n | Solved | `pass^5` | Milestones | Charters | Mean $ | Paired Δ$ (95% paired-t CI) | `p(1s)` / `pHolm` | MDE80% | PeakK | Area (M tok-turns) | Folds | Re-reads | Guardrail |
|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---|
| `baseline-none` | 5 | 5/5 | 100% | 100% | 100% | $5.316 | — | — | — | 306.4k | 14.41M | 0.0 | 0.2 | — |
| `sawtooth` (v3) | 5 | 5/5 | 100% | 100% | 100% | **$4.590** | **-$0.727 (-13.67%)** `[-1.300, -0.154]` | **0.0313** / **0.0313** | 11.93% | **132.9k** (-56.6%) | **7.06M** (-51.0%) | 2.8 | 3.6 | `0-REG(N=5)` |

### 2. `qwen4-max` (Alibaba MaaS 1.0M, LCP implicit cache, `N = 1` exploratory transfer block)
| Arm | n | Solved | Milestones | Charters | Mean $ | Paired Δ$ | Turns | Hit% | PeakK | Area (M tok-turns) | Folds | Re-reads | Guardrail |
|---|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---|
| `baseline-none` | 1 | 1/1 | 100% | 100% | $6.373 | — | 142 | 98.5% | 659.8k | 44.67M | 0 | 0 | — |
| `sawtooth` (v3) | 1 | 1/1 | 100% | 100% | **$2.186** | **-$4.188 (-65.71%)** | **130** (-12t) | 95.5% | **123.7k** (-81.3%) | **9.32M** (-79.1%) | 3 | 4 | `0-REG(N=1)` |

### Interpretation
- **Primary Neon endpoint passed:** 5/5 blocks saved money (`p = 0.0313`, 95% paired-t CI `[-$1.300, -$0.154]`), `0-REG(N=5)` (5/5 solved, 100% milestones, 100% ConPACT charters), `-56.6%` peak context, `-51.0%` token-turn area.
- **Cross-provider Qwen transfer:** `-65.71%` cost reduction (`$6.373 -> $2.186`) with 12 fewer turns, `5.3x` lower peak context, `4.8x` lower token-turn area, and 100% solve + standing-charter retention.
- **Finite-horizon note vs shipped `main` (`e880294`):** On 22-milestone Neon runs, v3's tighter ~120k EOQ threshold triggered a 3rd fold around m20–m21 (2.8 avg folds vs 1.8 on v2's 157k threshold), adding ~$0.27 vs v2's actual `$4.316` mean (cross-date confounded) while cutting peak context from 162k -> 133k. The 200k-window simulator comparison is corrected in `RESEARCH.md` §5 (v3 3 folds/$3.848 vs fixed-15% 15 folds/$3.093; 24% more expensive in that sim).
- **Post-run audit corrections (2026-12-21):** Actual Neon post-fold landing `s ≈ 36.5k` (`[m] edit`; next-call prompt `42.4k`), not 50–56k; `A ≈ 42–47k` input-equiv, not 65k. All 14 folds followed an over-budget `!` nudge; EPR-lite/w-aware/ski-rental were dormant or unconfirmed; `[Dossier]` duplicated existing summary rules. N=5 one-sided p=0.0313 (two-sided 0.0625); process regression (`toolErrors 12.2 vs 3.4`, `reReads 3.6 vs 0.2`) despite saturated milestones. Synthetic `hindcast-native-v2.jsonl` replaced by real anonymized `test/fixtures/hindcast-real-v3.jsonl`. See `scripts/ab/prereg/2026-12-21-v31-eoq-model.md`.

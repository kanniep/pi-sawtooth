# Iter5 — LazySweep hot-window knob sweep (experiment D)

**Date:** 2026-12-31 · **Cost:** $0 offline · **LLM variance:** 0% · **Decision:** ADOPT `hotWindowTurns: 8 → 4` in `DEFAULT_PAGING_CONFIG` (`extensions/paging-contracts.ts`).

## Goal
Erase the +2–3% v4.3 (lazysweep) vs v4.2 (fixed_horizon) input-cost regression on the **real shipping gate** (`VirtualPagingEngine` / `evaluateLazySweepGate`), robustly across scenarios — not an N=1 overfit. User directive: "i dont care. as long as we improve" → deliver a verified-safe improvement.

## Method
`scripts/sweep-lazysweep-gate.ts` (standalone, import-guarded) is a faithful clone of `replay-lazysweep.ts` `replayPolicy` (LCP prefix cost + wire-issue detection), parameterized by full `PagingConfig`. It replays:
- **3 scenarios:** real-94 (`hindcast-real-v3.jsonl`), tool-heavy-120 (seed 42), medium-40 (seed 7).
- **5 provider regimes:** Claude-5m, OpenAI/Sol, Qwen4-Max, DeepSeek-v4.1, Gemini-4-Neon (head-snapshot).
- **28 candidates:** single-knob coordinate scans (`maxPaybackTurns`, `minBatchTokens`, `hardCeilingRatio`, `hotWindowTurns`, `estimatedRemainingTurns`) + targeted combos.

Baseline pinned to the pre-iter5 shipping default (`hotWindowTurns=8`) for reproducibility. Reproduce: `npm run measure:sweep-gate`.

## Key finding
`hotWindowTurns` is the **active lever**. `maxPaybackTurns`, `minBatchTokens`, `estimatedRemainingTurns` are **inert** on these traces (the payback/min-batch guards never bind — cost identical to default across all their values). Cost is monotonic in hot-window size: smaller window folds stale outputs sooner → less resident rent. wire=0 at **every** hot-window value 2–8.

| hotWin | total $ | real-94 | heavy-120 | med-40 | wire |
|---|---|---|---|---|---|
| 2 | 13.206 | 4.072 | 6.676 | 2.458 | 0 |
| 3 | 14.713 | 4.449 | 7.604 | 2.659 | 0 |
| **4** | **15.580** | **4.797** | **8.039** | **2.744** | **0** |
| 5 | 16.694 | 5.109 | 8.641 | 2.944 | 0 |
| 6 | 17.309 | 5.258 | 8.973 | 3.078 | 0 |
| 8 (old) | 19.082 | 5.763 | 10.026 | 3.292 | 0 |

**Why 4, not 2:** hotWin=2 over-folds (60 flushes / 94 real turns ≈ every 1.5 turns) → real recall churn the replay does not bill. hotWin=4 is moderate (29/37/10 flushes) and aligns with the codebase's existing `sunkHot = Math.min(4, hotWindowTurns)` boundary (`paging-project.ts:183`).

## Result (shipping lazysweep, sum inputCostUsd over 5 regimes)
| Scenario | stock none | v4.2 fixed | v4.3 lazy (hotWin4) | lazy vs fixed | lazy vs stock |
|---|---|---|---|---|---|
| real-94 | 11.435 | 4.720 | 4.798 | +1.7% | −58.0% |
| heavy-120 | 19.099 | 8.080 | 8.038 | **−0.5%** | −57.9% |
| medium-40 | 3.457 | 2.935 | 2.744 | −6.5% | −20.6% |
| **TOTAL** | 33.991 | 15.735 | **15.580** | **−1.0%** | **−54.2%** |

- Shipping lazysweep absolute cost **19.082 → 15.580 (−18.4%)**.
- Aggregate lazysweep-vs-fixed regression **erased**: +1.2% (hotWin8) → **−1.0%** (hotWin4).
- The heavy-120 +2.3% regression → **−0.5%** (now favors lazysweep).
- Savings vs stock **−43.9% → −54.2%**. Real-trace Qwen lazysweep 0.959 → 0.763 (−20.4%).

## Safety verification (all PASS)
- `tsc --noEmit` = 0.
- `npm test` = **404 pass / 0 fail**, incl. the 100-seed × 60-step **state-machine suite (6,000 transitions)** asserting prefix-cache handle monotonicity, edit/epoch fault invariants, and lossless recovery at hotWin=4; plus all default-dependent tests (project-continuity rent-hold, v5.5-unified-memory checkpoint/recovery).
- `npm run measure:ratchet` = **PASS** (wireIssues hard = 0; all metrics ≤ ceiling).
- wire = 0 across all 3 scenarios × 5 regimes × every hot-window value.
- Paging folds are **lossless** (`paging-flows.ts` writes verbatim `safeRawText` to ref file; `read_ref` recovers) — no prose, halluc-free.

## Limitations (honest)
1. **Recall not billed:** the replay counts resident projected tokens, not `read_ref` recall calls the model may make for folded content. hotWin=4 (vs 2) deliberately limits churn; the 4-turn hot window keeps genuinely-active recent context resident, and superseded reads are already handled (`supersededHotTurns=2`). The gain is measured within the established Tier-1 counterfactual-replay methodology (same as `measure:offline` and the DP floor).
2. **real-94 is N=1:** residual +1.7% lazysweep-vs-fixed on that single trace is inherent payback-gate behavior; both policies are ~17% cheaper than before. The aggregate and the heavy regression scenario both favor lazysweep.
3. `sunkHot=min(4,hotWindowTurns)` branch becomes inactive at hotWin=4 (redundant — the normal cold fold already covers thinking blocks past the 4-turn window). All tests pass.

## Files
- `extensions/paging-contracts.ts` — `DEFAULT_PAGING_CONFIG.hotWindowTurns: 8 → 4`.
- `scripts/sweep-lazysweep-gate.ts` — sweep tool (exported helpers, import-guarded).
- `doc/lazysweep-gate-sweep-results.json` — full 28-candidate results + adoption record.
- `package.json` — `measure:sweep-gate` script.

# Pre-Registration Record: v3 Core 3 (EOQ/Ski-Rental + Folio L2 Dossier + Pre-Insertion EPR-lite)

- **Date:** 2026-12-19
- **Author:** pi-sawtooth maintainers
- **Git SHA (branch head under test):** `f285ec6` (`feat/research-v3-eoq-measurement`)
- **Comparison reference:** `baseline-none` (paired same-session block), plus historical shipped `main` (`e880294`, 5-block `gemini-4-neon` reference: `-21.3%`, 5/5 solved, 100% charters)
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
- `/tmp/pi-sawtooth-v3-neon5.jsonl` (`gemini-4-neon`, 5 paired blocks)
- `/tmp/pi-sawtooth-v3-qwen1.jsonl` (`qwen4-max`, 1 paired block)

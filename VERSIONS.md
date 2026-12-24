# Version History

Annotated git tags pin the exact code tested in each A/B run. Offline/unit checks: `npm run check`.

| Tag | Commit | Date | Summary | Key results |
|---|---|---|---|---|
| `v2` | `e880294` | 2026-12-18 | Shipped v2 baseline: static 15% sawtooth, tail-surgical + sawtooth folds, lossless recall, `[m]` meter. No ski-rental/EOQ/paging. | Neon 5-block paired: **−10.7%** vs baseline ($4.386 vs $4.910), 1.67 folds. |
| `v3.0` | `d34d79c` | 2026-12-21 | v3 research: EOQ/ski-rental trigger, w-aware cold-cache rule, Folio L2 manifest, pre-insertion EPR-lite, telemetry. | Neon 5-block **−13.7%**, Qwen 1-block **−65.7%**, but 12.2 tool errors and volatile EMA. |
| `v3.1` | `b6f4086` | 2026-12-21 | v3.1 fixes: ContextPilot A (summary/refetch/overhead), finite-horizon guard, implicit-cache w=1/h=0.05 (Qwen/Gemini/OpenAI), running-mean growth + hysteresis, `PI_SAWTOOTH_TELEMETRY`, real hindcast fixture. | `npm run check` 76/76. Offline 120-step coding sim: −12% Neon / −20% Qwen / −25% Claude. |
| `v4.0` | `900daec` | 2026-12-21 | v4 hybrid: L3/L2 programmatic tool paging (`read_ref`), batch break-even gate `R*c*B > (w-c)*S`, HSA empty envelopes, own-cache LCP meter, A/B prompt nonces. | 80/80 tests. Offline tool-heavy coding: **−42%..−56%** paging-only (0 LLM folds). Live Neon pre-fix: 3 folds vs v2 1.67. |
| `v4.1` | `45f6ddd` | 2026-12-21 | Fix: enforce 15% EOQ floor on 1M-class windows to match v2 fold cadence. | 80/80 tests. Live Neon: softBudget 157k, but ski-rental still fired at 112k. |
| `v4.2` | `e481726` | 2026-12-21 | Fix: disable ski-rental below budget on head-snapshot caches (Gemini/Neon). | 80/80 tests. Same-day paired Neon `platform-evolution` (1 block): **$3.667 vs v2 $4.012 (−8.6%)**, 1 fold vs 2, 22/22 solved. |
| `v4.3` | `3d915e6` | 2026-12-22 | Parameter-free `LazySweep` suffix-rent scheduler (`maxPaybackTurns=20`), hardened F2 4-anchor guards, exact DP OPT / Frames `rw$%` / identifier-hallucination metrics, Tier 1 corpus replay. | 94/94 tests. 47 held-out real sessions: **−3.04% to −5.17%** across all 5 provider regimes (Qwen p<0.001, Claude p=0.004). |
| `v4.4` | `fd7c239` | 2026-12-22 | Upstream image-snapshot lifetime fixes (pinned session-local snapshots across rewrites/resumes/reverts, strict chained patch resolution, one-shot unavailable-image notice, manual-only compaction); advisory offline-perf CI report; local-image README note. | 111/111 tests. Offline-only release (no live API spend). |
| `v5.0` | `6328e46` | 2026-12-24 | Per-turn fast path (content-verified `WeakMap` stats/fingerprint cache, 3-tier `O(1)/O(Δ)/O(N)` `syncFromSession`, turn-deduped/dirty-gated rent checkpoints, `>=92%` `forceEmergencySweep`) + two-tier zero-startup-bloat cross-session continuity (`ProjectRecordStore` BM25 shards, repo-verified `LEDGER.md`, `/handoff`, `/ledger`, U-curve reset advisor); `RESEARCH.md` §3.9 & `PLAN.md`. | 122/122 tests. Real A/B vs `f251641`: **17.91x** (50t) / **23.23x** (200t) / **25.37x** (300t), **−99.2%** checkpoint bytes. `+0.0%` offline cost delta. |

## Notes
- `v2` is the original shipped baseline; `v5.0` is the current release (v4.4 + prompt hygiene + fast path + cross-session continuity); `v4.4` is the previous release.
- On LCP-cache providers (Qwen/Claude/DeepSeek), v4 programmatic paging is expected to add savings on tool-heavy sessions; live multi-block verification on those providers is still pending.
- Pre-registrations live in `scripts/ab/prereg/`; raw paired results in `scripts/ab/results-*.jsonl`.

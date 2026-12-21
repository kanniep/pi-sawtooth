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

## Notes
- `v2` is the original shipped baseline; `v4.2` is the current candidate (v4 hybrid + v4.1/v4.2 fixes).
- On LCP-cache providers (Qwen/Claude/DeepSeek), v4 programmatic paging is expected to add savings on tool-heavy sessions; live multi-block verification on those providers is still pending.
- Pre-registrations live in `scripts/ab/prereg/`; raw paired results in `scripts/ab/results-*.jsonl`.

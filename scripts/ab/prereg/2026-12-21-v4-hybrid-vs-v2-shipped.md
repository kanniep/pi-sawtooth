# Pre-Registration: Same-Day Paired Head-to-Head (v4 Hybrid vs Shipped v2 vs Baseline)

- **Date**: 2026-12-21
- **Candidate SHA**: `900daec` (`sawtooth` — v4 hybrid: v3.1 EOQ/horizon/implicit-cache fixes + L3/L2 programmatic tool paging, batch break-even gate, HSA empty-result envelopes, own-cache LCP meter)
- **Shipped Baseline SHA**: `e880294` (`sawtooth-shipped` — shipped v2 static 15% sawtooth via `--shipped-ext /tmp/pi-sawtooth-v2-shipped/extensions/index.ts`)
- **Control**: `baseline-none` (native pi, no extension)
- **Model**: `gemini-4-neon`, thinking=`medium`
- **Task**: `platform-evolution` (22-milestone RPC coding session), `--seeds 3` (3 paired blocks = 9 runs total, randomized within-block arm order, unique per-run `[ab-run-nonce:...]`)
- **Output**: `scripts/ab/results-v4-vs-v2-neon-3blocks.jsonl`
- **Telemetry**: `/tmp/pi-sawtooth-v4-telemetry.jsonl` (v4 hybrid only)

## Hypotheses
1. **H1 (v4 vs baseline-none)**: `sawtooth` (v4 hybrid) reduces mean paired cost vs `baseline-none` with zero milestone/charter regression.
2. **H2 (v4 vs shipped v2)**: `sawtooth` (v4 hybrid) achieves lower or equal mean paired cost and lower or equal tool error count compared to `sawtooth-shipped` (v2 `e880294`) on same-day paired blocks.
3. **H3 (telemetry & stability)**: v4 hybrid avoids v3's late-session 3rd fold regression and records clean LCP / paging / EOQ telemetry.

## Stopping Rule
- Fixed `N = 3` paired blocks (9 runs). No peeking or early stopping.
- Any timed-out or errored run is reported transparently alongside completed blocks.

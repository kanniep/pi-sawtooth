# Pre-registration amendment — fly-rafter REAL-TRACE validation

**Date:** 2026-12-31 · **Parent:** 2026-12-31-fly-rafter-combination.md · **Cost:** $0 offline (no live API)

## Scope extension
The combination sweep (iter 1–3) validated the composite winner on **synthetic** scenarios
(long-horizon-coding 240, tier-cliff 170, multi-model-chaos 130). This amendment tests whether the
cost win **transfers to a real recorded workload** before any port into the shipping extension.

## Workload
Immutable real fixture `test/fixtures/hindcast-real-v3.jsonl` — **one 94-turn recorded session**.
Loaded via the shared `loadRealHindcastTurns` (extracted to `scripts/replay-traces.ts`, behavior-
preserving; `measure:offline` real-trace rows verified identical). Adapted to `WorkloadStep[]`:
one step per toolResult, `toolOutput` verbatim, artifact locality from tool-arg recurrence (>10-step lag).

## Arms
- 5 archetypes via `policy` name: baseline-none (raw), masking-only, reactive-15pct, opportunistic-v2, lazy-gate-hugger.
- Composite winner `{mask:none, trigger:opportunistic, checkpoint:true}` (grounded fold + serveFrac=0.5 automatic).
- Models: qwen4-max (primary), gemini-3.1-pro-preview, gemini-4-carbon. Seeds: 5 (seedFor schedule), paired by (model,seed).

## Primary hypothesis
Winner mean `costPerTaskStepUsd` < baseline-none, **paired by seed**, with **wire==0** and hallucination non-inferior.

## Decision rule (port gate)
`recommendPort = costWinTransfers (median paired vs baseline < 0) AND beatsBestArchetype (median paired < 0) AND winnerWire == 0`.
If the win does NOT survive on the real trace → report honestly, **NO port**. Fail closed (exit 1) on any winner wire issue.

## Pre-registered limitations
1. **N=1 real session** (94 turns): paired seeds give a CI on this workload, not a multi-session population.
2. **Post-paging stream**: the trace was captured UNDER a curation policy, so this is counterfactual
   re-curation of the recorded tool-output stream (same methodology as Tier-1 replay), NOT a reproduction
   of the original unpaged cost.
3. **Indicative correctness telemetry**: artifact locality is derived from arg recurrence; real traces have
   no ground-truth summary annotations, so hallucination/re-read rates are indicative. **Cost is primary.**

## Port note
The shipping extension is **paging-based** (`extensions/v4-paging.ts` facade; `PagingSchedulingPolicy =
"lazysweep" | "fixed_horizon"`). The fly-rafter winner is a **fold-based** policy. A port is a major
architectural change (adding fold curation alongside/instead of paging), NOT a config flip. If the win
survives, propose the port design separately rather than blind-implementing.

## Verification plan
`tsc --noEmit` clean · `npm test` 404 pass · `measure:ratchet` PASS · `measure:offline` unchanged ·
winner wire==0 across all real-trace runs. Bundle C: `measure:ratchet` wired into `npm run check`.

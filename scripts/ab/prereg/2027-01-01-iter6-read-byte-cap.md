# Pre-Registration: iter6-read-byte-cap

Follows PREP-Eval v1.0 & `MEASUREMENT.md` §3.4. Committed **before** any live API spend.

## 1. Hypothesis & Direction
- **Primary hypothesis (one-sided):** adding a >=16 KiB byte-cap EPR reducer for `read` tool results reduces `cost_per_solved_usd` vs the current baseline (bash/codemode EPR only) on traces containing bulky-but-short reads (minified bundles, long-line logs, CJK prose <=2000 lines / <=50 KB).
- **Direction:** lower is better. Mechanism: ingest-time head/tail preview (head <=6 KiB/120 lines, tail <=3 KiB/60 lines, 320-char line cap) + lossless on-disk archive + `read_ref` recall + source-file slice hint. >=40% reduction verifier; null = raw fallback.

## 2. Gap Addressed
Pi's `read` caps at 2000 lines / 50 KB. v3 EPR-lite covers bash (>=4 KiB) and codemode (>=16 KiB) but **no read branch existed** — a 50 KB single-line/minified read entered context at ~12k tokens untouched. This is the uncovered ingest class.

## 3. Standing Constraints (MUST)
- $0 live API: verification via unit tests + replay traces (`scripts/replay-*.ts`), not live runs.
- 100% prefix-cache monotonicity: **ingest-time replacement only** (tool_result hook returns {content} before first prompt insertion). Never retroactively delete mid-prefix.
- 0 startup bloat, 0 new tool schemas: reducer is internal; no prompt/schema changes; idle floor unchanged (537 tok).

## 4. Primary Failure Mode to Watch
**Boomerang re-read:** shredding the middle of a file the agent intends to edit forces a bounded re-slice (`read({path, offset, limit})`) → extra turn. Mitigations: source file remains sliceable; slice hint gives exact offset/limit; archive via read_ref. The v3 shell reducer skips structured data for this reason — read is exempt because the source file (unlike bash output) is re-sliceable. Watch `reReadCalls` and $/solved in A/B.

## 5. Metrics & Guardrails
- Primary: `cost_per_solved_usd`, `reReadCalls` (boomerang proxy).
- Guardrails: pass^k (no capability regression), 0 cache busts, archive losslessness (byte-exact for secret-free inputs), redaction parity with shell EPR.
- Determinism: identical input → identical sha8/receipt.

## 6. Verification Plan (no live spend)
1. Unit: `test/sawtooth/v3.test.ts` — threshold, head/tail anchors, archive lossless, minified cap, verifier fallback, offset hint, redaction, determinism.
2. Integration: `test/extension.test.ts` — ingest replacement, non-mutation, small/error pass-through.
3. Full suite + `tsc --noEmit`.
4. Replay: `scripts/replay-traces.ts` on fixtures with bulky reads (if present) to confirm 0 cache busts.

## 7. Decision Rule
- **ACCEPT** if suite green, tsc clean, replay shows 0 cache busts, and reduction >=40% on bulky reads with no pass^k regression.
- **REJECT** if boomerang reReadCalls materially raise $/solved on replay, or any cache monotonicity violation.
- **Results file:** `scripts/ab/results-iter6-readcap.jsonl` (append on measurement).
- **Deviations from plan:** replay-traces.ts is a loader library; used replay-fly-rafter.ts (real hindcast fixture, 94 turns, 3 models × 5 seeds) for the cache-monotonicity guardrail.
- **Verification (offline, \$0):** tsc --noEmit clean; full suite 418/418 pass (410 baseline + 7 reducer unit + 1 handler integration); fly-rafter replay wire issues = 0 across all policies (0 cache busts), costWinTransfers=true.
- **Verdict:** GUARDRAILS ACCEPT (ingest-time only, 0 cache busts, lossless archive, redaction parity, determinism). Primary \$/solved hypothesis on bulky-read traces INCONCLUSIVE pending a targeted A/B fixture (current hindcast fixture lacks >=16 KiB short-read cases); boomerang reReadCalls to be watched there.

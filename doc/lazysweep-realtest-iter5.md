# iter5 real-data verification — hotWindowTurns 8→4 (shipping lazysweep)

Offline, $0, deterministic. `scripts/realtest-hotwindow.ts` drives the **shipping
`VirtualPagingEngine`** (not a cost clone) over the **real 94-turn fixture**
`test/fixtures/hindcast-real-v3.jsonl` and verifies the two safety properties the
resident-token cost replay cannot confirm:

1. **Lossless round-trip on real data.** Every paged-out ref file on disk is a
   byte-exact `redactSecrets(...)` copy of real source material — both folded tool
   **outputs** and folded **call args** (codemode `code`, bash `command`, write
   `content`, edit `edits`; see `extractFoldableCallArg`). No prose, no corruption,
   no orphan refs. Recoverable verbatim via `read_ref`.
2. **wire == 0** (prefix-cache monotonicity) on the real gate, Qwen + Claude geometries.
3. **Recall churn** (indicative): later tool calls re-referencing an artifact key folded
   >10 steps earlier — the `read_ref` demand the cost replay does not bill.

## Result (94 turns, shipping engine)

| config | flush | wire | refs | lossless | orphan | recall | $Qwen | $Claude | peakK |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| stock-none | 0 | 0 | 0 | 0/0 | 0 | 0 | 1.578 | 5.259 | 292.6 |
| v4.2 fixed_horizon | 10 | 0 | 97 | 97/97 | 0 | 1 | 0.793 | 2.076 | 53.5 |
| v4.3 lazy hotWin8 (old) | 4 | 0 | 100 | 100/100 | 0 | 1 | 0.959 | 2.574 | 105.1 |
| **v4.3 lazy hotWin4 (NEW)** | 7 | 0 | 100 | **100/100** | 0 | 1 | **0.763** | **2.158** | 63.1 |
| v4.3 lazy hotWin2 | 15 | 0 | 93 | 93/93 | 0 | 1 | 0.680 | 1.714 | 53.7 |

- **100/100 lossless** at the adopted default; zero orphans/prose. The earlier "62 orphan"
  signal was a test bug (expected-set omitted nested codemode call-arg folds), not engine
  data loss — corrected by including `extractFoldableCallArg` source text.
- **wire == 0** at every config.
- **Recall demand = 1** across the whole session for every config → hotWin4 (7 flushes)
  does not explode `read_ref` churn; validates choosing 4 over the cheaper-but-busier 2.
- Costs reproduce `measure:offline` exactly: real Qwen 0.959→0.763 (−20.4%),
  Claude 2.574→2.158 (−16.2%).

## Gate
Wired into `npm run check` as `measure:realtest` (exits 1 on any wire issue, lossless
mismatch, or orphan ref). Full check: tsc 0 · npm test 404/0 · ratchet PASS · realtest PASS.

## Limitations
Real fixture is N=1 and post-paging (captured under curation); recall demand is indicative
(arg-key recurrence), cost is the primary metric. Same Tier-1 methodology as `measure:offline`.

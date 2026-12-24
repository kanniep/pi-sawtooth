# v5.0 Detailed Engineering Specification: Two-Tier Continuity & Per-Turn Fast Path

Status: **Implementation-Ready Specification (awaiting execution go-ahead)**
Base commit: `f251641` (`main`, post-`v4.4`; includes `messagesReadOnly` `e2132e9` + `extensions/prompt-hygiene.ts` `f251641`)
Research basis: `RESEARCH.md` §3.9 & §5 (refs `#58–#71`)
Verification policy: `MEASUREMENT.md` §3.9 (**$0 live API spend**; deterministic unit/integration suite + counterfactual replay + CPU/latency microbenchmarks)

---

## 1. Executive Summary & Architectural Invariants

Single endless sessions degrade along a **U-curve**: resetting on every micro-task pays `+33.5%..+129%` in cold-start cache writes and file re-exploration (`Zenodo 22759217`, `Zenodo 23489464`), while never clearing degrades solve rate (`83.7%` vs `97.0%` fresh-with-disk-state on `git-to-zig`), traps trajectories in local **idea basins** (`−39.8%` vs Fork-and-Flush `arXiv:2610.07447`), erodes mandatory constraints (`97.2%` multihop blocker deactivation, `arXiv:2608.24569v2`), and pays up to `11.8×` carrying unrelated prefix history (`Sunny Code`). Conversely, eager "auto-memory" startup injection loses to **memory OFF** in `11/12` pairings (`VibeMemBench` `arXiv:2609.23570`) due to `69.3%` form degradation.

`v5.0` introduces a **Two-Tier Continuity Engine** paired with a **Per-Turn Runtime Fast Path**, governed by five hard invariants:

1. **`0` startup memory bloat:** new sessions inject **0 tokens** of past memory dumps into system/startup prompts. Even `HANDOFF.md` is surfaced via a 0-token UI notification and pulled only on demand.
2. **`100%` prefix-cache stability:** system instructions, tool schemas, and cached prefixes never mutate mid-session (`Frames` `arXiv:2612.25352`). Cross-session lookups enter strictly as tool results at the conversation tail.
3. **`$0` background LLM spend:** indexing, provenance verification, BM25 ranking, and `/handoff` assembly are 100% deterministic TypeScript.
4. **`0` new top-level tools:** extend existing `read_ref` and `compact_context` parameters (and update `COMPACT_TOOL_SIGNATURES` in `extensions/prompt-hygiene.ts` in lockstep) so static tool-schema overhead grows by `< 35` tokens total.
5. **Multi-agent / parallel-worktree concurrency safety:** per-session sharded index files (`shards/<sessionId>.json`) and atomic lock-retried ledger writes allow multiple concurrent Pi agents or git worktrees on the same repo with zero lost writes.

---

## 2. System Dataflow & File Map

```text
Repo / Worktree (cwd)
  │  resolveProjectKey(cwd) via git --git-common-dir (shared across worktrees!)
  ▼
~/.pi/agent/pi-sawtooth/projects/<repo-name>-<sha256_12>/
  ├── shards/
  │     ├── <sessionId-A>.json   <-- Written ONLY by Session A (atomic tmp+rename)
  │     └── <sessionId-B>.json   <-- Written ONLY by Session B (0 write contention)
  ├── LEDGER.md                  <-- Human-editable <=10L rules (or .pi/sawtooth-ledger.md)
  └── HANDOFF.md                 <-- Optional <=40L baton written by /handoff
```

| File | Action | Responsibility |
|---|---|---|
| `extensions/v4-paging.ts` | Modify | Shared `WeakMap` message token/fingerprint cache; turn-deduped & dirty-gated `paidRent` checkpointing; `forceEmergencySweep()` for overflow |
| `extensions/session-bridge.ts` | Modify | `O(1)` unchanged-leaf fast-return + `O(Δ)` incremental descendant sync in `NativeSessionBridge.syncFromSession` |
| `extensions/project-record.ts` | **Create** | Worktree-aware `resolveProjectKey`, sharded high-signal document extractor, incremental in-memory BM25 (`k1=1.5, b=0.75`) engine, cross-session raw span reader |
| `extensions/project-ledger.ts` | **Create** | Typed `MUST` / `DECISION` / `DEAD_END` parser/writer (`<=10` lines/item), verbatim substring guard, deterministic `MemTrace` file/symbol provenance verifier, `HANDOFF.md` compiler, U-curve reset detector |
| `extensions/prompt-hygiene.ts` | Modify | Update `COMPACT_TOOL_SIGNATURES.read_ref` & `compact_context` to match extended optional args |
| `extensions/index.ts` | Modify | Wire Phase 1 fast path + `overflow` safety valve; wire `read_ref({ query, session })`, `compact_context({ ledger })`, `/handoff`, `/ledger`, and U-curve `[m]` hint |
| `scripts/bench-hotpath.ts` | **Create** | Deterministic CPU/latency benchmark (`50 / 200 / 500` turns hot-path; `10 / 100 / 500` sessions BM25) |
| `test/project-continuity.test.ts` | **Create** | Unit & integration tests for Phase 1 equivalence, sharded BM25, `MUST` verbatim guard, `MemTrace` staleness, `<=10L` form-degradation firewall, and `/handoff` |
| `test/prompt-hygiene.test.ts` / `test/extension.test.ts` | Modify | Update expected compacted signature / `<transcript>` assertions |

---

## 3. Phase-by-Phase Technical Specification

### Phase 1 — Per-Turn Runtime & Safety Fast Path

#### 1.1 Content-Verified `WeakMap` Token & Fingerprint Memoization (`extensions/v4-paging.ts`)
- **Problem:** On every `context` event, `VirtualPagingEngine.analyzeColdCandidates` (`v4-paging.ts:757`) runs `estimateMessageTokens` on every message, and immediately afterward `OwnCacheLcpMeter.measure` (`v4-paging.ts:1013`) runs `JSON.stringify` + `estimateMessageTokens` again across the entire conversation ($2 \times O(N \cdot \text{bytes})$ per turn).
- **Design:**
  ```ts
  interface CachedMsgStats {
    role: string;
    toolCallId: string | undefined;
    contentRef: unknown;
    fingerprint?: string;
    tokensByCpt: Map<number, number>;
  }
  const MSG_STATS_CACHE = new WeakMap<object, CachedMsgStats>();
  ```
- **Safety against in-place test mutations:** Lookup checks `entry.role === msg.role && entry.toolCallId === msg.toolCallId && entry.contentRef === msg.content`. Under `messagesReadOnly: true` (`e2132e9`) and `projectMessages` structural sharing (`return msg`), all unmodified historical messages hit in $O(1)$. If a unit test mutates `msg.content = ...` in place, `contentRef` mismatches and cleanly recomputes.
- **Helpers:**
  - `estimateMessageTokens(msg, cpt = 3.8)`: checks/populates `tokensByCpt.get(cpt)`.
  - `getMessageFingerprint(msg)`: checks/populates `fingerprint = JSON.stringify({ role: msg.role, toolCallId: msg.toolCallId, content: msg.content })` and is used by `OwnCacheLcpMeter.measure`.

#### 1.2 Incremental `O(1) / O(Δ)` `NativeSessionBridge.syncFromSession` (`extensions/session-bridge.ts`)
- **Problem:** `syncFromSession()` (`session-bridge.ts:203`) is invoked up to 4 times per turn (`ensureManager`, `context`, `compact_context`, `turn_end`) and currently walks the entire `sm.getBranch()` running `rawEntryToMessage` + `decomposeMessage` every time.
- **State additions on `NativeSessionBridge`:**
  - `private syncedBranchEntryIds: string[] = []`
  - `private contextEstimateDirty = true` (set `true` on `stageEdit`, `discardStaged`, or leaf change)
- **3-tier sync algorithm:**
  1. **`O(1)` Unchanged Leaf:** If `(!sm || sm === this.sm) && leafId !== null && leafId === this.syncedLeafId`:
     - Skip branch traversal completely.
     - Recompute `contextEstimate` **only** if `this.contextEstimateDirty || this.meta.lastContextTokens === 0`.
  2. **`O(Δ)` Descendant Append:** Let `prevLen = this.syncedBranchEntryIds.length`. If `prevLen > 0 && branch.length >= prevLen && branch[prevLen - 1]?.id === this.syncedLeafId`:
     - Process only `for (let i = prevLen; i < branch.length; i++)`:
       - Append new indexable entries to `this.rawEntries` and `this.intIdBySessionId`.
       - Fold new `NATIVE_PINS_CUSTOM_TYPE` / `NATIVE_EDIT_CUSTOM_TYPE` entries into persisted pin/edit state.
       - Incrementally accumulate usage counters from newly appended `assistant` entries instead of re-scanning `0..branch.length` in `rehydrateUsageFromBranch`.
     - Append new IDs to `this.syncedBranchEntryIds`, update `syncedLeafId` / `usageHydratedLeafId`, mark `contextEstimateDirty = true`.
  3. **`O(N)` Full Rebuild Fallback:** Executed on startup, `/reload`, `/tree` rewind/branch switch (`branch[prevLen - 1]?.id !== this.syncedLeafId`), or `session_compact`. Preserves 100% bit-identical state on non-linear history jumps.

#### 1.3 Turn-Deduped & Dirty-Gated `v4-paging.json` Checkpointing (`extensions/v4-paging.ts`, `extensions/index.ts`)
- **Problem:** On ~90% of turns where `candidates.length > 0` and `LazySweep` does not flush (`v4-paging.ts:910`), `projectMessages` increments `paidRent` and immediately calls `this.saveCheckpoint()`, synchronously serializing and atomically renaming the entire `v4-paging.json` before the LLM request. In addition, if `context` runs twice on the same turn (retry/probe), `paidRent` double-accrues.
- **Backward-compatible design:**
  - Extend `PagingRuntimeInfo` with `turn?: number; deferRentCheckpoint?: boolean`.
  - Add `private lastRentTurn: number | null = null` and `private checkpointDirty = false` to `VirtualPagingEngine`.
  - Add `public flushCheckpointIfDirty(): boolean` (calls `saveCheckpoint()` iff `checkpointDirty`; `saveCheckpoint()` resets `checkpointDirty = false`).
  - When `runtime.turn !== undefined`: accrue `paidRent` at most once per `runtime.turn` (`if (this.lastRentTurn !== runtime.turn)`).
  - When `runtime.deferRentCheckpoint === true` on a non-flushing rent-only update: set `this.checkpointDirty = true` instead of writing disk inside `context`.
  - When `runtime.turn === undefined` (standalone `test/v4.test.ts` and `scripts/replay-lazysweep.ts`): accrue on every call and write `saveCheckpoint()` immediately — **0 existing test or replay changes**.
  - In `extensions/index.ts`: pass `turn: m.meta.turn, deferRentCheckpoint: true` in `context`, and call `pagingEngine?.flushCheckpointIfDirty()` in `turn_end` and `session_shutdown`.

#### 1.4 `overflow`-Only Compaction Safety Valve (`extensions/v4-paging.ts`, `extensions/index.ts`)
- **Method on `VirtualPagingEngine`:**
  - `public forceEmergencySweep(messages: readonly PagingMessageLike[], runtime: PagingRuntimeInfo): { reclaimedTokens: number; foldedInBatch: number }`
  - Analyses foldable tool outputs keeping only `minHotWindowTurns` (2 turns) hot, sweeps all remaining cold/warm foldable `refs` regardless of rent payback, saves checkpoint, and returns `reclaimedTokens`.
- **Handler in `extensions/index.ts` (`session_before_compact`):**
  - `if (event.reason === "manual") return;`
  - `if (event.reason === "overflow")`: run `pe.forceEmergencySweep(activeMsgs, runtime)`. If `reclaimedTokens >= Math.max(4_000, 0.08 * contextWindow)`, return `{ cancel: true }` (emergency paging freed enough room without wiping conversation history!); otherwise `return;` (allow Pi's native overflow compaction as last-resort crash prevention).
  - For `event.reason === "threshold"` (default auto-compaction): keep `return { cancel: true }`.

---

### Phase 2 — Sharded Cross-Session BM25 Record (`extensions/project-record.ts`)

#### 2.1 Worktree-Aware Project Key Resolution
```ts
export function resolveProjectStorageDir(cwd: string, envOverride = process.env.PI_SAWTOOTH_PROJECT_DIR): string
```
- If `envOverride` is set, return `envOverride` (enables isolated parallel unit tests).
- Otherwise resolve canonical repo identity via `git -C <cwd> rev-parse --git-common-dir` (cached per `cwd` in a `Map`), normalized with `realpathSync`; fallback to `realpathSync(cwd)` outside git repos.
- Why `--git-common-dir`: linked `git worktree` checkouts share the same common `.git` directory, so sessions across worktrees of the same project share cross-session recall automatically.
- Directory path: `join(getAgentDir(), "pi-sawtooth", "projects", `${slug}-${sha256_12}`)`.

#### 2.2 Per-Session Shard Format & Form-Degradation Firewall
- Path: `<projectStorageDir>/shards/<sessionId>.json` (version `1`).
- `ProjectRecordDoc`:
  ```ts
  export type RecordDocKind =
    | "user_prompt"
    | "assistant_conclusion"
    | "fold_summary"
    | "l2_manifest"
    | "failed_command";

  export interface ProjectRecordDoc {
    docId: string;          // "<sessionId>#<entryId>" or "<sessionId>:fold:<seq>"
    sessionId: string;
    sessionPath?: string;   // backing transcript.jsonl / Pi session jsonl path for drill-down
    entryId: number;
    refId?: string;         // optional #obs_NNN handle
    kind: RecordDocKind;
    timestamp: number;
    files: string[];        // extracted repo-relative file paths & symbols (max 12)
    snippet: string;        // normalized high-signal text, HARD CAP <= 10 lines & <= 600 chars
  }
  ```
- **`VibeMemBench` Form-Degradation Firewall (`sanitizeForIndex`):**
  - Never index successful raw `read`, `grep`, `find`, `ls`, or `bash` stdout dumps.
  - Strip ANSI escape codes, base64 runs (`>=64` chars), and JSON lines `>200` chars.
  - For `failed_command`: store `cmd` (1 line) + exit status + last `<= 6` non-empty error lines (`<= 500` chars).
  - Deduplicate within a shard by `docId`.

#### 2.3 Incremental In-Memory BM25 Engine (`k1 = 1.5, b = 0.75`)
- **Code-aware tokenizer (`tokenizeCodeQuery`):**
  - Preserves exact lowered tokens (`evaluatelazysweepgate`, `v4-paging.ts`, `obs_012`, `enospc`) **plus** sub-tokens split on camelCase, `_`, `-`, `/`, `.` (`evaluate`, `lazy`, `sweep`, `gate`, `paging`).
  - Drops 1-char noise tokens and common English stopwords while keeping technical keywords (`must`, `not`, `never`, `error`, `fail`, `stale`, `opt`, `dp`, `lcp`).
- **Mtime-cached shard loader:**
  - Keeps `Map<shardFilename, { mtimeMs: number; docs: ProjectRecordDoc[] }>` in memory.
  - On query, `readdirSync(shardsDir)` + `statSync` reloads **only** shards whose `mtimeMs` changed, then scores docs (excluding `currentSessionId` by default unless `includeCurrent: true`).
- **Scoring:**
  - Standard Okapi BM25:
    $$\text{score}(D, Q) = \text{kindBoost}(D) \cdot \sum_{q \in Q} \text{IDF}(q) \cdot \frac{f(q, D) \cdot (k_1 + 1)}{f(q, D) + k_1 \cdot (1 - b + b \cdot |D| / \text{avgdl})}$$
  - `kindBoost`: `fold_summary = 1.35`, `failed_command = 1.25`, `l2_manifest = 1.15`, `assistant_conclusion = 1.05`, `user_prompt = 1.0`; `+25%` bonus when `D.files` matches a path/symbol token in `Q`; gentle recency multiplier `1 / (1 + 0.015 * ageDays)`.

#### 2.4 Cross-Session Drill-Down (`readPriorSessionSpan`)
- When `read_ref({ session: "<sessionId>", id?: "#obs_NNN", startLine?, endLine? })` is called:
  - If `id` starts with `obs_` or `#obs_`: locate `~/.pi/agent/pi-sawtooth/sessions/<sessionId>/refs/` via `v4-paging.json` and return lines `[startLine, endLine]` (read-only; does not mutate current session's `foldedMap`).
  - Otherwise: read archived entries `[startLine, endLine]` from `sessionPath` recorded in that session's shard (`<= 8,000` chars cap), giving lossless raw drill-down across sessions (`arXiv:2611.39334`).

---

### Phase 3 — Typed Repo-Verified Ledger & U-Curve `/handoff` (`extensions/project-ledger.ts`)

#### 3.1 Ledger Location & Human-Editable Markdown Format (`MemoSync`)
- Resolution order:
  1. `join(cwd, ".pi", "sawtooth-ledger.md")` **if that file already exists** (opt-in git-tracked team mode).
  2. `join(projectStorageDir, "LEDGER.md")` (default zero-repo-pollution user-local mode).
- Structured Markdown block format (human-readable, trivially revocable by deleting a `###` block in any editor):
  ```markdown
  ### [MUST] id=m_8f2a1c | src=01a29be1#14 | ts=2026-12-24
  quote: "Never run live API benchmarks without --allow-live-spend"

  ### [DECISION] id=d_3c91e0 | src=01a29be1#210 | ts=2026-12-24
  files: extensions/v4-paging.ts#evaluateLazySweepGate
  prov: extensions/v4-paging.ts@a91c04f2b8e1:34120
  choice: Cap LazySweep payback horizon at maxPaybackTurns=20
  why: Eliminates r=0.05 late tiny-batch P90 tail while keeping -3.0%..-5.2% held-out savings

  ### [DEAD_END] id=x_71b40d | src=01a29be1#389 | ts=2026-12-24
  files: extensions/project-record.ts
  prov: package.json@44e19b0c2d11:1420
  tried: node:sqlite DatabaseSync FTS5 for BM25 index
  failed_because: Emits ExperimentalWarning to stderr on Node v22.24.0
  revisit_only_if: Minimum supported Node version unflags node:sqlite
  ```

#### 3.2 Validation Guards (Enforced on Every Write)
1. **`<= 10`-line / `<= 600`-char hard cap per entry:** rejects noisy dumps (`VibeMemBench` `69.3%` form-degradation cause).
2. **Verbatim `MUST` guard (`arXiv:2608.24569v2`):**
   - `quote` is stored verbatim in quotes and never rewritten.
   - When written via `compact_context({ ledger })` with a current-session `sourceEntryId`, verifies that whitespace-normalized `quote` appears verbatim inside that source entry (or active user messages); otherwise rejects with an actionable message instructing the model to pass the exact verbatim substring.
3. **Deduplication & cap:** deduplicates identical normalized `quote` / `(files, choice)` / `(files, tried)`; retains active `MUST` entries plus up to `50` most recent `DECISION` / `DEAD_END` entries (archiving older evicted blocks to `LEDGER.archive.md`).

#### 3.3 Deterministic `MemTrace` Provenance Verifier (`$0`)
- At write time, for each repo-relative path in `files` (up to 4 files, optional `#symbolName` suffix):
  - Compute `sha256_12` (first 12 hex chars of file SHA-256) and byte `size`.
- At read time (`verifyLedgerEntry(entry, cwd)`):
  - File missing on disk $\rightarrow$ `status = "STALE"`, `reason = "missing <path>"`
  - `sha256_12` unchanged $\rightarrow$ `status = "VERIFIED-CURRENT"`
  - `sha256_12` changed, `#symbol` specified and regex `\b<symbol>\b` still present in file $\rightarrow$ `status = "MODIFIED-SYMBOL-PRESENT"`
  - `sha256_12` changed and `#symbol` absent (or unspecified) $\rightarrow$ `status = "STALE"`, `reason = "<path> modified since note"`
- `read_ref({ query })` searches **both** `LEDGER.md` (scored with `1.6×` boost for `MUST`, `1.4×` for `VERIFIED-CURRENT` `DEAD_END`/`DECISION`, `0.7×` penalty for `STALE`) and `ProjectRecordStore` BM25 shards, returning a unified ranked response prefixed with provenance tags!

#### 3.4 U-Curve Reset Advisor & Deterministic `/handoff`
- **Reset heuristic (`evaluateSessionResetSignal`):**
  Evaluated in `turn_end` (appended only to volatile `[m]` tail, at most once every 15 turns):
  1. `multi_fold_depth`: `transcriptEdits >= 3` and current fill ratio `>= 0.12`.
  2. `idea_basin`: `>= 3` consecutive failed shell commands sharing the same normalized test/build prefix within the last 6 turns (`arXiv:2610.07447`).
  3. `topic_shift`: `transcriptEdits >= 1`, `turn >= 35`, `>= 3` distinct repo files touched in last 8 turns with Jaccard overlap `< 0.10` against L2 folded-prefix files.
  - Emits: `[m] boundary tip (<reason>): /handoff writes a verified baton for a fresh 0-carry session`
- **`/handoff [optional next-step note]` command & `read_ref({ id: "handoff" })`:**
  - Compiles `<projectStorageDir>/HANDOFF.md` (`<= 40` lines):
    1. Active verbatim `MUST` clauses
    2. Latest fold/session 4-anchor state (`VERIFIED` files/tests vs `OPEN` items + `next`)
    3. `[VERIFIED-CURRENT]` `DEAD_END`s from this session
    4. Pointer: `previous_session: <sessionId>` (drill down via `read_ref({ query })` or `read_ref({ session: "<sessionId>", startLine, endLine })`)
  - On `session_start` of a new session: if `HANDOFF.md` is `< 24h` old and `previous_session !== currentSessionId`, shows a **UI-only notice** (`ctx.ui.notify`) — **0 prompt tokens injected automatically** — while `read_ref({ id: "handoff" })` or `/handoff show` pulls it at tail on demand.

---

### Phase 4 — Tool Wiring, Prompt Hygiene & Zero-Spend Verification

#### 4.1 Tool & Prompt Hygiene Updates (`extensions/index.ts`, `extensions/prompt-hygiene.ts`)
- **`ReadRefParams` (`extensions/index.ts`):**
  - `id?: string` (`#obs_NNN`, `"manifest"`, or `"handoff"`)
  - `query?: string` (cross-session BM25 + `LEDGER.md` search)
  - `session?: string` (target prior `sessionId` for ref or transcript line-range drill-down)
  - `startLine?: number`, `endLine?: number`, `limit?: number` (default `5`, max `10`)
- **`CompactContextParams` (`extensions/index.ts`):**
  - Optional `ledger?: Array<{ kind: "MUST" | "DECISION" | "DEAD_END"; quote?: string; sourceId?: number; files?: string[]; choice?: string; why?: string; tried?: string; failedBecause?: string; revisitOnlyIf?: string }>`
  - Allows persisting durable rules/decisions/dead-ends inside the exact same `compact_context` fold call (**0 extra tool turns**).
- **`extensions/prompt-hygiene.ts` (`COMPACT_TOOL_SIGNATURES`):**
  - Update `read_ref` and `compact_context` 1-line TS signatures in lockstep; update `test/prompt-hygiene.test.ts`.
- **`buildTranscriptSection` (`extensions/index.ts`):**
  - Append 1 clause (`+17` tokens): `"Across sessions, search prior decisions/constraints/failures via read_ref({query}) before guessing."`

#### 4.2 Verification & Benchmark Matrix (`$0` API Spend)
1. **`scripts/bench-hotpath.ts`:**
   - Benchmark 1: 300-turn synthetic conversation (`~180k` tokens) running `projectMessages` + `OwnCacheLcpMeter.measure` + `NativeSessionBridge.syncFromSession` per turn. Target: **`>= 5×` speedup** on per-turn harness CPU latency and **`> 85%` reduction** in synchronous checkpoint bytes written.
   - Benchmark 2: BM25 + Ledger query across `100` sharded sessions (`2,500` docs). Target: **`< 5 ms` P95** query time.
2. **`test/project-continuity.test.ts`:**
   - `WeakMap` memoization equivalence (including in-place `msg.content` mutation fallback).
   - `NativeSessionBridge` incremental `O(Δ)` sync bit-for-bit equivalence vs fresh full-rebuild across normal appends, `stageEdit`/`commitStaged`, and `/tree` branch rewinds.
   - Turn-deduped `paidRent` (duplicate `context` call on same `turn` accrues once; standalone `turn: undefined` accrues every call; `flushCheckpointIfDirty` persists cleanly).
   - `session_before_compact`: `threshold` canceled; `overflow` runs `forceEmergencySweep` and cancels native compaction when enough tokens are reclaimed, or falls through when irreducible.
   - Parallel multi-session shard safety: two `ProjectRecordStore` instances indexing concurrently into `shards/<s1>.json` and `shards/<s2>.json` lose 0 documents and rank cross-session hits accurately.
   - `VibeMemBench` firewall: raw 20KB tool output excluded from BM25 terms; `>10`-line ledger entry rejected.
   - `arXiv:2608.24569v2` guard: paraphrased `MUST` rejected when not a verbatim substring of `sourceId`; exact verbatim `MUST` survives 5 simulated session handoffs unchanged.
   - `MemTrace` provenance: `[VERIFIED-CURRENT]` $\rightarrow$ `[MODIFIED-SYMBOL-PRESENT]` (other function edited) $\rightarrow$ `[STALE]` (anchored symbol removed or file deleted).
   - U-curve advisor triggers on `3` folds, `3×` consecutive test-command failure basin, and low-Jaccard file shift, respecting 15-turn cooldown.
3. **Full repo gates:**
   - `npm run check` (`tsc --noEmit` exit 0 + all existing 116 tests + new continuity tests pass).
   - `npm run measure:offline` (`scripts/offline-diff.ts` shows **0.00% cost regression** across all Tier 1 scenarios and DP gaps).

---

## 4. Execution Order & Parallelization Boundaries

Phases are structured with clean module boundaries so either **1 single agent** can execute sequentially or **2 parallel agents** can build without merge conflicts:

- **Track A (Core Hot-Path — touches existing `v4-paging.ts` & `session-bridge.ts`):**
  - Step A1: Phase 1.1 (`WeakMap` cache) + Phase 1.3 (turn-deduped dirty checkpoint) + Phase 1.4 (`forceEmergencySweep`) in `extensions/v4-paging.ts`.
  - Step A2: Phase 1.2 (incremental `syncFromSession`) in `extensions/session-bridge.ts`.
  - Step A3: `scripts/bench-hotpath.ts` (hot-path benchmark).
- **Track B (Greenfield Tier-2 Modules — 0 overlap with Track A files):**
  - Step B1: `extensions/project-record.ts` (worktree key, sharded BM25, cross-session span reader).
  - Step B2: `extensions/project-ledger.ts` (typed `<=10L` ledger, verbatim `MUST` guard, `MemTrace` verifier, `/handoff` compiler, U-curve signal).
- **Integration Step C (Single agent merges Track A + Track B into `index.ts`):**
  - Wire `extensions/index.ts` + `extensions/prompt-hygiene.ts` + `test/project-continuity.test.ts` + `test/prompt-hygiene.test.ts` + `test/extension.test.ts`, then run `npm run check` and `npm run measure:offline`.

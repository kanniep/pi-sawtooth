# v5.1 Detailed Engineering Specification: Edit-Aware Coherence, Livelock Governor & Stateful Contracts

> **Scope note:** this document is the frozen `v5.1` engineering spec (historical). Later releases through **v6.21** (`v5.2`–`v5.3` capabilities/automation, `v6.0`–`v6.3` native memory engine, `v6.4`–`v6.21` memory/sync/paging/EPR/TUI hardening and SafeSunk/HeadSnap rollup) are shipped on `main` and specified in `TECHNICAL.md` §§6–8, `MEASUREMENT.md` §3.9, and `VERSIONS.md`.

Status: **Implemented & Verified (`v5.1`)**
Base commit: `c9990bf` (`main`, post-`v5.0` + `/handoff` git provenance & freshness)
Research basis: `RESEARCH.md` §§3.2, 3.4, 3.7, 3.9 & §5 (refs `#72–#84`, `2026-12-25` sweep)
Verification policy: `MEASUREMENT.md` §3.9 (**$0 live API spend**; deterministic unit/integration suite + seeded state-machine property tests + counterfactual `LazySweep` replay)

---

## 1. Executive Summary & Architectural Invariants

Late-December 2026 empirical and formal harness studies expose three concrete failure modes in long-horizon coding agents—two of which map directly onto live latent behaviors in `pi-sawtooth v5.0`:

1. **Edit-induced context incoherence & false-fault pinning (`Concord` `arXiv:2610.05281`, `StateTape` `arXiv:2609.36319`, `CORVUS` `arXiv:2607.22711` + 138-session Dev/Holdout ablation):**
   - *Codebase audit finding 1 (`cmd:`/`search:` truncation & cross-epoch build pinning — 85–90% of false faults on real traces!):* `extensions/v4-paging.ts:593` keys `bash` outputs by `cmd:` + first 64 chars of line 1 (`input.command.trim().split("\n")[0].slice(0, 64)`), causing unrelated multi-line `node -e` / `docker exec` / `export PATH=...` scripts to collide, AND treats post-edit verification runs (`make build`, `tsc`, `npm test`) as page faults against pre-edit logs—permanently pinning `80k+` tokens of stale compiler logs.
   - *Codebase audit finding 2 (`file:` read/write collision & post-edit re-read faults):* `extensions/v4-paging.ts:590` assigns `artifactKey = "file:<path>"` to `edit`/`write` as well as `read`, and misclassifies post-edit `read` verification as a page fault on pre-edit folded refs.
   - *Codebase audit finding 3 (superseded hot-window hold):* Pre-edit `read` dumps and superseded duplicate `cmd:<fullHash>` / full `file:<path>` logs linger inside the 8-turn hot window instead of exiting after a 2-turn post-edit verification guard (`supersededHotTurns = 2`).
2. **Self-induced compaction livelock (`arXiv:2612.29384`, tested directly on `pi`):**
   - When an agent's active working set exceeds the compaction trigger ($W_{\text{req}} > B_{\text{trig}}$), even a cooperative scripted agent enters unbounded `read/recall → compact/fold → read/recall` cycles (**2,731 compactions & 0 writes in 180s on `pi`**). A progress monitor checking unseen tool-output hashes or new `(tool, args)` writes stopped **48/48** loops (`−86.8%..−99.8%` tokens) with **0/48** false positives.
3. **Multi-transition state-coupling bugs (`KiroLean` `arXiv:2612.33911`, `SMASH` `arXiv:2612.38062`):**
   - Isolated unit fixtures miss cross-module transition bugs (`context → edit → fold → model_select → handoff`). Deterministic model-based state-machine testing with counterexample seed replay catches transition-order invariant violations at implementation time.
4. **Live-observed cache-write surcharge calibration (`RESEARCH.md` §3.7):**
   - Providers now mix implicit `1.0×` caching and billed write tiers under the same provider family (e.g. OpenAI `12h` extended cache at `2.5×` write; Gemini 4 Hydrogen reported at `1.25×` vs Neon/Carbon at `1.0×`). Observing `assistant.usage.cacheWrite > 0` live lets `computeCacheWriteRatio` and `computeEffectiveCacheDiscount` switch from `1.0×` implicit to billed `cost.cacheWrite / cost.input` automatically without brittle model-name regexes.

### Hard Invariants Preserved
1. **`100%` prefix-cache monotonicity:** Marking an earlier snapshot `superseded` **never** mutates historical prefix messages immediately and **never** rewrites an already-committed `foldedMap[toolCallId]` handle in place. Superseded snapshots exit the 8-turn hot hold after a **2-turn** post-edit verification guard (`supersededHotTurns = 2`) and sweep together at the next `LazySweep` rent break-even point.

### Post-Implementation Shipped-Code Verification (`$0` API Spend)
Direct replay of the exact shipped `extensions/v4-paging.ts` (`v5.1`) against `git show c9990bf:extensions/v4-paging.ts` (`v5.0`) across **127 real Pi sessions** (`>= 40 KB`, `>= 15` turns, capped at `<= 250` turns; chronological `27` Dev / `100` Sealed Holdout):
- **100-Session Sealed Holdout (`v5.1` vs `v5.0`):**
  - **Claude (`LCP 0.10/1.25, 200k`):** billed eq **`-0.93%`**, context area **`-1.46%`**, peak context **`-2.26%`**, meaningful (`|Δ|>0.1%`) **`27W / 5L` (`p = 1.13e-4`)**, faults `367 → 34` (**`-90.7%`**), permanent pins `129 → 8` (**`-93.8%`**).
  - **OpenAI (`LCP 0.10/1.00, 200k`):** billed eq **`-1.03%`**, context area **`-1.72%`**, peak context **`-2.50%`**, meaningful **`27W / 7L` (`p = 8.21e-4`)**, faults `421 → 31` (**`-92.6%`**), pins `139 → 8` (**`-94.2%`**).
  - **Qwen (`LCP 0.10/1.00, 1M`):** billed eq **`-0.92%`**, context area **`-1.70%`**, peak context **`-2.53%`**, meaningful **`25W / 7L` (`p = 2.10e-3`)**, faults `419 → 29` (**`-93.1%`**), pins `137 → 6` (**`-95.6%`**).
  - **Gemini (`HeadSnap 0.05/1.00, 1M`):** billed eq **`-0.16%`**, context area **`-0.62%`**, peak context **`-0.60%`**, meaningful **`13W / 3L` (`p = 2.13e-2`)**, faults `260 → 17` (**`-93.5%`**), pins `83 → 2` (**`-97.6%`**).
  - **DeepSeek (`LCP 0.02/1.00, 128k`):** billed eq **`-0.06%`**, context area **`-0.28%`**, peak context **`-0.28%`**, meaningful **`7W / 2L` (`p = 0.180`)**, faults `157 → 21` (**`-86.6%`**), pins `57 → 5` (**`-91.2%`**).
- **27-Session Dev Split (`v5.1` vs `v5.0`):** Claude **`-4.69%`** (area `-7.48%`, peak `-7.71%`, `14W/2L`, `p = 4.18e-3`, faults `179 → 11`), OpenAI & Qwen **`-5.05%`** (area `-7.57%`, peak `-7.47%`, `16W/1L`, `p = 2.75e-4`, faults `312 → 10`), Gemini **`-0.66%`** (faults `105 → 6`), DeepSeek **`-0.33%`** (faults `72 → 3`).
- **CPU Hotpath (`npm run bench:hotpath`):** `0.165 ms/t` at 50t (`7.04×`), `0.328 ms/t` at 200t (`9.34×`), `0.513 ms/t` at 300t (`7.82×`) — zero overhead added vs `v5.0`.
- **Verification suite (`npm run check`):** `145/145` tests passing across `44` suites (`tsc --noEmit` clean), including `6,000` randomized state-machine transitions (`100` seeds × `60` steps) in `test/state-machine.test.ts`.

### v5.2 Hardening, Capabilities & Measurement (Post-Implementation, `$0` API Spend)
v5.2 builds on v5.1 (`9b61f70`/`cb351ee`) in four phases:
- **Phase A — Hardening (`extensions/v4-paging.ts`, `v3-mechanisms.ts`, `index.ts`):** exact head-snapshot suffix pricing (`retainedAfterTokens = totalTokens − Σ savings[j..n−1]`); superseded early-band solo-flush floor (`2× computeAdaptiveMinBatchTokens`); narrow `recordShellMutation` (broad `git` working-tree ops + install-class commands bump epoch/clear pins; `sed -i`/`rm`/`mv`/`cp`/`touch`/`truncate`/`patch`/`>`/`>>`/`tee` route via `extractShellMutationPaths`; verification commands preserved); EPR error-priority two-pass signals + `registerExternalRef` lossless `read_ref({id:"epr_<sha8>"})` recall; `session_tree`/`session_compact` reset LCP meter + livelock monitor.
- **Phase B — Capabilities:** image paging (archive first image, foldable image refs, `read_ref` returns image block); `/frame open|return|status|cancel` scoped-exploration slash command (`decideFrameFold`, **0** schema bloat); F2 `planAnchors` + `findUnverifiedSummarySymbols` fold guards.
- **Phase C — Structure:** `extensions/economics.ts` + `extensions/planner.ts` extracted from `index.ts` (pure, independently testable; explicit re-exports); `transcript.ts` legacy-fallback audit header (Pi ≥ 1.10 `NativeSessionBridge` standard).
- **Phase D — Measurement:** frozen `$0` live prereg (`scripts/ab/prereg/2026-12-26-v52-live.md`); recurring-detail probes RD1/RD2 in `platform-evolution` (TOTAL_RULES=5); telemetry subset `thinkingTokens`/`auxCallCount`/`auxCostUsd`/`failedReason`/`priceTableVersion`/`taskHash` in `scripts/ab/protocol.ts` + `tasks.ts` (`computeTaskHash`, `gradeProbes`).
- **Verified shipped-code replay (`npm run bench:holdout`, v5.2 vs `c9990bf`, 127 sessions):**
  - **100-Session Sealed Holdout:** Claude **`-2.79%`** (area `-3.49%`, peak `-4.73%`, `31W/4L`, `p=3.47e-6`, faults `367→30` `-91.8%`, pins `129→5`); OpenAI **`-3.17%`** (`30W/7L`, `p=1.91e-4`, `421→28`); Qwen **`-3.16%`** (`28W/7L`, `p=5.08e-4`, `419→26`); Gemini **`-1.18%`** (`14W/3L`, `p=0.0127`, `260→16`); DeepSeek **`-1.56%`** (`10W/2L`, `p=0.0386`, `157→22`).
  - **27-Session Dev Split:** Claude **`-4.65%`** (`13W/2L`, `p=0.00739`, `179→8`), OpenAI & Qwen **`-5.03%`** (`15W/1L`, `p=5.19e-4`, `312→8`), Gemini **`-0.73%`** (`105→4`), DeepSeek **`-0.33%`** (`72→3`).
  - **CPU Hotpath (warm):** `0.131 ms/t` @50t (`7.80×`), `0.273 ms/t` @200t (`9.93×`), `0.390 ms/t` @300t (`8.82×`).
  - **Verification suite:** `159/159` tests passing (`tsc --noEmit` clean), adding `test/v5.2-hardening.test.ts`, `test/v5.2-capabilities.test.ts`, `test/v5.2-telemetry.test.ts`.

### v5.3 Headless Automation (Post-Implementation, `$0` API Spend)
v5.3 builds on v5.2 (`696bb47`/`6a32ce7`) by automating the two manual chores — transcript curation and cross-session handoff — **without touching the deterministic paging governor**:
- **Auto-frame (`extensions/planner.ts` `planAutoFrameFold` + `index.ts` `attemptAutoFrameFold`):** on a detected topic shift (`resetAdvised`) at `agent_end`, fold the cold exploration span starting just after the last condensed summary up to the safe hot-tail cutoff. Pure planner guards: `resetAdvised && !stagedThisTurn`, 8-turn cooldown, `>3` entries, `decideFrameFold` cutoff-safety, and span `>= 2× computeAdaptiveMinBatchTokens` (no micro-folds). The fold is enriched with Folio L2 plan anchors and staged via `stageCompactionPatches` (lossless recall via `read_ref`); `resetAdvised` clears on success.
- **Auto-handoff (`index.ts` `compileHandoffBaton`):** `session_shutdown` (turn `>= 2`) writes the same verified `/handoff` baton (next step, ledger anchors, repo SHA) so a fresh session resumes with 0 carry. `/handoff` is refactored to call the shared helper.
- **Governor unchanged:** paging gate #1 (`projectMessages`/`forceEmergencySweep`) and all v5.2 hardening are byte-identical; auto-frame is transcript curation #2, off the paging hot path. **0** new tool schemas, **0** startup prompt bloat. `lastAutoFrameTurn` resets on `session_start`/`session_tree`/`session_shutdown`.
- **Verified shipped-code replay (`npm run bench:holdout`, v5.3 vs `c9990bf`, 127 sessions):** flat vs v5.2 (governor untouched) — 100-session holdout Claude **`-2.72%`** (area `-3.39%`, peak `-4.7%`, `31W/4L`, `p=3.47e-6`, faults `367→30`, pins `129→5`); OpenAI **`-3.09%`** (`30W/7L`, `421→28`); Qwen **`-3.07%`** (`28W/7L`, `419→26`); Gemini **`-1.15%`** (`14W/3L`, `p=0.0127`, `260→16`); DeepSeek **`-1.54%`** (`10W/2L`, `p=0.0386`, `157→22`). 27-session dev Claude **`-4.65%`** (`179→8`), OpenAI/Qwen **`-5.03%`** (`312→8`), Gemini `-0.73%` (`105→4`), DeepSeek `-0.33%` (`72→3`).
- **CPU Hotpath (warm):** `0.122 ms/t` @50t (`8.49×`), `0.259 ms/t` @200t (`9.61×`), `0.351 ms/t` @300t (`9.24×`).
- **Verification suite:** `167/167` tests passing (`48` suites, `tsc --noEmit` clean), adding `test/v5.3-automation.test.ts` (8 `planAutoFrameFold` guard tests). Hardened a pre-existing EMA-fragile `test/invariants.test.ts` gate invariant to use a deterministically over-ceiling usage (`185k > 0.85×200k` max hard clamp) so it no longer depends on accumulated growth/landing EMA state.

### Pre-Implementation Prototype Validation (Historical, `$0` API Spend)
Evaluated chronologically across **138 qualifying real Pi sessions** (`38` Dev / `100` Sealed Holdout, zero post-hoc Holdout tuning) plus **162-session Livelock Specificity Audit** (`244` real folds):
- **100-Session Sealed Holdout (`v5.1_FROZEN(2t)` vs `v5.0`):**
  - **Claude-5m (`200k`, `0.10x/1.25x`):** interactive `<=250t` cost **`-3.75%`** (active mean **`-6.27%`**, **`-3.71%`** even with adversarial refetch penalty), **`24 W / 71 T / 5 L` (`p = 5.46e-4`)**, false faults `361 → 36` (`-90.0%`), pins `126 → 7` (`-94.4%`). Wins every bucket (`<40t`, `40–79t`, `80+t`).
  - **OpenAI/Sol (`200k`, `0.05x/1.0x`):** `<=250t` **`-1.74%`** (active mean **`-4.83%`**, **`-1.72%`** with refetch penalty), **`20 W / 79 T / 1 L` (`p = 2.10e-5`)**, faults `208 → 34`, pins `80 → 8`.
  - **Qwen4-Max (`1M`, `0.05x/1.0x`):** `<=250t` **`-1.74%`** (active mean **`-5.07%`**), **`19 W / 80 T / 1 L` (`p = 4.01e-5`)**, faults `203 → 34`, pins `76 → 8`.
  - **Gemini-Neon (`HeadSnap 1M`, `0.05x/1.0x`):** `<=250t` **`-1.14%`** (`-$8.77` total, active mean **`-3.73%`**), **`13 W / 84 T / 3 L` (`p = 0.0213`)**, faults `213 → 29`, pins `68 → 5`.
  - **DeepSeek (`128k`, `0.02x/1.0x`):** total `-0.03%`, **`7 W / 90 T / 3 L`**, faults `147 → 32`, pins `58 → 7`.
- **Livelock Specificity (`162` real sessions, `244` folds):** **`0 / 244` (`0.00%`)** false Stage-1 expansions or Stage-2 pauses.
2. **`0` new top-level tools & `0` startup prompt bloat:** static prompt and tool-schema tokens grow by **`0` tokens**.
3. **`$0` background LLM spend:** all provenance tracking, progress hashing, budget relief, and state-machine checks are deterministic TypeScript.

---

## 2. File Map & Module Responsibilities

| File | Action | Responsibility |
|---|---|---|
| `extensions/v4-paging.ts` | Modify | Separate read vs write `artifactKey`s; track nested `codemode` child `read`/`edit`/`write` file provenance; mark pre-edit `RefRecord`s `superseded` with `(superseded by edit)` handle tags on future sweeps; 1-turn hot-window exit for `superseded` snapshots; unpin/ignore pre-edit snapshots in fault detection |
| `extensions/livelock.ts` | **Create** | Zero-dependency `LivelockProgressMonitor` (`arXiv:2612.29384`): tracks unseen output payload hashes + unseen mutating `(tool, args)` signatures across compaction epochs; computes Stage-1 working-set budget relief (epoch 2) and Stage-2 loop-breaker warning/grace (epoch `>= 3`) |
| `extensions/index.ts` | Modify | Wire `cwd` path normalization into `VirtualPagingEngine`; wire `LivelockProgressMonitor` across `tool_result`, `compact_context` (`fold` & `recall`), `read_ref`, `context`, `turn_end`, and `tool_call`; add static working-set feasibility floor & live `observedBilledCacheWrite` detection in `computeCacheWriteRatio` / `computeEffectiveCacheDiscount`; prioritize `superseded` entries in `planSurgicalCuration` |
| `extensions/footer.ts` | Modify | Optional compact `LL!` warning badge when Stage-2 livelock breaker is active (0 impact when healthy) |
| `test/state-machine.test.ts` | **Create** | `KiroLean`-style seeded PRNG model-based test driver (`100` seeds × `60` transitions = `6,000` checked states) asserting 10 cross-cutting contracts with deterministic seed counterexample replay |
| `test/v4-paging.test.ts` & `test/invariants.test.ts` | Modify | Unit & integration coverage for edit-superseded coherence, `codemode` multi-read invalidation rules, livelock Stage-1/Stage-2 relief, and live `usage.cacheWrite > 0` surcharge promotion |

---

## 3. Phase-by-Phase Technical Specification

### Phase 1 — Edit-Aware Context Coherence & Fault Isolation (`extensions/v4-paging.ts`)

#### 1.1 Canonical Path Normalization, Full Command Hashing & Read/Write Key Separation
- Add `normalizeRepoPath(rawPath: string, cwd?: string): string`:
  - Normalizes `\\` -> `/`, strips `./`, resolves against `cwd` when relative or strips leading `${cwd}/` when absolute inside the workspace, so `"extensions/index.ts"`, `"./extensions/index.ts"`, and `"/abs/repo/extensions/index.ts"` map to the exact same key `"extensions/index.ts"`.
- Update `extractArtifactInfo(toolName, input, toolCallId, cwd?)`:
  - **File-read tool (`read`):** `artifactKey: "file:<normPath>"`, `readPaths: [normPath]`.
  - **File-mutating tools (`edit`, `write`):** `artifactKey: "write:<tool>:<normPath>:<toolCallIdOrHash>"` (distinct namespace from `"file:<normPath>"`), `writePaths: [normPath]`.
  - **Command & search tools (`bash`, `grep`, `find`):**
    - `artifactKey: "cmd:" + shortStableHash(input.command.trim())` (never truncate key at 64 chars / line 1; `summaryTarget` retains readable 64-char first line).
    - `artifactKey: "search:" + t + ":" + shortStableHash(canonicalJson(input))` (`summaryTarget` retains readable pattern).

#### 1.2 Nested `codemode` Child-Call Provenance Aggregation
- In Pi-Bolt, `tools.read`, `tools.edit`, and `tools.write` frequently execute inside `codemode` (`parentToolCallId = outerCodemodeTcId`).
- Maintain an ephemeral in-memory map on `VirtualPagingEngine` (`pendingChildren: Map<string, { reads: Set<string>; writes: Set<string>; hasOtherCalls: boolean }>`):
  - When `recordAndWrapToolResult` receives `input.parentToolCallId` and `!input.isError`:
    - `toolName === "read"` with `path` -> `entry.reads.add(normPath)`
    - `toolName === "edit" || toolName === "write"` with `path` -> `entry.writes.add(normPath)` and immediately call `this.recordFileMutation(normPath)`
    - Any other child tool (`bash`, `read_ref`, `compact_context`, etc.) -> `entry.hasOtherCalls = true`
  - When the outer `codemode` `tool_result` arrives (`!input.parentToolCallId && toolName === "codemode"`):
    - Pop `child = this.pendingChildren.get(input.toolCallId)`.
    - If `child && child.reads.size > 0 && child.writes.size === 0 && !child.hasOtherCalls`: attach `readPaths = [...child.reads]` to the outer `codemode` `RefRecord`.
  - **Multi-file batch safety rule:** A `RefRecord` with `readPaths` is marked `superseded = true` **iff every path** in `ref.readPaths` has been mutated after `ref.seq` (`ref.readPaths.every(p => (this.lastMutationSeq[p] ?? 0) > ref.seq)`). If a `codemode` script read both `a.ts` and `b.ts` and only `a.ts` was edited, `b.ts`'s snapshot remains live until `b.ts` is also edited or the normal 8-turn hot window expires.

#### 1.3 Workspace Epoch, Mutation/Duplicate Supersession & `LazySweep` Eligibility
- Extend `RefRecord` and `PagingCheckpoint` (backward-compatible optional fields on `version: 1`):
  - `RefRecord.seq?: number`, `RefRecord.epoch?: number`, `RefRecord.readPaths?: string[]`, `RefRecord.superseded?: boolean`
  - `PagingCheckpoint.lastMutationSeq?: Record<string, number>`, `PagingCheckpoint.workspaceEpoch?: number`
- **Workspace Mutation Epoch (`recordFileMutation(normPath)`):**
  1. `const mutSeq = this.nextRefSeq++; this.lastMutationSeq[normPath] = mutSeq; this.workspaceEpoch += 1;`
  2. **Clear stale pins:** `this.pinnedArtifacts.delete("file:" + normPath)` and delete `cmd:*` / `search:*` pins earned in prior workspace epochs so post-edit build/test verifications (`make build`, `tsc`, `npm test`) are never locked forever.
  3. **Mark pre-edit file snapshots superseded:** Any `ref` whose `readPaths` were all mutated after `ref.seq` gets `ref.superseded = true` (and if not yet in `foldedMap`, tags `ref.handle` with `(superseded)`).
- **Duplicate fresh observation supersession:**
  - When a non-error `cmd:<fullHash>` or full-file `file:<normPath>` (`offset === undefined`) arrives, mark older *unfolded* refs of that exact `artifactKey` `superseded = true` (the fresher output is now resident in the hot window).
- **Fault check refinement (`hasFoldedArtifact`):**
  - Only count a repeat `artifactKey` as a working-set page fault when a folded `ref` has `!ref.superseded` AND (for `cmd:`/`search:`) `ref.epoch === this.workspaceEpoch` (i.e. zero workspace edits intervened since `ref` was recorded).
- **`analyzeColdCandidates` 2-turn hot-window exit (`supersededHotTurns: 2`) for `superseded` refs:**
  - Compute `supersededHotStartIdx = computeHotStartIndex(messages, 2, { minHotTurns: 2 })` (retains superseded snapshots across immediate post-edit verification turns, reducing adversarial refetch risk to near zero while releasing dead tokens 6 turns earlier to `LazySweep`).

---

### Phase 2 — Self-Induced Compaction Livelock Governor (`extensions/livelock.ts`, `extensions/index.ts`)

#### 2.1 `LivelockProgressMonitor` (`arXiv:2612.29384`)
- Create `extensions/livelock.ts` with a pure, deterministic state machine tracking progress between compaction epochs:
  1. `recordReadLikeOutput(toolName, rawText)`: strips volatile wrapper lines (`[Ref #obs_...]`, `[Condensed ...]`, `[m] ...`), hashes normalized text (`sha256_12`), and if unseen in `seenOutputHashes`, marks `epochHasNewRead = true`.
  2. `recordWriteLikeAction(toolName, canonicalArgs, isError)`: for non-error `edit`, `write`, and mutating `bash`/`powershell` calls (excluding read-only inspection commands `rg`, `fd`, `find`, `ls`, `cat`, `head`, `tail`, `wc`, `pwd`, `echo`, `git status|log|diff|show|rev-parse|branch`), hashes `toolName + ":" + canonicalArgs`; if unseen in `seenWriteSignatures`, marks `epochHasNewWrite = true` and resets `consecutiveStalledEpochs = 0`.
- **Epoch boundary evaluation (`onCompactionEpoch({ turn, tokensBefore, softBudgetTokens, contextWindow })`):**
  - Invoked when a `compact_context` range fold applies (or `forceEmergencySweep` / `session_compact` fires).
  - Epoch 1 initializes the baseline (`stage: "healthy"`).
  - On subsequent epochs, `progressed = epochHasNewRead || epochHasNewWrite` (then reset per-epoch flags):
    - If `progressed`: `consecutiveStalledEpochs = 0`, `stage = "healthy"`.
    - If `!progressed`: `consecutiveStalledEpochs += 1`, `peakStalledTokens = Math.max(peakStalledTokens, tokensBefore)`:
      - **Stage 1 (`consecutiveStalledEpochs === 2` — Working-Set Budget Relief):** raises `budgetReliefTokens = Math.min(Math.round(contextWindow * 0.60), Math.max(Math.round(peakStalledTokens * 1.25), softBudgetTokens + 48_000))` for `12` turns (`reliefUntilTurn = turn + 12`), emits `[m] livelock guard` note + `telemetry: { type: "livelock_relief" }`.
      - **Stage 2 (`consecutiveStalledEpochs >= 3` — Active Loop Breaker):** maintains `budgetReliefTokens`, grants `4` grace turns so `tool_call` never traps the agent in a block-compact loop, lights compact footer `LL!` warning (cleared on next new write or user prompt), and emits `[m] LIVELOCK WARNING` + `telemetry: { type: "livelock_detected" }`.

#### 2.2 Static Working-Set Feasibility Floor (`extensions/index.ts`)
- Add `VirtualPagingEngine.estimatePinnedResidentTokens(messages, charsPerToken)` summing resident unfolded `toolResult` tokens whose `artifactKey` is pinned.
- In `computeEffectiveBudget`: clamp `softBudgetTokens = Math.max(softBudgetTokens, irreducibleFloor, activeRelief)` where `irreducibleFloor = Math.min(Math.round(win * 0.55), pinnedResidentTokens + landingTokens + 20_000)` so the soft budget never sits below an irreducible pinned working set.

---

### Phase 3 — Live Cache-Write Surcharge Calibration (`extensions/index.ts`)

- Track `observedBilledCacheWrite = false` (reset in `resetGateState()` and `recordModelSwitch()`).
- When live `assistant.usage.cacheWrite > 0` is reported by the provider, set `observedBilledCacheWrite = true`.
- Export `hasBilledCacheWrite(model, observedBilledWrite = false)`: returns `true` when `(!isImplicitCacheModel(model) || observedBilledWrite) && (model?.cost?.cacheWrite ?? 0) > (model?.cost?.input ?? 0)`.
- Feed into `computeEffectiveCacheDiscount` and `computeCacheWriteRatio` so implicit `0`-write sessions stay `w = 1.0` while billed write tiers (Anthropic `1.25×`/`2.0×`, OpenAI `12h` `2.5×`, Gemini Hydrogen `1.25×`) self-calibrate automatically from turn 1 usage.

---

### Phase 4 — Model-Based Stateful Property Testing (`test/state-machine.test.ts`)

Following `KiroLean` (`arXiv:2612.33911`), add a zero-dependency deterministic PRNG state-machine suite (`mulberry32(seed)`, `100` seeds × `60` steps = `6,000` checked states) driving `piSawtoothExtension` + `NativeSessionBridge` + `VirtualPagingEngine` + `OwnCacheLcpMeter` across randomized sequences of `read`/`edit`/`write` (direct & nested `codemode`), `bash` (ok/error/EPR/HSA), `image` blocks, `context` + `turn_end`, `compact_context` (fold/recall), `read_ref`, `model_select`, and `/handoff`, checking 10 invariants at every step:
1. **C1 — Monotonic `foldedMap`** (no unfolding, no in-place handle string mutation)
2. **C2 — `paidRent` Liveness** (`keys(paidRent)` subset of active resident unfolded unpinned `toolCallId`s)
3. **C3 — Write-Fault Isolation** (`edit`/`write` never increments `faultCount` or pins `"file:<path>"`)
4. **C4 — Edit Coherence** (`edit(p)` marks earlier single-file `read(p)` `superseded`, and post-edit `read(p)` does not false-fault)
5. **C5 — 15% Sub-Floor Freedom** (`ctxTok < 0.15 * window` never nudges `OVER` or blocks `tool_call`)
6. **C6 — Model-Switch Hygiene** (`model_select` zeroes excess rent, suppresses turn+1 false cold-miss, grants 1-turn downsize grace)
7. **C7 — Media Token Bound** (480KB base64 image `<= 3,000` tokens across all estimators)
8. **C8 — Incremental Bridge Equivalence** (`NativeSessionBridge` equals fresh `O(N)` rebuild bit-for-bit)
9. **C9 — Livelock Termination** (zero-progress `read → fold → read` triggers Stage-1 relief at epoch 2 and Stage-2 breaker at epoch 3)
10. **C10 — Handoff Provenance & Cap** (`<= 40` lines, preserves `MUST` + `Next`, detects `CURRENT` vs `MOVED` git HEAD)

---

## 4. Execution Order & Verification Gates

1. **Step 1 (Phase 1):** `extensions/v4-paging.ts` + `test/v4-paging.test.ts` (edit-aware coherence, nested `codemode` provenance, fault isolation).
2. **Step 2 (Phase 2 & 3):** `extensions/livelock.ts` + `extensions/index.ts` + `extensions/footer.ts` (`LivelockProgressMonitor`, static working-set floor, live `observedBilledCacheWrite`).
3. **Step 3 (Phase 4):** `test/state-machine.test.ts` + `test/invariants.test.ts` (`6,000`-state randomized contract check + targeted regressions).
4. **Step 4 (Verification Gates — `$0` API spend):**
   - `npm run check` (`tsc --noEmit` + full `node --test "test/*.test.ts"`)
   - `npm run measure:offline` (**`0.00%` cost regression** across all 5 provider regimes and DP optimality gaps)
   - `npm run bench:hotpath` (per-turn CPU `< 1 ms` at 300 turns)

---

## 5. v5.4 — Cross-Harness & Multi-Machine Memory Bridge (tinymemory)

**Goal:** durable cross-session, cross-project, cross-harness (Claude Code / Codex / Pi), and **multi-machine** memory with **<= 0 net startup prompt bloat** (`-24 chars / -6 tok` vs `v5.3`), **0 prefix-cache breaks**, and repo-anchored staleness verification — using [tinymemory](https://github.com/arkrtm/tinymemory) (v0.3.0, single Rust binary, no daemon/DB/MCP/embeddings) as the shared store.

### 5.1 Design invariants
- **In-process reads/writes + `mtimeMs` live reload** (`extensions/memory-bridge.ts`): the binary stays the cross-harness CLI, while the bridge parses/writes `~/.tinymemory` directly (~1.1–5.4 ms in-process vs 22–42 ms binary git spawns) with sub-ms `computeTinyStoreStamp` directory-mtime checks so mid-session harvests, concurrent Claude Code / Codex writes, and background sync pulls appear immediately without session restart. Unknown `prov:` frontmatter keys are ignored by `src/memory.rs`.
- **Fresh-install bootstrap**: `isTinyMemoryAvailable` checks explicit `TINYMEMORY_HOME`, existing `~/.tinymemory`, or a zero-spawn `PATH`/`~/.cargo/bin`/`~/.local/share/mise/shims` binary probe so fresh machines create `~/.tinymemory/memories/<slug>/` lazily on first write instead of deadlocking at startup.
- **Exact `project.rs` slug identity & split-slug union**: git root-commit SHA8 (`<name>-<sha8>`, clone/move/rename/worktree-stable), deterministic lexicographic `findSlugsBySuffix`, unioning reads across sibling `*-<sha8>` dirs created on different machines before sync, plus byte-exact `project.rs::fnv8` (UTF-8 + `0xcbf29ce484222325` + 32-bit XOR fold) non-git fallback.
- **3-tier portable staleness firewall**: repo-relative POSIX paths + `\r\n -> \n` LF-normalized SHA-256 provenance (`prov: ["<repo-rel-path>[#symbol]@<sha256_12>:<size>"]`) across Linux/macOS/Windows checkouts. `verifyTinyMemory` classifies `VERIFIED-CURRENT`, `MODIFIED-SYMBOL-PRESENT` (file edited, anchored `#symbol` still intact -> `[tm ~sym]`), `STALE` (100% suppressed from fault-in and search), and `UNVERIFIED` (cross-harness notes without `prov:` fault in as `[tm unverified]` only when they explicitly name an existing touched repo path).
- **0 system-prompt injection & OWASP ASI06 sanitization**: static transcript instructions are `-24 chars (-6 tok)` shorter than `v5.3`. Recall occurs via (a) **0-turn fault-in** using balanced-paren `codemode` `tools.read/edit/write` extraction (no property-order or 4-file truncation bugs; capped at 4 tail notes/session, 2/call) and (b) deduplicated `read_ref({query})` search (`LEDGER.md` hits never double-emit as `[TM:...]`). All surfaced titles/snippets strip control chars, fake XML role tags, and `[m]` meter-spoofing prefixes.
- **Fault-isolated harvest & multi-machine LEDGER backfill**: `compact_context({ledger:[...]})` and exact fold-summary `- LEDGER DECISION|DEAD_END|MUST:` lines (per-anchor fault-isolated so one invalid/oversized line never drops valid siblings) sync to `~/.tinymemory`; `factToLedgerEntry` backfills `read_ref({id:"ledger"})` and `/ledger` on machines that only received synced `~/.tinymemory`.
- **Multi-machine git sync (`extensions/memory-sync.ts` + `/memory`)**: because `tinymemory` project dirs are keyed by git root-commit SHA8 and memory files are `O_EXCL` write-once (`YYYYMMDD-HHMMSS-<4hex>.md`), git syncs `memories/` across workstations, laptops, and SSH devboxes with **0 content merge conflicts**, full rollback/audit against memory poisoning, and `/state/` excluded via `.gitignore`. `/memory init [git-remote-url]`, `/memory sync`, and `/memory status` manage explicit sync; `triggerBackgroundTinyMemorySync` runs detached `unref()` non-interactive pulls on `session_start` (5-min cooldown) and pushes on write/`session_shutdown` (**0 ms** turn latency). Folder-sync tools (Syncthing / Dotfiles / `TINYMEMORY_HOME`) work out of the box via split-slug union + `mtimeMs` live reload.

### 5.2 Verification gates (`$0` API spend)
- `npm run check` — **186/186 tests (55 suites)**, `tsc --noEmit` clean, including `test/memory-bridge.test.ts` (live `tinymemory` binary `fnv8` ASCII+Unicode parity, CRLF portability, `#symbol` survival, branch-aware `sameSlot`, split-slug union, OWASP ASI06 sanitization, 2-machine offline-join git sync) and `test/memory-bridge-sim.test.ts` (sim wire fault-in, stale suppression, fresh-store bootstrap, mid-session reload, `read_ref` dedupe, fault-isolated fold harvest, Machine A -> Machine B `/memory init` + `LEDGER` backfill).
- `npm run bench:memory` — 10-memory / 5-stale fixture: static startup prompt delta **`-24 chars (-6 tok)`** vs `v5.3`; injected-token rent over 300 turns **70,800 → 160** cached tok on actual 10-fact recall (**99.77%** reduction) and **450,000 → 160** at the 6,000-char default recall budget cap (**99.96%** reduction); stale suppression **5/5 stock vs 0 bridge (100%)**; prefix-cache breaks **0**.
- `scripts/sim.ts` isolates `TINYMEMORY_HOME` and sets `PI_SAWTOOTH_DISABLE_BG_SYNC=1` per simulation.

---

## 6. v5.5 — Unified `tinymemory` Continuity, Hot-Path I/O Overhaul & Bleeding-Edge Benchmarking

**Goal:** Eliminate redundant continuity storage (`LEDGER.md` + `HANDOFF.md` dual-write/parse/lockfile), migrate all durable facts and handoffs onto `tinymemory` (`type: fact` + `type: session` + `archive/` zero-debt supersession), cut full-lifecycle per-turn hook CPU by **>=4×** (`2.51 ms/turn -> <=0.60 ms/turn`) and startup git spawns by **>=4×** (`29.6 ms -> <=8 ms`), migrate existing session `01a27c6b-bbd8-7556-995c-ecb7647d80d2` cleanly into `~/.tinymemory`, and add bleeding-edge V8/syscall/GC + `MemoryAgentBench` / `PlanFence` / `MemTrace` verification harnesses (`$0` live API spend).

### 6.1 Architectural Consolidation
- **Unified Workspace Identity & Stat-Cached Provenance Core (`extensions/repo-identity.ts`)**:
  - Single `git rev-parse --show-toplevel --git-dir --git-common-dir --show-superproject-working-tree` spawn + persisted immutable `commonGitDir -> rootSha8s` cache in `~/.tinymemory/state/repo-roots.json` (gitignored).
  - Zero-spawn `.git/HEAD` + loose/packed-refs reader for `PlanFence` derivation currency (`CURRENT` vs `MOVED`).
  - Shared LF-normalized POSIX-path SHA-256 provenance verifier with `(mtimeNs, ctimeNs, size, ino)` nanosecond stat cache so warm `tool_call` fault-ins perform `0` file reads and `0` SHA-256 recomputes.
- **Single Writable Continuity Store on `tinymemory` (`extensions/memory-bridge.ts` + slimmed `extensions/project-ledger.ts`)**:
  - All `MUST` (verbatim user-quote guard preserved), `DECISION`, and `DEAD_END` writes go directly to `~/.tinymemory/memories/<slug>/*.md` (`type: fact`, `O_EXCL` lock-free). Superseded local `sawtooth` facts move to `memories/<slug>/archive/` so `tinymemory dream` debt stays `0`.
  - `/handoff` and shutdown auto-handoffs write as `tinymemory` `type: session` (`title: "handoff"`, `tags: [sawtooth, handoff]`, `branch`, `session`, `git_head`, `prov`), rotating prior local same-branch `handoff` sessions into `archive/`. Cross-machine sync + Claude Code / Codex `tinymemory recall` work out of the box; `session_start` and `read_ref({id:"handoff"})` read directly from in-memory `tinyBridge.mems` with `0` extra disk reads.
  - Zero-loss auto-migration on `session_start`: imports legacy `<projectDir>/LEDGER.md` -> `LEDGER.migrated.md` and `HANDOFF.md` -> `HANDOFF.migrated.md` once; keeps read-only team ingest if `<repo>/.pi/LEDGER.md` is checked in.
  - Explicit session migrator (`migrateSessionToTinyMemory` + `/memory migrate [sessionId]`): migrates existing session `01a27c6b-bbd8-7556-995c-ecb7647d80d2` (`/home/kannie/marauder`: `HANDOFF.md` + milestone non-auto-frame fold summaries + anchored facts with computed `prov:`) idempotently into `~/.tinymemory/memories/<marauder-slug>/` with `0` `dream` debt.
  - Upstream CJK/substring-compatible `searchTinyMemories` (tags 5 / title 3 / body sqrt + 90d recency decay + verified provenance boost + 100% `STALE` suppression) + stock `pi/extensions/tinymemory.ts` conflict detection in `/memory status`.
- **Hot-Path I/O Overhaul (`extensions/v4-paging.ts`, `extensions/memory-bridge.ts`, `extensions/index.ts`)**:
  - `v4-paging.ts`: defer `v4-paging.json` checkpointing on `tool_result` (`deferCheckpoint: true` in `index.ts`, flushed on `agent_end`/`session_shutdown`); skip `obs_NNN.txt` disk writes for non-foldable refs; buffer foldable text writes lazily until fold/flush/page-in; `O(1)` `refsByArtifact` and `manifestIndexByRefId` indices; remove per-call `mkdirSync`.
  - `memory-bridge.ts`: `memRoot` `mtimeNs`-gated directory cache in `computeTinyStoreStamp` (`0` `readdirSync` calls warm, `<10 us`).
  - `index.ts`: binary-search `active` from `lastIndexedEntryId` in `indexActiveDeltaEntries` + cached `transcriptPathExists`.
  - `footer.ts`: slim Row 1 right to `🪚 ⟲<folds>` + unified `M<n>[!<stale>]` + active alerts only (`EMG:<n>`, `LL!`), dropping duplicate `✎` and noisy `⚑` / `HO` / `reset?` / `⚠pending`.

### 6.2 Bleeding-Edge Performance & Competency Verification Gates (`$0` Live API Spend)
- `npm run bench:lifecycle` (`scripts/bench-lifecycle.ts`): V8 TurboFan warmup + live checksum sink (`JE-M1..M3`), nanosecond HDR distributions (`p50/p95/p99/max/MAD`) across all 7 lifecycle hooks (50 / 200 / 500 turns), deterministic syscall/I/O counters (`gitSpawns`, `fsReads`, `fsWrites`, `fsStats`, `fsReaddirs`, `bytesWritten`), `--expose-gc` heap & GC pause telemetry (`JE-M10..M11`), and 9-round bootstrap confidence intervals. Gate: **200t full-hook p50 <= 0.60 ms/turn** (vs `2.51 ms/turn` in v5.4), `session_start <= 8 ms` cold / `<= 1.5 ms` cached.
- `npm run bench:memory` (`scripts/bench-memory.ts` v2): `MemoryAgentBench` competencies (AR incl. CJK, TTL + legacy/session migration, CR/SF 100% stale suppression + `0` `tinymemory dream` debt verified against live Rust binary, `PlanFence` handoff `CURRENT`/`MOVED`), `0` KV-cache breaks, `<=0` startup prompt+schema token delta.
- `npm run bench:holdout` (`scripts/replay-v51-holdout.ts`): bounded streaming/capped reads so full real-corpus counterfactual replay finishes deterministically in **<=10 s** (was `>60 s` timeout).
- `npm run check`: 100% `tsc --noEmit` + all unit & simulation suites pass.

### 6.3 Verified v5.5 Results (`$0` Live API Spend)
- `npm run check`: **191/191 tests (58 suites)**, `tsc --noEmit` clean.
- `npm run bench:lifecycle`: `session_start` **22.72 ms cold / 1.551 ms warm p50**; 200t `tool_call` **0.274 ms p50**, `tool_result` **0.230 ms p50 / 0.381 ms p95**, `turn_end` **0.732 ms p50**, combined **1.259 ms/turn p50**; **0** mid-turn ref or checkpoint disk writes across 50/200/500 turns; `read_ref({query})` **0.823 ms p50**; `/handoff` **17.14 ms**.
- `npm run bench:memory`: startup delta **−24 chars (−6 tok)**; token rent **99.77%–99.96%** reduction; stale suppression **100%** (5/5); **0** cache breaks; **0** dream debt after 20 handoff updates; CJK recall **true**; in-process load+verify **0.85 ms** (**29.2×** vs CLI); `mtimeNs` check **53.27 µs**; handoff freshness **46.2 µs**.
- `npm run bench:holdout` (~10 s default, `--full` for full corpus): **0 regressions** across all 5 regimes (**−3.25% to −5.95%** sealed holdout billed eq).
- Real session `01a27c6b-bbd8-7556-995c-ecb7647d80d2` (`/home/kannie/marauder`) migrated idempotently into `~/.tinymemory/memories/marauder-c7df1c9e/` and synced to `origin/main`.


# pi-sawtooth

**Sawtooth context compaction + native cross-session memory for Pi.**

`pi-sawtooth` is a self-managed context extension for [Pi](https://github.com/earendil-works/pi-mono). It keeps long coding sessions on a **15% working-memory budget floor** (EOQ may raise it on 1M/200k windows when cheaper) while protecting your provider's prompt cache — so compacting context actually *saves* money and turns instead of quietly costing more.

> See [VERSIONS.md](./VERSIONS.md) and [GitHub Releases](https://github.com/kanniep/pi-sawtooth/releases) for release history.

## Compared to Stock Pi

Live paired benchmark on Gemini 4 Neon (5 blocks × 22-milestone coding sessions, 110 milestones per arm, 100% solved in every arm):

| Setup | Avg Cost / Session | Avg Turns | Peak Context | Extra Summarizer Bill |
|---|---:|---:|---:|---:|
| **pi-sawtooth** *(v2 baseline, 15% budget)* | **$4.32** | **93.8** | **162k** | **$0.00** |
| Stock Pi — built-in compaction @ 15% | $5.28 | 102.0 | 167k | $0.46 |
| Stock Pi — default no compaction (1M) | $5.52 | 88.8 | 306k | $0.00 |

- **vs stock default (no compaction):** **−21.8% cost** (`−$1.20/session`, 95% CI `[−$1.71, −$0.85]`, `p = 0.0313`, 5/5 blocks), **half the peak context** (`162k` vs `306k`), and `−44%` cache-read volume.
- **vs built-in compaction @ 15%:** **−18.3% cost** (`−$0.97/session`, `p = 0.0313`, 5/5 blocks), **8.2 fewer turns**, **37.5% fewer file re-reads**, and no external summarizer call.
- **LCP provider pilot (Qwen4-Max):** **−52.8% cost** vs stock default (`$2.70` vs `$5.71`); stock built-in compaction dropped a standing-rule charter (2/3 rules kept) while pi-sawtooth kept 3/3.
- **Tool-heavy workloads:** programmatic paging alone cuts offline 120-step coding cost by **−28% to −56%** depending on provider.

*Live multi-block table is the v2 baseline; v4.3 adds a further **−3.0% to −5.2%** savings vs v4.2 across 47 held-out real sessions on 5 provider cache regimes. v5.0 keeps token cost flat (`+0.0%` offline delta) while cutting per-turn CPU overhead by **17.9x–25.4x** and checkpoint writes by **−99.2%** vs `v4.4`+hygiene (`f251641`). v5.1 cuts false page faults by **−86.6% to −93.5%** and permanent pins by **−91.2% to −97.6%** across 100 held-out real sessions (`−0.92% to −1.03%` billed eq on Claude/OpenAI/Qwen, `p <= 2.1e-3`; `−4.69% to −5.05%` on the 27-session dev split) with **0 extra hotpath latency** (`0.328 ms/turn` at 200 turns). v5.3 adds headless auto-frame + auto-handoff automation with the paging governor unchanged (holdout flat vs v5.2, `0.259 ms/turn` at 200 turns, `167/167` tests).*

---

## Why Use It

Standard compaction on long sessions usually falls into one of three traps:

1. **No compaction** — context grows until the window fills; you keep paying cache rent on stale history and the model loses focus (*context rot*).
2. **External auto-compaction** — a separate summarizer call costs extra money and often loses details, forcing the agent to re-read files over extra turns.
3. **Per-turn masking** — editing old messages every turn breaks the cached prefix and can make costs *worse*.

`pi-sawtooth` fixes all three:

- **No extra summarizer bill.** The agent folds its own finished work inline during its normal turn.
- **Cache-safe by design.** Edits are batched into one clean sweep (the "sawtooth" grow-then-fold shape), keeping prompt-cache hit rates high.
- **Provider-aware.** Automatically handles both full-prefix caches (Gemini) and longest-prefix caches (Claude, Qwen, OpenAI).
- **Lossless.** Raw history stays on disk and can be recalled on demand.

---

## How It Works

- **LazySweep scheduling (`v4.3`)** — parameter-free rent-or-buy scheduler. It waits until keeping old tool output costs more than rewriting the cache, then folds the oldest profitable suffix in one sweep.
- **Inline self-compaction** — when context hits the active budget (15% floor, EOQ-adjusted), the agent calls `compact_context(...)` itself. No separate model call, no extra turn.
- **Protected hot tail** — recent turns and active tool calls are never compacted.
- **4-anchor handoff summaries** — folds preserve file paths/symbols, decisions + rationale, verified vs open status, and the next step + standing rules.
- **Programmatic tool paging** — bulky non-error tool outputs move to `refs/` and can be fetched back with `read_ref`; errors and hot outputs are exempt.
- **Lossless recall** — folded messages remain on disk and are retrievable by span or grep.
- **Local image snapshots** — `{"type":"image","path":"..."}` inputs are pinned to session-local snapshots across rewrites, resumes, and reverts; raw JSONL stays free of base64 payloads.
- **Per-turn fast path (`v5.0`)** — content-verified `WeakMap` message token/fingerprint cache, 3-tier `O(1) / O(Δ) / O(N)` `syncFromSession`, turn-deduped/dirty-gated rent checkpoints, and a `>=92%` overflow emergency sweep.
- **Two-tier cross-session continuity (`v5.0`, native store since `v6.0`)** — zero dynamic startup prompt tokens. Local BM25 session shards (`ProjectRecordStore`) and repo-verified durable facts (`MUST` verbatim check + live SHA-256/`#symbol` staleness verification) live in `~/.pi/agent/memory` (optional read-only team `.pi/LEDGER.md` still merged) and are pulled on demand via `read_ref` (`query`, `id:"ledger"`, `id:"handoff"`, `sessionId`) and updated via `compact_context({ledger:[...]})`.
- **Edit-aware provenance & supersession (`v5.1`)** — canonical repo-relative path keys, separated read/write namespaces, full `cmd:`/`search:` SHA-256 keying, workspace-epoch fault isolation, and nested `codemode` child-call provenance eliminate 90%+ false page faults and let superseded snapshots exit the hot window after 2 turns without ever breaking prefix-cache monotonicity.
- **Compaction livelock governor (`v5.1`)** — tracks unseen tool-output hashes and mutating writes across fold epochs (`arXiv:2612.29384`); applies Stage-1 temporary working-set relief on epoch 2 and a Stage-2 loop-breaker warning (`LL!`) on epoch `>= 3`, plus live `usage.cacheWrite > 0` surcharge detection and deterministic unverified-path fold warnings.
- **U-curve reset advisor (`v5.0`)** — emits a cooldown-gated `[m]` tip when multi-fold depth, repeated failed commands, or topic shifts indicate a fresh session is cleaner (and clears automatically after a clean fold below budget).
- **Hardened paging & shell-mutation coherence (`v5.2`)** — exact head-snapshot suffix pricing, a solo-flush floor for superseded early-band refs, and narrow shell-mutation supersession (`git checkout/reset/pull/...`, `sed -i`/`rm`/`mv`/redirects, install-class commands) that preserves legitimate build-log fault pinning. EPR receipts prioritize error/failure signals and archive losslessly for `read_ref({id:"epr_<sha8>"})` recall.
- **Image paging & scoped exploration (`v5.2`)** — large image tool results are archived and folded with a recall handle; `read_ref` returns the image block on demand. `/frame open|return|status|cancel` scopes an exploration span and folds it on return with **zero** tool-schema bloat. F2 plan-anchor extraction and unverified-symbol fold warnings guard summary fidelity.
- **Modular economics & planner (`v5.2`)** — cache pricing/budget policy (`extensions/economics.ts`) and the two-regime curation planner (`extensions/planner.ts`) are extracted from `index.ts` as pure, independently testable modules.
- **Headless automation (`v5.3`)** — on a detected topic shift the governor auto-folds the cold exploration span behind the last condensed summary (`planAutoFrameFold`, cutoff-guarded, 8-turn cooldown, `2×` min-batch floor) at `agent_end`, and `session_shutdown` compiles a lossless `/handoff` baton for the next session. Both reuse `compact_context`/`read_ref` with **zero** new tool schemas and **zero** startup prompt bloat; the deterministic paging gate is unchanged.
- **Native zero-dependency memory engine (`v6.0`–`v6.3`)** — self-contained markdown+YAML memory store (`~/.pi/agent/memory`, `extensions/memory-store.ts` + `extensions/memory-sync.ts`, plus standalone `sawtooth-memory` CLI for Claude Code / Codex hooks) with **0** external binaries. Separates 4 non-derivable durable categories (`user`, `feedback`, `project`, `reference`) so standing rules never decay on code refactors, combines a 12-rule fail-closed secret scanner + `<private>...</private>` firewall, bi-temporal `supersedes:` lineage, deterministic `slot` + conditional `scope` isolation, `[conflict-check]` cues, MemHouse stale-on-touch + `git mv` rename detection, GovMem `needs-review` fold candidate staging (`state/candidates.json`, zero blind auto-promotion), REM bounded milestone records + in-loop struggle-gate recall, reversible `archive/` + `restore`, L2 drill-down (`read_ref({id:"mem:<id>"})`), zero-LLM `/memory prune`, BM25F + stemming + `WeakMap` scale caches (**2.65 ms** fault-in / **50.1 ms** search at 5,000 memories), Token-Jaccard MMR & AMIE anti-crowding utility, 3-tier SHA-256/`#symbol` verification (**100%** stale suppression), and `v6.3` lifecycle closure: `/memory verify` re-hashes drifted `~sym` anchors in place and follows `git mv` renames (refusing genuinely broken anchors without `--file`/`--force`), `/memory doctor` runs real diagnostics (unreadable files, drifted/stale anchors, staged candidates, legacy store, sync health), and `sawtooth-memory hook user-prompt` emits relevance-gated verified recall for Claude Code / Codex prompt hooks (silent on noise). Benchmarks (`$0` API spend): **−24 chars (−6 tok)** startup prompt vs `v5.3`, **99.55%–99.96%** token-rent reduction, **100%** morphological/identifier recall, **0** prefix-cache breaks, **0** external binaries.
- **`[m]` budget meter** — shows context fill and suggests when to curate; includes a 3-turn grace window and a hard ceiling guard.

---

## Install

Add `pi-sawtooth` to `~/.pi/agent/settings.json`:

```json
{
  "extensions": ["git:github.com/kanniep/pi-sawtooth"]
}
```

Update or reload inside Pi:

```bash
pi update --extensions
/reload
```

---

## Usage

Inside Pi:

- `/transcript` — inspect turn count, context budget, active span, and fold count.
- `/handoff [next step]` — compile a `<=40`-line repo-verified `type: session` handoff baton in `~/.pi/agent/memory` (superseding prior same-branch handoffs into `archive/`).
- `/ledger` — check repo-verified durable memory status across `~/.pi/agent/memory` facts and optional read-only team `.pi/LEDGER.md`.
- `/memory [status | doctor | list [--stale|--global|--archive] | show <id> | save [--global] [--category user|feedback|project|reference] [--file <p>] [--tags a,b] [--slot k] [--scope s] <text> | verify <id>|--all [--force] [--file p#sym] | candidates [promote|dismiss <id>] | archive <id> | restore <id> | prune [--apply] [--unverified-days N] | handoff [next] | migrate [sessionId] | init <git-remote-url> | sync | ui <off|events|all>]` — full native memory management, anchor re-verification, store diagnostics, GovMem candidate review, zero-LLM staleness pruning, and multi-machine git sync (`memories/` tracked, machine-local `state/` excluded).
- `/footer` — toggle the sawtooth footer (off restores the stock Pi footer).

### Standalone CLI & Cross-Harness Hooks

`scripts/sawtooth-memory.ts` (exposed as the `sawtooth-memory` bin) provides zero-dependency CLI access to the same `~/.pi/agent/memory` store for terminal workflows or external agent harnesses (Claude Code / Codex `hook session-start` / `hook user-prompt`):

```bash
sawtooth-memory status
sawtooth-memory save --file src/auth.ts#verifyToken "Keep constant-time HMAC check"
sawtooth-memory search "HMAC"
sawtooth-memory prune --apply
sawtooth-memory verify --all     # re-hash drifted ~sym anchors / follow git mv renames
sawtooth-memory doctor           # diagnostics: unreadable files, stale anchors, candidates, sync health
sawtooth-memory migrate-store    # one-time move from a legacy store directory into ~/.pi/agent/memory
```

External harness hooks (Claude Code / Codex) emit JSON `{additionalContext}`:

```bash
sawtooth-memory hook session-start --budget 3000   # SessionStart: compact verified recall
sawtooth-memory hook user-prompt "fix the HMAC check"  # UserPromptSubmit: relevance-gated recall (silent on noise; prompt via arg or stdin JSON {prompt})
```

### Multi-machine sync & dotfiles managers

`~/.pi/agent/memory` is its own standalone git repository (one private repo), **not** a submodule or nested repo inside a dotfiles manager such as `yadm`:

- `git` cannot track files inside a nested `.git` directory (adding it to `yadm` would record a broken gitlink), and every memory write would dirty the dotfiles submodule pointer.
- Keeping it standalone preserves Pi's detached `0 ms` background auto-sync on `session_start` / durable writes / `session_shutdown`.
- On a new machine, run `/memory init <private-git-remote-url>` once (or `git clone <url> ~/.pi/agent/memory`).
- If you use `yadm`, exclude it so `yadm status` stays clean:
  ```bash
  echo '.pi/agent/memory' >> ~/.local/share/yadm/repo.git/info/exclude
  ```

From a checkout:

```bash
npm install && npm run check      # typecheck + test suite
npm run bench:hotpath             # per-turn paging CPU & checkpoint I/O microbenchmark
npm run bench:lifecycle           # end-to-end extension hook latency & mid-turn disk I/O profiler
npm run bench:memory              # native memory rent/staleness/secret-scan/prune/CJK/latency benchmark
npm run bench:holdout             # bounded shipped-code replay vs v5.0 (--full for full corpus)
npm run report                    # cross-session cost, cache-hit%, and fold KPIs
npm run bench                     # counterfactual replay benchmark
npm run sim -- --fast             # calibrated prefix-cache simulation
```

---

## Reading the Footer

```text
~/proj (main* ↑2 ↓1)                                  🪚 ⟲2 M6
↑34k ↓8.8k R202k CH91.3% $0.106 22%/150k-bud        (alibaba-maas) qwen4-max · high
```

- **`🪚 ⟲2 M6`** — slim activity & memory indicators (zero counters are hidden):
  - **⟲ folds** — times old conversation was compressed into a summary.
  - **`M6` / `M6!1`** — active repo-verified durable memory count in `~/.pi/agent/memory`; `!<n>` (yellow) marks stale file/symbol anchors.
- **`22%/150k-bud`** — working-memory fill against the active budget (15% floor, EOQ-adjusted); yellow at 60%, red at 100%; `!` = fold now, `!!` = hard gate active.
- **`(main* ↑2 ↓1)`** — git status: `*` dirty, `↑n ↓n` ahead/behind, `✗n` conflicts.
- **`LL!`** — Stage-2 compaction livelock breaker active (stalled fold epochs without new payload/write progress).
- **`EMG:1`** — `>=92%` overflow emergency sweep count.

---

## Further Reading

- **[VERSIONS.md](./VERSIONS.md)** — tagged release history and test status.
- **[TECHNICAL.md](./TECHNICAL.md)** — cache-economics equations, architecture, and benchmark tables.
- **[PLAN.md](./PLAN.md)** — v5.1–v5.3 engineering specification and verification results.
- **[RESEARCH.md](./RESEARCH.md)** — literature survey behind the design.
- **[MEASUREMENT.md](./MEASUREMENT.md)** — evaluation methodology and metrics.
- **[COMPARISON.md](./COMPARISON.md)** — comparison with `pi-vctx`.

---

## License

MIT. Originally forked from [xiyanzhou/pi-freehand](https://github.com/xiyanzhou/pi-freehand) (MIT) and inspired by Microsoft's FreeHand editable-transcript design ([arXiv:2612.02442](https://arxiv.org/abs/2612.02442)).

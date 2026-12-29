# pi-sawtooth

**Sawtooth context compaction + native cross-session memory for Pi.**

`pi-sawtooth` is a self-managed context extension for [Pi](https://github.com/earendil-works/pi-mono). It keeps long coding sessions on a **15% working-memory budget floor** (EOQ may raise it on 1M/200k windows when cheaper) while protecting your provider's prompt cache — so compacting context actually *saves* money and turns instead of quietly costing more.

**Current release: v6.24** (289/289 tests; sealed holdout −30.55% to −40.29% vs v5.0).

> See [VERSIONS.md](./VERSIONS.md) and [GitHub Releases](https://github.com/kanniep/pi-sawtooth/releases) for release history.

## Install

### Requirements

- [Pi](https://github.com/earendil-works/pi-mono) or Pi-Bolt installed and working (`pi --version`).
- `git` available on your `PATH` (the package is installed from GitHub).
- Node.js `>=22.19.0` only for the standalone `sawtooth-memory` CLI and running tests from a checkout. Pi loads the extension with its own runtime.

### Install the package (recommended)

1. Run:

   ```bash
   pi install git:github.com/kanniep/pi-sawtooth
   ```

   This installs the package and adds it to the `packages` array in `~/.pi/agent/settings.json`. Add `--local` to install it into the current project's `.pi/settings.json` instead (loaded after project trust is granted).

2. Confirm Pi sees the package:

   ```bash
   pi list
   ```

3. Start Pi (or run `/reload` in a running session), then verify the extension loaded:

   ```text
   /memory status
   ```

   You can also run `/transcript` to inspect the active session, or `/footer` to toggle the sawtooth footer.

### Manual configuration

If you prefer to edit settings yourself, add the package under `packages` in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    "git:github.com/kanniep/pi-sawtooth"
  ]
}
```

Keep any existing entries, and do not put it under `extensions` — that field is for local extension paths, not package sources. Then start Pi or run `/reload`.

### Set up the memory repository (optional)

The native memory store at `~/.pi/agent/memory` works locally without setup. To sync memories across machines, give it a **private, standalone git remote** (for example an empty private GitHub repository). Keep it separate from dotfiles repositories such as yadm.

1. Create an empty private git repository for memory and copy its SSH or HTTPS URL. Make sure `git` is authenticated for that remote on each machine.
2. In Pi, run:

   ```text
   /memory init git@github.com:<you>/<private-memory-repo>.git
   ```

   Or, if you have the standalone CLI installed:

   ```bash
   sawtooth-memory init git@github.com:<you>/<private-memory-repo>.git
   ```

   On the first machine this creates `~/.pi/agent/memory/.git`, adds `origin`, commits any existing memories, and pushes them. If the remote already contains memories, it clones the existing history and syncs those memories too.

3. On every additional machine, install `pi-sawtooth` first, then run the same `/memory init <url>` command. It clones the existing memory history and pulls your memories; a separate `git clone` is not required.
4. Verify the setup:

   ```text
   /memory status
   ```

   Look for a line like `git-sync: <your-remote> (branch=main...)`. You can also check from a terminal with `sawtooth-memory status`.
5. To sync manually, run `/memory sync` in Pi or `sawtooth-memory sync` from a terminal. Once initialized, background sync runs on session start, durable memory writes, and shutdown.

Notes:

- Running `/memory init` with no URL creates a local-only git repository. Running `/memory init <url>` later adds `origin` and pushes it.
- Use a private repository: memories can contain project context. The store includes a secret scanner, but review what you sync.
- If you prefer to clone manually, `git clone <url> ~/.pi/agent/memory` works too, but `/memory init <url>` also configures the git identity and `.gitignore` and performs an initial sync.

### Update

```bash
pi update --extensions
```

Then run `/reload` inside Pi, or restart Pi. If you use Pi-Bolt with compiled-in extensions, recompile and restart instead:

```bash
pi update --extensions
pi-bolt compile
```

Restart Pi-Bolt after the compile finishes. A `/reload` alone cannot load edited code for a compiled-in extension.

### Uninstall

```bash
pi remove git:github.com/kanniep/pi-sawtooth
```

Then run `/reload` or restart Pi. If it was compiled into Pi-Bolt, run `pi-bolt compile` again and restart.

### Install from a local checkout (development)

```bash
git clone https://github.com/kanniep/pi-sawtooth.git
cd pi-sawtooth
npm install
npm run check
pi install .
```

`npm run check` runs the TypeScript check and test suite. With a local install, extension changes can be picked up with `/reload`; compiled-in Pi-Bolt builds still require `pi-bolt compile` and a restart.

---

## Compared to Stock Pi

### 60-Session Real-World Benchmark (17,972 turns)
Measured with `scripts/measure-vs-stock.ts` using exact per-turn billed pricing and observed cache misses (for Stock Pi, Sawtooth footers & 111 overhead turns are stripped and paged stubs are expanded back to full original size):

| Setup | Total Cost | vs Stock Default | Avg Context | Compactions / Folds | Recall |
|---|---:|---:|---:|---:|---|
| Stock Pi — Default (90%) | $1,429.62 | baseline | 344.8k | 26 lossy | Lossy |
| Stock Pi — Tuned (20%) | $644.57 | −54.9% | 107.4k | 166 lossy | Lossy |
| Stock Pi — Matched (15%) | $574.25 | −59.8% | 87.0k | 252 lossy | Lossy |
| Stock Pi — Optimal (10%) | $520.63 | −63.6% | 65.5k | 451 lossy | Lossy |
| **pi-sawtooth** *(recorded v4–v6)* | **$538.25** | **−62.4%** (`−$891`) | **84.5k** (−75.5%) | 372 lossless | **Lossless** |
| **pi-sawtooth** *(v6.x EOQ coordinated)* | **$393.71** | **−72.5%** (`−$1,036`) | **44.3k** (−87.1%) | 676 lossless | **Lossless** |

- **Long sessions** (19 folded sessions, 12,838 turns): **−65.8% recorded / −73.9% EOQ** vs Stock Default (`$423.77 / $323.05` vs `$1,238.81`), avg context **433.5k → 95.0k (−78.1%)**.
- **Beats every Stock Pi threshold with EOQ:** **−38.9%** vs Tuned (20%), **−31.4%** vs Matched (15%), **−24.4%** vs Optimal (10%) — **57W / 0L** across sessions without destructive compaction.
- **Live paired benchmark (v2 baseline, Gemini 4 Neon, 5×22 milestones, 100% solved):** **−21.8%** vs Stock Default (`$4.32` vs `$5.52`, half peak context `162k` vs `306k`), **−18.3%** vs built-in compaction @ 15% (`$5.28`, `8.2` fewer turns, `$0` external summarizer). Qwen4-Max pilot: **−52.8%** vs Stock Default.

### v6.17 Paging & Runtime Benchmarks

**Sealed Holdout vs v5.0** (`npm run bench:holdout`, 30 unseen sessions, 5 provider regimes):

| Provider Regime | Billed Cost Δ | Context Area Δ | Win / Loss | Recall Faults |
|---|---:|---:|---:|---:|
| **OpenAI** (LCP 0.10/1.00, 200k) | **−22.72%** | −28.87% | **23W / 7L** (`p=0.0052`) | 154 → 7 (**−95.5%**) |
| **DeepSeek** (LCP 0.02/1.00, 128k) | **−22.48%** | −22.34% | **16W / 7L** | 20 → 3 (**−85.0%**) |
| **Claude** (LCP 0.10/1.25, 200k) | **−22.33%** | −29.16% | **22W / 7L** (`p=0.0081`) | 96 → 7 (**−92.7%**) |
| **Qwen** (LCP 0.10/1.00, 1M) | **−20.89%** | −29.90% | **23W / 7L** (`p=0.0052`) | 154 → 7 (**−95.5%**) |
| **Gemini** (HeadSnap 0.05/1.00, 1M) | **−12.23%** | −29.08% | **17W / 8L** | 61 → 6 (**−90.2%**) |

*Plus **Idle-TTL Bayesian Free Sweep** (empirical across 60 sessions): 76 triggers, **86.8% precision**, **+$9.26** net saved (+1.76M input + 44.4M cacheRead tokens).*

**Speed, I/O & Quality** (`bench:hotpath`, `bench:lifecycle`, `bench:memory`):

| Metric | Result |
|---|---|
| Hot-path projection (200t / 300t warm) | **0.89 ms** (`5.10x`) / **1.41 ms** (`4.69x`), **−95.8%** checkpoint bytes |
| Extension hook latency (200t stress) | `tool_result` **0.23 ms** p50, `turn_end` **0.65 ms** p50, **0** mid-turn disk writes |
| Native memory store | **100%** morphological & identifier recall, **5.29 ms** load+verify, **0** external binaries |
| Test suite & typecheck | **289 / 289** passing (264 sawtooth + 25 quiet), **0** TypeScript errors |

### v6.18–v6.20 — Deeper Fault-Free Savings + Quiet TUI

**v6.18** deepened the sealed-holdout savings vs v5.0 by >=20% relative in every regime (gate-blind piggyback + fault-free assistant text folding): Claude **-32.84%** / OpenAI **-34.09%** / Qwen **-32.43%** / Gemini **-22.39%** / DeepSeek **-27.56%**, faults unchanged (7/7/7/6/3).

**v6.19** decoupled the fault-free assistant **text** (hot=1 turn) and **thinking** (hot=4) hot windows from fault-bearing call-args/tool-results (hot=8). Their recall never faults, so the tighter windows ride existing sweeps as piggyback folds — no extra cache busts.

| vs v6.18 (`ablate10`, $0 replay, 5 regimes) | Billed Δ | Recall Faults | Fault-increase sessions |
|---|---:|---:|---:|
| Dev (30 sessions) | **-1.60%** | 43 → 43 | 0 |
| Holdout (30 sessions) | **-1.12%** | 30 → 30 | 0 |

**v6.20** bundles the display-only [Quiet TUI](#quiet-tui-bundled) (`extensions/quiet/`) via a history-preserving merge of [pi-quiet](https://github.com/kanniep/pi-quiet) and rolls up the v6.18/v6.19 savings into the first GitHub release since v6.17 — **264/264** tests, **0** new tool schemas, **0** prompt tokens, no engine change.

### v6.21 — SafeSunk Paging, HeadSnap Inline EPR & TUI Hardening

Modularizes `v4-paging.ts` into `extensions/{paging-gate,paging-provenance,tui-safe}.ts` (crash-proof `safeRenderLines`/`safeTuiComponent` wrappers + `sanitizeTerminalInlineText` across footer & Quiet TUI + `npm run check:pin`), lowers HeadSnap pre-cache EPR thresholds (`bash >= 3 KiB`, `codemode >= 4 KiB` with `1,600`-char inline budget & >=40% reduction guard), adds canonical recursive `stableStringify` + `ask_user_question` fold exemption + `cmd:<650B` zero-fault guard, and introduces **HeadSnap-aware SafeSunk paging** (sunk `thinking` at age>=1, `callArg` piggyback at age>=4, full-prefix HeadSnap piggyback on flushes, and zero-bust HeadSnap inline EPR projection for `>=3 KiB` shell / `>=4 KiB` codemode tool results).

**Single-shot Sealed Holdout-30 & Dev-30** (`node scripts/replay-v51-holdout.ts --mode prod`, `$0` API spend):

| Regime | Holdout Δ vs `v6.20` | Holdout Δ vs `v5.0` | Holdout W/L (`p` vs `v6.20`) | Holdout Faults (`v5.0 → v6.20 → now`) | Dev-30 Δ vs `v6.20` (Faults) |
|---|---:|---:|---:|---:|---:|
| **Gemini** (HeadSnap 0.05/1.00, 1M) | **−18.94%** (**−21.07%** ProdEq) | **−40.29%** (**−39.72%** ProdEq) | **27W / 3L** (`8.43e-6`) | `53 → 5 → 2` (**−60%** vs `v6.20`) | **−12.31%** / **−15.44%** ProdEq (`6 → 0`) |
| **OpenAI** (LCP 0.10/1.00, 200k) | **−3.26%** | **−39.85%** | **26W / 4L** (`5.95e-5`) | `147 → 6 → 5` (**−16.7%**) | **−3.54%** (`8 → 0`) |
| **Qwen** (LCP 0.10/1.00, 1M) | **−3.26%** | **−38.50%** | **26W / 4L** (`5.95e-5`) | `147 → 6 → 5` (**−16.7%**) | **−3.40%** (`8 → 0`) |
| **Claude** (LCP 0.10/1.25, 200k) | **−2.05%** | **−37.72%** | **23W / 3L** (`8.80e-5`) | `89 → 7 → 5` (**−28.6%**) | **−3.03%** (`7 → 0`) |
| **DeepSeek** (LCP 0.02/1.00, 128k) | **−0.90%** | **−30.55%** | **17W / 7L** (`0.0639`) | `19 → 3 → 3` (**0%**) | **−2.36%** (`6 → 0`) |

---

## Why Use It

Standard compaction on long sessions falls into one of three traps: **no compaction** (paying rent on stale history until context rot), **external auto-compaction** (extra summarizer bill + lost details causing file re-reads), or **per-turn masking** (breaking the prompt cache every turn).

`pi-sawtooth` fixes all three:
- **Zero extra summarizer bill** — the agent folds finished spans inline during its normal turn.
- **100% prefix-cache monotonic** — sweeps are batched so cached prefixes stay hot on both LCP (Claude, OpenAI, Qwen, DeepSeek) and head-snapshot (Gemini) caches.
- **Lossless** — every paged tool result, call argument, image, and folded turn remains on disk for exact on-demand recall.

---

## How It Works

- **EOQ sawtooth folding & `[m]` meter** — enforces a 15% working-memory floor (EOQ-raised when cheaper on 200k–1M windows), folds inline via `compact_context` with 4-anchor summaries, guards a protected hot tail, and prevents compaction livelocks (`LL!`) and `>=92%` overflow emergencies.
- **Cache-aware LazySweep + free sweeps** — rent-or-buy scheduler batches cold paging only when break-even is reached, plus **Idle-TTL Bayesian free sweeps** when provider cache TTLs expire (DeepSeek exempt), **post-compact piggyback sweeps** right after a fold, and **HeadSnap-aware SafeSunk paging** (sunk thinking/call-arg piggyback + full-prefix HeadSnap piggyback + zero-bust inline EPR for `>=3 KiB` shell / `>=4 KiB` codemode tool results).
- **Full-spectrum lossless paging** — pages bulky non-error `toolResult`s (`#obs_NNN`), cold `toolCall` arguments (`#call_NNN` for `codemode`/`write`/`edit`), cold images, and prunes cold `thinking` blocks. Edit-aware supersession (including single-file `codemode` reads/writes and shell mutations) evicts stale snapshots early while pinning faulted refs; `read_ref` recalls anything verbatim. The paging core is split into pure `paging-gate.ts` / `paging-provenance.ts` modules with crash-proof `tui-safe.ts` rendering wrappers and `npm run check:pin` install auditing.
- **Zero-bloat runtime fast path** — content-verified `WeakMap` caches, deferred disk writes (**0** mid-turn I/O), and `O(1)/O(Δ)` session sync keep per-turn overhead near ~1 ms.
- **Scoped exploration & handoffs** — `/frame open|return` and automatic topic-shift consolidation fold finished exploration spans cleanly; `/handoff` compiles a repo-verified baton for the next session with zero new tool schemas.
- **Native cross-session memory (`~/.pi/agent/memory`)** — zero-dependency markdown+YAML store with **0** startup prompt bloat and **0** external binaries: 4 durable categories (`user`, `feedback`, `project`, `reference`), 12-rule secret scanner, SHA-256/`#symbol` staleness verification & `git mv` tracking, BM25F + MMR/AMIE retrieval, struggle-gate recall, GovMem candidate review, and background multi-machine git sync with rewrite-safe and bounded push-race retry. v6.21 adds worktree-canonical repo identity + read-only layered base store, suggestion-only stale-memory maintenance (`memoryAction` verify/archive), session-audit fixes (first-parent HEAD root, exact-name slug matching, nested edit/write counting, bounded ledger caps), and sanitized footer/Quiet TUI rendering.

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

## Quiet TUI (bundled)

Two display-only extensions (merged from [pi-quiet](https://github.com/kanniep/pi-quiet)) live in `extensions/quiet/` and are registered in `pi.extensions`. They never touch tool execution or LLM context — **0 prompt tokens, 0 tool schemas**.

### `compact-codemode.ts`
Shrinks each `codemode` row from ~25 lines to one:
- call: `codemode (14 lines) · tools.bash` (size + first nested call identity) + right-aligned start timestamp (`muted`).
- result: `✓ 12 calls · world (+33 earlier) · 1.4s · $0.02` — outcome is the script's return value (last output line); earlier lines disclosed as `(+N earlier)`; errors always surface, prefixed with the failing call name.
- running: `… running bash · 3/5 · 1.2s` (active nested call, done/total progress, live elapsed ticked every 250ms).
- `ctrl+o` expands the full script, every nested call, and full output.

### `round-summary.ts`
While a round is running, shows a plain-text status line in footer row 3 (`ctx.ui.setStatus`), ticked every second:

`⟳ 3 turns · 42.3s · cache 97% · $0.42`

When a round settles, appends a shaded status strip (never sent to the model) with the same compact summary and the round's completion timestamp right-aligned:

`⟲ 3 turns · 42.3s · cache 97% · $0.42`

In/out tokens and absolute cache reads are omitted because the footer already reports them; usage still sums every assistant message and any tool result reporting usage (nested codemode model calls included). Live status clears on settle/shutdown.

Timestamps are local (`HH:MM:SS` for today, `YYYY-MM-DD HH:MM:SS` for older entries). Tests: `npm run test:quiet` (25 cases via `jiti` against real `pi-tui` components).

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

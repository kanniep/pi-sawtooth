# pi-sawtooth

**Cache-aware working memory for long Pi sessions.**

`pi-sawtooth` is a self-managed context extension for [Pi](https://github.com/earendil-works/pi-mono). It keeps long coding sessions under a clean **15% working-memory budget** while protecting your provider's prompt cache — so compacting context actually *saves* money and turns instead of quietly costing more.

> Current release: **`v4.3`** — see [VERSIONS.md](./VERSIONS.md) and [GitHub Releases](https://github.com/kanniep/pi-sawtooth/releases).

## Results at a Glance

- **Lower cost:** **−21.8%** vs no compaction on multi-block Gemini 4 Neon sessions (`$4.32` vs `$5.52`), and **−3.0% to −5.2%** vs `v4.2` across 47 held-out real sessions on 5 provider cache regimes (Qwen `p<0.001`, Claude `p=0.004`).
- **Fewer turns / faster sessions:** **8.2 fewer turns** than built-in compaction at 15% (`93.8` vs `102.0`) and **26 fewer turns** than per-turn masking (`93.8` vs `120.0`), with **zero extra summarizer calls**.
- **Tool-heavy workloads:** programmatic paging alone cuts offline 120-step coding cost by **−28% to −56%** depending on provider.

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
- **Inline self-compaction** — when context hits the 15% budget, the agent calls `compact_context(...)` itself. No separate model call, no extra turn.
- **Protected hot tail** — recent turns and active tool calls are never compacted.
- **4-anchor handoff summaries** — folds preserve file paths/symbols, decisions + rationale, verified vs open status, and the next step + standing rules.
- **Programmatic tool paging** — bulky non-error tool outputs move to `refs/` and can be fetched back with `read_ref`; errors and hot outputs are exempt.
- **Lossless recall** — folded messages remain on disk and are retrievable by span or grep.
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
- `/footer` — toggle the sawtooth footer (off restores the stock Pi footer).

From a checkout:

```bash
npm install && npm run check      # typecheck + test suite
npm run report                    # cross-session cost, cache-hit%, and fold KPIs
npm run bench                     # counterfactual replay benchmark
npm run sim -- --fast             # calibrated prefix-cache simulation
```

---

## Reading the Footer

```text
~/proj (main* ↑2 ↓1)                          🪚 ⟲2 ✎1 ⚑3
↑34k ↓8.8k R202k CH91.3% $0.106 22%/150k-bud        (alibaba-maas) qwen4-max · high
```

- **`🪚 ⟲2 ✎1 ⚑3`** — activity counters (zero counters are hidden):
  - **⟲ folds** — times old conversation was compressed into a summary.
  - **✎ edits** — total history rewrites (folds + smaller trims).
  - **⚑ pins** — archived outputs kept readily available.
- **`22%/150k-bud`** — working-memory fill against the 15% budget; yellow at 60%, red at 100%; `!` = fold now, `!!` = hard gate active.
- **`(main* ↑2 ↓1)`** — git status: `*` dirty, `↑n ↓n` ahead/behind, `✗n` conflicts.
- **`⚠pending`** — a history rewrite is waiting for provider acceptance.

---

## Further Reading

- **[VERSIONS.md](./VERSIONS.md)** — tagged release history and test status.
- **[TECHNICAL.md](./TECHNICAL.md)** — cache-economics equations, architecture, and benchmark tables.
- **[RESEARCH.md](./RESEARCH.md)** — literature survey behind the design.
- **[MEASUREMENT.md](./MEASUREMENT.md)** — evaluation methodology and metrics.
- **[COMPARISON.md](./COMPARISON.md)** — comparison with `pi-vctx`.

---

## License

MIT. Originally forked from [xiyanzhou/pi-freehand](https://github.com/xiyanzhou/pi-freehand) (MIT) and inspired by Microsoft's FreeHand editable-transcript design ([arXiv:2612.02442](https://arxiv.org/abs/2612.02442)).

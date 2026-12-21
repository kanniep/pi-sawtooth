# Context management for long-horizon coding agents — research map

Deep-research map of every technique and paper we could find (2023–Dec 2026) on managing agent context under prefix caching, plus the combination we selected for pi-sawtooth and the live evidence behind it. Companion to `README.md` (overview), `TECHNICAL.md` (formal architecture, cache-economics proofs, and benchmark specification), `MEASUREMENT.md` (evaluation methodology, statistics, and reporting protocol), and `scripts/ab/README.md` (live A/B harness).

---

## 1. The problem, stated precisely

An agent loop resends the whole growing history every turn. Under prefix caching the marginal cost of a turn is:

`cost = P_uncached * (delta + rebuilt_suffix) + P_cache * (cached_prefix) + P_output * out`

with `P_cache ≈ 0.05–0.10 * P_uncached`. Everything below is a lever on one of three quantities: **what enters context** (offloading, masking, JIT retrieval), **what stays in context** (compaction, folding, eviction), and **how much of the prefix stays cached** (byte-stability, batch discipline, provider geometry). Chroma's *Context Rot* study (18 models, Jul 2025, [research.trychroma.com/context-rot](https://www.trychroma.com/research/context-rot)) adds the quality side: every model degrades as input tokens grow, so smaller live context is also an accuracy lever, not just cost.

---

## 2. Taxonomy (EMNLP 2026 survey frame + cache economics)

The EMNLP 2026 survey ([2026.emnlp-main.2396](https://aclanthology.org/2026.emnlp-main.2396)) classifies along three axes — **target** (what is compressed), **mechanism** (how), **control policy** (who decides) — and names three recurring failure modes:

- **F1 Pre-compression decision error** — compacting the wrong thing at the wrong time (our live `+15.9%` on forced early folds; CTXAgent's "some models compact so often that other costs increase"; ContextPilot: fixed window-fraction triggers `τ·W` drift linearly away from optimal `H*` as windows scale to 1M+, and no single fixed token constant is robust across price/growth regimes).
- **F2 In-compression information loss** — summaries dropping standing rules/state (ConPACT: chat-only standing rules drop ~33% on first compaction; Compact-Bench: 5–64% task-preservation damage; ContextPilot 30-session dose-response: mean loss slope is ~0 facts/compaction, **but failures are bimodal and silent** — `2/24` compacted runs silently lost most probed facts without re-fetching, matching our live Qwen4-Max `summary-only` charter drop).
- **F3 Post-compression access failure** — pruned info needed again, with no cheap way back (re-read churn: TUM Complexity Trap +13–15% turn elongation; our `reReads` telemetry).

The rate–distortion lens ([arXiv:2607.08032](https://arxiv.org/abs/2607.08032)) unifies KV eviction, prompt pruning, and agent memory as one problem: *what to keep, at what fidelity, under a budget, before the query is known* — and observes that every layer's keep-signal (attention/recency) fails the same way: discarding, pre-query and irreversibly, exactly what the query later needs. **Lossless recoverability is the only structural fix**, which is why recall-by-ID appears in every winning design below.

---

## 3. Technique catalog

### 3.1 Self-managed / proprioceptive context (the agent edits its own context)
| Technique | Source | Core idea |
|---|---|---|
| Editable append-only transcript + `[m]` meter | FreeHand, Microsoft, [arXiv:2612.02442](https://arxiv.org/abs/2612.02442) | Model prunes/folds its own transcript; two optimal modes: tail-surgical pruning (Fig. 7) and sawtooth milestone folds (Fig. 6b, −63% in paper's runs) |
| Proprioceptive dashboard | VISTA, [arXiv:2606.30005](https://arxiv.org/abs/2606.30005) | Models are blind to their own context; surface typed blocks, per-block token usage/recency/budget; archive as recoverable payloads. Gemini-3-Flash on LOCA-Bench: 22.7% → 50.7% |
| Self-controlled context via 2 tools | CTXAgent, [arXiv:2610.34425](https://arxiv.org/abs/2610.34425) | Frontier models (Opus 5.5) self-manage: matches Claude Code success at **−34%** vs its 200k config, **−49%** vs default; caveat: some models over-compact (F1) |
| Budget-denominated meter + shrink gate | CLM, [arXiv:2609.37725](https://arxiv.org/abs/2609.37725) | Meter denominates against a working budget, not the window; visible entry IDs |
| Self-organizing memory | [arXiv:2611.11929](https://arxiv.org/abs/2611.11929) | Agents can organize external memory without fixed schemas |

### 3.2 Compaction / folding (shrink what stays)
| Technique | Source | Core idea |
|---|---|---|
| Threshold summarization (harness-native) | Claude Code / pi `compact()` | Summarize when window fills. Live (our A/B): **−4.3% vs baseline, p=0.08 (not significant)** — summarizer tax + cache wipe + elongation eat the savings |
| **Truncation-faithful compaction** | CliffCompaction, [arXiv:2609.26779](https://arxiv.org/abs/2609.26779) | Only truncate/drop, **never rephrase**; **never compact a compaction** (each pass operates on original content only; prior compacted output discarded) → no drift accumulation; −50% cost, >1M-token continual learning; scaffold-agnostic API proxy |
| Learned when/what to compact | AutoCompact, [arXiv:2610.02163](https://arxiv.org/abs/2610.02163) | SFT+RL on judge-corrected compaction decisions; +9.2% SWE-bench Verified. Needs training access — not applicable to API-only frontiers |
| Guideline-optimized compression | ACON, ICML 2026, [PMLR v306 kang26b](https://proceedings.mlr.press/v306/kang26b.html) | Iteratively refine natural-language compression guidelines from failure analysis; distill into small compressor; −26–54% peak tokens |
| Multi-scale / milestone folding | AgentFold, ICLR 2026, [arXiv:2510.24699](https://arxiv.org/abs/2510.24699); Context Folding, ICML 2026, [PMLR v306 sun26x](https://proceedings.mlr.press/v306/sun26x.html) | Keep compact leading summaries cached; roll them up when they stack |
| **Recoverable multi-resolution folding + landing-point pricing** | Folio, [arXiv:2611.16627](https://arxiv.org/abs/2611.16627) | Record 3 linked levels sharing one handle space (`t3.12`): **L1** model-written turn note inside ordinary reply, **L2** runtime event manifest, **L3** raw source records. Runtime folds programmatically (`0.6s` median, no summarizer call), prices explicit landing point `S = B + L + D` (base prefix + retained layout + persistent `dossier`), and recovers via `scan`/`ctx`/`dossier`. LOCA-Bench: **66/75** solved vs 54 model-compaction and 49–59 Claude Code/Codex/SoL-Pi at **2.4× lower cost** |
| **Reversible rendering + duplicate stubbing** | ReFold, [arXiv:2610.07863](https://arxiv.org/abs/2610.07863) | Training-free rendering layer over immutable history: stubs content an earlier turn already displayed + folds agent-marked finished turns to 1-line notes, rewriting cached prefix in **chunked batches** every *k* steps; up to **2.5×** token cut, avoids **92%** of forced compactions, up to **3.4×** cost cut |
| **Asynchronous progressive compaction** | APEC / CompactionBench, MSR preprint | Summarizes completed segments in the background into fine-grained indexed cards appended to an **append-only compacted prefix** while active tail continues — moves `22%` turn-time stall off critical path and preserves LCP prefix reuse (**−33.5%** input tokens, **−25.3%** cost, **−9.6%** time; *note: append-only summary prefixes preserve cache on LCP providers, not on head-snapshot Gemini*) |
| Structure-guided memory folding | MemFolder, [arXiv:2611.26427](https://arxiv.org/abs/2611.26427) | Fold external memory along structural boundaries |
| Weighted task/subtask/action hierarchy | WMT, [arXiv:2608.20631](https://arxiv.org/abs/2608.20631) | Weights decide which memories stay active |

### 3.3 Keeping things OUT of context (input-side)
| Technique | Source | Core idea |
|---|---|---|
| Tool-result offloading | LangChain FilesystemMiddleware; Agno `offload_tool_results` | Results >N chars go to filesystem; context keeps an envelope (preview, size, `result_id`) readable on demand |
| **Hot-window observation projection** | SoL-Pi `ObservationPack`, NVlabs, [arXiv:2609.20519](https://arxiv.org/abs/2609.20519) | Archives outputs `>10 KiB`, sends full body for **2 requests**, then projects stable handle + size + `1 KB` head/tail line excerpt with exact page recall (**+5.3%** score, **−9.8%** `$/score` standalone on EdgeBench; *retroactive 2-turn projection requires LCP caching to avoid head-snapshot wipes*) |
| **Pre-insertion verified log reduction** | SoL-Pi `Evidence-Preserving Reducer` + `Action Fusion`, [arXiv:2609.20519](https://arxiv.org/abs/2609.20519) | Compresses `≥4 KiB` build/test logs **before first prompt insertion** via cheap model into a receipt checked by a **deterministic verifier** (schema, hash, exit code, exact quotes, size; raw fallback on fail) — 100% cache-safe on *all* geometries; `Action Fusion` fuses file edit + follow-up command (`3 → 2` calls) |
| Observation masking | Complexity Trap, [arXiv:2508.21433](https://arxiv.org/abs/2508.21433); Cache Engineering, [arXiv:2610.28577](https://arxiv.org/abs/2610.28577) | Replace stale tool outputs with short structural stubs; keeps reasoning/actions. **Live (our A/B, head-snapshot caches): +179.3% cost** — every mask edit wipes the whole dynamic prefix |
| Truncation → masking → summarization → JIT-retrieval ladder | Beyond HI Labs, [beyondhilabs.com](https://beyondhilabs.com/blog/tool-output-pruning-for-agents) | Ordered escalation of tool-output pruning aggressiveness |
| Deferred tool loading | Baseten | Lazy-load tool schemas; **−62.5%** cost with no model/harness change |
| Just-in-time materialization | our `platform-evolution` design; JIT retrieval generally | Materialize large reference docs only when the milestone needs them |

### 3.4 External memory / lossless recall
| Technique | Source | Core idea |
|---|---|---|
| OS-style paging | MemGPT, [arXiv:2310.08560](https://arxiv.org/abs/2310.08560) | Context window as RAM, store as disk; model pages via function calls |
| Lossless recall by ID | ACM, [arXiv:2607.23809](https://arxiv.org/abs/2607.23809) | Offloaded raw entries recoverable exactly; pruning never causes re-execution |
| Append-only archive + range patches | sawtooth `transcript.jsonl` | Originals never destroyed; compaction = patch log |

### 3.5 Serving-side KV management (context for completeness; API consumers can't control these)
| Technique | Source | Core idea |
|---|---|---|
| Radix-tree prefix cache | SGLang RadixAttention, NeurIPS 2024 | LCP matching across requests |
| Block-level APC | vLLM Automatic Prefix Caching | Reuse KV blocks on prefix match |
| Hierarchical prefix scheduling | CacheSched, ATC 2026 | Batch-matching cache reuse across DP ranks |
| Token eviction | H2O, SnapKV, StreamingLLM, PyramidKV (+ surveys [2412.19442](https://arxiv.org/abs/2412.19442), [2607.02574](https://arxiv.org/abs/2607.02574)) | Keep heavy-hitter/recent tokens' KV inside the window |
| **Metastability of prefix-cached agent serving** | Bursts That Outlast Themselves, [arXiv:2611.13412](https://arxiv.org/abs/2611.13412) | Brief arrival bursts leave vLLM/SGLang in a degraded ~10%-hit regime for ~70 min; fix = budgeter bounding resident KV demand. **Explains the probabilistic implicit-cache eviction misses we observed on Gemini** |
| Coordinated KV residency + adaptive prefix eviction | [arXiv:2612.16206](https://arxiv.org/abs/2612.16206) | Cross-instance KV placement for agentic workloads |
| **Cache-preserving compaction admission** | CARTA, [arXiv:2612.14381](https://arxiv.org/abs/2612.14381) | Coordinates admission, compaction, and KV eviction; applies a compaction plan at prefix lookup *only if* it preserves all reusable cached tokens (**+14–32%** throughput, **−36%** cumulative context tokens) |

### 3.6 Cache-aware compaction economics (when editing context is net-positive)
| Technique | Source | Core idea |
|---|---|---|
| Break-even law R* | Yang et al., [arXiv:2611.22238](https://arxiv.org/abs/2611.22238) | An edit pays iff `R > R* = (1−c)·S_after / (c·B_net)`; masking saves 19–41% at c=1 but **costs +38–116% at c=0.1** |
| EOQ batching | CADOC, [arXiv:2609.37012](https://arxiv.org/abs/2609.37012) | Once the prefix breaks, fold ALL pending stale items up to the raw Hot Tail at zero extra suffix cost (~40% input cut) |
| **Window-independent EOQ + ski-rental + cold-cache law** | ContextPilot, [Seychal 2026](https://anuhtole.github.io/contextpilot-paper.pdf); Context Is Inventory, Cheng 2026 | Rent-or-buy optimum `H* = σ + sqrt(2·g·A/h)` is **independent of window `W`** (`H* ≈ 109k` at `g=3.6k`; 92%-of-1M trigger overpays **+28%**); movable cost share `≤ √2 − 1 ≈ 41.4%`; flatness `(x + 1/x)/2` (`≤25%` movable excess within `2×`). Online **ski-rental** (`h ∑(H_k − s_k) ≥ K(H)`) fires within `≤2` calls of `n*` without estimating `g`. **Cold-cache rule**: post-TTL fold is immediately profitable iff `(w − 1)(S + H) > o·σ_o + w(S + s) + P` (requires `w > 1`: `H > 88k` at `w=2`, `>319k` at `w=1.25`; *never* immediately free at `w=1`). Remaining-horizon predictors add **≤2%** even with an oracle |
| **Plan-boundary debt-aware cost gate** | SoL-Pi `Online Context Compact`, [arXiv:2609.20519](https://arxiv.org/abs/2609.20519) | Checks compaction at `update_plan` step completion; compares projected savings (observed requests/step capped by window fill) against `cacheWriteReadRatio` (`12.5`) + unrecovered rewrite debt from prior compactions (full 4-mechanism stack: **−44.7–49.0%** token traffic, **−33.2%** cost vs Pi on EdgeBench) |
| Byte-identical prefixes | TokenPilot, [arXiv:2606.17016](https://arxiv.org/abs/2606.17016) | Stable prompt prefix + conservative batch eviction |
| Cross-provider caching evaluation | Don't Break the Cache, [arXiv:2601.06007](https://arxiv.org/abs/2601.06007) | Empirical comparison of full-context vs system-only vs rolling cache strategies across OpenAI, Anthropic, and Google on multi-turn agentic loops |
| Production telemetry + keep-alive | MSR CompactionBench preprint; Agentic Coding in the Wild, [arXiv:2608.00101v2](https://arxiv.org/abs/2608.00101) | `13.5M` sessions: `7.8%` compact → `44.2%` of tokens; median sync compaction takes **22% of turn time** (P90 `34%`) and drops cache hit **99% → 27%** (`−57.8 pp`). Across `819M` conversations / `5.7B` calls: KV hit averages **90%** within-turn, **52%** across turn boundaries (median idle `25.2 min`), **6%** after model switch; harness **API keep-alive** cuts turn-boundary token cost **−14.9%** |

### 3.7 Provider cache geometry (as of Nov–Dec 2026)
| | OpenAI | Anthropic | Google Gemini |
|---|---|---|---|
| Mode | automatic | **explicit** `cache_control` breakpoints (max 4) | implicit (since 2.5) + explicit billed hourly |
| Order | tools → instructions → messages (instructions uncached on some Responses paths) | tools → system → messages | system + tools static head, then dynamic |
| Min size | 1024 tokens | 1024 tokens (per breakpoint, ≥2048 for some models) | implicit: no documented floor; explicit: 4096 |
| TTL | 30 min min (GPT-5.6+) | 5 min default, 1 h optional | implicit: undocumented best-effort; explicit: hourly |
| Read price | 0.1× input (0.05× on GPT-6.2 Sol) | 0.1× input (0.05× Sonnet 5.5) | 0.05–0.075× input |
| Write price | 1.25× input | 1.25× input | implicit: free; explicit: hourly storage |
| Invalidation | prefix match to breakpoint | prefix match to breakpoint | **head-snapshot: any change behind the previous head resets cacheRead to the static head** (our live billing traces; NOT partial LCP) |

Sources: [theaiengineering.com](https://theaiengineering.com/articles/prompt-caching), [HoneyHive](https://www.honeyhive.ai/learn/prompt-caching), [diffox.ai](https://diffox.ai/blog/prompt-caching), [platform.claude.com docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-use-with-prompt-caching), [anthropics/skills](https://github.com/anthropics/skills/blob/main/skills/claude-api/shared/prompt-caching.md).

**Universal rules:** (1) stable content first, volatile last; (2) eliminate per-request churn (timestamps, UUIDs) from the head; (3) tool-definition edits invalidate everything after them; (4) hit rate = cached input / total input, but read the provider's usage fields carefully (Anthropic excludes cached from `input_tokens`; OpenAI/Google include them).

### 3.8 Benchmarks & evaluation
| Benchmark | Source | What it measures |
|---|---|---|
| CompactionBench | MSR preprint; [arXiv:2608.00101](https://arxiv.org/abs/2608.00101) | Production compaction telemetry (13.5M sessions) + persistent multi-turn repo-evolution benchmark (single-issue suites like Terminal-Bench 4.0 barely trigger 1 compaction) |
| EdgeBench | [edge-bench.org](https://edge-bench.org/); [arXiv:2609.20519](https://arxiv.org/abs/2609.20519) | 51-task open-source long-horizon executable agent suite for held-out `$/score` token-efficiency evaluation |
| ConPACT | [arXiv:2608.11242](https://arxiv.org/abs/2608.11242) | Standing-rule retention across compaction (chat-only rules 6× more fragile than build specs) |
| Compact-Bench | [arXiv:2610.31710](https://arxiv.org/abs/2610.31710) | Executable continuation + recurring-detail retention; 5–64% damage range |
| Benchmarks Are Surprisingly Compaction-Friendly | [arXiv:2610.31778](https://arxiv.org/abs/2610.31778) | Disk state masks compaction loss; chat-only rules drop ~33% on 1st compaction |
| StaminaBench | [arXiv:2606.19613](https://arxiv.org/abs/2606.19613) | Multi-turn drift; grade strictly via black-box public facade |
| LOCA-Bench | ICML 2026, [arXiv:2602.07962](https://arxiv.org/abs/2602.07962) | Controllable extreme context growth (tool outputs) |
| Complexity Trap | [arXiv:2508.21433](https://arxiv.org/abs/2508.21433) | Summary quality ≤2.45/5 on file/artifact ledgers → re-read churn |

---

## 4. Our live evidence (the selection ground truth)

Randomized paired-block A/B on real provider billing (`gemini-4-neon`, 22-milestone `platform-evolution` sessions, 5 blocks × 3 arms = 330 graded milestones; `scripts/ab/results-neon-5blocks.jsonl`):

| Arm | Mean cost | vs baseline | Turns | Cache hit | Peak ctx |
|---|---:|---:|---:|---:|---:|
| baseline-none (never compact) | $5.520 | — | 88.8 | 95.7% | 305.6k |
| summary-only (native threshold compaction @15%) | $5.283 | −4.3% (p=0.125, ns) | 102.0 | 93.7% | 166.6k |
| **sawtooth (self-managed, head-snapshot-aware)** | **$4.316** | **−21.8% (p=0.0313 exact sign-flip, 5/5 blocks)** | 93.8 | 94.3% | 161.8k |

Earlier pilots: masking-only **+179.3%** (41 head-snapshot wipes); sawtooth pre-patch with warm `[id,id]` nibbles **+62.3%**; forced early folds at 1.2% budget **+15.9%**; short single-prompt tasks (6–9 turns, ~20k ctx): compaction never triggers, all policies identical (cost-neutral).

**What the evidence pins down:** on implicit head-snapshot caches, *every* historical edit is a full-prefix rebuild. Therefore: (a) editing context is only net-positive in large-batch, low-frequency folds with many warm turns after; (b) masking/rolling edits are catastrophically wrong; (c) threshold summarization's separate summarizer pass + single big wipe ≈ break-even at best; (d) on short tasks, do nothing.

Cross-provider LCP pilot on real provider billing (`alibaba-maas/qwen4-max`, identical 22-milestone `platform-evolution` protocol, 1 paired block × 3 arms; `scripts/ab/results-qwen-pilot.jsonl`):

| Arm | Solved | Milestones | Charters | Cost | vs baseline | Turns | Cache hit | Peak ctx |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| baseline-none | 100% | 22/22 | 3/3 | $5.708 | — | 151 | 98.7% | 562k |
| summary-only (native @15%) | **0%** *(SC2 fail)* | 22/22 | **2/3** | $4.249 | −25.6% *(broken)* | 185 | 96.0% | 177k |
| **sawtooth** | **100%** | **22/22** | **3/3** | **$2.697** | **−52.8% (−$3.011)** | **141** | **93.1%** | **108k** |

- **LCP geometry + ConPACT F2 confirmed live:** Qwen's OpenAI-compatible cache preserved partial prefixes across all 6 sawtooth folds (`93.1%` aggregate hit, capping context at `108k` vs `562k`), whereas `summary-only` paid `$0.428` in summarizer calls and suffered a silent **ConPACT F2 standing-rule drop** (passed all 22 milestone tests, violated chat-only charter SC2 on M15–M22).

**Scope & boundary conditions:** Primary statistical confirmation ($N = 5$ paired blocks, 110 milestones/arm, exact paired sign-flip $p = 1/32 = 0.0313$) was run on Google Gemini head-snapshot implicit caching, complemented by an $n = 1$ directional cross-provider LCP block on Alibaba Qwen4-Max (where true LCP partial-prefix preservation makes Regime 1 `tail-surgical` trims viable whenever $R^* \le 15\text{t}$). In `platform-evolution`, 4-anchor summaries sufficed with `recalls = 0`, so the `recall:[start,end]` safety net is validated primarily via unit/integration and information-loss stress tests rather than frequent live triggers.

---

## 5. Selected combination for pi-sawtooth

**Job profile:** live coding agent across both **head-snapshot** (Gemini) and **LCP/breakpoint** (Anthropic/OpenAI/Qwen) frontier APIs, long multi-milestone sessions, minimize `$/solved` at equal solve + charter-retention rate, no training access, no serving-side control.

### Already implemented (validated live)
1. **Byte-stable prompt + tools** (TokenPilot; provider geometry) — static `<transcript>` section, volatile landmarks only in the appended `[m]` tail; 0 prompt mutations.
2. **Proprioceptive meter** (VISTA/CLM/FreeHand) — `[m]` with ctx/budget/ids/hit/grace; the model sees exactly what the rate-distortion lens says it must: size, recency, budget.
3. **Cache-geometry-aware trigger** (Yang R*) — fold at ≥15% budget (or after a genuine post-idle TTL miss only when forward-looking $R^* \le 15\text{t}$ holds, avoiding single-turn sunk-cost double busts); proxy-aware Gemini detection + persisted runtime head-snapshot detection (`observedHeadSnapshotCache` in `sawtooth-pins`) survive `/reload` and restarts.
4. **EOQ batch fold to the Hot Tail** (CADOC) — one `compact_context({replaces:[0, cut]})` per epoch; never warm nibbles (the +62.3% lesson).
5. **Multi-scale rollup** (AgentFold) — stacked leading summaries rolled up from #0 within the same fold.
6. **Lossless recall by ID** (ACM/MemGPT disk tier) — append-only archive, `recall:[start,end]`.
7. **Standing-rule anchoring** (ConPACT) — 4-anchor summaries explicitly carry standing session rules; 3/3 charters retained across folds in every live `sawtooth` run (5/5 Gemini blocks + Qwen4-Max LCP pilot, where native `summary-only` dropped SC2).
8. **Black-box contract grading** (StaminaBench) for evaluation; per-milestone + charter audits.

### Adopt next (highest value per effort)
9. **Window-independent ski-rental / EOQ trigger + `w`-aware cold-cache rule** (ContextPilot; Context Is Inventory) — replace fixed `0.15·W` with online ski-rental (`h ∑(H_k − s_k) ≥ K(H)`) or `H* = s + sqrt(2·g·A/h)` bounded by a window safety cap, plus exact post-TTL cold-cache gating for write-premium models (`w > 1`). Fixes `1M` over-holding (`157k` vs `H* ≈ 90k`) and `128k–200k` premature folding (`30k` vs `H* ≈ 90k`).
10. **Folio L1/L2 fold manifests + persistent `dossier` + landing-point pricing + ReFold dedup** — auto-extract deterministic **L2** archive manifests (files read/edited, symbols, commands/exit codes, recall IDs) + keep a non-evictable standing-rule `dossier`, price retained hot-tail layout `S = B + L + D`, stub duplicate earlier tool outputs at fold time, and optionally emit 1–2 line **L1** milestone notes. Attacks post-fold turn elongation (+5t, `reReads=1.0`) and silent F2 fact drops simultaneously.
11. **Pre-insertion verified log reduction** (SoL-Pi EPR) — compress `≥4 KiB` raw build/test dumps *before first prompt insertion* with deterministic receipt verification and raw fallback; unlike retroactive masking, first-insertion reduction never mutates cached prefixes on any provider.
12. **CliffCompaction discipline** — prefer truncation-faithful folds for tool outputs (drop/trim verbatim spans, keep structural anchors) over prose rewriting; and when re-folding a region, discard the prior compacted output and re-derive from originals (never compact a compaction).
13. **ACON-style guideline refinement** — after each A/B block, mine post-fold `reReads`/grep-lookup events and refine the 4-anchor summary guidelines (paths/symbols, decisions, verified status, next step). No training; pure prompt/telemetry loop.

### Noted, harness-level (out of extension scope)
14. **Deferred tool loading** (Baseten, −62.5%) — lazy tool schemas; a pi-harness lever.
15. **Tool-result offloading envelopes & Action Fusion** (Agno/LangChain; SoL-Pi `edit`/`write` + follow-up command) — pi's `codemode` already covers both by keeping bulky intermediate outputs inside the sandbox and chaining edits + test verification in a single tool turn.
16. **Turn-boundary API keep-alive** (arXiv:2608.00101v2, −14.9% turn-boundary token cost) — idle-predicted cache keep-alive pings across multi-minute user pauses.

### Rejected (with evidence)
- **Observation masking / rolling edits** — +179.3% live on head-snapshot caches (also Yang: +38–116% at c=0.1).
- **Threshold summarizer compaction as the primary policy** — −4.3% ns on Gemini, ConPACT F2 charter failure on Qwen4-Max; summarizer tax + wipe + elongation + rule loss.
- **Remaining-horizon predictors for compaction gating** — ContextPilot shows ≤2% gain even with an oracle due to back-loaded session growth.
- **Asynchronous background LLM summarizers** (APEC) — `sawtooth` pays `$0` summarizer tax and `0` extra turns by prepending `compact_context` inside `codemode`, so there is no 22% foreground summarizer stall to move off-path (while LCP summary-prefix preservation up to 18k tokens is already built in).
- **Learned compaction policies** (AutoCompact) — requires SFT/RL access to the model.
- **Serving-side KV management** — irrelevant to API consumers; useful only as an explanation of observed implicit-cache evictions (Bursts, metastability, CARTA).
- **Warm below-budget nibbling of any kind** — +62.3% pre-patch; CTXAgent's over-compaction caveat generalizes it.

### v3 Shipped Results & `v3.1` Follow-Up Hypothesis (`2026-12-19`)
Shipped Core 3 mechanisms (`extensions/v3-mechanisms.ts`, wired into `extensions/index.ts`) and evaluated under the pre-registered `MEASUREMENT.md` protocol (`scripts/ab/prereg/2026-12-19-v3-eoq-folio-epr.md`):

- **`gemini-4-neon` (1.0M, head-snapshot implicit cache, `N=5` paired blocks, `platform-evolution` 22 milestones + 3 ConPACT charters):** `$5.316 -> $4.590` (`-13.67%`, `-$0.727`, 95% paired-t CI `[-$1.300, -$0.154]`, `p(1s) = 0.0313`, `MDE80% = 11.93%`, `5/5` solved, `100%` charters `0-REG(N=5)`, peak `306.4k -> 132.9k` `-56.6%`, token-turn area `14.41M -> 7.06M` `-51.0%`, `2.8` avg folds).
- **`qwen4-max` (1.0M, LCP implicit cache, `N=1` transfer block):** `$6.373 -> $2.186` (**`-65.71%`**, `-$4.188`, `130` vs `142` turns, `1/1` solved, `100%` charters, peak `659.8k -> 123.7k` `-81.3%`, area `44.67M -> 9.32M` `-79.1%`, `3` folds) — beating `v2`'s `$2.70` (`-52.8%`) by `-19%`.
- **200k-window simulator (`claude-sonnet-4-5`, 120 steps, direct audit run):** v3 EOQ `3` folds / `93.2%` hit / `$3.848` vs fixed-15% `15` folds / `83.6%` hit / `$3.093` — fewer folds and higher hit, but **24% more expensive**; the simulator's 3.9k static overhead also mismatched the extension's old hardcoded `B = 14k` (fixed in v3.1).
- **Post-run audit corrections & `v3.1` (2026-12-21; P0/P1 implemented, requires fresh pre-registration before shipping):** On 22-milestone `gemini-4-neon`, `v3` averaged `$4.590` (`2.8` folds) vs `v2`'s `$4.316` (`~1.8` folds; `+6.3%`, cross-date confounded). All 14 Neon folds were preceded within 5 meters by an over-budget `!` nudge, not an independently firing ski-rental/EOQ trigger. Actual post-fold landing on Neon was `s ≈ 36.5k` (`[m] edit` meter; next-call billed prompt `42.4k`), **not** `50–56k`; fold rewrite cost `A ≈ 42–47k` input-equiv, **not** `65k`. EPR-lite, w-aware cold-cache, and ski-rental were dormant/unconfirmed live; `[Dossier]` duplicated existing summary rules; v3 Neon showed a process regression (`toolErrors 12.2 vs 3.4`, `reReads 3.6 vs 0.2`) despite saturated 22/22 milestones. `v3.1` now uses an observed landing EMA, explicit `A = w*s + o*σ_o + refetch + overhead`, running-mean growth + ±8% budget hysteresis, finite-horizon deferral, implicit-cache w/h correction, fold telemetry, unique run dirs, and a real anonymized hindcast fixture. Next: fresh pre-registered same-day `N=10` Neon + `N=5` Qwen + held-out log-heavy/200k/1M tasks (`scripts/ab/prereg/2026-12-21-v31-eoq-model.md`).

---

## 6. Full reference list

1. FreeHand — Microsoft, arXiv:2612.02442
2. CLM: Context Language Models — arXiv:2609.37725
3. Context Has a Price (break-even law) — Yang et al., arXiv:2611.22238
4. CADOC — arXiv:2609.37012
5. ACM: Agentic Context Management — arXiv:2607.23809
6. AgentFold — ICLR 2026, arXiv:2510.24699; Context Folding — ICML 2026, PMLR v306 sun26x
7. TokenPilot — arXiv:2606.17016
8. The Complexity Trap — arXiv:2508.21433; Cache Engineering for Agents — arXiv:2610.28577
9. Context Rot — Chroma, Jul 2025
10. MemGPT — arXiv:2310.08560
11. VISTA / LLM Agents Are Latent Context Managers — arXiv:2606.30005
12. CTXAgent — arXiv:2610.34425
13. CliffCompaction — arXiv:2609.26779
14. AutoCompact — arXiv:2610.02163
15. ACON — ICML 2026, PMLR v306 kang26b
16. Folio — arXiv:2611.16627
17. MemFolder — arXiv:2611.26427
18. Weighted Memory Tree — arXiv:2608.20631
19. What to Keep, What to Forget (rate–distortion) — arXiv:2607.08032
20. Context Compression for LLM Agents: A Survey — EMNLP 2026, 2026.emnlp-main.2396
21. LLM Agent Memory: A Survey — AACL 2026, 2026.aacl-long.169
22. Agentic Coding in the Wild (v1/v2) — arXiv:2608.00101; Benchmarking Long-Horizon Agent Context Compaction with CompactionBench (APEC) — Liu, Qiu, Goiri et al., Microsoft Azure Research / UIUC preprint (2026)
23. ConPACT — arXiv:2608.11242
24. Compact-Bench — arXiv:2610.31710
25. Benchmarks Are Surprisingly Compaction-Friendly — arXiv:2610.31778
26. StaminaBench — arXiv:2606.19613
27. LOCA-Bench — ICML 2026, arXiv:2602.07962
28. Bursts That Outlast Themselves — arXiv:2611.13412
29. Coordinated KV Cache Residency and Adaptive Prefix Eviction — arXiv:2612.16206
30. KV-cache management surveys — arXiv:2412.19442, arXiv:2607.02574, ACL Findings 2026 1916
31. SGLang / RadixAttention — NeurIPS 2024; vLLM Automatic Prefix Caching docs; CacheSched — ATC 2026
32. Provider prompt-caching docs/guides — platform.claude.com, theaiengineering.com, honeyhive.ai, diffox.ai, braintrust.dev, anthropics/skills
33. Tool-output pruning ladder — beyondhilabs.com; Tool-result offloading — agno.com, langchain.com; Deferred tool loading — baseten.co
34. pi-sawtooth live A/B evidence — scripts/ab/results-neon-5blocks.jsonl, scripts/ab/results-qwen-pilot.jsonl, scripts/ab/results-neon-pilot.jsonl, scripts/ab/results.jsonl
35. ContextPilot: When Should an Agent Compact? Cache-Aware Rent-or-Buy Timing — Anatole Seychal (UC Berkeley, 2026), https://anuhtole.github.io/contextpilot-paper.pdf; Context Is Inventory — Cheng (2026)
36. SoL-Pi: Recursively Scaling Auto-Research Loops for Efficient Agent Harnesses — NVlabs, arXiv:2609.20519 (https://nvlabs.github.io/SoL-Pi/)
37. ReFold — arXiv:2610.07863
38. CARTA: Coordinating Session Admission, Context Compaction, and Cache Eviction for Memory-Constrained LLM Serving — arXiv:2612.14381
39. Don't Break the Cache: An Evaluation of Prompt Caching for Long-Horizon Agentic Tasks — arXiv:2601.06007
40. EdgeBench — https://edge-bench.org/ (held-out long-horizon evaluation suite in arXiv:2609.20519)

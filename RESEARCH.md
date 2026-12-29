# Context management for long-horizon coding agents — research map

Deep-research map of every technique and paper we could find (2023–Dec 2026) on managing agent context under prefix caching, plus the combination we selected for pi-sawtooth and the live evidence behind it. Companion to `README.md` (overview), `TECHNICAL.md` (formal architecture, cache-economics proofs, and benchmark specification), `MEASUREMENT.md` (evaluation methodology, statistics, and reporting protocol), and `scripts/ab/README.md` (live A/B harness).

---

## 1. The problem, stated precisely

An agent loop resends the whole growing history every turn. Under prefix caching the marginal cost of a turn is:

`cost = P_uncached * (delta + rebuilt_suffix) + P_cache * (cached_prefix) + P_output * out`

with `P_cache ≈ 0.02–0.10 * P_uncached` (`0.05×` on Gemini 4 / Sonnet 5.5 / GPT-6.2 Sol / Qwen4-35B, down to `0.02×` off-peak on DeepSeek v4.1 Flash). Everything below is a lever on one of three quantities: **what enters context** (offloading, masking, JIT retrieval), **what stays in context** (compaction, folding, eviction), and **how much of the prefix stays cached** (byte-stability, batch discipline, provider geometry). Chroma's *Context Rot* study (18 models, Jul 2025, [research.trychroma.com/context-rot](https://www.trychroma.com/research/context-rot)) adds the quality side: every model degrades as input tokens grow, so smaller live context is also an accuracy lever, not just cost.

---

## 2. Taxonomy (EMNLP 2026 survey frame + cache economics)

The EMNLP 2026 survey ([2026.emnlp-main.2396](https://aclanthology.org/2026.emnlp-main.2396)) classifies along three axes — **target** (what is compressed), **mechanism** (how), **control policy** (who decides) — and names three recurring failure modes:

- **F1 Pre-compression decision error** — compacting the wrong thing at the wrong time (our live `+15.9%` on forced early folds; CTXAgent's "some models compact so often that other costs increase"; ContextPilot: fixed window-fraction triggers `τ·W` drift linearly away from optimal `H*` as windows scale to 1M+, and no single fixed token constant is robust across price/growth regimes).
- **F2 In-compression information loss & state distortion** — summaries dropping rules, distorting open state, or reversing plan direction:
  - *Standing-rule drop*: ConPACT (~33% drop on 1st compaction), Compact-Bench (5–64% damage), ContextPilot (**bimodal & silent** `2/24` catastrophic fact loss, matching our live Qwen4-Max `summary-only` charter drop).
  - *Task-continuity / direction reversal* ([arXiv:2611.38421](https://arxiv.org/abs/2611.38421)): across 35 forked runs/arm in Pi, standard LLM compaction causes agents to abandon an already-chosen architectural plan for a workaround (`15/15` kept direction uncompacted) because explicit rationale in reasoning blocks and implicit prose/action cues are stripped.
  - *State distortion & identifier hallucination*: CompAct-Bench ([arXiv:2611.25673](https://arxiv.org/abs/2611.25673)) shows frontier compactors rewrite *unresolved* hypotheses into *apparent settled conclusions*; Sokolov ([arXiv:2612.22551](https://arxiv.org/abs/2612.22551)) shows LLM summaries inject identifier names absent from the raw trajectory.
  - *Security-relevant context loss* ([arXiv:2612.32538](https://arxiv.org/abs/2612.32538)): summarizing or cropping earlier authorization/scope boundaries in computer-using agents strips guards needed to validate later actions.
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
| **Inline subtask-tree JIT compilation** | Spine, [arXiv:2610.37224](https://arxiv.org/abs/2610.37224) ([SpineCodex](https://github.com/GhabiX/SpineCodex) + Pi pkg) | Agent declares explicit inline work scopes (`SpineTree`) without spawning subagents; JIT-compiles unfinished subtasks in full and completed subtasks as results while preserving prefix-cache reuse (**+11.8%** SWE-Milestone at **−32.4%** cost on Codex/GPT-5.6 Sol; **−73.7%** cost vs Recursive Subagent; **+9.5–17.5%** SWE-Milestone on Pi) |
| **State–evidence separation** | Semantic Context Handoff (SCH), [arXiv:2611.24357](https://arxiv.org/abs/2611.24357) | Compact semantic state carries current interpretation while action–observation evidence stays separately addressable for on-demand re-entry with zero summarizer/retriever LLM calls (150-task SWE-bench: **80.0% → 86.9%** Pass@1, **−43%** tokens, **−41%** wall time) |
| **Deterministic conversation compilers (no-LLM)** | VCC, [arXiv:2603.29678](https://arxiv.org/abs/2603.29678) ([lllyasviel/VCC](https://github.com/lllyasviel/VCC)); [pi-vcc](https://github.com/sting8k/pi-vcc); [transparent-compact-pi](https://github.com/felixwoolford/transparent-compact-pi) ([arXiv:2611.38421](https://arxiv.org/abs/2611.38421)) | Algorithmic JSONL extraction + `/recall` (`pi-vcc`: **97.6%** median size cut, `1 ms`, `$0` LLM cost). In Pi continuity fork tests (`2611.38421`), `transparent-compact-pi` preserved pre-compaction architectural direction significantly better than both default LLM summaries and `pi-vcc` |
| **Compaction-boundary RL credit assignment** | Hinge, [arXiv:2612.23859](https://arxiv.org/abs/2612.23859) | Branches rollouts from shared pre-compaction checkpoints to disentangle history quality from post-compaction decisions (**52.4%** SWE-bench Verified on Qwen3.5-9B @ 64k ctx, **−30.7–39.1%** actions vs GRPO; requires training access) |
| **Forecast-scheduled background compaction** | InfiniRUA, [arXiv:2612.32891](https://arxiv.org/abs/2612.32891) | Joint local-global token-growth forecaster schedules async compaction and bounds summary size across 10-hour continuous sessions |
| **Recoverable progressive cascade (`Context Bookmarking`)** | CB, [arXiv:2612.12493](https://arxiv.org/abs/2612.12493) | Training-free cascade removing observations in increasing semantic-cost order behind deterministic single-call pointers; leads irrecoverable baselines across 4 long-horizon benchmarks, especially on ephemeral outputs |
| **Self-induced compaction livelock & progress governor** | Xu, Liu & Liu (CMU/SFSU), [arXiv:2612.29384](https://arxiv.org/abs/2612.29384) | Proves compaction traps even a cooperative script in endless `read → compact → read` loops (**60/62** onset predictions from source; **2,731 compactions / 0 writes in 180s on `pi`**, 132M tokens on Hermes; `GPT-5-mini` looped in **11/40** runs below calibrated threshold vs **0/40** above). A progress monitor checking unseen tool output or new `(tool, args)` writes stopped **48/48** loops (`−86.8%..−99.8%` tokens) with `0/48` false positives |
| **Multimodal / screenshot compaction** | MMPact, [arXiv:2611.36644](https://arxiv.org/abs/2611.36644); Hybrid GUI–MCP, [arXiv:2608.03327](https://arxiv.org/abs/2608.03327) | Budget-adaptive retention/downscaling of images beats text-only summaries by **+5.53–7.69%** on TraVQA (`MMPact`); dropping redundant post-tool screenshots and halving image history cuts input tokens **~33%** (reaching **37.8% vs 33.0%** at **53%** input cost after retraining) |
| **Provider server-side compaction & context edits** | OpenAI `/responses` ([docs](https://developers.openai.com/api/docs/guides/compaction)); Anthropic `context_management` ([docs](https://platform.claude.com/docs/en/build-with-claude/compaction)) | OpenAI `compact_threshold` / `/responses/compact` emits ZDR-safe **encrypted compaction items**; Anthropic provides `compact_20260112` (threshold default `150K` + on-demand `compaction` block), `clear_tool_uses_20250919` (sub-transcript tool clearing), and `clear_thinking_20251015`. Convenient, but provider-locked, opaque to local recall, and still prefix-invalidating |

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
| **Monotonic L3/L2 virtual tool paging** | `pi-sawtooth v4` (`extensions/v4-paging.ts`); [`pi-vctx`](https://github.com/nethangabrielb/pi-vctx) ([COMPARISON.md](./COMPARISON.md)) | Writes bulky non-error tool outputs to `refs/` + deterministic L2 manifests under a monotonic fold map; hydrates at the append-only tail via `read_ref` (100% cache-safe) with fault-driven active-set pinning |
| **Editable post-compaction constraint ledger** | Let Me Check, [arXiv:2612.21553](https://arxiv.org/abs/2612.21553) | Exposes retained user constraints after compaction as editable UI items linked back to source messages |
| **Edit-aware context coherence (mutation-triggered staleness)** | Concord, [arXiv:2610.05281](https://arxiv.org/abs/2610.05281); StateTape, [arXiv:2609.36319](https://arxiv.org/abs/2609.36319); CORVUS, [arXiv:2607.22711](https://arxiv.org/abs/2607.22711) | Links file-read observations to workspace provenance and marks/suppresses/synchronizes snapshots when files change rather than by age alone (`Concord`: oracle recovery at **−46.4%** tokens; `CORVUS`: **−9–50%** input tokens, up to **−37%** cycles; `StateTape`: symbol-graph invalidation lifts resolve rate across 6 agents). Pairs naturally with `LazySweep`: mark superseded reads dead immediately, sweep at rent break-even |
| **Formal harness state-machine contracts & hypergraph logs** | KiroLean, [arXiv:2612.33911](https://arxiv.org/abs/2612.33911); SMASH, [arXiv:2612.38062](https://arxiv.org/abs/2612.38062) | Models harness context/memory/tool transitions as extended state machines checked via Lean + differential counterexample replay (`KiroLean`, finding real production bugs missed by unit tests); `SMASH` layers intra-session execution hyperedges and Lean-verified cross-session dependency guards directly over unmodified session logs |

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
| **All-miss stability limit & cascade thrashing** | Prefix-Cache Thrashing, [arXiv:2612.29390](https://arxiv.org/abs/2612.29390) | Proves FCFS/LRU stability threshold on SGLang/vLLM equals **all-miss capacity regardless of hit speed** (`1.0055×` measured): a 1-min 200-session surge collapses hits (`20.8–35.4×` latency, `9.5–25.9×` uncached prefill) and load-aware escape routing cascades collapse across all replicas (`13.7×` latency); per-replica `n*` concurrency caps eliminate collapse |
| **Router-level history rewrite batching** | Residency Is Not Enough, [arXiv:2612.11419](https://arxiv.org/abs/2612.11419) (`llm-d`, 19 harnesses) | Separates *rewrite* losses (immune to infinite KV memory) from *evictions*; router plugin batching agent history rewrites + canonicalizing tool schemas cuts prefill/call **−40%** on 100 live SWE-bench tasks (**−38%** on top of residency scheduling) |
| **Cross-prefix tool KV & recurrent-state steering** | Reprise, [arXiv:2612.25827](https://arxiv.org/abs/2612.25827) | Steers cached hidden states (both attention KV and hybrid SSM/recurrent states) of repeated tool outputs after compaction alters their prefix; within **1.66%** accuracy of full recompute across Pi & Codex on SWE-Bench Pro / BrowseComp-Plus, **−47.2%** timeouts, **1.46×** faster |
| **Online proxy-query KV compaction** | [arXiv:2608.00902](https://arxiv.org/abs/2608.00902) | Adapts token eviction and attention matching to online agent turns using cheap proxy queries before future relevance is known |
| **Stateless token-level visibility masks (`\portal`)** | Qi et al., [arXiv:2612.19499](https://arxiv.org/abs/2612.19499) | Harness sends unchanged prompt + binary visibility vector over a two-color radix tree in SGLang; engine preserves prefix reuse while attending only to visible tokens (**~98%** cache hit, **−63.3–86.0%** uncached prefill, **1.60×–2.45×** speedup, `<0.6%` TPOT overhead). Until hosted APIs expose visibility masks, client-side `LazySweep` batching remains optimal |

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
| **Hindsight-optimal mark-and-sweep (`LazySweep`)** | Mark Now, Sweep Later — Jia, Yang, Liu & Luo, [arXiv:2612.28038](https://arxiv.org/abs/2612.28038) | Separates marking dead outputs from sweeping; sweeps deepest suffix `c` once accumulated + current rent reaches full retained recompute price: `R_t(c) = ∑_{i≥c}(p_i + r·g_i) ≥ K_t(c) = (w − r)·A_t(c)`. Parameter-free beyond `(w, r)`, `2(1+η)`-competitive, within **6.8%** of exact DP hindsight optimum across **7,215 sessions & 7 price ratios** (vs `13.5%` fixed-period, and fixing CADOC's up-to-**19.4%** penalty when outputs die out of order or sessions end post-sweep; eager masking pays **1.6–2.3×** input live on SWE-bench Verified) |
| **Hit-rate illusion & declarative prefix `Frames`** | Frames, [arXiv:2612.25352](https://arxiv.org/abs/2612.25352) | Across **206,753 production calls / 14,022 sessions**, `89.9%` of prompt tokens hit cache and only `9.3%` were cache writes — yet **those 9.3% writes accounted for 54–68% of input dollar spend**. Proposes versioned byte-stable `FRAME.md` prefixes with reset ledgers and recorded-traffic counterfactual replay |
| **Compaction-call prefix alignment** | [Claude Code docs](https://code.claude.com/docs/en/prompt-caching); [OpenCode](https://github.com/anomalyco/opencode); [`openai/codex#37305`](https://github.com/openai/codex/issues/37305) | External summarizer calls must serialize identical `tools + system + messages` so the compaction request itself reads the warm cache (`Claude Code`, `OpenCode`); omitting `tools` on local compaction (`codex#37305`) causes a 100% uncached full-window prefill (`pi-sawtooth` avoids the extra request altogether) |

### 3.7 Provider cache geometry & native context APIs (as of late Dec 2026)
| | OpenAI | Anthropic | Google Gemini | DeepSeek / Qwen / Kimi |
|---|---|---|---|---|
| Mode | automatic (`prompt_cache_key` routing) | **explicit** `cache_control` breakpoints (max 4) + auto-caching in harnesses | **Gemini 4 (`Argon`+): implicit only** (explicit dropped on 4+; 2.5/3 keep explicit `v1beta`) | implicit LCP (Qwen/Kimi also offer explicit 5m/1h) |
| Order | tools → instructions → messages | tools → system → messages | system + tools static head, then dynamic | system + tools → messages |
| Min size | 1024 tokens | 1024–2048 tokens / breakpoint | **4096 tokens** on Gemini 3.1/3.6/3.8/4 (2048 on 2.5) | 1024–2048 tokens |
| TTL | 30 min min (GPT-5.6+), **12 h extended** option (Oct 2026) | 5 min default, 1 h optional (1 h default on CC subscription) | implicit: best-effort in-memory + durable; explicit (≤3.x): hourly | 5 min–1 h |
| Read price | 0.1× input (0.05× GPT-6.2 Sol) | 0.1× input (**0.05× Sonnet 5.5** / 4.6) | **0.05× on Gemini 4+** (95% off); 0.10× on Gemini 2.5/3 | **0.02× DeepSeek v4.1 Flash**; **0.05× Qwen4-35B**; 0.10× Kimi K3.1 |
| Write price | 1.0× (implicit); **2.5×** (12 h extended) | 1.25× (5m) / 2.0× (1h) | implicit: 1.0× on Neon (live verified); **1.25× reported on Gemini 4 Hydrogen** (Nov 2026); **Gemini 4 `<2,050`-delta rule** | implicit: 1.0×; explicit: 1.0–1.25× (5m), 2.0× (1h) |
| Invalidation | LCP prefix match | LCP prefix match to breakpoint (**inline tools beta** avoids mid-session tool bust) | **head-snapshot: any edit behind previous head resets cacheRead to static head** (live billing) | LCP prefix match |
| Native compaction / thread API | `context_management.compact_threshold` + `POST /responses/compact` (ZDR encrypted item); Agents API background compaction | `compact_20260112` (threshold/on-demand), `clear_tool_uses_20250919`, `clear_thinking_20251015`, Message threads (beta) | none (client-managed); doc/media slicing + `defer_loading`/`tool_search` preview | none (client-managed) |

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
| **CompAct-Bench** | [arXiv:2611.25673](https://arxiv.org/abs/2611.25673) | Inserts ratio-controlled compaction boundaries into successful BrowseComp, SWE-bench & CompanyBench trajectories; exposes **state distortion** (unresolved issues rewritten as settled conclusions) |
| **Evidence-Retention Benchmark** | Sokolov, [arXiv:2612.22551](https://arxiv.org/abs/2612.22551) | Scores gold supporting-evidence survival separately from answer quality at equal token savings; exposes LLM-summary identifier hallucination and `<2/3` cap on prose-scattered facts |
| **Pre-Compaction Fork Continuity** | Woolford & Suzuki, [arXiv:2611.38421](https://arxiv.org/abs/2611.38421) | Forks a live Pi coding session pre-compaction (`35` runs/arm) to measure whether the agent preserves its chosen architectural plan vs reverting to a workaround |
| **VibeMemBench** | [arXiv:2609.23570](https://arxiv.org/abs/2609.23570) | 111 repo targets / 3,634 coding-agent trajectories testing cross-session memory; 4 off-the-shelf memory systems lost to **memory OFF** in **11/12** pairings due to form degradation (`69.3%`) and unconditional startup injection |
| **Compaction Disclosure Audit** | [Frontier Log](https://frontierlog.ai/stories/compaction-in-ai-agent-benchmarks) (Dec 2026) | Audits 34 published agent benchmark reports: only **7/34** disclose compaction settings (0/5 from OpenAI), underscoring why `pi-sawtooth` logs full budget/fold telemetry |

### 3.9 Session-lifetime U-curve & cross-session continuity (why "1 forever session" fails and what actually gets lost)

Empirical studies across late 2026 establish that session lifetime follows a **U-curve**: resetting on every micro-task wastes warm cache and forces repeated repo re-exploration, whereas running a single session indefinitely degrades reasoning, erodes constraint authority, carries dead tokens across task switches, and cannot be rescued by in-session compaction alone.

| Phenomenon | Source | Finding |
|---|---|---|
| **Reset-cadence cost U-curve** | Arsentev, [Zenodo 22759217](https://arsentev.ai/research/clear-every-third-task); TokenSave, [Zenodo 23489464](https://tokensave.app/data/long-chat-vs-new-chat-cost) | 12 tasks × 6 reps (`claude-sonnet-5`): fresh every task `$2.17` (`253k` writes) → **minimum at clear-every-3rd-task `$1.62`** (`−25.3%`, Holm `p=0.011`; flat plateau at 3–6 tasks) → never clear `$1.78` (`71k` vs `38k` carried ctx). TokenSave (30 coupled requests, Opus 5.5): 1 session `$4.16` vs fresh-every-request `$9.52` (`+129%`, `29.2k` vs `4.1k` cache writes/req) |
| **Solve-rate & local-"idea-basin" collapse in 1 continuous session** | Paradigm 3 `git-to-zig` ([Krupa 2026](https://bartlomiejkrupa.dev/articles/fresh-sessions-beat-agent-teams)); Fork-and-Flush, [arXiv:2610.07447](https://arxiv.org/abs/2610.07447) | Equal 32M weighted-token budget on `git-to-zig`: **8 fresh sessions w/ disk state `97.0%`** vs 8-agent team `93.2%` vs **1 continuous session `83.7%`** (GPT-6.1 Sol; `41.9%` vs `26.6%` Terra). Across 13 multi-day tasks at equal compute, periodic chat flush w/ kept workspace beat single-run by **`+66.0%`** and best-of-N by **`+44.4%`** by escaping local idea basins |
| **Cross-task carry blowup vs coupled continuation** | Sunny Code 120-run handoff study ([2026](https://sunnycode.hashnode.dev/continue-compact-or-start-fresh-a-120-run-coding-agent-handoff-experiment)); OpenRouter Context Rot ([Dec 2026](https://openrouter.ai/blog/tutorials/context-rot)); ContextEcho, [arXiv:2605.24279v3](https://arxiv.org/abs/2605.24279) | After unrelated heavy history, GPT-6.1 Sol E2E cost `$0.194 / 2.7m` Fresh vs `$2.293 / 14.0m` Continue (**`11.8×`**, `6.33M` cache reads). Across five 1M-window models, single-fact retrieval stayed `100%` to `~900K` while cross-session event counting fell `67% @ 20K → 40% @ 80K → 27% @ 600K`. Persona/register drift emerges early across 23 models / 57 sessions (`169` compactions) and **compaction does not reset it** |
| **Exact-fact loss at compaction vs indexed record** | *"You Don't Need Long Context, You Need the Record"*, [arXiv:2611.39334](https://arxiv.org/abs/2611.39334) | At real engineer compaction boundaries, post-compaction context retained **`6%` of exact answers and `40%` of gist answers** (`22–35%` QA accuracy). Adding an indexed searchable session record + 1-line search instruction raised accuracy to **`81–94%`** across 4 models (raw `grep` hit `77–94%` but took **minutes** at `100×` scale vs `~1s` indexed) |
| **Constraint-authority erosion (*"Must" → "Maybe"*)** | [arXiv:2608.24569v2](https://arxiv.org/abs/2608.24569) | Handoff summaries keep blockers *visible* while stripping mandatory force: **`97.2%` blocker deactivation** after multihop compression and **`76.7%`** under ownership deferral. Restoring **verbatim** blocker clauses lifted recognition `6.2% → 99.2%` and cut forbidden actions `85.2% → 0.0%` |
| **Missing `why` & negative knowledge (dead ends)** | PROJECTMEM, [arXiv:2606.12329](https://arxiv.org/abs/2606.12329); Negative Knowledge, [arXiv:2606.21024](https://arxiv.org/abs/2606.21024); BECOS, [arXiv:2611.40983](https://arxiv.org/abs/2611.40983) | Git keeps *what* shipped, not *why* or what failed (`86/427` closed issues in a 6-month project had `≥1` failed attempt first). Typed negative-knowledge records (*tried X → failed because Y → revisit only if Z*) prevent costly dead-end retries across sessions |
| **Repo-state invalidation & metamemory revocation** | MemTrace, [arXiv:2610.04838](https://arxiv.org/abs/2610.04838); MemoSync, [arXiv:2611.24165](https://arxiv.org/abs/2611.24165); Anthropic Long-Running Harnesses ([2026](https://www.anthropic.com/engineering/harness-design-long-running-apps)) | Subsequent edits invalidate prior execution traces; anchoring memories to `file/symbol/test` and verifying against current repo state before reuse gained **`+21.2 pts`** DeepSWE, **`+17.8 pts`** SWE-Milestone, and **`+4.4 pts`** SWE-EVO. Developers require inspectable, revocable repo files rather than opaque stores |
| **The auto-memory form-degradation & eager-injection trap** | VibeMemBench, [arXiv:2609.23570](https://arxiv.org/abs/2609.23570); Independent LongMemEval ([Dergunov 2026](https://anton-dergunov.github.io/agent-memory-eval/docs/experiment-results.html)) | Mem0, SimpleMem, MemoryOS & A-MEM lost to **memory OFF** in **`11/12`** pairings (up to `−5.5 pts`): only `1.3%` ranking misses vs **`69.3%` form degradation** (`65`-line noisy dumps vs `10`-line verified records). Even oracle records helped `0/4` hard tasks (`+55.2%`) while **hurting `4/4` ceiling tasks (`−25.7%`)**. On LongMemEval knowledge updates, plain **BM25 over raw rounds (`97%`, `$0.001`)** beat Mem0 (`84%`) and Graphiti (`82%` at `300×` cost) |
| **Substrate-first provenance, handover freshness & identity attribution** | Proxiima, [arXiv:2612.28614](https://arxiv.org/abs/2612.28614); Session Master Kit, [arXiv:2612.39690](https://arxiv.org/abs/2612.39690); *Who Said That?*, [arXiv:2612.13980](https://arxiv.org/abs/2612.13980) | `Proxiima` (`FAP+G`) shows 20 retrieved raw turns beat full transcript on LoCoMo (**83.57% vs 75.06%**, `2.3k vs 40.6k` tok) while summary-mediated lookup gave no reliable gain over searching raw Facts directly. `Session Master Kit` (1,409/1,498 tasks) cut avg context `380k → 185k` and code-search text `−61%` via an append-only ledger + handover-freshness hook. *Who Said That?* (12 Claude Code traces) documents identity/workspace/permission confusion in handoffs without explicit provenance stamps |

**Architectural synthesis (two-tier division of labor):**
1. **Intra-session working memory (`pi-sawtooth` core):** amortize warm cache across 3–6 coupled tasks (~tens to low hundreds of turns) via L3/L2 paging + `LazySweep` + 4-anchor folds.
2. **Inter-session project continuity (on-demand, `0` startup bloat):** reset cleanly at milestone/topic boundaries or stuck idea basins; preserve continuity via (a) an **indexed BM25 cross-session raw record** queried at the conversation tail (`100%` prefix-cache-safe, `$0` LLM extractor tax), and (b) a **compact (`≤10` lines/item), repo-verified ledger** separating **verbatim `MUST` blockers**, **`DECISION + why`**, and **typed `DEAD_END` negative knowledge**.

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
16. **Turn-boundary API keep-alive (replay-gated only)** (arXiv:2608.00101v2, −14.9% turn-boundary token cost; **caveat — Frames, arXiv:2612.25352**: naive keep-alive pings cost **6.5×** the rewrites spared and 1h TTL adds **+31%** write spend on interactive threads unless gated by recorded-traffic replay).

### Rejected (with evidence)
- **Observation masking / rolling edits** — +179.3% live on head-snapshot caches (also Yang: +38–116% at c=0.1).
- **Threshold summarizer compaction as the primary policy** — −4.3% ns on Gemini, ConPACT F2 charter failure on Qwen4-Max; summarizer tax + wipe + elongation + rule loss.
- **Remaining-horizon predictors for compaction gating** — ContextPilot shows ≤2% gain even with an oracle due to back-loaded session growth.
- **Asynchronous background LLM summarizers** (APEC) — `sawtooth` pays `$0` summarizer tax and `0` extra turns by prepending `compact_context` inside `codemode`, so there is no 22% foreground summarizer stall to move off-path (while LCP summary-prefix preservation up to 18k tokens is already built in).
- **Learned compaction policies** (AutoCompact) — requires SFT/RL access to the model.
- **Serving-side KV management** — irrelevant to API consumers; useful only as an explanation of observed implicit-cache evictions (Bursts, metastability, CARTA).
- **Warm below-budget nibbling of any kind** — +62.3% pre-patch; CTXAgent's over-compaction caveat generalizes it.
- **Infinite single-session ("never-clear") project mode** — loses on both solve rate (`83.7%` vs `97.0%` fresh-with-disk-state on `git-to-zig`; `−39.8%` vs Fork-and-Flush due to local idea basins; `ContextEcho` drift unresettable by compaction) and cross-task carry cost (up to `11.8×` after unrelated heavy history).
- **Unconditional auto-memory startup injection & heavy LLM/graph memory extractors** — `VibeMemBench` shows `11/12` off-the-shelf memory pairings lose to memory OFF (`69.3%` form degradation; even oracle startup injection hurts easy tasks `−25.7%`), while plain BM25 over raw records (`97%`, `$0.001`) beats LLM/graph extractors on `LongMemEval`.

### v3 Shipped Results & `v3.1` Follow-Up Hypothesis (`2026-12-19`)
Shipped Core 3 mechanisms (`extensions/v3-mechanisms.ts`, wired into `extensions/index.ts`) and evaluated under the pre-registered `MEASUREMENT.md` protocol (`scripts/ab/prereg/2026-12-19-v3-eoq-folio-epr.md`):

- **`gemini-4-neon` (1.0M, head-snapshot implicit cache, `N=5` paired blocks, `platform-evolution` 22 milestones + 3 ConPACT charters):** `$5.316 -> $4.590` (`-13.67%`, `-$0.727`, 95% paired-t CI `[-$1.300, -$0.154]`, `p(1s) = 0.0313`, `MDE80% = 11.93%`, `5/5` solved, `100%` charters `0-REG(N=5)`, peak `306.4k -> 132.9k` `-56.6%`, token-turn area `14.41M -> 7.06M` `-51.0%`, `2.8` avg folds).
- **`qwen4-max` (1.0M, LCP implicit cache, `N=1` transfer block):** `$6.373 -> $2.186` (**`-65.71%`**, `-$4.188`, `130` vs `142` turns, `1/1` solved, `100%` charters, peak `659.8k -> 123.7k` `-81.3%`, area `44.67M -> 9.32M` `-79.1%`, `3` folds) — beating `v2`'s `$2.70` (`-52.8%`) by `-19%`.
- **200k-window simulator (`claude-sonnet-4-5`, 120 steps, direct audit run):** v3 EOQ `3` folds / `93.2%` hit / `$3.848` vs fixed-15% `15` folds / `83.6%` hit / `$3.093` — fewer folds and higher hit, but **24% more expensive**; the simulator's 3.9k static overhead also mismatched the extension's old hardcoded `B = 14k` (fixed in v3.1).
- **Post-run audit corrections & `v3.1` (2026-12-21; P0/P1 implemented, requires fresh pre-registration before shipping):** On 22-milestone `gemini-4-neon`, `v3` averaged `$4.590` (`2.8` folds) vs `v2`'s `$4.316` (`~1.8` folds; `+6.3%`, cross-date confounded). All 14 Neon folds were preceded within 5 meters by an over-budget `!` nudge, not an independently firing ski-rental/EOQ trigger. Actual post-fold landing on Neon was `s ≈ 36.5k` (`[m] edit` meter; next-call billed prompt `42.4k`), **not** `50–56k`; fold rewrite cost `A ≈ 42–47k` input-equiv, **not** `65k`. EPR-lite, w-aware cold-cache, and ski-rental were dormant/unconfirmed live; `[Dossier]` duplicated existing summary rules; v3 Neon showed a process regression (`toolErrors 12.2 vs 3.4`, `reReads 3.6 vs 0.2`) despite saturated 22/22 milestones. `v3.1` now uses an observed landing EMA, explicit `A = w*s + o*σ_o + refetch + overhead`, running-mean growth + ±8% budget hysteresis, finite-horizon deferral, implicit-cache w/h correction, fold telemetry, unique run dirs, and a real anonymized hindcast fixture.

### `v4.0–v4.4` Hybrid Paging, `LazySweep` & Zero-Spend Measurement Stack (`2026-12-22`)
Shipped `extensions/v4-paging.ts`, `extensions/footer.ts`, `scripts/metrics.ts`, `scripts/replay-lazysweep.ts`, and `scripts/offline-diff.ts` (`111/111` tests; see `VERSIONS.md` and `COMPARISON.md` vs `pi-vctx`):
- **Hybrid L3/L2 paging + sawtooth fallback (`v4.0–v4.2`):** Programmatic `refs/` paging with `read_ref` tail hydration, fault-driven pinning, HSA empty-result wrappers, and `OwnCacheLcpMeter` (`−42.2%..−55.9%` offline on 120-step read/bash workloads with `0` LLM folds). Enforcing a 15% EOQ floor on 1M windows (`v4.1`) and disabling ski-rental below budget on head-snapshot caches (`v4.2`) cut live same-day paired Neon `platform-evolution` cost to **`$3.667` vs `v2` `$4.012` (`−8.6%`, 72 vs 79 turns, 1 vs 2 folds, 22/22 solved)**.
- **Parameter-free `LazySweep` + `maxPaybackTurns=20` + F2/OPT/Frames metrics (`v4.3`):** Replaced fixed-horizon `R=12` with `arXiv:2612.28038` suffix-rent scheduling (`∑_{i≥c}(p_i + r·g_i) ≥ (w − r)·A_t(c)` bounded by `H=20`), hardened 4-anchor F2 anti-distortion/verbatim-ID/`why` guards (`0/121` identifier hallucinations across disk folds), added exact hindsight DP `OPT`, `Frames` `rw$%`, and quadratic latency proxies. Validated on **47 untouched held-out real sessions**: **`−3.04%` to `−5.17%`** vs `v4.2` across all 5 provider regimes (Qwen `−4.73% p<0.001`, Claude-5m `−3.78% p=0.004`, DeepSeek `−5.17%`, OpenAI `−3.69%`, Gemini `−3.04%`).
- **Image-snapshot lifetime pinning, prompt hygiene & advisory offline-perf CI (`v4.4` + `e2132e9`..`f251641`):** Session-local `.state/images` digest snapshots survive rewrites/resumes/reverts without base64 JSONL bloat; manual-only compaction guard; `messagesReadOnly` request-cache capability; session-pinned `<date>`, `~80–86%` compacted `<codemode>` declarations (`extensions/prompt-hygiene.ts`), and anti-context-anxiety `<transcript>` wording; zero-spend PR counterfactual replay diff.

### `v5.0` Shipped & Hardened (`2026-12-24..25`, `6328e46`..`17c97d9`)
Shipped Phase 1 per-turn fast path (`WeakMap` token/fingerprint cache, 3-tier `O(1)/O(Δ)/O(N)` `NativeSessionBridge.syncFromSession`, dirty-gated `v4-paging.json` checkpointing, `overflow`-only `forceEmergencySweep`), Phases 2–4 two-tier continuity (`extensions/project-record.ts`, `extensions/project-ledger.ts`, footer badges), plus post-audit hardening (`a90e114`, `17c97d9`): hashed `codemode`/generic `artifactKey`s, stale `paidRent` pruning, 15% ski-rental floor, media-aware `entryTextPreview` (`IMAGE_TOKENS_EST`), deduplicated `evaluateOverSoftState`/`recordModelSwitch`, and `test/invariants.test.ts`.

### `v5.1` Candidates (from `2026-12-25` research sweep)
1. **Freshness- & provenance-stamped `/handoff` (`2612.39690`, `2612.13980`):** stamp `cwd`, `git_branch`, `git_head`, recent commits, working-tree dirty status, and post-fold recent activity into `HANDOFF.md`; remove mid-word 600-char clipping while protecting `MUST` and `Next` slots within `<=40` lines; surface `git=CURRENT|MOVED` freshness on `read_ref({id:"handoff"})`. *(Implementing now.)*
2. **Self-induced livelock progress governor (`arXiv:2612.29384`):** track progress via unseen tool outputs or new `(tool, args)` writes across consecutive paging/compaction epochs; intervene before `read → fold → read` thrashing loops can form.
3. **Edit-superseded dead-token marking (`Concord 2610.05281`, `StateTape 2609.36319`, `CORVUS 2607.22711`):** mark earlier `read(path)` outputs superseded when `edit`/`write` mutates `path` so `LazySweep` reclaims stale snapshots first at rent break-even with near-zero fault risk.
4. **Model-based stateful property testing (`KiroLean 2612.33911`, `SMASH 2612.38062`):** extend `test/invariants.test.ts` with randomized transition sequences (`context` / `tool_call` / `edit` / `compact_context` / `model_select` / `session_compact`) checking rent, liveness, and prefix-stability contracts.
5. **Multimodal image paging & redundant-screenshot pruning (`MMPact 2611.36644`, `2608.03327`):** evaluate rent-aware paging/downscaling of old screenshots behind `.state/images` digest handles.
6. **Inline subtask scopes (`Spine`, `2610.37224`; `SCH`, `2611.24357`):** lightweight work-scope markers compiling completed subtrees to result+evidence handles inline.
7. **Keep provider server-side compaction (`compact_20260112`, OpenAI `/responses/compact`, `clear_tool_uses_20250919`) rejected as primary policy:** provider-specific, opaque/encrypted items break local lossless `recall` and model switches, and threshold clearing still busts prefixes without rent-or-buy scheduling.

### `v5.1`–`v6.21` Shipped Rollup (`2026-12-25..29`)
`v5.1`–`v5.3` shipped edit-aware coherence, livelock governor, image paging, `/frame`, headless auto-frame/handoff; `v6.0`–`v6.3` shipped the native zero-dependency memory store (12-rule secret scanner, BM25F/MMR/AMIE, provenance verification, git sync, hooks); `v6.4`–`v6.20` shipped memory audit closure, rewrite-safe sync, interrupt-resilient compaction + recall-artifact scrubbing, auto-symbol anchoring, `#call_NNN`/cold-thinking paging, anti-boomerang EPR, calibrated counterfactual economics, idle-TTL/post-compact free sweeps, fault-free text/thinking hot-window decoupling, and the bundled display-only Quiet TUI. **v6.21** (`4a15c99`, `7988282`) closes with worktree-canonical repo identity + read-only layered base memory, suggestion-only stale-memory maintenance, push-race sync self-heal, session-audit fixes, modular `paging-gate`/`paging-provenance`, defensive `tui-safe` rendering, pre-cache EPR threshold tuning, HeadSnap-aware SafeSunk paging/inline EPR, and `check:pin` — **284/284** tests, sealed holdout **−30.55% to −40.29%** vs v5.0 (`MEASUREMENT.md` §3.9).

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
41. Mark Now, Sweep Later: Scheduling Context Edits under Prefix Caching in LLM Agents (`LazySweep`) — Jia, Yang, Liu & Luo, arXiv:2612.28038
42. Frames: The Prompt Cache as a Third Category of Agent Context, Beside Memory and Skills — Dai & Liu, arXiv:2612.25352
43. Spine: Compiling Subtask Trees into Structured Context for Long-Horizon Coding Agents — Xiang, Chen, Zhang & Zhang, arXiv:2610.37224 (https://github.com/GhabiX/SpineCodex)
44. Wait... what was I doing? How Context Compaction Methods Shape a Coding Agent's Task Continuity (`transparent-compact-pi`) — Woolford & Suzuki, arXiv:2611.38421 (https://github.com/felixwoolford/transparent-compact-pi)
45. VCC: View-oriented Conversation Compiler — Zhang, arXiv:2603.29678 (https://github.com/lllyasviel/VCC); `pi-vcc` — https://github.com/sting8k/pi-vcc; `pi-vctx` — https://github.com/nethangabrielb/pi-vctx
46. Semantic Context Handoff (SCH) with On-Demand Evidence for Long-Horizon Agents — Zheng et al., arXiv:2611.24357
47. Residency Is Not Enough: Where Agent Prompts Lose the Prefix Cache, and What the Serving Layer Can Recover — Malvankar & Castro (`llm-d`), arXiv:2612.11419
48. Prefix-Cache Thrashing: Stability Limits and Admission Control in LLM Agent Serving — Valse, Samani & Jannesari, arXiv:2612.29390
49. Reprise: Recovering Tool Caches from Mutable Contexts via Projection Steering — Liu et al., arXiv:2612.25827
50. Practical Online KV Cache Compaction for LLM Agents: An Empirical Study — Liu et al., arXiv:2608.00902
51. CompAct-Bench: A Benchmark for Working-Context Compaction in Long-Horizon Agent Tasks — Chen et al., arXiv:2611.25673
52. Testing Context Compression for Long AI Agent Runs: An Evidence-Retention Benchmark — Sokolov, arXiv:2612.22551
53. Hinge: Learning Efficient Long-Horizon Software Agents from Compaction Boundaries — Sun et al., arXiv:2612.23859
54. Let Me Check: Reviewing and Revising LLM Constraints After Context Compaction — Zheng, arXiv:2612.21553
55. The Cost of Forgetting: Joint Execution and Context Optimization for Secure Computer-Using Agents — Vangala et al., arXiv:2612.32538
56. InfiniRUA: Asynchronous Context Compaction for Continuous Robot Use — Xia et al., arXiv:2612.32891
57. Official Dec 2026 provider compaction & caching specs — OpenAI (`/api/docs/guides/compaction`, `/api/docs/guides/prompt-caching`), Anthropic (`compact_20260112`, `clear_tool_uses_20250919`, `clear_thinking_20251015`, Claude Code prompt-caching docs), Google Gemini 4 caching (`ai.google.dev/gemini-api/docs/generate-content/caching`), Qianwen/DeepSeek context cache docs (`platform.qianwenai.com`)
58. Clear Every Third Task: Session Reset Cadence and Prompt Cache Economics in Coding Agents — Arsentev (2026), Zenodo `10.5281/zenodo.22759217` (https://arsentev.ai/research/clear-every-third-task)
59. Long Chat vs New Chat Cost in Agentic Coding Sessions — TokenSave (Oct 2026), Zenodo `10.5281/zenodo.23489464` (https://tokensave.app/data/long-chat-vs-new-chat-cost)
60. Fresh Sessions Beat Agent Teams: Paradigm 3 `git-to-zig` Evaluation — Krupa (Dec 2026), https://bartlomiejkrupa.dev/articles/fresh-sessions-beat-agent-teams
61. Fork-and-Flush: Escaping Local Idea Basins in Multi-Day Agent Trajectories — arXiv:2610.07447
62. Continue, Compact, or Start Fresh? A 120-Run Coding-Agent Handoff Experiment — Sunny Code (Oct 2026), https://sunnycode.hashnode.dev/continue-compact-or-start-fresh-a-120-run-coding-agent-handoff-experiment
63. Context Rot Across 1M-Token Frontier Models — OpenRouter Engineering (Dec 2026), https://openrouter.ai/blog/tutorials/context-rot
64. ContextEcho: Persona and Register Drift Across Multi-Compaction Coding Sessions — arXiv:2605.24279v3
65. You Don't Need Long Context, You Need the Record: Indexed Session Archives vs Compaction Summaries — arXiv:2611.39334
66. When "Must" Becomes "Maybe": Constraint-Authority Erosion Across Multi-Hop Agent Handoffs — arXiv:2608.24569v2
67. PROJECTMEM: Grounded Project Memory and Failed-Attempt Retention in Software Engineering Agents — arXiv:2606.12329; Negative Knowledge Banks for Coding Agents — arXiv:2606.21024; BECOS: Behavioral and Rationale Continuity across Sessions — arXiv:2611.40983
68. MemTrace: Repo-Verified Execution-Trace Memory for Coding Agents — arXiv:2610.04838v3
69. MemoSync: Developer Metamemory, Scope Control, and Revocation for Persistent Coding Agents — arXiv:2611.24165
70. VibeMemBench: Why Off-the-Shelf Agent Memory Systems Underperform Memory-Off in Repository Coding — arXiv:2609.23570; Independent LongMemEval BM25 vs Graph/LLM Memory Benchmark — Dergunov (Oct 2026), https://anton-dergunov.github.io/agent-memory-eval/docs/experiment-results.html
71. Harness Design for Long-Running Applications & Context Engineering — Anthropic Engineering (2026), https://www.anthropic.com/engineering/harness-design-long-running-apps
72. Self-Induced Livelock in LLM Agent Harnesses — Xu, Liu & Liu (CMU/SFSU), arXiv:2612.29384
73. When Agent Context Goes Stale: Incoherence in Volatile Agent Context (`Concord`) — arXiv:2610.05281
74. StateTape: Action-Conditioned Evidence Lifecycle Modeling for Long-Horizon Coding Agents — arXiv:2609.36319
75. CORVUS: Context Optimization and Reduction Via Underlying Synchronization for LLM Coding Agents — arXiv:2607.22711
76. KiroLean: Lean-Checked Contracts for Context, Memory, and Tool Use in Agent Harnesses — arXiv:2612.33911
77. SMASH: Structured Memory from Agent Session Hypergraphs — arXiv:2612.38062
78. Session Master Kit: Running a Long-Lived Autonomous Loop — Sliwko, arXiv:2612.39690
79. Substrate Before Synthesis: Facts, Abstractions, Perspectives, and Goals as a Provenance-Typed Memory for Agent Continuity (`Proxiima`) — arXiv:2612.28614
80. Who Said That? Identity and Intent in Coding-Agent Handoffs — Salomon & Israel, arXiv:2612.13980
81. Recoverable Context Compression for Long-Horizon LLM Agents (`Context Bookmarking`) — arXiv:2612.12493
82. Just Redefine the Portal: Freeing Agent Context Management from Prefix-Cache Awareness (`\portal`) — Qi et al., arXiv:2612.19499
83. MMPact: Autonomous Multimodal Context Compaction for LLM Agents — arXiv:2611.36644; Screenshots or Tools? Hybrid GUI–MCP Computer-Use Agents — arXiv:2608.03327v2
84. Compaction in AI Agent Benchmarks — Frontier Log (18 Dec 2026), https://frontierlog.ai/stories/compaction-in-ai-agent-benchmarks; Making Agents Cheaper and Faster in Late 2026 — AIAgentInterviews (24 Nov 2026), https://aiagentinterviews.com/blog/agent-cost-and-latency-late-2026-caching-compaction-tool-retrieval

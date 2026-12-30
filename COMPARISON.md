# pi-sawtooth vs pi-vctx

> **Scope note:** mechanism comparison frozen at `v4.2` (historical). Current `main` is **v6.26** (293/293 tests; sealed holdout −30.55% to −40.29% vs v5.0): since v4.2, pi-sawtooth has added lossless paging/EPR (v4.3–v6.21), HeadSnap-aware SafeSunk paging and zero-bust inline EPR, modular paging gate/provenance + TUI-safe rendering, and the native zero-dependency cross-session memory store (`~/.pi/agent/memory`, v6.0+) with provenance verification, layered base store, suggestion-only stale-memory maintenance, and rewrite/push-race-safe git sync — see `TECHNICAL.md` §§7–8, `MEASUREMENT.md` §3.9, and `README.md`.

Comparison of `pi-sawtooth v4.2` and [`pi-vctx`](https://github.com/nethangabrielb/pi-vctx) (r/PiCodingAgent post: [pi-vctx: made a Pi extension that replaces LLM compaction with disk paging + KV cache break-even math](https://www.reddit.com/r/PiCodingAgent/s/KEXKKEbQXH)).

> **Scope:** mechanism comparison + published numbers. The pi-vctx benchmarks below are quoted from its post/BENCHMARK.md and have **not** been independently re-run by pi-sawtooth. Workloads, providers, and sample sizes differ, so the headline percentages are **not directly comparable**. For a controlled comparison, run both extensions on the same tasks/seeds/model billing.

## Mechanism comparison

| Dimension | pi-vctx | pi-sawtooth v4.2 |
|---|---|---|
| Core strategy | Paging-only; replaces LLM compaction | Hybrid: L3/L2 paging + sawtooth LLM folds fallback |
| Disk paging | L3 raw outputs under `.pi/vctx/<sessionId>/refs/`, L2 1-line deterministic manifests | L3 `refs/`, L2 manifests, `read_ref` tool |
| Cache-safety model | Monotonic fold map, byte-identical between flushes | Monotonic paging map + sawtooth batch folds |
| Batch gate | `R * c * B > (w - c) * S` | Same gate for paging; EOQ 15% budget + ski-rental for folds |
| Hydration | `read_ref` returns bytes as a tail tool result; never mutates old turn | Same; fault-driven pinning of active working set |
| Exemptions | Errors/stack traces, trailing hot window | Errors, non-text payloads, trailing hot window |
| Empty envelopes | HSA `EMPTY_RESULT` wrappers | HSA empty envelopes |
| Provider adaptation | Auto cost-table `c/w`; local KV mode uses 65% high-water / 15% hot window | Head-snapshot vs LCP detection; EOQ floor 15%; ski-rental disabled on head-snapshot caches; own-cache LCP meter; A/B prompt nonces |
| When paging cannot reclaim enough | Keeps context large (no LLM folds) | Falls back to inline sawtooth fold (e.g. when assistant text dominates) |

**Main behavioral difference:** pi-vctx is intentionally paging-only. pi-sawtooth v4 keeps paging as the first-choice mechanism but retains sawtooth folds when paging break-even never flips or non-tool text dominates. This showed up live: on Neon (head-snapshot cache) paging recorded 0 flushes because the head-snapshot break-even condition (`B > 0.61 * total`) did not hold, while one sawtooth fold kept the session under budget.

## Published benchmark numbers

### pi-vctx (quoted from its post; not re-run)

**Tier 1 — replay of 6 real Pi sessions (190–326 turns, 166k–368k peak), billed token delta vs unfolded baseline:**

| Pricing (c / w) | Rolling Mask (838 flushes) | pi-vctx (1–3 flushes) |
|---|---:|---:|
| Anthropic 10x (0.10 / 1.25) | −33.6% | **−38.4%** |
| Standard 10x (0.10 / 1.00) | −40.1% | **−39.5%** |
| DeepSeek 50x (0.02 / 1.00) | **+43.7%** | **−21.7%** |

**Tier 2 — live paired A/B under a 40k cap (~95k raw repo tokens):**

| Model | Arm | Result (wall) | Compactions | Cost |
|---|---|---|---:|---:|
| DeepSeek V4.1 Flash | vanilla | TIMEOUT (360.1s) | 2 (37.1s) | $0.0213* |
| DeepSeek V4.1 Flash | pi-vctx | PASS (197.0s) | 0 | $0.0335 |
| GLM-5.3 Flash | vanilla | PASS (91.0s) | 3 (36.9s) | $0.0346 |
| GLM-5.3 Flash | pi-vctx | PASS (52.0s) | 0 | $0.0359 |
| GPT-6.3 Astra | vanilla | PASS (64.7s) | 0 | $0.1207 |
| GPT-6.3 Astra | pi-vctx | PASS (69.2s) | 0 | **$0.1189** |

*DeepSeek vanilla timed out at turn 15 before finishing.

### pi-sawtooth v4.2

- **Offline 120-step read/bash coding workload (paging-only, 0 LLM folds):** −42.2% Neon / −45.8% Qwen / −55.9% Claude / −28.4% DeepSeek.
- **Live paired Neon `platform-evolution` (1 block, both 22/22 solved):** v4.2 `$3.667` / 72 turns / 1 fold vs v2 `$4.012` / 79 turns / 2 folds (**−8.6%**).
- **Real `codemode` session hindcast** (`test/fixtures/hindcast-real-v3.jsonl`, 32% assistant tokens): paging-only saved −0.4% to −6.3%, validating the hybrid fallback to sawtooth folds.
- **`shape-marathon` 3-block run:** all 9/9 solved, 0 folds, 0 paging flushes; costs within noise (`$0.110` v2 vs `$0.134` v4 vs `$0.133` baseline, 5–6 turns).
- **Unit/integration suite:** `npm run check` 80/80 pass.

## Caveats

1. **Different workloads:** pi-vctx's Tier 1 replays 190–326 turn sessions with 166k–368k peaks; pi-sawtooth's live paired block is a 22-milestone task peaking ~168k.
2. **Different pricing emphasis:** pi-vctx highlights Anthropic/DeepSeek/local-KV cases; pi-sawtooth's live A/B is Gemini/Neon plus offline Qwen/Claude/DeepSeek sims.
3. **Cost direction in Tier 2 is mixed:** pi-vctx reduces compactions and rescues the DeepSeek timeout, but costs slightly more than vanilla on GLM/DeepSeek and slightly less on GPT.
4. **Local KV mode:** pi-sawtooth does not currently implement pi-vctx's 65% high-water local-model mode.

## Sources

- pi-vctx repo: <https://github.com/nethangabrielb/pi-vctx>
- pi-vctx benchmark doc: `bench/BENCHMARK.md` in that repo
- Reddit post: <https://www.reddit.com/r/PiCodingAgent/s/KEXKKEbQXH>
- pi-sawtooth version history and A/B results: [VERSIONS.md](./VERSIONS.md)

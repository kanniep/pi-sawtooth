# GAPS.md — Research addendum: what's missing for hours-scale solo efficiency

> **Status:** external research proposal (2026-12-29), **not** preregistered or implemented. Written for project-agent review; adopt/reject per the usual evidence gates.
> **Method:** repo audit (README/RESEARCH/TECHNICAL/PLAN/COMPARISON/MEASUREMENT/VERSIONS + extensions/ layout at v6.24) + external literature sweep (ketch, Dec 2026). External numbers are **quoted from sources, not independently re-run** (same caveat policy as COMPARISON.md).
> **Companion:** this extends RESEARCH.md; it does not supersede any shipped mechanism or evidence-based rejection.

---

## 0. Why this document exists (context)

A 32-run paired benchmark (Orbit two-agent orchestrator vs headless solo pi, qwen4-max/medium both legs, 7 tasks × reps, full record: `/home/kannie/Workspace/orbit-bench/DOCUMENTATION.md` + `REPORT.md`) closed with **32/32 PASS but zero pass-rate benefit for orchestration**: solo 18/18 avg 45s / $0.031 (total $0.560) vs Orbit 14/14 avg 429s / $0.431 (total $6.033) — ~9.5× wall, ~13.9× cost. Even a 3-way parallel subticket task lost (480–666s vs 19–36s solo). Verdict: standing multi-agent bureaucracy (lead/tickets/decisions/review states) is structural overhead on small/medium work; the owner agreed the project is overkill.

**New direction:** make the *solo* agent efficient at hours-scale — one owner with ephemeral helpers (fan-out as a tool call, not an org chart). pi-sawtooth is the natural substrate: its cost layer is solved (sealed holdout −30.55%..−40.29% vs v5.0, faults −86..−94%, 289/289 tests). But its optimization target is **$/token**; the pivot's target is **capability/hour**. The gaps below cluster in the layers above and around the token governor.

**Respect for existing rejections:** nothing here proposes observation masking, threshold-summarizer-primary, horizon predictors, APEC-style foreground async summarizers, SFT/RL learned policies, serving-side KV, warm nibbling, never-clear mode, or unconditional auto-injection / heavy LLM-graph extractors. RESEARCH.md's evidence against those stands (VibeMemBench 11/12 memory-OFF wins, 69.3% form degradation, BM25-over-raw 97% vs Mem0 84% / Graphiti 82% at 300× cost).

---

## Gap 1 — Procedural memory / skill compilation (highest value)

**What's missing.** The durable store is declarative: 4 categories (`user`, `feedback`, `project`, `reference`) + ledger MUST/DECISION/DEAD_END + handoff batons. Nothing learns *procedures*. DEAD_END is negative knowledge, not reusable positive workflow. An hours-scale agent re-derives the same repo procedures every session (test-loop invocation, release flow, build quirks, fixture conventions) — turn cost that compounds across sessions and never amortizes.

**Evidence (2026 wave).**
- **Zep Agent Skills** — [arXiv:2611.01386](https://arxiv.org/abs/2611.01386) (Chalef et al., 1 Nov 2026, *production service*): compiles **verified attempts only** into versioned Skills. Traces = ordered events + outcome + verification strength; separate **Reflector/Curator** compiler roles; **per-field event citations**; admission gates + scans control activation; **verified use-outcomes update search rank**; retrieval = lexical search + progressive disclosure; output = **Agent Skills open format** (Anthropic-originated, donated to Agentic AI Foundation — the same SKILL.md substrate Pi already loads). Evaluated on τ³-bench banking. Names research predecessors: Trace2Skill, WikiSkill, SkillRevise.
- **REALM 2026** — [2026.realm-1.78](https://aclanthology.org/2026.realm-1.78.pdf) *From Trajectories to Workflows: Online Procedural Memory Abstraction*: workflow-centric abstraction so memory grows with **distinct procedures learned**, not interaction count (directly attacks unbounded trajectory accumulation).
- **Slow Memp** — [2026.findings-acl.866](https://aclanthology.org/2026.findings-acl.866.pdf): learnable, updatable, lifelong procedural memory vs brittle manually-engineered procedures.
- Practitioner view: [dosu, *Procedural Memory for Coding Agents* (2026-10-02)](https://dosu.dev/blog/procedural-memory-for-coding-agents) — turning discovery into shared procedure, choosing where instructions belong, verifying the next agent uses them correctly.

**Why it fits sawtooth specifically.** Zep's design is isomorphic to the existing provenance philosophy: verified evidence only, cited supporting events, gated admission (≈ GovMem candidate review), rank-by-verified-use (≈ struggle-gate recall), **no unconditional startup injection** (VibeMemBench-safe). The session JSONL backing log + ledger + EPR receipts already contain everything a Reflector needs: ordered events, outcomes (test exit codes), verification strength (VERIFIED vs OPEN anchors). Pi's skill loader is the distribution channel — zero new runtime machinery.

**First step ($0, offline).** Mine existing session logs for repeated *verified* command/edit sequences (same repo-identity, same outcome pattern, ≥2 occurrences) → draft SKILL.md candidates with per-step event citations → GovMem-style human review → place under the skills directory. Measure: turn-count delta on recurring procedures in subsequent sessions (paired, preregistered).

**Risk.** Skill form-degradation is the VibeMemBench failure mode — keep skills short, verified, cited, and recall-gated (struggle-gate), never eagerly injected. A wrong skill is worse than no skill; admission must require verification strength, and verified-use rank must demote failures.

---

## Gap 2 — Memory security lifecycle (urgent prerequisite to Gap 1)

**What's missing.** `secret-scan.ts` (12 rules) protects against *secret leakage*, not *adversarial instruction persistence*. There is no provenance trust-tiering of memory candidates, no injection-pattern screening at write time, no quarantine. Meanwhile `memory-sync.ts` git-syncs the store across machines — a poisoned record propagates to every machine and every future session. The F2 standing-rule guards (correctly) make durable rules *hard to drop* — which also makes a poisoned "standing rule" durable by design.

**Evidence.**
- **MINJA** — [NeurIPS 2025](https://proceedings.neurips.cc/paper_files/paper/2025/file/42a97bbd9844d2bf68596730af80bcdf-Paper-Conference.pdf) (Dong et al.): memory injection via **query-only interaction** — no privileged memory access assumed; attacker plants records through normal agent interaction; avg **76.8%** of victim-term answers carried attacker reasoning across three lab agents.
- **AgentPoison** (Chen et al., 2024): corpus-level adversary, **<0.1% poison rate → >80% ASR** via embedding-space backdoors. (Note: BM25F retrieval removes the *embedding-trigger* variant, but lexical-trigger and plain-instruction variants still apply.)
- **Survey** — [EMNLP 2026 main.2296](https://aclanthology.org/2026.emnlp-main.2296.pdf): *Long-Term Memory Security in LLM Agents: Attacks, Defenses, and Governance Across the Memory Lifecycle* — frames exactly the write→store→retrieve→sync lifecycle sawtooth now has.
- **Query-efficient injection** — [2026.findings-emnlp.1312](https://aclanthology.org/2026.findings-emnlp.1312.pdf): relaxes privileged-edit assumptions further.

**Concrete attack path here.** Hostile repo content (README, test output, issue text) → tool result → struggle-gate memory candidate → plausible-looking record passes human review → durable store → git sync → executed/obeyed in every future session on every machine. Gap 1 widens this: skills compiled from traces inherit the same poisoning surface (a "verified" trace can contain injected instructions that the verification never exercised).

**First step (deterministic, $0, fits philosophy).** (a) Provenance trust tiers on every candidate: `user-stated` > `verified-test/exit-code` > `agent-derived` > `repo-content-derived`; (b) write-time injection-pattern screen (imperative override language, role reassignment, exfil URLs) alongside the secret scanner; (c) quarantine queue for low-tier candidates (review-only, never auto-admit); (d) sync-side provenance labels so receiving machines can re-gate. All deterministic TypeScript — no LLM spend, testable with the existing state-machine suite.

---

## Gap 3 — Ephemeral-helper context contracts (the pivot architecture)

**What's missing.** Sawtooth has serial continuity (baton compiler, auto-handoff) and cites Spine (inline subtask JIT, *no* subagents). It has no contract for **disposable parallel helpers**: no brief compiler (scoped context slice + memory view + acceptance criteria for a fan-out), no verified result-receipt merge, no fresh-context-review-as-tool flow. The Orbit bench showed what *not* to build (standing lead/dev bureaucracy); the positive pattern is unimplemented.

**Evidence.**
- **Cognition** — [*Don't Build Multi-Agents* (Jun 2025)](https://cognition.ai/blog/dont-build-multi-agents) + follow-up [*Multi-Agents: What's Actually Working* (Walden Yan, 2026-04-22)](https://cognition.com/blog/multi-agents-working): parallel-writer swarms still fail (implicit decisions conflict); what works in Devin production is **multiple agents contributing intelligence while writes stay single-threaded** — read-only subagents (e.g. Deepwiki codebase-context helper) that "mostly resemble tool calls rather than true multi-agent collaboration." Principles unchanged: share full context/traces; actions carry implicit decisions.
- **LangChain** — [*How and when to build multi-agent systems*](https://www.langchain.com/blog/how-and-when-to-build-multi-agent-systems): read-only multi-agent is fundamentally easier than write-parallel; context engineering is the crux.

**Why it fits.** The pieces already exist and compose: baton compiler → **brief compiler** (repo SHA + ledger anchors + scoped memory view + acceptance tests); EPR receipt machinery (deterministic verification, raw fallback) → **helper result receipts** (schema/hash/exit-code verified returns, merged as data, never as authority); livelock monitor → helper stall detection. Fresh-context review = a fresh solo session reading a diff — the one structurally valuable second agent, no tickets.

**First step.** Spec a `fan_out` contract: owner emits N scoped briefs (read-only exploration / isolated per-file work), helpers return EPR-style receipts, owner merges single-threaded. Preregister a paired A/B vs solo on a parallel-fraction task (the Orbit t5 shape is a ready fixture: `/home/kannie/Workspace/orbit-bench/` tasks.json + acceptance). Hypothesis: fan-out beats solo only when parallel fraction is high AND interfaces stable; otherwise solo wins — measure, don't assume.

---

## Gap 4 — Hours-scale capability evaluation (measurement blind spot)

**What's missing.** Every shipped endpoint is cost-shaped: billed-eq, context area, peak, faults, pins, reReads, charter REG. Regime B (platform-evolution, 22 milestones) is the longest live task. **−30% cost is verified; capability preservation at hour 8 is not.** VibeMemBench's ceiling-task harm (−25.7% with oracle records) is the warning: compression that saves tokens can silently cap solve rate. ContextEcho drift is cited but never measured end-to-end in sawtooth's own stack over multi-hour runs.

**Evidence (benchmarks now exist).**
- **LongHorizonSWE** — [longhorizonswe.com](https://longhorizonswe.com/) / [General Context Labs](https://generalcontextlabs.com/data/longhorizon) (2026-09-28): frontier models implement/debug/deliver projects over **4–12 hours**; domain-expert-reviewed tasks + reference solutions; "agents as autonomous engineers, not coding assistants."
- **SWE-Marathon** — [arXiv:2606.07682](https://arxiv.org/abs/2606.07682): ultra-long-horizon software work — hours, millions of tokens, complex environments.
- **Multi-step SWE** — [arXiv:2611.07166](https://arxiv.org/abs/2611.07166): agents extend/upgrade/optimize **their own prior code** across requests — exactly the hours-scale solo regime (and the compounding-drift stress test).
- **RoadmapBench** — [arXiv:2605.15846](https://arxiv.org/abs/2605.15846): 115 long-horizon tasks from real version upgrades, 17 repos, 5 languages, multi-target roadmap instructions.

**First step.** One preregistered paired A/B (sawtooth vs vanilla compaction) on a 4–12h task with **solve-rate + wall-time primary**, cost secondary; embed ConPACT-style charter probes at hours 2/4/8 to detect rule/plan drift; report capability delta with the same paired-t/Holm rigor as MEASUREMENT.md. The prereg + A/B harness + sealed-holdout culture is already built — this is a new task fixture, not new machinery.

---

## Gap 5 — Weak-model regime (largest scaffolding headroom)

**What's missing.** Governor constants (hot=8/4/1, 15% EOQ floor, 12k summary-prefix cap, maxPaybackTurns=20) are calibrated on frontier behavior (Qwen4-Max, Gemini Neon, Claude, DeepSeek). Weak models fail differently: F3 access failure dominates (they don't execute multi-step `read_ref` recall chains), F2 anchor adherence is weaker, and unstructured summarization compounds their errors. The Orbit verdict left "weaker solo models" explicitly untested — and that is precisely where scaffolding should beat multi most decisively.

**Evidence.**
- **LightWM** — [ICML 2026, PMLR v306 wang26cv](https://proceedings.mlr.press/v306/wang26cv.html): training-free **hierarchical working memory for SLM agents**; unstructured NL summarization discards critical facts / introduces state drift / compounds errors in SLM execution — structured hierarchy fixes it. (Convergent with sawtooth's L1/L2/L3 + 4-anchor design; validates extending it *down-market*.)
- **Three Roles, One Model** — [arXiv:2604.11465](https://arxiv.org/abs/2604.11465): a frozen **8B** scaffolded in three inference roles (artifact-preserving summarizer + planner + executor) gains +8.9% (FP16) / +5.9% (AWQ) goal completion, **numerically exceeds DeepSeek-Coder 33B** at FP16; gains concentrated in difficulty-1 tasks (15.8%→26.3%).
- **fastWorkflow** — [ACM 10.1145/3786335.3813158](https://dl.acm.org/doi/10.1145/3786335.3813158): cascaded NLU + hierarchical context organization + explicit planning closes small-vs-frontier gap.

**First step.** Per-model policy profiles (hot-window sizes, fold thresholds, recall-surface complexity) selected at `model_select`; a simplified recall surface for weak models (fewer hops, deterministic prefetch of pinned refs instead of agent-initiated chains); evaluate on a weak-model leg (e.g. 8B-class local/API) using the Gap 4 harness. Hypothesis: sawtooth's relative benefit is *larger* on weak models (offloading compensates for small windows + weak recall), reversing the Orbit cost verdict in that regime.

---

## Gap 6 — Idle-time consolidation (distinct from rejected async)

**What's missing.** Auto-handoff fires at shutdown (deterministic baton); stale-memory maintenance is suggestion-only. There is no **between-sessions learning pass**: dedup, contradiction merge, episodic→semantic promotion, procedural compilation (Gap 1's Reflector/Curator has no scheduled home).

**Evidence.**
- **Letta sleep-time compute** — [arXiv:2504.13171](https://arxiv.org/abs/2504.13171) + [blog](https://www.letta.com/blog/sleep-time-compute/): agents "think" offline about contexts before queries arrive; reorganize memory during downtime.
- **Letta Dreaming** — [docs](https://docs.letta.com/configuration/memory): background subagents review recent conversations, consolidate lessons, update memory without interrupting active work (`/sleeptime`).
- **Letta next phase** — [blog](https://letta.com/blog/our-next-phase): sleep-time workflows moving **client-side**, using the same computer/tools/context — convergent with a Pi extension running consolidation locally.

**Why this is not the rejected APEC/extractor pattern.** RESEARCH.md rejects (a) foreground async summarizers (no stall to move off-path — prepend already costs 0 extra turns) and (b) heavy LLM/graph extractors with unconditional injection (VibeMemBench). Idle consolidation is neither: it runs **post-session** (no cache geometry constraints, no critical path), produces **gated candidates** (GovMem review, struggle-gate recall — never eager injection), and its core can be **deterministic $0** (dedup by content hash, staleness by SHA/symbol verification, contradiction flags by field diff). Optional cheap-model reflection is a separable, preregistrable add-on — not a dependency.

**First step.** Deterministic idle pass on `session_shutdown`/manual `/memory consolidate`: merge duplicate records, flag contradictions for review, promote repeatedly-verified episodic facts to semantic, queue Gap 1 skill candidates. Measure store precision (review-accept rate) and recall hit-rate before/after.

---

## Minor — close the telemetry→policy loop offline

RESEARCH.md adopt-item 13 (ACON-style guideline mining from post-fold reReads/grep events) is the right pattern; extend it from summary guidelines to **governor constants** (hot windows, EOQ floor, payback horizon) via the existing $0 replay/hindcast stack — per-repo and per-model calibration, offline, deterministic, preregistered. This is *not* the rejected AutoCompact learned policy (no SFT/RL, no online adaptation); it is batch calibration validated on sealed holdout before shipping, exactly the v5.1→v6.x methodology.

---

## What NOT to add (reaffirmed)

- No observation masking / rolling edits (+179.3% live head-snapshot evidence).
- No threshold-summarizer-primary policy (ConPACT charter failure, summarizer tax).
- No remaining-horizon predictors (≤2% oracle gain, ContextPilot).
- No foreground async LLM summarizer (prepend already 0-turn, $0).
- No SFT/RL learned compaction policy (model access).
- No unconditional startup memory injection or heavy LLM/graph extractors (VibeMemBench 11/12).
- No never-clear project mode (83.7% vs 97.0% solve-rate evidence).
- No standing multi-agent bureaucracy (Orbit bench: 9.5× wall / 13.9× cost, zero pass-rate benefit).

## Suggested sequencing

1. **Gap 4 + Gap 2 first** — measurement gate (capability/hour endpoints) and security (trust tiers + write-screen + quarantine). Both cheap, deterministic, and prerequisites: don't expand memory writes before gating them, don't claim hours-scale wins without measuring them.
2. **Gap 1** — skill compiler as the main build (highest compound payoff; Zep-pattern over existing provenance/GovMem/skills substrate).
3. **Gap 3** — fan-out contracts (compose baton + EPR; prereg against the Orbit t5 fixture).
4. **Gap 5 + Gap 6 + minor** — weak-model profiles, idle consolidation, offline calibration.

Each step ships only through the existing gates: prereg → $0 replay/unit/state-machine verification → sealed-holdout or paired-live confirmation → VERSIONS.md entry.

---

## Citations

1. Zep Agent Skills — https://arxiv.org/abs/2611.01386
2. From Trajectories to Workflows (REALM 2026) — https://aclanthology.org/2026.realm-1.78.pdf
3. Slow Memp (Findings ACL 2026) — https://aclanthology.org/2026.findings-acl.866.pdf
4. Procedural Memory for Coding Agents (dosu, 2026-10-02) — https://dosu.dev/blog/procedural-memory-for-coding-agents
5. MINJA (NeurIPS 2025) — https://proceedings.neurips.cc/paper_files/paper/2025/file/42a97bbd9844d2bf68596730af80bcdf-Paper-Conference.pdf
6. Long-Term Memory Security survey (EMNLP 2026) — https://aclanthology.org/2026.emnlp-main.2296.pdf
7. Query-Efficient Memory Injection (Findings EMNLP 2026) — https://aclanthology.org/2026.findings-emnlp.1312.pdf
8. Cognition, Don't Build Multi-Agents (2025) — https://cognition.ai/blog/dont-build-multi-agents
9. Cognition, Multi-Agents: What's Actually Working (2026-04-22) — https://cognition.com/blog/multi-agents-working
10. LangChain, How and when to build multi-agent systems — https://www.langchain.com/blog/how-and-when-to-build-multi-agent-systems
11. LongHorizonSWE — https://longhorizonswe.com/ , https://generalcontextlabs.com/data/longhorizon
12. SWE-Marathon — https://arxiv.org/abs/2606.07682
13. Multi-step SWE — https://arxiv.org/abs/2611.07166
14. RoadmapBench — https://arxiv.org/abs/2605.15846
15. LightWM (ICML 2026) — https://proceedings.mlr.press/v306/wang26cv.html
16. Three Roles, One Model — https://arxiv.org/abs/2604.11465
17. fastWorkflow (ACM) — https://dl.acm.org/doi/10.1145/3786335.3813158
18. Sleep-time Compute — https://arxiv.org/abs/2504.13171 , https://www.letta.com/blog/sleep-time-compute/
19. Letta Memory & Dreaming docs — https://docs.letta.com/configuration/memory
20. Letta, Our Next Phase — https://letta.com/blog/our-next-phase
21. Orbit benchmark record (local) — /home/kannie/Workspace/orbit-bench/DOCUMENTATION.md , REPORT.md , report.json

*Internal cross-refs: RESEARCH.md §§3.9, 5 + Rejected list; TECHNICAL.md §§7–8 (memory engine); MEASUREMENT.md §3.9; PLAN.md (v5.1 frozen spec); extensions/memory-store.ts, memory-sync.ts, secret-scan.ts, project-ledger.ts, planner.ts, livelock.ts.*

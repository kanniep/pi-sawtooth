// Split from tools.ts: compact_context tool registration (curation edits, replaces, ledger, memoryAction).
import { type SawtoothState } from "./state.ts";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ensureManager } from "./backend.ts";
import { commitUnifiedLedgerEntries, ensureRecordStore, refreshLedgerFooterCache } from "./ledger-store.ts";
import { emitMemoryUi, refreshMemStoreIfChanged } from "./memory-sync.ts";
import { type MemoryEntry, archiveMemoryById, extractFoldCandidates, findMemoryById, refreshMemoryProvenance, stageMemoryCandidates, strictAnchorHarvest, verifyMemory } from "../memory-store.ts";
import { type LedgerEntryInput } from "../project-ledger.ts";
import { existsSync } from "node:fs";
import { type CompactionPatchInput } from "../transcript.ts";
import { buildBreakEvenAdvisory, computeStagedFoldFacts, decideFrameFold, entryTextPreview, estimateTokensFromChars, isCondensedSummaryEntry, planSurgicalCuration } from "../planner.ts";
import { triggerBackgroundMemorySync } from "../memory-sync.ts";
import { enrichSummaryWithFolioL2, findUnverifiedSummaryPaths, findUnverifiedSummarySymbols } from "../v3-mechanisms.ts";
import { extractRepoFileTokens } from "../project-record.ts";
import { recordSuccessfulCuration, useHeadSnapshotCache } from "./gates.ts";
import { formatCompactTokens, getContextFillRatio } from "../meter.ts";
import { SOFT_BUDGET_RATIO, TARGET_POST_PRUNE_RATIO, computeCachePenaltyFactor } from "../economics.ts";
import { Type } from "typebox";

const SingleEditSchema = Type.Object({
	replaces: Type.Array(Type.Integer({ minimum: 0 }), {
		minItems: 2,
		maxItems: 2,
		description: "Inclusive [startId, endId] span ([id,id] trims one toolResult).",
	}),
	summary: Type.Optional(
		Type.String({
			description: "4-anchor summary; omit to drop span or stub bulky [id,id].",
		}),
	),
});

const LedgerWriteItemSchema = Type.Object({
	kind: Type.Union([Type.Literal("MUST"), Type.Literal("DECISION"), Type.Literal("DEAD_END")]),
	quote: Type.Optional(Type.String({ description: "Exact verbatim substring from a user message (MUST; <=600c)." })),
	sourceId: Type.Optional(Type.Integer({ minimum: 0, description: "Entry #id containing the verbatim MUST quote." })),
	files: Type.Optional(Type.Array(Type.String(), { maxItems: 8, description: 'Repo files or "path#symbol" anchors.' })),
	choice: Type.Optional(Type.String({ description: "Chosen design/invariant (DECISION; choice+why <=600c)." })),
	why: Type.Optional(Type.String({ description: "Rationale (DECISION; choice+why <=600c)." })),
	tried: Type.Optional(Type.String({ description: "Rejected approach (DEAD_END; tried+failedBecause+revisitOnlyIf <=600c)." })),
	failedBecause: Type.Optional(Type.String({ description: "Root cause / failure metric (DEAD_END)." })),
	revisitOnlyIf: Type.Optional(Type.String({ description: "Precondition to revisit (DEAD_END)." })),
	details: Type.Optional(Type.String({ description: "Optional richer L2 context (commands, edge cases, root-cause narrative; <=1200 chars)." })),
	tags: Type.Optional(Type.Array(Type.String(), { maxItems: 8, description: "Optional topical search tags." })),
	slot: Type.Optional(Type.String({ description: "Optional deterministic replacement slot key (e.g. 'cache-backend')." })),
	scope: Type.Optional(Type.String({ description: "Optional conditional scope (e.g. 'prod', 'test'); distinct scopes never supersede." })),
	category: Type.Optional(
		Type.Union(
			[Type.Literal("user"), Type.Literal("feedback"), Type.Literal("project"), Type.Literal("reference")],
			{ description: "Durable memory category: user/feedback (standing rules, unanchored), project (code-anchored), reference (external pointers)." },
		),
	),
});

const CompactContextParams = Type.Object({
	replaces: Type.Optional(
		Type.Array(Type.Integer({ minimum: 0 }), {
			minItems: 2,
			maxItems: 2,
			description: "Inclusive [startId, endId] span to fold/drop (omit when using edits/recall).",
		}),
	),
	summary: Type.Optional(
		Type.String({
			description:
				"4-anchor handoff summary (optional '- LEDGER DECISION: <choice> | why: <why> | files: a.ts', DEAD_END, or MUST lines auto-persist to memory store); omit to drop.",
		}),
	),
	edits: Type.Optional(
		Type.Array(SingleEditSchema, {
			minItems: 1,
			maxItems: 12,
			description: "Batch non-overlapping trims in one commit.",
		}),
	),
	recall: Type.Optional(
		Type.Array(Type.Integer({ minimum: 0 }), {
			minItems: 2,
			maxItems: 2,
			description: "Read-only lossless recall of archived [startId, endId] from disk.",
		}),
	),
	grep: Type.Optional(Type.String({ description: "Regex/substring filter for recall (±1 line)." })),
	maxChars: Type.Optional(Type.Integer({ minimum: 500, maximum: 32_000, description: "Recall char limit (default 8000)." })),
	ledger: Type.Optional(
		Type.Array(LedgerWriteItemSchema, {
			minItems: 1,
			maxItems: 12,
			description: "Append typed <=10-line (<=600c payload) repo-verified MUST / DECISION / DEAD_END entries to project memory.",
		}),
	),
	memoryAction: Type.Optional(
		Type.Object(
			{
				verify: Type.Optional(
					Type.String({ description: 'Memory id/prefix or "all": re-verify & refresh drifted/stale anchors (zero-LLM, rename-aware).' }),
				),
				archive: Type.Optional(Type.String({ description: "Memory id/prefix to archive (reversible soft-delete)." })),
			},
			{ description: "Optional durable-memory maintenance piggybacked on this call (suggestion-only; never required)." },
		),
	),
});

export function registerCompactContextTool(pi: ExtensionAPI, sst: SawtoothState): void {
pi.registerTool({
	name: "compact_context",
	label: "Compact or Recall Context",
	description: "Curate working memory (replaces/edits), recall archived entries (recall:[start,end]), or maintain durable memory (memoryAction).",
	parameters: CompactContextParams,
	async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
		const m = ensureManager(sst, ctx);
		const inputs: CompactionPatchInput[] = [];
		if (Array.isArray(params.edits) && params.edits.length > 0) {
			for (const item of params.edits) {
				inputs.push({ start: item.replaces[0]!, end: item.replaces[1]!, summary: item.summary });
			}
		}
		if (Array.isArray(params.replaces) && params.replaces.length === 2) {
			inputs.push({ start: params.replaces[0]!, end: params.replaces[1]!, summary: params.summary });
		}

		// Consume a queued /frame span once it is fully curatable (batch-boundary piggyback).
		if (sst.pendingFrame) {
			const entriesNow = m.getActiveEntries(ctx.model);
			if (decideFrameFold(entriesNow, sst.pendingFrame.start, sst.pendingFrame.end)) {
				inputs.push({ start: sst.pendingFrame.start, end: sst.pendingFrame.end, summary: sst.pendingFrame.summary });
				sst.pendingFrame = null;
			}
		}

		const hasLedgerWrites = Array.isArray(params.ledger) && params.ledger.length > 0;
		const commitLedgerWrites = (): string => {
			if (!hasLedgerWrites) return "";
			const { projectDir, sessionId } = ensureRecordStore(sst, ctx);
			const activeEntries = m.getActiveEntries(ctx.model);
			const prepared: LedgerEntryInput[] = params.ledger!.map((item) => {
				let sourceText: string | undefined;
				if (item.kind === "MUST") {
					if (item.sourceId != null) {
						const rec = m.recallEntries(item.sourceId, item.sourceId, { maxChars: 32_000 });
						sourceText = rec.text;
					} else {
						const userTexts = activeEntries
							.filter((e) => e.record.role === "user" && !isCondensedSummaryEntry(e))
							.map((e) => entryTextPreview(e).text);
						const maxId = Math.max(0, m.meta.nextEntryId);
						const archived = maxId > 0 ? m.recallEntries(0, maxId, { maxChars: 32_000 }).text : "";
						const combined = [...userTexts, archived].filter(Boolean).join("\n");
						if (combined) sourceText = combined;
					}
				}
				return {
					kind: item.kind,
					quote: item.quote,
					sourceId: item.sourceId,
					sourceText,
					files: item.files,
					choice: item.choice,
					why: item.why,
					tried: item.tried,
					failedBecause: item.failedBecause,
					revisitOnlyIf: item.revisitOnlyIf,
					details: item.details,
					tags: item.tags,
				};
			});
			const res = commitUnifiedLedgerEntries(sst, ctx, projectDir, sessionId, prepared);
			return `Appended ${res.written} ledger entr${res.written === 1 ? "y" : "ies"} to ${res.target}${res.archived > 0 ? ` (archived ${res.archived})` : ""}.`;
		};

		// v6.21 suggestion-only durable-memory maintenance (zero-LLM; mirrors /memory verify|archive).
		const hasMemoryAction = Boolean(params.memoryAction && (params.memoryAction.verify || params.memoryAction.archive));
		const runMemoryAction = (): string => {
			if (!hasMemoryAction) return "";
			if (!sst.memStore) return "[m] memoryAction skipped: memory store disabled";
			const act = params.memoryAction!;
			const msgs: string[] = [];
			let changed = false;
			if (act.verify) {
				let targets: MemoryEntry[] = [];
				if (act.verify === "all") {
					targets = sst.memStore.mems.filter((mm) => {
						const st = verifyMemory(mm, ctx.cwd);
						return st === "MODIFIED-SYMBOL-PRESENT" || st === "STALE";
					});
					if (targets.length === 0) msgs.push("memoryAction verify: no drifted/stale anchors");
				} else {
					const f = findMemoryById(sst.memStore.mems, act.verify);
					if (f.ambiguous) msgs.push(`memoryAction verify: ambiguous id (${f.ambiguous.slice(0, 4).join(", ")})`);
					else if (f.mem) targets = [f.mem];
					else msgs.push(`memoryAction verify: no memory matches "${act.verify}"`);
				}
				if (targets.length > 0) {
					const results = targets.map((mm) => refreshMemoryProvenance(mm, ctx.cwd, {}));
					if (results.some((r) => r.ok && r.action !== "unchanged" && r.action !== "skipped")) changed = true;
					msgs.push(results.map((r) => r.message).join("\n"));
				}
			}
			if (act.archive) {
				const res = archiveMemoryById(act.archive, sst.memStore.slug.slug);
				if (res.ok) changed = true;
				msgs.push(res.message);
			}
			if (changed) {
				refreshMemStoreIfChanged(sst, true);
				const { projectDir } = ensureRecordStore(sst, ctx);
				refreshLedgerFooterCache(sst, ctx.cwd, projectDir);
				sst.memorySyncStateCache = "dirty";
				triggerBackgroundMemorySync("push");
			}
			return msgs.join("\n");
		};

		// Pure read-only lossless recall mode (and/or standalone ledger append / memoryAction)
		if (inputs.length === 0 && (hasLedgerWrites || hasMemoryAction || (Array.isArray(params.recall) && params.recall.length === 2))) {
			try {
				const parts: string[] = [];
				let details: Record<string, unknown> = {};
				if (hasLedgerWrites) {
					const ledgerMsg = commitLedgerWrites();
					parts.push(ledgerMsg);
					details.ledgerWritten = params.ledger!.length;
				}
				if (hasMemoryAction) {
					parts.push(runMemoryAction());
					details.memoryAction = true;
				}
				if (Array.isArray(params.recall) && params.recall.length === 2) {
					const recalled = m.recallEntries(params.recall[0]!, params.recall[1]!, {
						grep: params.grep,
						maxChars: params.maxChars,
					});
					parts.push(recalled.text);
					details = { ...recalled, ...details };
				}
				return {
					content: [{ type: "text", text: parts.join("\n\n") }],
					details,
				};
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				return {
					content: [{ type: "text", text: `compact_context rejected: ${msg}` }],
					details: { error: msg },
					isError: true,
				};
			}
		}

		if (inputs.length === 0) {
			const msg =
				"Pass replaces:[start,end], edits:[{replaces:[start,end], summary}], recall:[start,end], ledger:[...], or memoryAction:{verify|archive}";
			return {
				content: [{ type: "text", text: `compact_context rejected: ${msg}` }],
				details: { error: msg },
				isError: true,
			};
		}

		try {
			const ledgerAck = hasLedgerWrites ? commitLedgerWrites() : "";
			const entriesBeforeStage = m.getActiveEntries(ctx.model);
			// Folio L2 deterministic manifest + persistent [Dossier] standing-rule preservation (0 LLM cost)
			const unverifiedPaths = new Set<string>();
			const unverifiedSymbols = new Set<string>();
			for (const inp of inputs) {
				for (const p of findUnverifiedSummaryPaths(inp.summary, entriesBeforeStage, [inp.start, inp.end])) {
					unverifiedPaths.add(p);
				}
				for (const s of findUnverifiedSummarySymbols(inp.summary, entriesBeforeStage, [inp.start, inp.end])) {
					unverifiedSymbols.add(s);
				}
			}
			const enrichedInputs: CompactionPatchInput[] = inputs.map((inp) => ({
				...inp,
				summary: enrichSummaryWithFolioL2(inp.summary, entriesBeforeStage, [inp.start, inp.end]),
			}));
			const { store: foldStore, sessionId: foldSessionId } = ensureRecordStore(sst, ctx);
			const foldSessionPath = existsSync(m.transcriptPath) ? m.transcriptPath : undefined;
			for (const inp of enrichedInputs) {
				if (inp.summary?.trim()) {
					const files = extractRepoFileTokens(inp.summary);
					for (const f of files) sst.foldedPrefixFiles.add(f.split("#")[0]!);
					foldStore.upsertDoc({
						docId: `${foldSessionId}:fold:${inp.start}-${inp.end}`,
						sessionId: foldSessionId,
						sessionPath: foldSessionPath,
						entryId: inp.start,
						kind: "fold_summary",
						timestamp: Date.now(),
						files,
						snippet: inp.summary,
					});
				}
			}
			foldStore.flushIfDirty();
			sst.lastFoldSummaryChars = enrichedInputs.reduce((s, inp) => s + (inp.summary?.length ?? 0), 0);
			const staged = m.stageCompactionPatches(enrichedInputs, ctx.model);
			const earliestStagedId = Math.min(...staged.edits.map((e) => e.appliedRange[0]!));
			const preservedPrefixEntries = entriesBeforeStage.filter((e) => e.id < earliestStagedId);
			sst.stagedPreservedPrefixCount = preservedPrefixEntries.length;
			sst.stagedPreservedPrefixToks = preservedPrefixEntries.reduce(
				(s, e) => s + estimateTokensFromChars(entryTextPreview(e).chars),
				0,
			);
			sst.stagedThisTurn = true;
			recordSuccessfulCuration(sst, m.meta.turn);
			const rangeDesc = staged.edits
				.map((e) => {
					const snapped =
						e.appliedRange[0] !== e.requestedRange[0] || e.appliedRange[1] !== e.requestedRange[1]
							? ` (auto-snapped from [${e.requestedRange[0]}..${e.requestedRange[1]}])`
							: "";
					return `[${e.appliedRange[0]}..${e.appliedRange[1]}]${snapped}`;
				})
				.join(", ");
			const deltaPct =
				staged.charsBefore > 0
					? ` (${Math.round(((staged.charsAfter - staged.charsBefore) / staged.charsBefore) * 100)}% chars, ~${formatCompactTokens(estimateTokensFromChars(Math.max(0, staged.charsBefore - staged.charsAfter)))} tok saved)`
					: "";
			let responseText = `Staged compaction ${rangeDesc}: ${staged.entriesBefore}->${staged.entriesAfter} entries${deltaPct}; applies next turn.`;
			// v5.4: strict-anchor harvest — fold summaries may carry deterministic
			// "- LEDGER DECISION/DEAD_END/MUST: ..." lines; persist them to the native
			// memory store. Anything else is a no-op — never best-effort prose extraction.
			const harvested = enrichedInputs.flatMap((inp) => strictAnchorHarvest(inp.summary ?? ""));
			if (harvested.length > 0) {
				const { projectDir: pd, sessionId } = ensureRecordStore(sst, ctx);
				let committedCount = 0;
				const rejectedMsgs: string[] = [];
				try {
					const hres = commitUnifiedLedgerEntries(sst, ctx, pd, sessionId, harvested);
					committedCount = hres.entries.length;
				} catch {
					// Fault-isolate per anchor so one malformed/oversized line never drops valid siblings.
					for (const item of harvested) {
						try {
							const one = commitUnifiedLedgerEntries(sst, ctx, pd, sessionId, [item]);
							committedCount += one.entries.length;
						} catch (err) {
							rejectedMsgs.push(String(err instanceof Error ? err.message : err).slice(0, 140));
						}
					}
				}
				if (committedCount > 0) {
					responseText += ` Harvested ${committedCount} ledger entr${committedCount === 1 ? "y" : "ies"} from fold anchors.`;
				}
				if (rejectedMsgs.length > 0) {
					m.queueNote(`[m] ledger anchor harvest skipped ${rejectedMsgs.length} invalid entry: ${rejectedMsgs[0]}`);
					emitMemoryUi(sst, ctx, {
						kind: "skip",
						label: "⚠ skipped",
						summary: `${rejectedMsgs.length} anchor${rejectedMsgs.length === 1 ? "" : "s"} · ${rejectedMsgs[0] ?? "invalid"}`,
						details: { errors: rejectedMsgs.join(" | ") },
					});
				}
			}
			// Access-frequency pinning (cf. TokenPilot): entries recalled >=2x must
			// survive the fold — tell the curator to preserve them verbatim.
			const pinned = m.pinnedEntryIds();
			if (pinned.length > 0) {
				const inFold = pinned.filter((id) =>
					staged.edits.some((e) => id >= e.appliedRange[0]! && id <= e.appliedRange[1]!),
				);
				if (inFold.length > 0) {
					responseText += `\n\u26a0 pinned (recalled >=2x): ${inFold.map((id) => `#${id}`).join(", ")} — preserve their content verbatim in the summary.`;
				}
			}
			// Below-gate break-even advisory: accept the fold, but flag nibbles that
			// fail Yang Eq. 2 (R* > 15t) and point at the sawtooth alternative.
			const ratioNow = getContextFillRatio(m.meta);
			if (unverifiedPaths.size > 0) {
				responseText += `\n⚠ unverified paths in summary (absent from archived range): ${[...unverifiedPaths].slice(0, 5).join(", ")}`;
			}
			if (unverifiedSymbols.size > 0) {
				responseText += `\n⚠ unverified symbols in summary (absent from archived range): ${[...unverifiedSymbols].slice(0, 5).join(", ")}`;
			}
			if (ratioNow !== null && ratioNow < SOFT_BUDGET_RATIO) {
				const earliestId = Math.min(...staged.edits.map((e) => e.appliedRange[0]!));
				const netSavedTok = estimateTokensFromChars(Math.max(0, staged.charsBefore - staged.charsAfter));
				const penaltyFactor = computeCachePenaltyFactor(ctx.model, sst.observedBilledCacheWrite);
				const headSnapshotCache = useHeadSnapshotCache(sst, ctx.model);
				const facts = computeStagedFoldFacts(entriesBeforeStage, earliestId, netSavedTok, penaltyFactor, {
					headSnapshotCache,
				});
				const advisory = buildBreakEvenAdvisory(
					facts,
					planSurgicalCuration(
						entriesBeforeStage,
						Math.max(
							4_000,
							(m.meta.contextEstimate ?? m.meta.lastContextTokens) -
								Math.round((m.meta.contextWindow ?? 0) * TARGET_POST_PRUNE_RATIO),
						),
						{ penaltyFactor, headSnapshotCache, supersededToolCallIds: sst.pagingEngine?.getSupersededToolCallIds() },
					),
				);
				if (advisory) responseText += "\n" + advisory;
			}
			if (sst.pendingFrame) {
				responseText += `\n[m] frame pending (#${sst.pendingFrame.start}..#${sst.pendingFrame.end}): still hot; folds at next batch boundary`;
			}
			if (ledgerAck) {
				responseText += `\n${ledgerAck}`;
			} else if (sst.memStore && sst.memStore.repoEditsThisSession > 0) {
				const foldSummaries = enrichedInputs
					.map((inp) => inp.summary ?? "")
					.filter(Boolean)
					.join("\n");
				const touchedFiles = Array.from(sst.foldedPrefixFiles).slice(0, 8);
				const cands = extractFoldCandidates(foldSummaries, touchedFiles, ctx.cwd, sst.memStore.mems);
				if (cands.length > 0) {
					const added = stageMemoryCandidates(sst.memStore.slug.slug, cands);
					if (added.length > 0) {
						responseText += `\n[m] staged ${added.length} memory candidate(s) (0 durable facts saved in fold) — persist key rules/decisions via compact_context({ledger:[...]}) or /memory candidates`;
					}
				}
			}
			const memoryActionAck = runMemoryAction();
			if (memoryActionAck) responseText += `\n${memoryActionAck}`;
			// Piggyback stale-memory suggestion on an already-scheduled fold result (0 new injection events).
			if (sst.memStore) {
				const { projectDir } = ensureRecordStore(sst, ctx);
				refreshLedgerFooterCache(sst, ctx.cwd, projectDir);
				if (sst.ledgerStaleCountCache > 0) {
					responseText += `\n[m] suggest: ${sst.ledgerStaleCountCache} stale memory anchor(s) — optional compact_context({memoryAction:{verify:"all"}}); skip if mid-task`;
				}
			}
			if (Array.isArray(params.recall) && params.recall.length === 2) {
				const recalled = m.recallEntries(params.recall[0]!, params.recall[1]!, {
					grep: params.grep,
					maxChars: params.maxChars,
				});
				responseText += `\n\n${recalled.text}`;
			}
			return {
				content: [{ type: "text", text: responseText }],
				details: staged,
			};
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return {
				content: [{ type: "text", text: `compact_context rejected: ${msg}` }],
				details: { error: msg },
				isError: true,
			};
		}
	},
});
}

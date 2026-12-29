/**
 * pi-sawtooth — Cache-optimal self-managed working memory for standard Pi.
 *
 * Synthesizes findings from:
 * - FreeHand (Microsoft, arXiv:2612.02442): mutable append-only transcript + [m] meter
 *   with two optimal curation modes: tail-surgical pruning & sawtooth milestone folds.
 * - Context Language Models / CLM (Meta/MIT/UW, arXiv:2609.37725): visible turn IDs,
 *   budget-denominated meter, shrink gate, and prefix-cache suffix awareness.
 * - Context Has a Price (Yang et al., arXiv:2611.22238): prefix-cache break-even law
 *   R* = ((1 - c) * S_after) / (c * B_net) and 4 actionable summary anchors to stop
 *   1.5-3.0x file/command re-acquisition loops.
 * - CADOC (Yao et al., arXiv:2609.37012) & ACM (CMU/Meta, arXiv:2607.23809): batch
 *   pending replacements up to the protected Hot Tail once the cache frontier breaks,
 *   plus lossless on-demand recall of archived raw entries by ID.
 * - AgentFold (ICLR 2026, arXiv:2510.24699) & TokenPilot (arXiv:2606.17016):
 *   multi-scale summary consolidation and byte-identical prompt prefixes.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { dirname, join } from "node:path";
import { execFile } from "node:child_process";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionContext,
	type TurnEndEvent,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";

type ReadonlySessionManager = ExtensionContext["sessionManager"];
import { Type } from "typebox";
import {
	createInitialMeta,
	formatCompactTokens,
	formatFillPercent,
	formatFullMeterLine,
	formatStatusLine,
	type SawtoothMeta,
	getContextFillRatio,
	recordTurnUsage,
	type TranscriptEditEvent,
	type TranscriptRevertEvent,
} from "./meter.ts";
import { Text } from "@earendil-works/pi-tui";
import { parseGitStatus, renderSawtoothFooter, type FooterGitStatus, type FooterPaint } from "./footer.ts";
import { isMutatingShellCommand, LivelockProgressMonitor } from "./livelock.ts";
import { formatSessionDate, installCodemodeSectionCompactor } from "./prompt-hygiene.ts";
import { redactSecrets } from "./secret-scan.ts";
import {
	hasNativeBranchEdits,
	NATIVE_METER_CUSTOM_TYPE,
	NativeSessionBridge,
} from "./session-bridge.ts";
import {
	buildStructuralStub,
	STRUCTURAL_OUTLIER_CHARS,
	STRUCTURAL_STUB_MIN_CHARS,
} from "./structural-stub.ts";
import {
	type ActiveEntry,
	type CompactionPatchInput,
	hasLegacyShadowEdits,
	IMAGE_TOKENS_EST,
	TranscriptManager,
} from "./transcript.ts";
import {
	computeEoqSoftBudget,
	enrichSummaryWithFolioL2,
	estimateLandingTokens,
	extractFolioL2Manifest,
	findUnverifiedSummaryPaths,
	findUnverifiedSummarySymbols,
	reduceBulkyCodemodeOutput,
	reduceBulkyShellOutput,
	shouldFoldOnColdCacheWritePremium,
	shouldTriggerSkiRental,
} from "./v3-mechanisms.ts";
import {
	appendLedgerEntries,
	collectRepoSnapshot,
	compileHandoffPacket,
	computeFileProvenance,
	entryToBlock,
	evaluateSessionResetSignal,
	type LedgerEntry,
	type LedgerEntryInput,
	parseLedger,
	readHandoffPacket,
	type ResetCommand,
	resolveLedgerPath,
	resolveTeamLedgerPath,
	sanitizeHandoffState,
	searchLedger,
	searchLedgerEntries,
	serializeLedger,
	truncateHandoffLine,
	validateAndNormalizeLedgerEntries,
	verifyLedgerEntry,
	writeHandoffPacket,
} from "./project-ledger.ts";
import {
	extractRepoFileTokens,
	ProjectRecordStore,
	resolveProjectStorageDir,
	sanitizeForIndex,
	tokenizeCodeQuery,
} from "./project-record.ts";
import {
	applyHsaEmptyWrapper,
	computeAdaptiveMinBatchTokens,
	computeHotStartIndex,
	estimateIdleColdCacheProbability,
	evaluateBatchPagingGate,
	evaluateLazySweepGate,
	type FreeSweepSpec,
	getMessageFingerprint,
	isShellErrorOutput,
	normalizeRepoPath,
	OwnCacheLcpMeter,
	VirtualPagingEngine,
} from "./v4-paging.ts";
import {
	archiveMemoryById,
	auditAndPruneMemories,
	canonicalLedgerKey,
	canonicalMemoryKey,
	computeMemoryStoreStamp,
	detectSearchConflicts,
	diagnoseMemoryStore,
	dismissMemoryCandidate,
	extractFoldCandidates,
	extractTouchedPathsFromToolCall,
	factToLedgerEntry,
	findMemoryById,
	findStaleMemoriesForPaths,
	formatMemoryDetail,
	formatMemoryDoctorReport,
	formatMemoryStatusBadge,
	isMemoryStoreEnabled,
	ledgerEntryToFact,
	loadMemoryCandidates,
	loadProjectAndGlobalMemories,
	memoryFaultIn,
	memoryStoreHome,
	migrateLegacyProjectContinuity,
	migrateSessionToMemory,
	promoteMemoryCandidate,
	readHandoffMemory,
	recordMemoryUsage,
	refreshMemoryProvenance,
	resolveProjectSlug,
	restoreMemoryById,
	sanitizeMemoryLine,
	sanitizeMemorySnippet,
	saveHandoffMemory,
	saveHumanMemory,
	saveMemory,
	saveMilestoneMemory,
	searchMemories,
	stageMemoryCandidates,
	strictAnchorHarvest,
	struggleRecall,
	verifyMemory,
	type MemoryCategory,
	type MemoryEntry,
	type ProjectSlug,
} from "./memory-store.ts";
import {
	getMemorySyncStatus,
	initMemoryGitSync,
	readMemorySyncStamp,
	syncMemoryNow,
	triggerBackgroundMemorySync,
} from "./memory-sync.ts";
import {
	MEM_UI_ENTRY_TYPE,
	formatLedgerSummary,
	formatSearchSummary,
	renderMemoryUiLines,
	shouldEmitMemoryUiEvent,
	singleLine,
	type MemoryUiEvent,
	type MemoryUiVerbosity,
} from "./memory-ui.ts";

export {
	appendLedgerEntries,
	applyHsaEmptyWrapper,
	buildStructuralStub,
	collectRepoSnapshot,
	compileHandoffPacket,
	computeAdaptiveMinBatchTokens,
	computeFileProvenance,
	computeEoqSoftBudget,
	computeHotStartIndex,
	enrichSummaryWithFolioL2,
	estimateLandingTokens,
	entryToBlock,
	evaluateBatchPagingGate,
	evaluateLazySweepGate,
	evaluateSessionResetSignal,
	extractFolioL2Manifest,
	extractRepoFileTokens,
	findUnverifiedSummaryPaths,
	findUnverifiedSummarySymbols,
	getMessageFingerprint,
	hasNativeBranchEdits,
	isMutatingShellCommand,
	LivelockProgressMonitor,
	NativeSessionBridge,
	normalizeRepoPath,
	OwnCacheLcpMeter,
	parseLedger,
	ProjectRecordStore,
	readHandoffPacket,
	reduceBulkyCodemodeOutput,
	reduceBulkyShellOutput,
	resolveLedgerPath,
	resolveProjectStorageDir,
	sanitizeForIndex,
	sanitizeHandoffState,
	searchLedger,
	serializeLedger,
	shouldFoldOnColdCacheWritePremium,
	shouldTriggerSkiRental,
	STRUCTURAL_OUTLIER_CHARS,
	STRUCTURAL_STUB_MIN_CHARS,
	tokenizeCodeQuery,
	getMemorySyncStatus,
	initMemoryGitSync,
	syncMemoryNow,
	verifyLedgerEntry,
	VirtualPagingEngine,
	writeHandoffPacket,
};

import {
	SOFT_BUDGET_RATIO,
	SOFT_OVERRIDE,
	TARGET_POST_PRUNE_RATIO,
	HARD_GATE_RATIO,
	OVER_BUDGET_GRACE_TURNS,
	SOFT_PCT_LABEL,
	HARD_PCT_LABEL,
	CACHE_DISCOUNT_RATIO,
	DEFAULT_CACHE_PENALTY_FACTOR,
	isHeadSnapshotCacheModel,
	isImplicitCacheModel,
	hasBilledCacheWrite,
	computeEffectiveCacheDiscount,
	computeCachePenaltyFactor,
	computeBreakEvenTurns,
	type ModelCostLike,
} from "./economics.ts";
import {
	entryTextPreview,
	estimateTokensFromChars,
	isCondensedSummaryEntry,
	computeSafeCutoffIndex,
	computeSafeCutoffId,
	decideFrameFold,
	planSurgicalCuration,
	buildCompactionLandmarks,
	computeStagedFoldFacts,
	buildBreakEvenAdvisory,
	buildGateEscalationNote,
	buildOpportunisticNote,
	type SurgicalSubtaskCandidate,
	type SurgicalOutputCandidate,
	type CurationRegime,
	type SurgicalCurationPlan,
	type StagedFoldFacts,
	type OpportunisticNoteOptions,
} from "./planner.ts";
export {
	SOFT_BUDGET_RATIO,
	TARGET_POST_PRUNE_RATIO,
	HARD_GATE_RATIO,
	OVER_BUDGET_GRACE_TURNS,
	SOFT_PCT_LABEL,
	HARD_PCT_LABEL,
	CACHE_DISCOUNT_RATIO,
	DEFAULT_CACHE_PENALTY_FACTOR,
	isHeadSnapshotCacheModel,
	isImplicitCacheModel,
	hasBilledCacheWrite,
	computeEffectiveCacheDiscount,
	computeCachePenaltyFactor,
	computeBreakEvenTurns,
	type ModelCostLike,
} from "./economics.ts";
export {
	entryTextPreview,
	estimateTokensFromChars,
	isCondensedSummaryEntry,
	computeSafeCutoffIndex,
	computeSafeCutoffId,
	decideFrameFold,
	planSurgicalCuration,
	buildCompactionLandmarks,
	computeStagedFoldFacts,
	buildBreakEvenAdvisory,
	buildGateEscalationNote,
	buildOpportunisticNote,
	type SurgicalSubtaskCandidate,
	type SurgicalOutputCandidate,
	type CurationRegime,
	type SurgicalCurationPlan,
	type StagedFoldFacts,
	type OpportunisticNoteOptions,
} from "./planner.ts";

import { planAutoFrameFold, type AutoFrameOptions } from "./planner.ts";
export { planAutoFrameFold, type AutoFrameOptions } from "./planner.ts";

const EDIT_ENTRY_TYPE = "sawtooth-edit";
const REVERT_ENTRY_TYPE = "sawtooth-revert";

const EXPECTED_TURNS = (() => { const v = Number(process.env.PI_SAWTOOTH_EXPECTED_TURNS); return Number.isFinite(v) && v > 0 ? Math.round(v) : null; })();
const TELEMETRY_PATH = process.env.PI_SAWTOOTH_TELEMETRY?.trim() || null;


const POST_EDIT_GRACE_TURNS = 2;
const MAX_CONSECUTIVE_BLOCKED_TURNS = 2;

function getBranchMessages(ctx: ExtensionContext): AgentMessage[] {
	try {
		return ctx.sessionManager.buildSessionProjection().messages.filter((m) => m.role !== "system");
	} catch {
		return [];
	}
}

function getSessionDir(sessionId: string): string {
	const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96) || "default";
	const dir = join(getAgentDir(), "pi-sawtooth", "sessions", safe);
	if (!existsSync(dir)) {
		// One-time migration from the legacy pi-freehand-memory data dir (atomic dir rename).
		const legacy = join(getAgentDir(), "freehand-memory", "sessions", safe);
		if (existsSync(legacy)) {
			mkdirSync(dirname(dir), { recursive: true });
			try {
				renameSync(legacy, dir);
			} catch {
				// concurrent migration or cross-device move; fall through to a fresh dir
			}
		}
	}
	return dir;
}

/**
 * Check whether a tool invocation performs mutating context curation (not a read-only recall).
 */
export function isCompactingToolCall(toolName: string, input: unknown): boolean {
	if (toolName === "ask_user_question") return true;
	if (!input || typeof input !== "object") return false;
	const rec = input as Record<string, unknown>;
	if (toolName === "compact_context") {
		const hasReplaces = Array.isArray(rec.replaces) && rec.replaces.length === 2;
		const hasEdits = Array.isArray(rec.edits) && rec.edits.length > 0;
		return hasReplaces || hasEdits;
	}
	if (toolName === "codemode" && typeof rec.code === "string") {
		if (rec.code.includes("transcript.jsonl")) return true;
		if (!/\bcompact_context\b/.test(rec.code)) return false;
		// Require mutating replaces/edits (read-only recall/memoryAction-only scripts must not bypass an active gate)
		const hasMutatingField = /\b(replaces|edits)\s*:/.test(rec.code);
		const isReadOnlyMaintenance =
			(/\brecall\s*:/.test(rec.code) || /\bmemoryAction\s*:/.test(rec.code)) && !hasMutatingField;
		return !isReadOnlyMaintenance;
	}
	if ((toolName === "bash" || toolName === "powershell") && typeof rec.command === "string") {
		return rec.command.includes("transcript.jsonl");
	}
	if ((toolName === "write" || toolName === "edit") && typeof rec.path === "string") {
		return rec.path.endsWith("transcript.jsonl");
	}
	return false;
}

/**
 * Deterministic, byte-identical prompt section (~150 tokens; TokenPilot cache-prefix stability).
 * Teaches prefix-cache geometry (tail-surgical vs sawtooth fold), the 4 summary anchors that
 * prevent 1.5-3x re-fetch loops, lossless recall:[start,end], and 0-turn codemode prepending.
 */
export function buildTranscriptSection(transcriptPath: string): string {
	return [
		`Working-memory target: <=${SOFT_PCT_LABEL} of window (ctx X/Y-bud in [m]); fold trigger only, never a task limit—continue working after folding.`,
		`- Sawtooth batching: skip warm below-budget [id,id] trims unless [m] suggests one; at >=${SOFT_PCT_LABEL} (!), prepend await tools.compact_context(...) to your next codemode call (0 extra turns). After 3 uncurated turns >=${SOFT_PCT_LABEL} (or >=${HARD_PCT_LABEL} !!), non-curating calls pause.`,
		'- Stale memory: "[m] unchecked memory" notes are optional suggestions — re-anchor via compact_context({memoryAction:{verify:"<id>"|"all"}}) or archive via {memoryAction:{archive:"<id>"}} alongside your next work call (0 extra turns; never blocking, skip if mid-task).',
		'- Keep 4 anchors in summaries: file paths/symbols, decisions + why, VERIFIED status vs OPEN hypotheses, next step + standing session rules. Recall via compact_context({recall:[start,end], grep?}); prior continuity via read_ref({query}) or read_ref({id:"ledger"|"handoff"}); persist rules via ledger:[...] or "- LEDGER DECISION: x | why: y | files: a.ts" (DEAD_END / MUST).',
		`Backing log (JSONL, integer id per line): ${transcriptPath}`,
	].join("\n");
}

export interface FormatMeterOptions {
	idSpan?: [number, number] | null;
	landmarks?: string;
	suggestedCallArg?: string;
	suggestedSpan?: [number, number] | null;
	turnsOverSoftBudget?: number;
	nudge?: boolean;
	escalationNote?: string;
	/** Optional stale durable-memory count; decorates an already-emitted over-budget suggestion (0 new injection events). */
	staleMemoryCount?: number;
	/** Optional EOQ/ski-rental effective soft budget in tokens (defaults to SOFT_BUDGET_RATIO * contextWindow). */
	effectiveBudgetTokens?: number;
	/** Optional EOQ hard ceiling in tokens (defaults to HARD_GATE_RATIO * contextWindow). */
	effectiveHardGateTokens?: number;
	/** Optional EOQ target post-prune context in tokens (defaults to TARGET_POST_PRUNE_RATIO * contextWindow). */
	effectiveTargetTokens?: number;
	/** Force over-soft state when online ski-rental trigger fires below static threshold. */
	forceOverSoft?: boolean;
}

/**
 * Meter line denominated against the 15% soft working budget, showing exact excess,
 * cache-optimal curation candidate, and the 3-turn countdown ("!" grace, "!!" active gate).
 */
export function formatMeterWithFill(meta: SawtoothMeta, opts?: FormatMeterOptions | string): string {
	const resolved: FormatMeterOptions =
		typeof opts === "string" ? { nudge: true } : (opts ?? {});
	let line = formatStatusLine(meta);
	if (resolved.idSpan) {
		line = line.replace(/^(\[m\] t\d+)/, `$1 #${resolved.idSpan[0]}..${resolved.idSpan[1]}`);
	}
	const ratio = getContextFillRatio(meta);
	const pct = formatFillPercent(ratio);
	if (!pct || !meta.contextWindow || meta.contextWindow <= 0) return line;

	const ctxTok = meta.contextEstimate ?? meta.lastContextTokens;
	const budTok = resolved.effectiveBudgetTokens ?? Math.round(meta.contextWindow * SOFT_BUDGET_RATIO);
	const hardTok = resolved.effectiveHardGateTokens ?? Math.round(meta.contextWindow * HARD_GATE_RATIO);
	const targetTok = resolved.effectiveTargetTokens ?? Math.round(meta.contextWindow * TARGET_POST_PRUNE_RATIO);
	const overSoft = Boolean(resolved.forceOverSoft) || (ctxTok >= budTok);
	const overHardCeiling = ctxTok >= hardTok;
	const turnsOver = resolved.turnsOverSoftBudget ?? (overSoft ? 1 : 0);
	const gateActive = overHardCeiling || (overSoft && turnsOver >= OVER_BUDGET_GRACE_TURNS);
	const remainingGrace = Math.max(0, OVER_BUDGET_GRACE_TURNS - turnsOver);

	const budStr = formatCompactTokens(budTok);
	const winStr = formatCompactTokens(meta.contextWindow);
	const excessTok = Math.max(0, ctxTok - targetTok);
	const gateNote = gateActive
		? "; CURATE GATE"
		: overSoft
			? `; curate in ${remainingGrace}t`
			: "";
	const bang = gateActive ? "!!" : overSoft ? "!" : "";

	line = line.replace(
		/ctx ([~\d.kM]+)\/[\d.kM]+/,
		`ctx $1/${budStr}-bud (${pct} of ${winStr}${gateNote})${bang}`,
	);

	if (!overSoft || !resolved.nudge) return line;
	const callArg =
		resolved.suggestedCallArg ??
		(resolved.suggestedSpan
			? `{replaces:[${resolved.suggestedSpan[0]}, ${resolved.suggestedSpan[1]}], summary:"..."}`
			: '{replaces:[start, end], summary:"..."}');
	const suffix = resolved.landmarks ? ` (${resolved.landmarks})` : "";
	const shaveStr = formatCompactTokens(excessTok);
	const esc = resolved.escalationNote ? "\n" + resolved.escalationNote : "";
	const staleHint =
		resolved.staleMemoryCount && resolved.staleMemoryCount > 0
			? `; optional: ${resolved.staleMemoryCount} stale mem via memoryAction`
			: "";
	if (gateActive) {
		return `${line}\n[m] CURATE GATE (target <${SOFT_PCT_LABEL}, shave ~${shaveStr})${suffix}: NON-CURATING CALLS PAUSED — prepend await tools.compact_context(${callArg}) to your next codemode work call (0 extra turns; do not spend a standalone fold turn)${staleHint}${esc}`;
	}
	const softFloorTok = Math.round(meta.contextWindow * SOFT_BUDGET_RATIO);
	const overLabel =
		ctxTok >= budTok
			? ctxTok >= softFloorTok
				? `OVER ${SOFT_PCT_LABEL}`
				: `OVER ${((budTok / Math.max(1, meta.contextWindow)) * 100).toFixed(1)}%`
			: ctxTok >= softFloorTok
				? `OVER ${SOFT_PCT_LABEL} (ski-rental)`
				: "SKI-RENTAL";
	return `${line}\n[m] ${overLabel} (shave ~${shaveStr}; gate in ${remainingGrace}t)${suffix}: prepend await tools.compact_context(${callArg}) to your next codemode work call (0 extra turns; avoid standalone fold turns)${staleHint}${esc}`;
}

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

const ReadRefParams = Type.Object({
	id: Type.Optional(
		Type.String({
			description: 'Paged-out ref ("obs_001"), "manifest", "ledger", or "handoff".',
		}),
	),
	startLine: Type.Optional(Type.Integer({ minimum: 1, description: "1-indexed start line." })),
	endLine: Type.Optional(Type.Integer({ minimum: 1, description: "1-indexed end line." })),
	query: Type.Optional(
		Type.String({ description: "Cross-session BM25 + repo-verified LEDGER search query." }),
	),
	scope: Type.Optional(
		Type.Union([Type.Literal("all"), Type.Literal("ledger"), Type.Literal("sessions")], {
			description: 'Search scope when query is provided (default "all").',
		}),
	),
	sessionId: Type.Optional(
		Type.String({ description: "Prior sessionId for cross-session #obs_NNN or JSONL span drill-down." }),
	),
	limit: Type.Optional(
		Type.Integer({ minimum: 1, maximum: 15, description: "Max search hits (default 5)." }),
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

type SawtoothBackend = NativeSessionBridge | TranscriptManager;

function isNativeBridge(b: SawtoothBackend): b is NativeSessionBridge {
	return "isNativeV2" in b && b.isNativeV2 === true;
}

function supportsNativeSessionBridge(ctx: ExtensionContext, sessionDir: string): boolean {
	const sm = ctx.sessionManager as Partial<ReadonlySessionManager> | undefined;
	if (!sm || typeof sm.getEntry !== "function" || typeof sm.getLeafId !== "function" || typeof sm.buildSessionProjection !== "function") {
		return false;
	}
	const proj = sm.buildSessionProjection();
	if (!proj || !Array.isArray(proj.entries)) {
		return false;
	}
	if (hasLegacyShadowEdits(sessionDir) && !hasNativeBranchEdits(sm.getBranch?.() ?? [])) {
		return false;
	}
	return true;
}

export default function sawtoothExtension(pi: ExtensionAPI): void {
	// Pi-Bolt: declare that this extension never modifies message objects in place, which
	// keeps Pi's request cache on and skips the per-request copy of the whole conversation.
	// The optional call is a no-op on Pi versions without registerCapabilities.
	(pi as unknown as { registerCapabilities?: (capabilities: { messagesReadOnly: boolean }) => void })
		.registerCapabilities?.({ messagesReadOnly: true });
	// TUI-only colored memory interaction entries (0 LLM tokens, works through codemode).
	const piUi = pi as unknown as {
		registerEntryRenderer?: (
			customType: string,
			renderer: (
				entry: { data?: unknown },
				options: { expanded: boolean },
				theme: { fg: (color: string, text: string) => string; bold: (text: string) => string },
			) => unknown,
		) => void;
	};
	piUi.registerEntryRenderer?.(MEM_UI_ENTRY_TYPE, (entry, options, theme) => {
		const data = entry.data as MemoryUiEvent | undefined;
		if (!data || typeof data.label !== "string") return new Text("", 0, 0);
		const lines = renderMemoryUiLines(data, { expanded: Boolean(options.expanded) }, {
			fg: (kind, text) => theme.fg(kind, text),
			bold: (text) => theme.bold(text),
		});
		return new Text(lines.join("\n"), 0, 0);
	});
	let memoryUiVerbosity: MemoryUiVerbosity = "events";
	let memorySyncStateCache: "ok" | "dirty" | "ahead" | "behind" | "error" | "off" | undefined = undefined;
	let memorySyncCountCache = 0;
	let lastSeenSyncStampMtimeMs = -1;
	let lastSeenSyncStampTs = -1;
	let syncStampWatcher: FSWatcher | null = null;
	let syncWatchCtx: ExtensionContext | null = null;
	let memFooterRefreshTimer: ReturnType<typeof setTimeout> | null = null;
	function stopSyncStampWatcher(): void {
		if (syncStampWatcher) {
			try { syncStampWatcher.close(); } catch { /* ignore */ }
			syncStampWatcher = null;
		}
		if (memFooterRefreshTimer) {
			clearTimeout(memFooterRefreshTimer);
			memFooterRefreshTimer = null;
		}
		syncWatchCtx = null;
	}
	function startSyncStampWatcher(ctx: ExtensionContext, memHome: string): void {
		stopSyncStampWatcher();
		if (!ctx.hasUI || !existsSync(memHome)) return;
		syncWatchCtx = ctx;
		try {
			// Recursive so external writes to memories/<slug>/ (CLI, another session,
			// git sync pull) are seen, not just .sync.stamp churn.
			const watcher = watch(memHome, { persistent: false, recursive: true }, (_ev, filename) => {
				const name = filename ? String(filename) : "";
				if (!name || name === ".sync.stamp") {
					if (syncWatchCtx) pollMemorySyncStampUi(syncWatchCtx, memHome, true);
					return;
				}
				// .git/.gitignore/.sync.lock churn never changes counts; the debounced
				// recompute below is mtime-gated anyway, so filtered events stay free.
				if (name === ".gitignore" || name === ".sync.lock" || name.startsWith(".git/") || name.startsWith(".git\\")) return;
				// Near-real-time footer memory badge: recompute once after external
				// store writes settle instead of waiting for the next session_start.
				if (memFooterRefreshTimer) clearTimeout(memFooterRefreshTimer);
				memFooterRefreshTimer = setTimeout(() => {
					memFooterRefreshTimer = null;
					const wctx = syncWatchCtx;
					if (!wctx || !memStore) return;
					const before = memStore.stamp;
					refreshMemStoreIfChanged();
					if (memStore.stamp === before) return;
					try {
						refreshLedgerFooterCache(wctx.cwd, ensureRecordStore(wctx).projectDir);
					} catch {
						/* display-only: footer refresh must never fail a turn */
					}
				}, 400);
			});
			watcher.on("error", () => {});
			syncStampWatcher = watcher;
		} catch {
			/* fallback to poll on tool_call/agent_end */
		}
	}
	function emitMemoryUi(ctx: ExtensionContext, event: Omit<MemoryUiEvent, "ts"> & { ts?: number }): void {
		if (!ctx.hasUI) return;
		const full: MemoryUiEvent = { ...event, ts: event.ts ?? Date.now() };
		if (!shouldEmitMemoryUiEvent(full, memoryUiVerbosity)) return;
		try {
			pi.appendEntry<MemoryUiEvent>(MEM_UI_ENTRY_TYPE, full);
		} catch {
			/* display-only hook must never fail a turn */
		}
	}
	function pollMemorySyncStampUi(ctx: ExtensionContext, memHome = memoryStoreHome(), emitChanges = true): void {
		if (!memStore) {
			memorySyncStateCache = "off";
			memorySyncCountCache = 0;
			return;
		}
		const stampPath = join(memHome, ".sync.stamp");
		let mtimeMs = -1;
		try {
			mtimeMs = statSync(stampPath).mtimeMs;
		} catch {
			return;
		}
		if (mtimeMs === lastSeenSyncStampMtimeMs) return;
		lastSeenSyncStampMtimeMs = mtimeMs;
		const stamp = readMemorySyncStamp(memHome);
		if (!stamp) return;
		const isNew = lastSeenSyncStampTs >= 0 && stamp.ts > lastSeenSyncStampTs;
		lastSeenSyncStampTs = stamp.ts;
		if (!stamp.ok) {
			memorySyncStateCache = "error";
			memorySyncCountCache = 0;
			if (emitChanges && isNew) {
				emitMemoryUi(ctx, {
					kind: "sync_error",
					label: "✗ sync",
					summary: stamp.error ? singleLine(stamp.error, 110) : "background git sync failed",
					details: {
						mode: stamp.mode ?? "bg",
						...(stamp.error ? { stderr: stamp.error } : {}),
						hint: "run /memory sync to retry",
					},
				});
			}
			return;
		}
		memorySyncStateCache = "ok";
		memorySyncCountCache = 0;
		if (emitChanges && isNew) {
			const n = stamp.committed ?? 0;
			const fileWord = `${n} ${n === 1 ? "file" : "files"}`;
			const isBgSync = (stamp.mode ?? "bg") === "bg";
			if (stamp.pushed) {
				emitMemoryUi(ctx, {
					kind: "sync",
					label: "↻ pushed",
					summary: n > 0 ? `${fileWord} → origin` : "up to date → origin",
					details: { mode: stamp.mode ?? "bg", ...(stamp.pulled ? { pulled: "yes" } : {}) },
					verboseOnly: isBgSync,
				});
			} else if (stamp.pulled) {
				emitMemoryUi(ctx, {
					kind: "sync",
					label: "↻ pulled",
					summary: n > 0 ? `updates (+${fileWord} local)` : "updates ← origin",
					details: { mode: stamp.mode ?? "bg" },
					verboseOnly: isBgSync,
				});
			} else if (n > 0) {
				emitMemoryUi(ctx, {
					kind: "sync",
					label: "↻ sync",
					summary: `saved ${fileWord} locally`,
					details: { mode: stamp.mode ?? "bg" },
					verboseOnly: isBgSync,
				});
			} else if (stamp.mode === "pull") {
				emitMemoryUi(ctx, {
					kind: "sync",
					label: "↻ pull",
					summary: "up to date",
					verboseOnly: true,
				});
			}
		}
	}
	let manager: SawtoothBackend | null = null;
	let pagingEngine: VirtualPagingEngine | null = null;
	let footerEnabled = true;
	let observedFoldCount = 0;
	let gitStatusCache: FooterGitStatus | null = null;
	let gitProbeInFlight = false;
	let lastGitProbeAt = 0;
	let footerGitRefresh: (() => void) | null = null;
	let pagingSessionDir: string | null = null;
	let recordStore: ProjectRecordStore | null = null;
	let recordStoreKey: string | null = null;
	let lastIndexedEntryId = -1;
	let recentCommands: ResetCommand[] = [];
	let recentFilesWindow: Array<{ turn: number; files: string[] }> = [];
	let foldedPrefixFiles = new Set<string>();
	let lastResetSignalTurn: number | undefined = undefined;
	let ledgerCountCache = 0;
	let ledgerStaleCountCache = 0;
	let handoffPending = false;
	// v6.0 native memory store: zero external binaries, in-process reads + optional git sync.
	let memStore: {
		slug: ProjectSlug;
		mems: MemoryEntry[];
		stamp: string;
		shownIds: Set<string>;
		staleNotedIds: Set<string>;
		notesSent: number;
		consecutiveToolErrors: number;
		struggleNotesSent: number;
		durableWritesThisSession: number;
		repoEditsThisSession: number;
	} | null = null;

	let lastExternalMemSyncAt = 0;

	/** Sub-10us mtime-gated live reload so mid-session writes & synced remote updates appear immediately. */
	function refreshMemStoreIfChanged(force = false): void {
		if (!memStore) return;
		const nextStamp = computeMemoryStoreStamp(memStore.slug.slug);
		if (force || nextStamp !== memStore.stamp) {
			const externalChange = !force && nextStamp !== memStore.stamp;
			memStore.mems = loadProjectAndGlobalMemories(memStore.slug.slug);
			memStore.stamp = computeMemoryStoreStamp(memStore.slug.slug);
			if (externalChange && Date.now() - lastExternalMemSyncAt >= 30_000) {
				try {
					const st = getMemorySyncStatus();
					if (st.gitInitialized && st.dirtyCount > 0) {
						lastExternalMemSyncAt = Date.now();
						memorySyncStateCache = "dirty";
						memorySyncCountCache = st.dirtyCount;
						triggerBackgroundMemorySync("push");
					}
				} catch {
					/* best effort */
				}
			}
		}
	}

	let transcriptPathChecked: string | null = null;
	let transcriptPathExists = false;

	function getExistingTranscriptPath(m: SawtoothBackend): string | undefined {
		if (transcriptPathChecked !== m.transcriptPath) {
			transcriptPathChecked = m.transcriptPath;
			transcriptPathExists = existsSync(m.transcriptPath);
		} else if (!transcriptPathExists) {
			transcriptPathExists = existsSync(m.transcriptPath);
		}
		return transcriptPathExists ? m.transcriptPath : undefined;
	}

	/** Load durable facts from native memory store (+ optional read-only team .pi/sawtooth-ledger.md, or legacy LEDGER.md fallback). */
	function loadMergedLedgerEntries(cwd: string, projectDir: string): LedgerEntry[] {
		const teamPath = resolveTeamLedgerPath(cwd);
		const localPath = teamPath ?? (!memStore ? resolveLedgerPath(cwd, projectDir) : null);
		const local = localPath && existsSync(localPath) ? parseLedger(readFileSync(localPath, "utf8")) : [];
		refreshMemStoreIfChanged();
		if (!memStore || memStore.mems.length === 0) return local;
		const seen = new Set(local.map((e) => canonicalLedgerKey(e)));
		const merged = [...local];
		for (const mem of memStore.mems) {
			const entry = factToLedgerEntry(mem);
			if (!entry) continue;
			const key = canonicalLedgerKey(entry);
			if (seen.has(key)) continue;
			seen.add(key);
			merged.push(entry);
		}
		return merged;
	}

	/** Write validated ledger entries to native memory store (fail-closed secret scanner, archive-on-supersede), falling back to LEDGER.md only if memory store is disabled. */
	function commitUnifiedLedgerEntries(
		ctx: ExtensionContext,
		projectDir: string,
		sessionId: string,
		inputs: LedgerEntryInput[],
	): { entries: LedgerEntry[]; written: number; archived: number; target: string } {
		if (memStore) {
			const normalized = validateAndNormalizeLedgerEntries(ctx.cwd, inputs);
			let archived = 0;
			let savedCount = 0;
			const keptEntries: LedgerEntry[] = [];
			const blockedRules: string[] = [];
			for (const entry of normalized) {
				const fact = ledgerEntryToFact(entry, { project: memStore.slug.name, session: sessionId });
				const r = saveMemory(fact, memStore.slug.slug, { archiveSuperseded: true });
				if (r.outcome === "blocked_secret") {
					blockedRules.push(...(r.secretRules ?? ["secret"]));
					emitMemoryUi(ctx, {
						kind: "skip",
						label: "⚠ blocked",
						summary: `secret scanner blocked ${entry.kind} (${(r.secretRules ?? []).join(", ")})`,
						badge: "SECRET",
					});
					continue;
				}
				keptEntries.push(entry);
				if (r.outcome === "saved") savedCount++;
				archived += r.archived.length;
				const head = entry.kind === "DECISION" ? entry.choice : entry.kind === "DEAD_END" ? entry.tried : entry.quote;
				emitMemoryUi(ctx, {
					kind: r.outcome === "saved" ? "save" : "dup",
					label: r.outcome === "saved" ? "↑ saved" : "= dup",
					summary: `${entry.kind} · "${singleLine(head ?? "", 72)}"`,
					details: {
						kind: entry.kind,
						id: r.id,
						slug: memStore.slug.slug,
						...(entry.why ? { why: entry.why } : {}),
						...(entry.failedBecause ? { failed: entry.failedBecause } : {}),
						...(entry.files?.length ? { files: entry.files.join(", ") } : {}),
						...(entry.prov?.length ? { prov: entry.prov.join(", ") } : {}),
						...(r.archived.length > 0 ? { archived: r.archived.join(", ") } : {}),
					},
				});
			}
			if (keptEntries.length === 0 && blockedRules.length > 0) {
				throw new Error(`SECRET_DETECTED: refused to persist secret material (${Array.from(new Set(blockedRules)).join(", ")})`);
			}
			memStore.durableWritesThisSession += savedCount;
			refreshMemStoreIfChanged(true);
			refreshLedgerFooterCache(ctx.cwd, projectDir);
			if (savedCount > 0 || archived > 0) memorySyncStateCache = "dirty";
			triggerBackgroundMemorySync("push");
			return {
				entries: keptEntries,
				written: Math.max(savedCount, keptEntries.length),
				archived,
				target: `memory:${memStore.slug.slug}`,
			};
		}
		const res = appendLedgerEntries(ctx.cwd, projectDir, inputs);
		refreshLedgerFooterCache(ctx.cwd, projectDir);
		return { entries: res.entries, written: res.written, archived: res.archived, target: res.path };
	}
	let resetAdvised = false;
	let emergencySweepCount = 0;
	const lcpMeter = new OwnCacheLcpMeter();
	const livelockMonitor = new LivelockProgressMonitor();
	let pendingLivelockNote: string | null = null;
	let stagedThisTurn = false;
	let activeFrame: { startId: number; label: string } | null = null;
	let pendingFrame: { start: number; end: number; summary: string } | null = null;
let lastAutoFrameTurn: number | undefined = undefined;
	let turnsOverSoftBudget = 0;
	let graceUntilTurn: number | null = null;
	let consecutiveBlockedTurns = 0;
	let lastBlockedTurn: number | null = null;
	let lastGateRecovery: { turn: number; ratioAfter: number } | null = null;
	let lastCuratedTurn: number | null = null;
	let opportunisticNotices = 0;
	let consecutiveColdMissTurns = 0;
	let singleCodemodeRun = 0;
	let justSwitchedModel = false;
	let observedHeadSnapshotCache = false;
	let observedBilledCacheWrite = false;
	let stagedPreservedPrefixToks = 0;
	let stagedPreservedPrefixCount = 0;
	let checkPostEditCacheToks = 0;
	let lastAssistantTs = 0;
	let idleSweepEvaluatedTurn: number | null = null;
	let pendingPostCompactSweep: { minCandidateIndex: number } | null = null;
	// v3 EOQ / ski-rental tracking state
	let growthEmaTokens = 3_500;
	let growthSumTokens = 3_500 * 3;
	let growthSamples = 3;
	let prevWarmCtxTokens = 0;
	let accumulatedExcessRentTokens = 0;
	let observedLandingEmaTokens: number | null = null;
	let lastSoftBudgetTokens: number | null = null;
	let budgetCacheKey = "";
	let budgetCacheVal: ReturnType<typeof computeEffectiveBudgetUncached> | null = null;
	let lastBudgetWindow: number | null = null;
	let lastNudgeTurn: number | null = null;
	let lastNudgeReason: "nudge" | "ski-rental" | "gate" | "voluntary" = "voluntary";
	let lastFoldSummaryChars = 0;

	function ensurePagingEngine(sessionDir: string, cwd?: string): VirtualPagingEngine {
		if (!pagingEngine || pagingSessionDir !== sessionDir) {
			pagingEngine = new VirtualPagingEngine(sessionDir, cwd ? { cwd } : {});
			pagingSessionDir = sessionDir;
		} else if (cwd) {
			pagingEngine.setCwd(cwd);
		}
		return pagingEngine;
	}

	function refreshLedgerFooterCache(cwd: string, projectDir: string): { total: number; stale: number } {
		if (memStore) {
			refreshMemStoreIfChanged();
			let total = 0;
			let stale = 0;
			for (const mem of memStore.mems) {
				if (mem.type === "session" && mem.tags.includes("handoff")) continue;
				total += 1;
				// Historical session snapshots (milestones/migrated) don't trip the live-invariant !stale badge.
				if (mem.type !== "session" && verifyMemory(mem, cwd) === "STALE") stale += 1;
			}
			const teamPath = resolveTeamLedgerPath(cwd);
			if (teamPath && existsSync(teamPath)) {
				const teamEntries = parseLedger(readFileSync(teamPath, "utf8"));
				total += teamEntries.length;
				for (const e of teamEntries) if (verifyLedgerEntry(e, cwd).status === "STALE") stale += 1;
			}
			ledgerCountCache = total;
			ledgerStaleCountCache = stale;
			return { total, stale };
		}
		const ledgerPath = resolveLedgerPath(cwd, projectDir);
		if (!existsSync(ledgerPath)) {
			ledgerCountCache = 0;
			ledgerStaleCountCache = 0;
			return { total: 0, stale: 0 };
		}
		const entries = parseLedger(readFileSync(ledgerPath, "utf8"));
		let stale = 0;
		for (const e of entries) {
			if (verifyLedgerEntry(e, cwd).status === "STALE") stale += 1;
		}
		ledgerCountCache = entries.length;
		ledgerStaleCountCache = stale;
		return { total: entries.length, stale };
	}

	function ensureRecordStore(ctx: ExtensionContext): { store: ProjectRecordStore; projectDir: string; sessionId: string } {
		const sessionId = ctx.sessionManager.getSessionId() || "ephemeral";
		const projectDir = resolveProjectStorageDir(ctx.cwd);
		const key = `${projectDir}::${sessionId}`;
		if (!recordStore || recordStoreKey !== key) {
			if (recordStore) recordStore.flushIfDirty();
			recordStore = new ProjectRecordStore(projectDir, sessionId);
			recordStoreKey = key;
			lastIndexedEntryId = -1;
		}
		return { store: recordStore, projectDir, sessionId };
	}

	function recordRecentFiles(turn: number, files: string[]): void {
		if (files.length === 0) return;
		const cur = recentFilesWindow.find((w) => w.turn === turn);
		if (cur) {
			for (const f of files) if (!cur.files.includes(f)) cur.files.push(f);
		} else {
			recentFilesWindow.push({ turn, files: [...new Set(files)] });
			if (recentFilesWindow.length > 16) recentFilesWindow = recentFilesWindow.slice(-16);
		}
	}

	function indexActiveDeltaEntries(ctx: ExtensionContext, m: SawtoothBackend, includeFoldSummaries = false): void {
		const { store, sessionId } = ensureRecordStore(ctx);
		const active = m.getActiveEntries(ctx.model);
		if (active.length === 0) return;
		// O(log N) start index when only indexing newly appended delta entries
		let startIdx = 0;
		if (!includeFoldSummaries && lastIndexedEntryId >= 0) {
			let lo = 0;
			let hi = active.length;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				if (active[mid]!.id <= lastIndexedEntryId) lo = mid + 1;
				else hi = mid;
			}
			startIdx = lo;
			if (startIdx >= active.length) return;
		}
		const sessionPath = getExistingTranscriptPath(m);
		for (let idx = startIdx; idx < active.length; idx++) {
			const entry = active[idx]!;
			const isFold = isCondensedSummaryEntry(entry);
			if (!includeFoldSummaries && entry.id <= lastIndexedEntryId) continue;
			if (includeFoldSummaries && !isFold && entry.id <= lastIndexedEntryId) continue;
			const { text } = entryTextPreview(entry);
			if (!text.trim()) continue;
			if (isFold) {
				const files = extractRepoFileTokens(text);
				for (const f of files) foldedPrefixFiles.add(f.split("#")[0]!);
				store.upsertDoc({
					docId: `${sessionId}:fold:${entry.id}`,
					sessionId,
					sessionPath,
					entryId: entry.id,
					kind: "fold_summary",
					timestamp: Date.now(),
					files,
					snippet: text,
				});
				const l2Match = /^\[L2 files\]\s*(.+)$/m.exec(text);
				if (l2Match?.[1]) {
					const l2Files = extractRepoFileTokens(l2Match[1]);
					for (const f of l2Files) foldedPrefixFiles.add(f.split("#")[0]!);
					store.upsertDoc({
						docId: `${sessionId}:l2:${entry.id}`,
						sessionId,
						sessionPath,
						entryId: entry.id,
						kind: "l2_manifest",
						timestamp: Date.now(),
						files: l2Files,
						snippet: `[L2 files] ${l2Match[1]}`,
					});
				}
			} else if (entry.record.role === "user") {
				const files = extractRepoFileTokens(text);
				recordRecentFiles(m.meta.turn, files.map((f) => f.split("#")[0]!));
				store.upsertDoc({
					docId: `${sessionId}#${entry.id}`,
					sessionId,
					sessionPath,
					entryId: entry.id,
					kind: "user_prompt",
					timestamp: Date.now(),
					files,
					snippet: text,
				});
			} else if (entry.record.role === "assistant") {
				const hasToolCalls =
					entry.message.role === "assistant" &&
					Array.isArray((entry.message as AssistantMessage).content) &&
					(entry.message as AssistantMessage).content.some((b) => b.type === "toolCall");
				if (!hasToolCalls || text.trim().length >= 80) {
					const files = extractRepoFileTokens(text);
					store.upsertDoc({
						docId: `${sessionId}#${entry.id}`,
						sessionId,
						sessionPath,
						entryId: entry.id,
						kind: "assistant_conclusion",
						timestamp: Date.now(),
						files,
						snippet: text,
					});
				}
			}
			if (entry.id > lastIndexedEntryId) lastIndexedEntryId = entry.id;
		}
	}

	function appendTelemetry(record: Record<string, unknown>): void {
		if (!TELEMETRY_PATH) return;
		try {
			appendFileSync(TELEMETRY_PATH, JSON.stringify({ ts: Date.now(), ...record }) + "\n", "utf8");
		} catch { /* telemetry must never break a run */ }
	}

	function remainingCalls(meta: SawtoothMeta): number | null {
		return EXPECTED_TURNS != null ? Math.max(0, EXPECTED_TURNS - meta.turn) : null;
	}

	function computeCacheWriteRatio(model?: ModelCostLike | null): number {
		// Implicit caches (Gemini/Qwen/OpenAI) have no write surcharge unless live usage
		// reports cacheWrite > 0 (e.g. OpenAI 12h extended tier or Gemini Hydrogen).
		if (!hasBilledCacheWrite(model, observedBilledCacheWrite)) return 1.0;
		const inp = model?.cost?.input ?? 0;
		const cw = model?.cost?.cacheWrite ?? 0;
		return inp > 0 && cw > inp ? cw / inp : 1.0;
	}

	function computeEffectiveBudget(
		meta: SawtoothMeta,
		entries: readonly ActiveEntry[],
		model?: ModelCostLike | null,
	) {
		const win = meta.contextWindow ?? 0;
		const firstId = entries[0]?.id ?? -1;
		const lastId = entries.length > 0 ? (entries[entries.length - 1]?.id ?? -1) : -1;
		const pinnedCount = pagingEngine ? pagingEngine.getStats().pinnedCount : 0;
		const relief = livelockMonitor.getActiveBudgetRelief(meta.turn);
		const rem = remainingCalls(meta);
		const modelKey = model
			? `${model.id ?? ""}:${model.cost?.input ?? 0}:${model.cost?.output ?? 0}:${model.cost?.cacheRead ?? 0}:${model.cost?.cacheWrite ?? 0}`
			: "";
		const key = `${meta.turn}|${win}|${entries.length}|${firstId}|${lastId}|${growthEmaTokens}|${observedLandingEmaTokens ?? ""}|${lastSoftBudgetTokens ?? ""}|${pinnedCount}|${relief}|${rem}|${observedBilledCacheWrite ? 1 : 0}|${modelKey}`;
		if (budgetCacheVal && budgetCacheKey === key) return budgetCacheVal;
		const val = computeEffectiveBudgetUncached(meta, entries, model);
		budgetCacheKey = key;
		budgetCacheVal = val;
		return val;
	}

	function computeEffectiveBudgetUncached(
		meta: SawtoothMeta,
		entries: readonly ActiveEntry[],
		model?: ModelCostLike | null,
	) {
		const win = meta.contextWindow ?? 0;
		const cutoffIdx = computeSafeCutoffIndex([...entries]);
		const tailChars = entries
			.slice(Math.max(0, cutoffIdx + 1))
			.reduce((s, e) => s + entryTextPreview(e).chars, 0);
		const estimatedLanding = estimateLandingTokens({
			retainedHotTailTokens: estimateTokensFromChars(tailChars),
		});
		// Prefer the observed post-fold landing EMA (meter [m] edit tokensAfterEst); cold-start
		// fallback uses the honest ~3k static overhead + retained tail estimate.
		const landingTokens = observedLandingEmaTokens ?? estimatedLanding;
		const cacheDiscount = computeEffectiveCacheDiscount(model, observedBilledCacheWrite);
		const cacheWriteRatio = computeCacheWriteRatio(model);
		const hasModelPricing = (model?.cost?.input ?? 0) > 0;
		const inp = model?.cost?.input ?? 0;
		const out = model?.cost?.output ?? 0;
		const outputInputRatio = inp > 0 && out > 0 ? out / inp : 4.0;
		const eoq = computeEoqSoftBudget({
			contextWindow: Math.max(8_192, win),
			landingTokens,
			growthPerTurn: growthEmaTokens,
			cacheDiscount,
			cacheWriteRatio,
			softOverrideRatio: SOFT_OVERRIDE,
			hasModelPricing,
			summaryOutputTokens: 1_000,
			outputInputRatio,
			expectedRefetchTokens: 1_000,
			expectedRemainingCalls: remainingCalls(meta),
		});
		const pinnedResidentTokens =
			pagingEngine && entries.length > 0
				? pagingEngine.estimatePinnedResidentTokens(entries.map((e) => e.message))
				: 0;
		const irreducibleFloor =
			pinnedResidentTokens > 0 && win > 0
				? Math.min(Math.round(win * 0.55), pinnedResidentTokens + landingTokens + 20_000)
				: 0;
		const livelockRelief = livelockMonitor.getActiveBudgetRelief(meta.turn);
		const budgetFloor = Math.max(irreducibleFloor, livelockRelief);

		let softBudgetTokens = eoq.softBudgetTokens;
		if (eoq.source === "eoq" && !eoq.foldDeferred) {
			// Hysteresis: clamp turn-to-turn soft-budget moves to +/-8% on the same window so a
			// noisy growth EMA cannot drop the displayed budget and ambush a fold mid-milestone.
			if (lastSoftBudgetTokens != null && lastBudgetWindow === win) {
				const lo = Math.round(lastSoftBudgetTokens * 0.92);
				const hi = Math.round(lastSoftBudgetTokens * 1.08);
				softBudgetTokens = Math.max(lo, Math.min(hi, softBudgetTokens));
			}
		}
		if (budgetFloor > softBudgetTokens) {
			softBudgetTokens = budgetFloor;
		}
		if (eoq.source === "eoq") {
			lastSoftBudgetTokens = softBudgetTokens;
			lastBudgetWindow = win;
		}
		if (eoq.source !== "eoq" || eoq.foldDeferred) {
			const hardGateTokens =
				budgetFloor > eoq.softBudgetTokens && win > 0
					? Math.min(Math.round(win * 0.85), Math.max(eoq.hardGateTokens, softBudgetTokens + 25_000))
					: eoq.hardGateTokens;
			return { ...eoq, softBudgetTokens, hardGateTokens, landingTokens, cacheDiscount, cacheWriteRatio };
		}
		const hardGateTokens = Math.min(
			Math.round(win * 0.85),
			Math.max(softBudgetTokens + 40_000, Math.round(softBudgetTokens * 1.45)),
		);
		const targetPostPruneTokens = Math.min(
			Math.round(softBudgetTokens * 0.72),
			Math.max(landingTokens, 28_000),
		);
		return {
			...eoq,
			softBudgetTokens,
			hardGateTokens,
			targetPostPruneTokens,
			landingTokens,
			cacheDiscount,
			cacheWriteRatio,
		};
	}

	function useHeadSnapshotCache(model?: ModelCostLike | null): boolean {
		const persisted = manager !== null && isNativeBridge(manager) && manager.observedHeadSnapshotCache;
		return observedHeadSnapshotCache || persisted || isHeadSnapshotCacheModel(model);
	}

	function resetGateState(): void {
		stagedThisTurn = false;
		turnsOverSoftBudget = 0;
		graceUntilTurn = null;
		consecutiveBlockedTurns = 0;
		lastBlockedTurn = null;
		lastGateRecovery = null;
		lastCuratedTurn = null;
		consecutiveColdMissTurns = 0;
		justSwitchedModel = false;
		observedHeadSnapshotCache = false;
		observedBilledCacheWrite = false;
		pendingLivelockNote = null;
		livelockMonitor.reset();
		stagedPreservedPrefixToks = 0;
		stagedPreservedPrefixCount = 0;
		checkPostEditCacheToks = 0;
		lastAssistantTs = 0;
		idleSweepEvaluatedTurn = null;
		pendingPostCompactSweep = null;
		growthEmaTokens = 3_500;
		growthSumTokens = 3_500 * 3;
		growthSamples = 3;
		prevWarmCtxTokens = 0;
		accumulatedExcessRentTokens = 0;
		observedLandingEmaTokens = null;
		lastSoftBudgetTokens = null;
		budgetCacheKey = "";
		budgetCacheVal = null;
		lastBudgetWindow = null;
		lastNudgeTurn = null;
		lastNudgeReason = "voluntary";
		lastFoldSummaryChars = 0;
		singleCodemodeRun = 0;
		observedFoldCount = 0;
		lastIndexedEntryId = -1;
		recentCommands = [];
		recentFilesWindow = [];
		foldedPrefixFiles = new Set<string>();
		lastResetSignalTurn = undefined;
		resetAdvised = false;
	}

	function recordObservedFold(turn: number, applied: TranscriptEditEvent, assistantOutputTokens: number): void {
		observedFoldCount += 1;
		if (applied.tokensAfterEst != null && applied.tokensAfterEst > 0) {
			observedLandingEmaTokens =
				observedLandingEmaTokens == null
					? applied.tokensAfterEst
					: Math.round(0.5 * observedLandingEmaTokens + 0.5 * applied.tokensAfterEst);
		}
		const trigger = lastNudgeTurn != null && turn - lastNudgeTurn <= 3 ? lastNudgeReason : "voluntary";
		appendTelemetry({
			type: "fold",
			turn,
			trigger,
			tokensBefore: applied.tokensBefore,
			landingTokens: applied.tokensAfterEst,
			itemsBefore: applied.itemsBefore,
			itemsAfter: applied.itemsAfter,
			ranges: applied.ranges,
			summaryChars: lastFoldSummaryChars,
			summaryOutputTokensEst: Math.ceil(lastFoldSummaryChars / 3.8),
			assistantOutputTokens,
			observedLandingEma: observedLandingEmaTokens,
		});
		lastFoldSummaryChars = 0;
	}

	function recordSuccessfulCuration(currentTurn: number): void {
		turnsOverSoftBudget = 0;
		consecutiveBlockedTurns = 0;
		lastBlockedTurn = null;
		lastCuratedTurn = currentTurn;
		graceUntilTurn = currentTurn + POST_EDIT_GRACE_TURNS;
		accumulatedExcessRentTokens = 0;
		prevWarmCtxTokens = 0;
		lastSoftBudgetTokens = null;
		lastBudgetWindow = null;
		lastNudgeTurn = null;
		lastNudgeReason = "voluntary";
	}

	function recordModelSwitch(currentTurn: number, nativeBridge: boolean): void {
		// Mark the upcoming turn as a model-switch prime so its expected 0-cacheRead prefill
		// is not misclassified in turn_end as a user-idle TTL expiry.
		justSwitchedModel = true;
		// Clear prior-model excess rent, cache-mode probe, and EOQ hysteresis so stale state
		// from another provider/window cannot trigger false ski-rental nudges on turn 1.
		accumulatedExcessRentTokens = 0;
		prevWarmCtxTokens = 0;
		observedHeadSnapshotCache = false;
		observedBilledCacheWrite = false;
		lastSoftBudgetTokens = null;
		lastBudgetWindow = null;
		// Grant 1 turn of grace on model downsize (e.g. 1M -> 200k) so the agent receives
		// an updated [m] meter & suggestedCallArg before CURATE GATE blocks tool calls.
		// On NativeSessionBridge, syncFromSession() increments meta.turn when the next
		// assistant message is appended (before tool_call), so 1 grace turn needs turn + 2.
		const graceOffset = nativeBridge ? 2 : 1;
		graceUntilTurn = Math.max(graceUntilTurn ?? 0, currentTurn + graceOffset);
	}

	function evaluateOverSoftState(
		meta: SawtoothMeta,
		ctxTok: number,
		bud: ReturnType<typeof computeEffectiveBudget>,
		model?: ModelCostLike | null,
	): { skiTriggered: boolean; overSoft: boolean } {
		const win = meta.contextWindow ?? 0;
		const softFloorTokens = Math.round(win * SOFT_BUDGET_RATIO);
		const skiTriggered =
			SOFT_OVERRIDE == null &&
			win >= 400_000 &&
			ctxTok >= softFloorTokens &&
			!useHeadSnapshotCache(model) &&
			shouldTriggerSkiRental({
				accumulatedExcessRentTokens,
				currentCtxTokens: ctxTok,
				landingTokens: bud.landingTokens,
				cacheDiscount: bud.cacheDiscount,
				foldRewriteCostTokens: bud.foldRewriteCostTokens,
				expectedRemainingCalls: remainingCalls(meta),
			});
		const overSoft = win > 0 && (ctxTok >= bud.softBudgetTokens || skiTriggered);
		return { skiTriggered, overSoft };
	}

	function evaluateTurnEndStatus(
		meta: SawtoothMeta,
		entries: ActiveEntry[],
		idSpan: [number, number],
		didEdit: boolean,
		hadStagedEdit: boolean,
		assistant: AssistantMessage,
		model?: ModelCostLike | null,
	): string {
		const ratio = getContextFillRatio(meta);
		const ctxTok = meta.contextEstimate ?? meta.lastContextTokens;
		const bud = computeEffectiveBudget(meta, entries, model);

		// Update running-mean per-turn growth & online ski-rental excess-rent accumulator on warm non-edit turns
		if (!didEdit && !hadStagedEdit && ctxTok > 0) {
			if (prevWarmCtxTokens > 0 && ctxTok > prevWarmCtxTokens) {
				const delta = ctxTok - prevWarmCtxTokens;
				growthSumTokens += delta;
				growthSamples += 1;
				growthEmaTokens = Math.round(growthSumTokens / growthSamples);
			}
			prevWarmCtxTokens = ctxTok;
			if (!useHeadSnapshotCache(model) && ctxTok > bud.landingTokens) {
				accumulatedExcessRentTokens += ctxTok - bud.landingTokens;
			}
		}

		const { skiTriggered, overSoft } = evaluateOverSoftState(meta, ctxTok, bud, model);
		if (overSoft) {
			lastNudgeTurn = meta.turn;
			lastNudgeReason = skiTriggered ? "ski-rental" : "nudge";
		}
		if (!overSoft) {
			turnsOverSoftBudget = 0;
		} else if (!didEdit && !hadStagedEdit) {
			turnsOverSoftBudget += 1;
		}

		const targetTok = bud.targetPostPruneTokens;
		const excessTok = Math.max(4_000, ctxTok - targetTok);
		const penaltyFactor = computeCachePenaltyFactor(model, observedBilledCacheWrite);
		const headSnapshotCache = useHeadSnapshotCache(model);
		const postEditCooldown = lastCuratedTurn !== null && meta.turn - lastCuratedTurn <= 3;
		const isModelSwitchPrime = justSwitchedModel;
		justSwitchedModel = false;
		const promptToks = (assistant.usage?.input ?? 0) + (assistant.usage?.cacheRead ?? 0);
		const turnWasUncached =
			!isModelSwitchPrime &&
			!didEdit &&
			!hadStagedEdit &&
			!postEditCooldown &&
			promptToks >= 40_000 &&
			(assistant.usage?.cacheRead ?? 0) < promptToks * 0.25;
		consecutiveColdMissTurns = turnWasUncached ? consecutiveColdMissTurns + 1 : 0;
		// ContextPilot Proposition 6 (w-aware cold-cache rule):
		// - On explicit write-premium caches (w > 1, e.g. Anthropic), a single post-idle cold miss can
		//   profitably fold immediately when (w-1)*ctx > w*s + overhead.
		// - On implicit caches (w <= 1: Gemini/Qwen/OpenAI), a single cold miss ALREADY re-primed the
		//   prefix cache (sunk cost), so only >=2 consecutive misses get coldCache = true.
		const writePremiumColdFold =
			turnWasUncached &&
			shouldFoldOnColdCacheWritePremium({
				ctxTokens: ctxTok,
				landingTokens: bud.landingTokens,
				cacheWriteRatio: bud.cacheWriteRatio,
			});
		const coldCache = consecutiveColdMissTurns >= 2 || writePremiumColdFold;
		appendTelemetry({
			type: "turn",
			turn: meta.turn,
			ctxTokens: ctxTok,
			softBudgetTokens: bud.softBudgetTokens,
			landingTokens: bud.landingTokens,
			growthPerTurn: growthEmaTokens,
			cacheDiscount: bud.cacheDiscount,
			cacheWriteRatio: bud.cacheWriteRatio,
			foldRewriteCostTokens: bud.foldRewriteCostTokens,
			breakEvenCalls: bud.breakEvenCalls,
			foldDeferred: bud.foldDeferred,
			overSoft,
			skiTriggered,
			coldCache,
			observedLandingEma: observedLandingEmaTokens,
		});
		const allowBelowGateCheck = !headSnapshotCache || coldCache || turnWasUncached;
		const inPostEditCooldown = !coldCache && postEditCooldown;
		const supersededToolCallIds = pagingEngine?.getSupersededToolCallIds();
		const plan = overSoft
			? planSurgicalCuration(entries, excessTok, { penaltyFactor, headSnapshotCache, supersededToolCallIds })
			: null;
		let statusLine = formatMeterWithFill(meta, {
			idSpan,
			nudge: overSoft,
			turnsOverSoftBudget,
			landmarks: plan?.landmarks,
			suggestedCallArg: plan?.suggestedCallArg,
			escalationNote: overSoft ? (buildGateEscalationNote(lastGateRecovery, meta.turn) ?? undefined) : undefined,
			staleMemoryCount: ledgerStaleCountCache,
			effectiveBudgetTokens: bud.softBudgetTokens,
			effectiveHardGateTokens: bud.hardGateTokens,
			effectiveTargetTokens: bud.targetPostPruneTokens,
			forceOverSoft: skiTriggered,
		});
		if (
			!overSoft &&
			!inPostEditCooldown &&
			allowBelowGateCheck &&
			ctxTok >= bud.softBudgetTokens * 0.5
		) {
			const surgicalOppPlan = planSurgicalCuration(entries, 6_000, {
				penaltyFactor,
				headSnapshotCache,
				supersededToolCallIds,
			});
			const oppPlan =
				!coldCache && surgicalOppPlan.regime === "tail-surgical"
					? surgicalOppPlan
					: planSurgicalCuration(entries, excessTok, {
							penaltyFactor: coldCache ? 0 : penaltyFactor,
							headSnapshotCache,
							supersededToolCallIds,
						});
			const bulkyTotal = oppPlan.outputs.reduce((s, o) => s + o.estTokens, 0);
			const note = buildOpportunisticNote(oppPlan, bulkyTotal, opportunisticNotices + 1, {
				coldCache,
				cacheDiscount: computeEffectiveCacheDiscount(model, observedBilledCacheWrite),
			});
			if (note) {
				opportunisticNotices += 1;
				statusLine += "\n" + note;
			}
		} else if (overSoft || ctxTok < bud.softBudgetTokens * 0.5) {
			opportunisticNotices = 0;
		}
		const recentTouchFiles = [
			...new Set(
				recentFilesWindow
					.filter((w) => w.turn >= meta.turn - 8)
					.flatMap((w) => w.files),
			),
		];
		const resetAdvice = evaluateSessionResetSignal({
			turn: meta.turn,
			transcriptEdits: meta.transcriptEdits,
			fillRatio: ratio ?? 0,
			recentCommands,
			recentFiles: recentTouchFiles,
			foldedPrefixFiles: [...foldedPrefixFiles],
			lastSignalTurn: lastResetSignalTurn,
		});
		if (resetAdvice.signal && resetAdvice.tip) {
			lastResetSignalTurn = meta.turn;
			resetAdvised = true;
			statusLine += "\n" + resetAdvice.tip;
		}
		if (pendingLivelockNote) {
			statusLine += "\n" + pendingLivelockNote;
			pendingLivelockNote = null;
		}
		return statusLine;
	}

	function ensureManager(ctx: ExtensionContext, loadFromDisk = false): SawtoothBackend {
		const sessionDir = getSessionDir(ctx.sessionManager.getSessionId() || "ephemeral");
		const wantNative = supportsNativeSessionBridge(ctx, sessionDir);
		const onImageUnavailable = () => {
			if (ctx.hasUI) ctx.ui.notify("Sawtooth: some saved images are unavailable. Using text placeholders.", "warning");
		};
		if (!manager || manager.sessionDir !== sessionDir || isNativeBridge(manager) !== wantNative) {
			if (wantNative) {
				manager = new NativeSessionBridge({
					sessionManager: ctx.sessionManager,
					sessionDir,
					cwd: ctx.cwd,
					contextWindow: ctx.model?.contextWindow ?? null,
				});
			} else {
				const tm = new TranscriptManager({
					sessionDir,
					cwd: ctx.cwd,
					contextWindow: ctx.model?.contextWindow ?? null,
					onImageUnavailable,
				});
				if (!loadFromDisk || !tm.loadExistingState(ctx.model)) {
					tm.resetFromMessages(getBranchMessages(ctx));
				}
				manager = tm;
			}
		} else if (isNativeBridge(manager)) {
			manager.configure({
				sessionManager: ctx.sessionManager,
				cwd: ctx.cwd,
				contextWindow: ctx.model?.contextWindow ?? null,
			});
			manager.syncFromSession(ctx.sessionManager, ctx.model);
		} else {
			manager.configure({ cwd: ctx.cwd, contextWindow: ctx.model?.contextWindow ?? null, onImageUnavailable });
		}
		return manager;
	}

	// ---- Native Curation + Lossless Recall Tool (works directly & inside codemode) ------ //

	pi.registerTool({
		name: "compact_context",
		label: "Compact or Recall Context",
		description: "Curate working memory (replaces/edits), recall archived entries (recall:[start,end]), or maintain durable memory (memoryAction).",
		parameters: CompactContextParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const m = ensureManager(ctx);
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
			if (pendingFrame) {
				const entriesNow = m.getActiveEntries(ctx.model);
				if (decideFrameFold(entriesNow, pendingFrame.start, pendingFrame.end)) {
					inputs.push({ start: pendingFrame.start, end: pendingFrame.end, summary: pendingFrame.summary });
					pendingFrame = null;
				}
			}

			const hasLedgerWrites = Array.isArray(params.ledger) && params.ledger.length > 0;
			const commitLedgerWrites = (): string => {
				if (!hasLedgerWrites) return "";
				const { projectDir, sessionId } = ensureRecordStore(ctx);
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
				const res = commitUnifiedLedgerEntries(ctx, projectDir, sessionId, prepared);
				return `Appended ${res.written} ledger entr${res.written === 1 ? "y" : "ies"} to ${res.target}${res.archived > 0 ? ` (archived ${res.archived})` : ""}.`;
			};

			// v6.21 suggestion-only durable-memory maintenance (zero-LLM; mirrors /memory verify|archive).
			const hasMemoryAction = Boolean(params.memoryAction && (params.memoryAction.verify || params.memoryAction.archive));
			const runMemoryAction = (): string => {
				if (!hasMemoryAction) return "";
				if (!memStore) return "[m] memoryAction skipped: memory store disabled";
				const act = params.memoryAction!;
				const msgs: string[] = [];
				let changed = false;
				if (act.verify) {
					let targets: MemoryEntry[] = [];
					if (act.verify === "all") {
						targets = memStore.mems.filter((mm) => {
							const st = verifyMemory(mm, ctx.cwd);
							return st === "MODIFIED-SYMBOL-PRESENT" || st === "STALE";
						});
						if (targets.length === 0) msgs.push("memoryAction verify: no drifted/stale anchors");
					} else {
						const f = findMemoryById(memStore.mems, act.verify);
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
					const res = archiveMemoryById(act.archive, memStore.slug.slug);
					if (res.ok) changed = true;
					msgs.push(res.message);
				}
				if (changed) {
					refreshMemStoreIfChanged(true);
					const { projectDir } = ensureRecordStore(ctx);
					refreshLedgerFooterCache(ctx.cwd, projectDir);
					memorySyncStateCache = "dirty";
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
				const { store: foldStore, sessionId: foldSessionId } = ensureRecordStore(ctx);
				const foldSessionPath = existsSync(m.transcriptPath) ? m.transcriptPath : undefined;
				for (const inp of enrichedInputs) {
					if (inp.summary?.trim()) {
						const files = extractRepoFileTokens(inp.summary);
						for (const f of files) foldedPrefixFiles.add(f.split("#")[0]!);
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
				lastFoldSummaryChars = enrichedInputs.reduce((s, inp) => s + (inp.summary?.length ?? 0), 0);
				const staged = m.stageCompactionPatches(enrichedInputs, ctx.model);
				const earliestStagedId = Math.min(...staged.edits.map((e) => e.appliedRange[0]!));
				const preservedPrefixEntries = entriesBeforeStage.filter((e) => e.id < earliestStagedId);
				stagedPreservedPrefixCount = preservedPrefixEntries.length;
				stagedPreservedPrefixToks = preservedPrefixEntries.reduce(
					(s, e) => s + estimateTokensFromChars(entryTextPreview(e).chars),
					0,
				);
				stagedThisTurn = true;
				recordSuccessfulCuration(m.meta.turn);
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
					const { projectDir: pd, sessionId } = ensureRecordStore(ctx);
					let committedCount = 0;
					const rejectedMsgs: string[] = [];
					try {
						const hres = commitUnifiedLedgerEntries(ctx, pd, sessionId, harvested);
						committedCount = hres.entries.length;
					} catch {
						// Fault-isolate per anchor so one malformed/oversized line never drops valid siblings.
						for (const item of harvested) {
							try {
								const one = commitUnifiedLedgerEntries(ctx, pd, sessionId, [item]);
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
						emitMemoryUi(ctx, {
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
					const penaltyFactor = computeCachePenaltyFactor(ctx.model, observedBilledCacheWrite);
					const headSnapshotCache = useHeadSnapshotCache(ctx.model);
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
							{ penaltyFactor, headSnapshotCache, supersededToolCallIds: pagingEngine?.getSupersededToolCallIds() },
						),
					);
					if (advisory) responseText += "\n" + advisory;
				}
				if (pendingFrame) {
					responseText += `\n[m] frame pending (#${pendingFrame.start}..#${pendingFrame.end}): still hot; folds at next batch boundary`;
				}
				if (ledgerAck) {
					responseText += `\n${ledgerAck}`;
				} else if (memStore && memStore.repoEditsThisSession > 0) {
					const foldSummaries = enrichedInputs
						.map((inp) => inp.summary ?? "")
						.filter(Boolean)
						.join("\n");
					const touchedFiles = Array.from(foldedPrefixFiles).slice(0, 8);
					const cands = extractFoldCandidates(foldSummaries, touchedFiles, ctx.cwd, memStore.mems);
					if (cands.length > 0) {
						const added = stageMemoryCandidates(memStore.slug.slug, cands);
						if (added.length > 0) {
							responseText += `\n[m] staged ${added.length} memory candidate(s) (0 durable facts saved in fold) — persist key rules/decisions via compact_context({ledger:[...]}) or /memory candidates`;
						}
					}
				}
				const memoryActionAck = runMemoryAction();
				if (memoryActionAck) responseText += `\n${memoryActionAck}`;
				// Piggyback stale-memory suggestion on an already-scheduled fold result (0 new injection events).
				if (memStore) {
					const { projectDir } = ensureRecordStore(ctx);
					refreshLedgerFooterCache(ctx.cwd, projectDir);
					if (ledgerStaleCountCache > 0) {
						responseText += `\n[m] suggest: ${ledgerStaleCountCache} stale memory anchor(s) — optional compact_context({memoryAction:{verify:"all"}}); skip if mid-task`;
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

	// ---- Post-15% Curation Gate (3-turn grace past 15%, or >=20% ceiling) --------------- //

	// ---- Lossless On-Demand Paging Tool (v4 hybrid L3/L2 read_ref) -------------------- //
	pi.registerTool({
		name: "read_ref",
		label: "Read Paged-Out Output or Project Continuity",
		description:
			'Page in #obs_NNN, "manifest", "ledger", or "handoff" at tail (100% prefix-cache-safe), or search/drill into prior project sessions.',
		parameters: ReadRefParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const m = ensureManager(ctx);
			const pe = ensurePagingEngine(m.sessionDir, ctx.cwd);
			const rawId = typeof params.id === "string" ? params.id.trim() : "";
			const rawQuery = typeof params.query === "string" ? params.query.trim() : "";
			const targetSessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
			const limit = Math.max(1, Math.min(15, Math.floor(params.limit ?? 5)));

			// 0) L2 full memory detail drill-down (read_ref({id:"mem:<id>"}))
			if (/^mem:/i.test(rawId) && !targetSessionId) {
				refreshMemStoreIfChanged();
				const allMems = memStore ? loadProjectAndGlobalMemories(memStore.slug.slug, undefined, true) : [];
				const found = findMemoryById(allMems, rawId);
				if (found.ambiguous) {
					return {
						content: [{ type: "text", text: `Ambiguous memory id "${rawId}": ${found.ambiguous.join(", ")}` }],
						details: { found: false, ambiguous: found.ambiguous },
						isError: true,
					};
				}
				if (!found.mem) {
					return {
						content: [{ type: "text", text: `Memory "${rawId}" not found.` }],
						details: { found: false },
						isError: true,
					};
				}
				recordMemoryUsage([found.mem.id]);
				const detail = formatMemoryDetail(found.mem, ctx.cwd);
				const status = verifyMemory(found.mem, ctx.cwd);
				emitMemoryUi(ctx, {
					kind: "recall",
					label: "↓ mem",
					summary: `${found.mem.id} · ${singleLine(found.mem.title, 70)}`,
					badge: status,
					details: { id: found.mem.id, type: found.mem.type, ...(found.mem.supersedes ? { supersedes: found.mem.supersedes } : {}) },
				});
				return {
					content: [{ type: "text", text: detail }],
					details: { found: true, id: found.mem.id, status, archived: Boolean(found.mem.archived) },
				};
			}

			// 1) Repo-verified Project Ledger read (native memory store + optional team .pi/sawtooth-ledger.md)
			if (rawId === "ledger" && !targetSessionId) {
				const { projectDir } = ensureRecordStore(ctx);
				const sourceLabel = memStore ? `memory:${memStore.slug.slug}` : resolveLedgerPath(ctx.cwd, projectDir);
				const entries = loadMergedLedgerEntries(ctx.cwd, projectDir);
				if (entries.length === 0) {
					refreshLedgerFooterCache(ctx.cwd, projectDir);
					emitMemoryUi(ctx, {
						kind: "recall",
						label: "↓ ledger",
						summary: formatLedgerSummary(0, 0),
						details: { source: sourceLabel },
					});
					return {
						content: [{ type: "text", text: `[Project Ledger | 0 entries | ${sourceLabel}]` }],
						details: { found: true, entries: 0, path: sourceLabel },
					};
				}
				let staleCount = 0;
				const staleDetails: Record<string, string> = {};
				const blocks = entries.map((e) => {
					const v = verifyLedgerEntry(e, ctx.cwd);
					if (v.status === "STALE") {
						staleCount += 1;
						if (staleCount <= 4) {
							const title = singleLine(e.choice ?? e.tried ?? e.quote ?? e.id, 60);
							const why = v.reason ? ` (${v.reason})` : "";
							staleDetails[`stale ${staleCount}`] = `${e.id}: ${title}${why}`;
						}
					}
					return entryToBlock(e).replace(
						/^### \[([A-Z_]+)\]/,
						`### [$1] [${v.status}]`,
					);
				});
				refreshLedgerFooterCache(ctx.cwd, projectDir);
				const allLines = blocks.join("\n\n").split("\n");
				const total = allLines.length;
				const s = Math.max(1, Math.floor(params.startLine ?? 1));
				const e = Math.min(total, Math.floor(params.endLine ?? total));
				const body = allLines.slice(s - 1, e).join("\n");
				emitMemoryUi(ctx, {
					kind: "recall",
					label: "↓ ledger",
					summary: formatLedgerSummary(entries.length, staleCount),
					badge: staleCount > 0 ? "STALE" : "VERIFIED-CURRENT",
					details: { source: sourceLabel, ...staleDetails, lines: `${s}-${e}/${total}` },
				});
				const remediateHint =
					staleCount > 0
						? `\n\n[remediate: /memory verify <id>|--all, /memory prune, or CLI sawtooth-memory verify|archive|prune|doctor|sync]`
						: "";
				return {
					content: [
						{
							type: "text",
							text: `[Project Ledger | ${entries.length} entries | ${sourceLabel}]\n${body}${remediateHint}`,
						},
					],
					details: { found: true, entries: entries.length, path: sourceLabel },
				};
			}

			// 2) Explicit /handoff baton read (from in-memory native session record, 0 extra disk reads)
			if (rawId === "handoff" && !targetSessionId) {
				const { projectDir } = ensureRecordStore(ctx);
				refreshMemStoreIfChanged();
				let handoff = memStore ? readHandoffMemory(memStore.mems, ctx.cwd) : readHandoffPacket(projectDir, ctx.cwd);
				if (!handoff.found && memStore) handoff = readHandoffPacket(projectDir, ctx.cwd);
				handoffPending = false;
				if (!handoff.found) {
					emitMemoryUi(ctx, {
						kind: "recall",
						label: "↓ handoff",
						summary: "none",
					});
					return {
						content: [{ type: "text", text: "[HANDOFF | none]" }],
						details: { found: false },
					};
				}
				const gitTag =
					handoff.repoFreshness === "CURRENT"
						? ` | git=CURRENT (${handoff.gitHead})`
						: handoff.repoFreshness === "MOVED"
							? ` | git=MOVED (handoff=${handoff.gitHead} now=${handoff.currentGitHead})`
							: "";
				emitMemoryUi(ctx, {
					kind: "recall",
					label: "↓ handoff",
					summary: `from ${(handoff.previousSessionId ?? "unknown").slice(0, 8)}`,
					badge: handoff.repoFreshness === "CURRENT" || handoff.repoFreshness === "MOVED" ? handoff.repoFreshness : undefined,
					details: {
						previous: handoff.previousSessionId ?? "unknown",
						...(handoff.gitHead ? { head: handoff.gitHead } : {}),
					},
				});
				return {
					content: [
						{
							type: "text",
							text: `[HANDOFF | previous_session=${handoff.previousSessionId ?? "unknown"}${gitTag}]\n${handoff.text.trimEnd()}`,
						},
					],
					details: handoff,
				};
			}

			// 3) Cross-session BM25 + repo-verified LEDGER search
			if (rawQuery) {
				const { store, projectDir } = ensureRecordStore(ctx);
				store.flushIfDirty();
				const scope = params.scope ?? "all";
				const sections: string[] = [];
				let ledgerHitCount = 0;
				let sessionHitCount = 0;

				const seenLedgerKeys = new Set<string>();
				let memHitCount = 0;
				if (scope === "all" || scope === "ledger") {
					const teamPath = resolveTeamLedgerPath(ctx.cwd);
					const localLedgerEntries = teamPath && existsSync(teamPath)
						? parseLedger(readFileSync(teamPath, "utf8"))
						: !memStore
							? (() => {
									const lp = resolveLedgerPath(ctx.cwd, projectDir);
									return existsSync(lp) ? parseLedger(readFileSync(lp, "utf8")) : [];
								})()
							: [];
					const lHits = searchLedgerEntries(localLedgerEntries, ctx.cwd, rawQuery, limit);
					ledgerHitCount = lHits.length;
					for (const h of lHits) {
						seenLedgerKeys.add(canonicalLedgerKey(h.entry));
						sections.push(
							entryToBlock(h.entry).replace(
								/^### \[([A-Z_]+)\]/,
								`[LEDGER:$1] [${h.status}] score=${h.score.toFixed(2)}`,
							),
						);
					}
				}
				if (memStore && (scope === "all" || scope === "ledger")) {
					refreshMemStoreIfChanged();
					const memHits = searchMemories(memStore.mems, ctx.cwd, rawQuery, limit * 2, { trackUsage: true });
					const conflicts = detectSearchConflicts(memHits);
					if (conflicts.length > 0) {
						const summary = conflicts
							.slice(0, 3)
							.map((c) => `${c.anchor} (${c.ids.length}: ${c.ids.slice(0, 3).join(", ")})`)
							.join("; ");
						sections.push(`[conflict-check: multiple active facts on ${summary} — verify dates/scopes]`);
					}
					for (const h of memHits) {
						const cKey = canonicalMemoryKey(h.mem);
						if (cKey && seenLedgerKeys.has(cKey)) continue;
						const asLedger = factToLedgerEntry(h.mem);
						if (asLedger) {
							if (ledgerHitCount >= limit) continue;
							seenLedgerKeys.add(canonicalLedgerKey(asLedger));
							ledgerHitCount++;
							sections.push(
								entryToBlock(asLedger).replace(
									/^### \[([A-Z_]+)\]/,
									`[LEDGER:$1] [${h.status}] score=${h.score.toFixed(2)}`,
								),
							);
							continue;
						}
						if (memHitCount >= limit) continue;
						memHitCount++;
						const bodyLines = sanitizeMemorySnippet(h.mem.body, 4);
						sections.push(
							`[MEM:${sanitizeMemoryLine(h.mem.id, 40)} | ${h.mem.type} | ${h.status} | score=${h.score.toFixed(2)}] ${sanitizeMemoryLine(h.mem.title, 120)}\n${bodyLines}`,
						);
					}
				}
				if (scope === "all" || scope === "sessions") {
					const rawHits = store.search(rawQuery, {
						includeCurrent: Boolean(targetSessionId),
						limit: targetSessionId ? 50 : limit,
					});
					const sHits = targetSessionId
						? rawHits.filter((h) => h.doc.sessionId === targetSessionId).slice(0, limit)
						: rawHits;
					sessionHitCount = sHits.length;
					for (const h of sHits) {
						const refHint = h.doc.refId ? ` ref=#${h.doc.refId}` : "";
						const filesHint = h.doc.files.length > 0 ? ` files=[${h.doc.files.slice(0, 5).join(", ")}]` : "";
						sections.push(
							`[SESSION:${h.doc.sessionId}#${h.doc.entryId} | ${h.doc.kind} | score=${h.score.toFixed(2)}${refHint}${filesHint}]\n${h.doc.snippet}`,
						);
					}
				}

				const header = `[Project Continuity Search | query=${JSON.stringify(rawQuery)} | scope=${scope} | ledger=${ledgerHitCount} | mem=${memHitCount} | sessions=${sessionHitCount}]`;
				const body =
					sections.length > 0
						? sections.join("\n\n")
						: "(no matching ledger notes or prior session records)";
				appendTelemetry({
					type: "continuity_search",
					query: rawQuery,
					scope,
					ledgerHitCount,
					sessionHitCount,
					memHitCount,
				});
				emitMemoryUi(ctx, {
					kind: "recall",
					label: "↓ search",
					summary: formatSearchSummary(rawQuery, {
						ledger: ledgerHitCount,
						mem: memHitCount,
						sessions: sessionHitCount,
					}),
					details: { query: rawQuery, scope },
				});
				return {
					content: [{ type: "text", text: `${header}\n${body}` }],
					details: { found: true, query: rawQuery, scope, ledgerHitCount, memHitCount, sessionHitCount },
				};
			}

			// 4) Prior-session drill-down (#obs_NNN or archived JSONL line span)
			if (targetSessionId) {
				const { store } = ensureRecordStore(ctx);
				const prior = store.readPriorSessionSpan({
					sessionId: targetSessionId,
					id: rawId || undefined,
					startLine: params.startLine,
					endLine: params.endLine,
					agentDir: getAgentDir(),
				});
				emitMemoryUi(ctx, {
					kind: prior.found ? "recall" : "skip",
					label: "↓ session",
					summary: `${targetSessionId.slice(0, 8)}${rawId ? ` #${rawId}` : ""}${prior.found ? "" : " (not found)"}`,
					details: {
						session: targetSessionId,
						...(params.startLine ? { lines: `${params.startLine}-${params.endLine ?? ""}` } : {}),
					},
				});
				return {
					content: [{ type: "text", text: prior.text }],
					details: prior,
					...(prior.found ? {} : { isError: true }),
				};
			}

			if (!rawId) {
				const msg = 'Pass id ("obs_NNN" | "manifest" | "ledger" | "handoff"), query, or sessionId.';
				return {
					content: [{ type: "text", text: `read_ref rejected: ${msg}` }],
					details: { error: msg },
					isError: true,
				};
			}

			// 5) Current-session L3/L2 paging read & cache-safe pin
			const res = pe.pageInAndPin(rawId, params.startLine, params.endLine);
			appendTelemetry({
				type: "paging_read_ref",
				refId: res.refId,
				found: res.found,
				pinned: res.pinned,
				faultRecorded: res.faultRecorded,
				artifactKey: res.artifactKey ?? null,
			});
			const rangePart = params.startLine ? ` L${params.startLine}-${params.endLine ?? ""}` : "";
			emitMemoryUi(ctx, {
				kind: res.found ? "recall" : "skip",
				label: "↓ page",
				summary: `${rawId === "manifest" ? "manifest" : "#" + res.refId}${rangePart}${res.found ? "" : " (not found)"}`,
				details: {
					...(res.pinned ? { pinned: "yes" } : {}),
					...(res.artifactKey ? { artifact: res.artifactKey } : {}),
				},
			});
			return {
				content: [{ type: "text", text: res.text }, ...(res.imageBlock ? [res.imageBlock] : [])],
				details: res,
				...(res.found ? {} : { isError: true }),
			};
		},
	});

	// ---- Pre-Insertion HSA Empty-Result Hygiene + EPR-lite + L3 Paging Recorder -------- //
	pi.on("tool_result", (event, ctx) => {
		const m = ensureManager(ctx);
		const pe = ensurePagingEngine(m.sessionDir, ctx.cwd);
		const evAny = event as {
			toolCallId?: string;
			toolName: string;
			input?: Record<string, unknown>;
			content?: unknown;
			isError?: boolean;
			parentToolCallId?: string;
		};

		let currentContent: unknown = event.content;
		let replacedContent: Array<{ type: "text"; text: string }> | undefined;
		const tcId = typeof evAny.toolCallId === "string" && evAny.toolCallId ? evAny.toolCallId : `tc_${Date.now()}`;
		if (typeof evAny.input?.path === "string" && evAny.input.path.trim()) {
			recordRecentFiles(m.meta.turn, extractRepoFileTokens(evAny.input.path).map((f) => f.split("#")[0]!));
		}
		if (event.toolName === "bash" || event.toolName === "powershell") {
			const cmdStr = typeof evAny.input?.command === "string" ? evAny.input.command.trim() : event.toolName;
			const outBlocks = Array.isArray(event.content)
				? event.content
						.filter(
							(b): b is { type: "text"; text: string } =>
								Boolean(b) && typeof b === "object" && (b as { type?: string }).type === "text" && typeof (b as { text?: unknown }).text === "string",
						)
						.map((b) => b.text)
						.join("\n")
				: typeof event.content === "string"
					? event.content
					: "";
			const failed = Boolean(evAny.isError) || isShellErrorOutput(event.toolName, outBlocks);
			recentCommands.push({ command: cmdStr, failed, turn: m.meta.turn });
			if (recentCommands.length > 12) recentCommands = recentCommands.slice(-12);
			if (failed && cmdStr) {
				const { store, sessionId } = ensureRecordStore(ctx);
				const snippet = `${cmdStr}\n${outBlocks}`;
				store.upsertDoc({
					docId: `${sessionId}:cmd:${tcId}`,
					sessionId,
					sessionPath: existsSync(m.transcriptPath) ? m.transcriptPath : undefined,
					entryId: m.meta.nextEntryId,
					kind: "failed_command",
					timestamp: Date.now(),
					files: extractRepoFileTokens(snippet),
					snippet,
				});
			}
		}

		// 1. Pre-insertion EPR-lite for bulky shell logs (>= 4 KiB) before first prompt insertion
		if ((event.toolName === "bash" || event.toolName === "powershell") && Array.isArray(event.content) && event.content.length > 0) {
			const textBlocks = event.content.filter(
				(b): b is { type: "text"; text: string } =>
					Boolean(b) && typeof b === "object" && (b as { type?: string }).type === "text" && typeof (b as { text?: unknown }).text === "string",
			);
			if (textBlocks.length > 0) {
				const rawText = textBlocks.map((b) => b.text).join("\n");
				const receipt = reduceBulkyShellOutput(event.toolName, rawText, { archiveDir: m.sessionDir });
				if (receipt) {
					if (receipt.archivePath) {
						pe.registerExternalRef({
							refId: `epr_${receipt.sha8}`,
							toolName: event.toolName,
							summaryTarget:
								typeof evAny.input?.command === "string" && evAny.input.command.trim()
									? evAny.input.command.trim().split("\n")[0]!.slice(0, 64)
									: event.toolName,
							filePath: receipt.archivePath,
							bytes: receipt.rawBytes,
							lines: receipt.rawLines,
						});
					}
					appendTelemetry({
						type: "epr",
						toolName: event.toolName,
						rawBytes: receipt.rawBytes,
						receiptBytes: receipt.receiptBytes,
						rawLines: receipt.rawLines,
						sha8: receipt.sha8,
						archivePath: receipt.archivePath,
					});
					replacedContent = [{ type: "text" as const, text: receipt.receiptText }];
					currentContent = replacedContent;
				}
			}
		} else if (event.toolName === "codemode" && Array.isArray(event.content) && event.content.length > 0 && !evAny.isError) {
			const hasNonText = event.content.some(
				(b) => !b || typeof b !== "object" || (b as { type?: string }).type !== "text",
			);
			if (!hasNonText) {
				const textBlocks = event.content.filter(
					(b): b is { type: "text"; text: string } =>
						Boolean(b) && typeof b === "object" && (b as { type?: string }).type === "text" && typeof (b as { text?: unknown }).text === "string",
				);
				if (textBlocks.length > 0) {
					const rawText = textBlocks.map((b) => b.text).join("\n");
					const codeInput = typeof evAny.input?.code === "string" ? evAny.input.code : "";
					const isExplicitReadRef = /\bread_ref\s*\(/.test(codeInput);
					const receipt = isExplicitReadRef
						? null
						: reduceBulkyCodemodeOutput(rawText, { archiveDir: m.sessionDir, isError: Boolean(evAny.isError) });
					if (receipt) {
						if (receipt.archivePath) {
							const codePreview =
								typeof evAny.input?.code === "string" && evAny.input.code.trim()
									? redactSecrets(evAny.input.code.trim()).text.split("\n")[0]!.slice(0, 64)
									: "codemode";
							pe.registerExternalRef({
								refId: `cm_${receipt.sha8}`,
								toolName: "codemode",
								summaryTarget: codePreview,
								filePath: receipt.archivePath,
								bytes: receipt.rawBytes,
								lines: receipt.rawLines,
							});
						}
						appendTelemetry({
							type: "epr",
							toolName: "codemode",
							rawBytes: receipt.rawBytes,
							receiptBytes: receipt.receiptBytes,
							rawLines: receipt.rawLines,
							sha8: receipt.sha8,
							archivePath: receipt.archivePath,
						});
						replacedContent = [{ type: "text" as const, text: receipt.receiptText }];
						currentContent = replacedContent;
					}
				}
			}
		}

		// v6.12: Batching nudge — detect consecutive single-call codemode turns and hint batching.
		// Data: marauder 01a2b52c has 329 consecutive single-call pairs (96.7% batchable).
		// At 60% response rate → ~19.7% turn reduction. Fires every 3rd single-call turn after run >= 3.
		if (event.toolName === "codemode" && !evAny.isError && !evAny.parentToolCallId) {
			const codeStr = typeof evAny.input?.code === "string" ? evAny.input.code : "";
			const toolCallRefs = (codeStr.match(/\btools\.\w+\s*\(/g) || []).length;
			const hasBatchConstruct = /Promise\.all(?:Settled)?\b|\b(?:for|while)\s*\([^)]*\)[\s\S]{0,160}\btools\.\w+\s*\(/.test(codeStr);
			const isBatched = toolCallRefs > 1 || hasBatchConstruct;
			if (isBatched) {
				singleCodemodeRun = 0;
			} else {
				singleCodemodeRun++;
				const nudgeInterval = singleCodemodeRun > 6 ? 2 : 3;
				if (singleCodemodeRun >= 3 && singleCodemodeRun % nudgeInterval === 0) {
					const toolMatch = codeStr.match(/\btools\.(\w+)\s*\(/);
					const toolHint = toolMatch ? ` (e.g. combine ${toolMatch[1]} calls)` : "";
					const nudge = `\n[sawtooth] ${singleCodemodeRun} single-call turns in a row${toolHint} — batch independent calls via Promise.all in one codemode script to cut round-trips ~50%.`;
					if (Array.isArray(currentContent) && currentContent.length > 0) {
						const last = currentContent[currentContent.length - 1] as { type?: string; text?: string };
						if (last && last.type === "text" && typeof last.text === "string") {
							const cloned = currentContent.slice();
							cloned[cloned.length - 1] = { ...last, text: last.text + nudge };
							replacedContent = cloned as typeof replacedContent;
							currentContent = cloned;
						}
					}
				}
			}
		}

		// Track livelock progress signals (unseen mutating actions or unseen read payloads)
		const resultRawText = Array.isArray(currentContent)
			? currentContent
					.filter(
						(b): b is { type: "text"; text: string } =>
							Boolean(b) && typeof b === "object" && (b as { type?: string }).type === "text" && typeof (b as { text?: unknown }).text === "string",
					)
					.map((b) => b.text)
					.join("\n")
			: typeof currentContent === "string"
				? currentContent
				: "";
		const isFailedAction = Boolean(evAny.isError) || isShellErrorOutput(event.toolName, resultRawText);
		livelockMonitor.recordWriteLikeAction(event.toolName, evAny.input, isFailedAction);
		// Count both direct and nested (codemode) edit/write completions so GovMem
		// fold-candidate staging and session-shutdown milestones work in codemode sessions.
		if (memStore && !isFailedAction && (event.toolName === "edit" || event.toolName === "write")) {
			memStore.repoEditsThisSession++;
		}
		if (!evAny.parentToolCallId && event.toolName !== "compact_context") {
			livelockMonitor.recordReadLikeOutput(event.toolName, resultRawText);
			if (memStore) {
				if (isFailedAction) {
					memStore.consecutiveToolErrors++;
					if (memStore.consecutiveToolErrors >= 2 && memStore.struggleNotesSent < 2) {
						refreshMemStoreIfChanged();
						const touched = extractTouchedPathsFromToolCall(event.toolName, evAny.input);
						const sNotes = struggleRecall(memStore.mems, ctx.cwd, touched, resultRawText, memStore.shownIds, 2, { trackUsage: true });
						if (sNotes.length > 0) {
							memStore.struggleNotesSent += sNotes.length;
							m.queueNote(sNotes.join("\n"));
							emitMemoryUi(ctx, {
								kind: "fault_in",
								label: "⚡ struggle",
								summary: `${sNotes.length} hint(s) after ${memStore.consecutiveToolErrors} errors`,
							});
						}
					}
				} else {
					memStore.consecutiveToolErrors = 0;
				}
			}
		}

		// 2. HSA empty-result envelope + L3 lazy archive + L2 manifest + deferred checkpoint (flushed at agent_end/shutdown)
		const recorded = pe.recordAndWrapToolResult({
			toolCallId: tcId,
			toolName: event.toolName,
			input: evAny.input,
			content: currentContent,
			isError: evAny.isError,
			parentToolCallId: evAny.parentToolCallId,
			deferCheckpoint: true,
		});
		if (recorded.didWrapHsa && recorded.wrappedContent) {
			replacedContent = recorded.wrappedContent;
			appendTelemetry({ type: "hsa_empty", toolName: event.toolName });
		}
		if (recorded.detectedFault) {
			appendTelemetry({
				type: "paging_fault",
				toolName: event.toolName,
				artifactKey: recorded.pinnedArtifactKey ?? null,
			});
		}

		if (replacedContent) {
			return { content: replacedContent };
		}
	});

	pi.on("tool_call", (event, ctx) => {
		if ((event as { parentToolCallId?: string }).parentToolCallId) return;

		const m = ensureManager(ctx);
		// v6.0: 0-turn native memory fault-in — verified memory notes whose prov anchors
		// match the file being read/edited surface once per session as a tail note
		// (0 extra turns, prefix-cache-safe, capped at 4 notes/session).
		if (memStore && memStore.notesSent < 4) {
			const paths = extractTouchedPathsFromToolCall(event.toolName, event.input);
			if (paths.length > 0) {
				refreshMemStoreIfChanged();
				if (memStore.mems.length > 0) {
					const budgetLeft = Math.min(2, 4 - memStore.notesSent);
					const notes = memoryFaultIn(memStore.mems, ctx.cwd, paths, memStore.shownIds, budgetLeft, { trackUsage: true });
					if (notes.length > 0) {
						memStore.notesSent += notes.length;
						m.queueNote(notes.join("\n"));
						const firstNote = notes[0] ?? "";
						const badge = firstNote.startsWith("[mem ~sym]")
							? "MODIFIED-SYMBOL-PRESENT"
							: firstNote.startsWith("[mem unverified]")
								? "UNVERIFIED"
								: "VERIFIED-CURRENT";
						const displayNote = firstNote.replace(/^\[mem(?:\s+(?:~sym|unverified))?\]\s*/, "");
						emitMemoryUi(ctx, {
							kind: "fault_in",
							label: "⚡ hint",
							summary: `${paths.slice(0, 2).join(", ")} (${notes.length} ${notes.length === 1 ? "note" : "notes"})`,
							badge,
							details: {
								paths: paths.join(", "),
								note: displayNote,
								...(notes.length > 1 ? { more: `+${notes.length - 1} note(s)` } : {}),
							},
						});
					} else {
						emitMemoryUi(ctx, {
							kind: "fault_in",
							label: "⚡ hint",
							summary: `${paths.slice(0, 2).join(", ")} (0 hits)`,
							verboseOnly: true,
						});
					}
					// v6.2 MemHouse: surface a compact unchecked/re-verify cue when touching a file with a STALE memory (max 2/session)
					if (memStore.staleNotedIds.size < 2) {
						const staleHits = findStaleMemoriesForPaths(memStore.mems, ctx.cwd, paths, memStore.staleNotedIds, 1);
						if (staleHits.length > 0) {
							m.queueNote(staleHits[0]!.note);
						}
					}
				}
			}
		}
		pollMemorySyncStampUi(ctx);
		const ratio = getContextFillRatio(m.meta);
		const activeForGate = m.getActiveEntries(ctx.model);
		const bud = computeEffectiveBudget(m.meta, activeForGate, ctx.model);
		const ctxTokGate = m.meta.contextEstimate ?? m.meta.lastContextTokens;
		const { overSoft } = evaluateOverSoftState(m.meta, ctxTokGate, bud, ctx.model);
		const overCeiling = (m.meta.contextWindow ?? 0) > 0 && ctxTokGate >= bud.hardGateTokens;
		const stallTriggered = overSoft && turnsOverSoftBudget >= OVER_BUDGET_GRACE_TURNS;
		if (overCeiling || stallTriggered) {
			lastNudgeTurn = m.meta.turn;
			lastNudgeReason = "gate";
		}

		if (!overCeiling && !stallTriggered) {
			consecutiveBlockedTurns = 0;
			lastBlockedTurn = null;
			return;
		}

		if (
			stagedThisTurn ||
			(graceUntilTurn !== null && m.meta.turn < graceUntilTurn) ||
			livelockMonitor.isBreakerGraceActive(m.meta.turn)
		) {
			return;
		}

		if (isCompactingToolCall(event.toolName, event.input)) {
			return;
		}

		const branch = getBranchMessages(ctx);
		const lastMsg = branch[branch.length - 1];
		if (lastMsg?.role === "assistant") {
			const hasSiblingCompaction = (lastMsg as AssistantMessage).content.some(
				(b) => b.type === "toolCall" && isCompactingToolCall(b.name, b.arguments),
			);
			if (hasSiblingCompaction) return;
		}

		if (lastBlockedTurn !== m.meta.turn && consecutiveBlockedTurns >= MAX_CONSECUTIVE_BLOCKED_TURNS) {
			consecutiveBlockedTurns = 0;
			lastBlockedTurn = null;
			graceUntilTurn = m.meta.turn + 1;
			return;
		}

		if (lastBlockedTurn !== m.meta.turn) {
			consecutiveBlockedTurns += 1;
			lastBlockedTurn = m.meta.turn;
		}

		const entries = activeForGate;
		const ctxTok = ctxTokGate;
		const winTok = m.meta.contextWindow ?? 0;
		const budTok = bud.softBudgetTokens;
		const targetTok = bud.targetPostPruneTokens;
		const excessTok = Math.max(4_000, ctxTok - targetTok);
		const plan = planSurgicalCuration(entries, excessTok, {
			penaltyFactor: computeCachePenaltyFactor(ctx.model, observedBilledCacheWrite),
			headSnapshotCache: useHeadSnapshotCache(ctx.model),
			supersededToolCallIds: pagingEngine?.getSupersededToolCallIds(),
		});
		const escalation = buildGateEscalationNote(lastGateRecovery, m.meta.turn);
		const pct = formatFillPercent(ratio) ?? `>=${SOFT_PCT_LABEL}`;
		const why = overCeiling
			? `${formatCompactTokens(ctxTok)} (${pct} of ${formatCompactTokens(winTok)}) reached the ${HARD_PCT_LABEL} ceiling (${SOFT_PCT_LABEL} budget = ${formatCompactTokens(budTok)})`
			: `${formatCompactTokens(ctxTok)} (${pct} of ${formatCompactTokens(winTok)}) exceeded the ${SOFT_PCT_LABEL} working budget (${formatCompactTokens(budTok)}) for ${turnsOverSoftBudget} turns without curation`;
		const action =
			event.toolName === "codemode"
				? `Prepend at the top of your codemode script (0 extra turns): await tools.compact_context(${plan.suggestedCallArg});`
				: `Call compact_context(${plan.suggestedCallArg}) before or alongside your next tool call.`;
		return {
			block: true,
			reason: `[m] Context curation required: ${why}. Cache-optimal plan (${plan.regime}): ${action}${plan.landmarks ? ` Landmarks — ${plan.landmarks}` : ""}${escalation ? " " + escalation : ""}`,
		};
	});

	// ---- Lifecycle ---------------------------------------------------------------------- //

	function installSawtoothFooter(ctx: ExtensionContext): void {
		if (!ctx.hasUI || typeof ctx.ui.setFooter !== "function") return;
		ctx.ui.setFooter((tui, theme, footerData) => {
			const refreshGit = () => {
				const now = Date.now();
				if (gitProbeInFlight || now - lastGitProbeAt < 2000) return;
				lastGitProbeAt = now;
				gitProbeInFlight = true;
				execFile("git", ["status", "--porcelain=v2", "--branch"], { cwd: ctx.sessionManager.getCwd(), timeout: 3000 }, (err, stdout) => {
					gitProbeInFlight = false;
					gitStatusCache = err ? null : parseGitStatus(stdout);
					tui.requestRender();
				});
			};
			footerGitRefresh = refreshGit;
			const unsub = footerData.onBranchChange(() => { refreshGit(); tui.requestRender(); });
			refreshGit();
			const paint: FooterPaint = (kind, text) =>
				theme.fg(kind === "dim" ? "dim" : kind === "ok" ? "success" : kind === "warn" ? "warning" : "error", text);
			return {
				dispose() {
					footerGitRefresh = null;
					unsub();
				},
				invalidate() {},
				render(width: number): string[] {
					const meta = manager ? manager.meta : createInitialMeta(ctx.model?.contextWindow ?? null);
					return renderSawtoothFooter({
						width,
						cwd: ctx.sessionManager.getCwd(),
						home: process.env.HOME || process.env.USERPROFILE || null,
						branch: footerData.getGitBranch(),
						gitStatus: gitStatusCache,
						sessionName: ctx.sessionManager.getSessionName(),
						meta,
						softRatio: SOFT_BUDGET_RATIO,
						hardRatio: HARD_GATE_RATIO,
						foldCount: observedFoldCount,
						pinCount: pagingEngine ? pagingEngine.getStats().pinnedCount : 0,
						memoryCount: ledgerCountCache,
						memoryStaleCount: ledgerStaleCountCache,
						memorySyncState: memorySyncStateCache,
						memorySyncCount: memorySyncCountCache,
						handoffPending,
						resetAdvised,
						emergencySweeps: emergencySweepCount,
						livelockActive: livelockMonitor.isLivelockWarningActive(),
						modelId: ctx.model?.id ?? null,
						modelProvider: ctx.model?.provider ?? null,
						reasoning: Boolean(ctx.model?.reasoning),
						thinkingLevel: ctx.thinkingLevel ?? null,
						providerCount: footerData.getAvailableProviderCount(),
						extensionStatuses: footerData.getExtensionStatuses(),
						paint,
					});
				},
			};
		});
	}
	let sessionDate = formatSessionDate();

	pi.on("session_start", (_event, ctx) => {
		sessionDate = formatSessionDate();
		if (recordStore) recordStore.flushIfDirty();
		manager = null;
		pagingEngine = null;
		pagingSessionDir = null;
		recordStore = null;
		recordStoreKey = null;
		lcpMeter.reset();
		resetGateState();
		// Always attempt the persisted-state load: a fresh process continuing a session
		// fires reason "startup" (not "resume"/"reload"), and skipping the disk load there
		// silently wiped folded transcripts and re-materialized the full raw history
		// (observed live: a folded ~8k-token state reset to 764k raw on restart, locking
		// the gate at 73% and paying a full uncached re-read). loadExistingState returns
		// false for genuinely new sessions (no state.json), so resetFromMessages remains
		// the correct fallback there.
		const m = ensureManager(ctx, true);
		const { projectDir, sessionId } = ensureRecordStore(ctx);
		emergencySweepCount = 0;
		handoffPending = false;
		lastAutoFrameTurn = undefined;
		// Seed lastAssistantTs from persisted session branch so process restarts after idle gaps
		// still detect expired provider prompt caches on the first resumed turn.
		try {
			const branch = ctx.sessionManager.getBranch();
			for (let i = branch.length - 1; i >= 0; i--) {
				const ent = branch[i] as { type?: string; timestamp?: string | number; message?: { role?: string; timestamp?: string | number } } | undefined;
				if (ent?.type === "message" && ent.message?.role === "assistant") {
					const rawTs = ent.timestamp ?? ent.message.timestamp;
					const parsed = typeof rawTs === "number" ? rawTs : typeof rawTs === "string" ? Date.parse(rawTs) : NaN;
					if (Number.isFinite(parsed) && parsed > 0) {
						lastAssistantTs = parsed;
						break;
					}
				}
			}
		} catch { /* ignore */ }
		transcriptPathChecked = null;
		transcriptPathExists = false;
		// v6.0 native memory store: zero external binaries, single git spawn + persisted root cache,
		// auto-migrate any legacy LEDGER.md / HANDOFF.md once, and load memories in-process.
		memStore = null;
		const memHome = memoryStoreHome();
		lastSeenSyncStampMtimeMs = -1;
		lastSeenSyncStampTs = -1;
		if (!isMemoryStoreEnabled()) {
			stopSyncStampWatcher();
			memorySyncStateCache = "off";
			memorySyncCountCache = 0;
			emitMemoryUi(ctx, {
				kind: "disabled",
				label: "○ off",
				summary: "memory store disabled via PI_SAWTOOTH_MEMORY_DISABLE=1",
			});
		} else {
			const slug = resolveProjectSlug(ctx.cwd, memHome);
			if (slug) {
				const mig = migrateLegacyProjectContinuity(ctx.cwd, projectDir, memHome);
				memStore = {
					slug,
					mems: loadProjectAndGlobalMemories(slug.slug, memHome),
					stamp: computeMemoryStoreStamp(slug.slug, memHome),
					shownIds: new Set(),
					staleNotedIds: new Set(),
					notesSent: 0,
					consecutiveToolErrors: 0,
					struggleNotesSent: 0,
					durableWritesThisSession: 0,
					repoEditsThisSession: 0,
				};
				const stamp = readMemorySyncStamp(memHome);
				memorySyncStateCache = stamp ? (stamp.ok ? "ok" : "error") : undefined;
				memorySyncCountCache = 0;
				pollMemorySyncStampUi(ctx, memHome, false);
				const syncLabel = memorySyncStateCache === "error" ? "sync error" : memorySyncStateCache === "ok" ? "sync ok" : "local";
				emitMemoryUi(ctx, {
					kind: memorySyncStateCache === "error" ? "sync_error" : "startup",
					label: memorySyncStateCache === "error" ? "✗ sync" : "● ready",
					summary: `${slug.slug} · ${memStore.mems.length} ${memStore.mems.length === 1 ? "memory" : "memories"} · ${syncLabel}`,
					details: {
						home: memHome,
						identity: slug.how,
						...(stamp?.error ? { stderr: stamp.error } : {}),
						...(mig.ledgerMigrated > 0 || mig.handoffMigrated
							? { migrated: `facts=${mig.ledgerMigrated}, handoff=${mig.handoffMigrated ? 1 : 0}` }
							: {}),
					},
				});
				startSyncStampWatcher(ctx, memHome);
				if (mig.ledgerMigrated > 0 || mig.handoffMigrated) {
					triggerBackgroundMemorySync("push", memHome);
				} else {
					triggerBackgroundMemorySync("pull", memHome);
				}
			}
		}
		refreshLedgerFooterCache(ctx.cwd, projectDir);
		const handoff = memStore ? readHandoffMemory(memStore.mems, ctx.cwd) : readHandoffPacket(projectDir, ctx.cwd);
		if (
			handoff.found &&
			(handoff.ageMs ?? Number.POSITIVE_INFINITY) < 24 * 3600 * 1000 &&
			handoff.previousSessionId !== sessionId
		) {
			handoffPending = true;
			const notice = `[m] handoff baton from ${handoff.previousSessionId ?? "prior session"} available via read_ref({id:"handoff"})`;
			m.queueNote(notice);
			if (ctx.hasUI) ctx.ui.notify(notice, "info");
		}
		if (footerEnabled) installSawtoothFooter(ctx);
	});

	function attemptAutoFrameFold(ctx: ExtensionContext, m: SawtoothBackend): void {
		const entries = m.getActiveEntries(ctx.model);
		const effBudget = computeEffectiveBudget(m.meta, entries, ctx.model);
		const plan = planAutoFrameFold(entries, computeAdaptiveMinBatchTokens(m.meta.contextWindow ?? 0), {
			resetAdvised,
			stagedThisTurn,
			turn: m.meta.turn,
			lastAutoFrameTurn,
			penaltyFactor: computeCachePenaltyFactor(ctx.model, observedBilledCacheWrite),
			headSnapshotCache: useHeadSnapshotCache(ctx.model),
			softBudgetTokens: effBudget.softBudgetTokens,
		});
		if (!plan) return;
		const summary = enrichSummaryWithFolioL2("[Auto-frame] topic shift; cold exploration span folded (lossless recall via read_ref)", entries, [plan.start, plan.end]);
		const staged = m.stageCompactionPatches([{ start: plan.start, end: plan.end, summary }], ctx.model);
		if (staged.edits.length === 0) return;
		const autoEarliestId = Math.min(...staged.edits.map((e) => e.appliedRange[0]!));
		stagedPreservedPrefixCount = entries.filter((e) => e.id < autoEarliestId).length;
		stagedThisTurn = true;
		lastAutoFrameTurn = m.meta.turn;
		resetAdvised = false;
		recordSuccessfulCuration(m.meta.turn);
		m.queueNote("[m] auto-frame folded cold exploration #" + plan.start + "..#" + plan.end + " (topic shift; " + staged.entriesBefore + "->" + staged.entriesAfter + " entries)");
	}

	pi.on("agent_end", (_event, ctx) => {
		pagingEngine?.flushCheckpointIfDirty();
		recordStore?.flushIfDirty();
		pollMemorySyncStampUi(ctx);
		if (manager) {
			try { attemptAutoFrameFold(ctx, manager); } catch { /* automation must never break a turn */ }
		}
	});

	pi.on("session_shutdown", (_event, ctx) => {
		stopSyncStampWatcher();
		if (ctx.hasUI && typeof ctx.ui.setFooter === "function") ctx.ui.setFooter(undefined);
		if (manager && !isNativeBridge(manager)) manager.saveState();
		if (pagingEngine) pagingEngine.saveCheckpoint();
		if (recordStore) recordStore.flushIfDirty();
		if (manager && manager.meta.turn >= 2) {
			try { compileHandoffBaton(ctx, manager); } catch { /* shutdown must never throw */ }
			if (memStore && memStore.repoEditsThisSession >= 2 && manager.meta.turn >= 4) {
				try {
					const active = manager.getActiveEntries(ctx.model);
					let latestFold = "";
					for (let i = active.length - 1; i >= 0; i--) {
						if (isCondensedSummaryEntry(active[i]!)) {
							latestFold = sanitizeHandoffState(entryTextPreview(active[i]!).text, 8, 160);
							break;
						}
					}
					const repo = collectRepoSnapshot(ctx.cwd);
					const touchedFiles = Array.from(
						new Set([...recentFilesWindow.flatMap((w) => w.files), ...foldedPrefixFiles]),
					).slice(0, 6);
					saveMilestoneMemory(
						memStore.slug.slug,
						memStore.slug.name,
						{
							sessionId: ctx.sessionManager.getSessionId() || "session",
							title: `Milestone (${repo.branch ?? "session"}, ${manager.meta.turn}t, ${memStore.repoEditsThisSession} edits)`,
							summary: latestFold || `Completed ${manager.meta.turn} turns with ${memStore.repoEditsThisSession} file edit(s).`,
							files: touchedFiles,
							branch: repo.branch ?? undefined,
							gitHead: repo.head ?? undefined,
						},
						ctx.cwd,
					);
				} catch { /* shutdown must never throw */ }
			}
		}
		if (memStore) {
			try { triggerBackgroundMemorySync("push"); } catch { /* shutdown must never throw */ }
		}
		memStore = null;
		manager = null;
		pagingEngine = null;
		pagingSessionDir = null;
		recordStore = null;
		recordStoreKey = null;
		ledgerCountCache = 0;
		ledgerStaleCountCache = 0;
		handoffPending = false;
		emergencySweepCount = 0;
		activeFrame = null;
		pendingFrame = null;
		lastAutoFrameTurn = undefined;
		lcpMeter.reset();
		resetGateState();
	});

	pi.on("session_tree", (_event, ctx) => {
		resetGateState();
		lcpMeter.reset();
		livelockMonitor.reset();
		emergencySweepCount = 0;
		lastAutoFrameTurn = undefined;
		activeFrame = null;
		pendingFrame = null;
		const m = ensureManager(ctx);
		if (isNativeBridge(m)) {
			m.discardStaged();
			m.syncFromSession(ctx.sessionManager, ctx.model);
		} else {
			m.resetFromMessages(getBranchMessages(ctx));
		}
	});

	pi.on("model_select", (event) => {
		if (manager) {
			recordModelSwitch(manager.meta.turn, isNativeBridge(manager));
		} else {
			justSwitchedModel = true;
			accumulatedExcessRentTokens = 0;
			prevWarmCtxTokens = 0;
			observedHeadSnapshotCache = false;
			observedBilledCacheWrite = false;
			lastSoftBudgetTokens = null;
			lastBudgetWindow = null;
		}
		manager?.configure({ contextWindow: event.model.contextWindow });
		if (manager && !isNativeBridge(manager)) manager.saveState();
	});

	pi.on("session_before_compact", (event) => {
		if (event.reason === "manual") return;
		return { cancel: true };
	});

	pi.on("session_compact", (_event, ctx) => {
		if (!manager) return;
		resetGateState();
		lcpMeter.reset();
		const compactWin = manager.meta.contextWindow ?? 0;
		livelockMonitor.onCompactionEpoch({
			turn: manager.meta.turn,
			tokensBefore: manager.meta.contextEstimate ?? manager.meta.lastContextTokens,
			softBudgetTokens: lastSoftBudgetTokens ?? Math.round(compactWin * 0.15),
			contextWindow: compactWin,
		});
		if (isNativeBridge(manager)) {
			manager.discardStaged();
			manager.syncFromSession(ctx.sessionManager, ctx.model);
			manager.queueNote("[m] compacted; transcript resynced");
		} else {
			manager.resetFromMessages(getBranchMessages(ctx));
			manager.queueNote("[m] compacted; transcript resynced");
			manager.saveState();
		}
	});

	// ---- Prompt: append one byte-stable section; no prompt replacement ------------------ //

	pi.on("before_agent_start", (event, ctx) => {
		const m = ensureManager(ctx);
		livelockMonitor.recordUserPrompt();
		if (!event.systemPromptOptions) return;
		const prevSections = event.systemPromptOptions.sections ?? {};
		installCodemodeSectionCompactor(event.systemPromptOptions, {
			...prevSections,
			date: sessionDate,
			transcript: buildTranscriptSection(m.transcriptPath),
		});
	});

	// ---- Adoption: apply the model's transcript edits before each LLM call -------------- //

	pi.on("context", (event, ctx) => {
		const m = ensureManager(ctx);
		const pe = ensurePagingEngine(m.sessionDir, ctx.cwd);
		const headSnapshotCache = useHeadSnapshotCache(ctx.model);
		const cachePriceRatio = computeEffectiveCacheDiscount(ctx.model, observedBilledCacheWrite);
		const cacheWriteMultiplier = computeCacheWriteRatio(ctx.model);
		const remTurns = remainingCalls(m.meta);

		const runPagingAndLcp = (msgs: AgentMessage[]): { messages: AgentMessage[]; changed: boolean } => {
			const win = m.meta.contextWindow ?? ctx.model?.contextWindow ?? 0;
			const effBudget = computeEffectiveBudget(m.meta, m.getActiveEntries(ctx.model), ctx.model);
			const pagingRuntime = {
				contextWindow: win,
				cachePriceRatio,
				cacheWriteMultiplier,
				headSnapshotCache,
				estimatedRemainingTurns: remTurns ?? undefined,
				turn: m.meta.turn,
				deferRentCheckpoint: true,
				thinkingBilledInPrompt: ctx.model?.provider !== "google",
				softBudgetTokens: effBudget.softBudgetTokens,
				growthPerTurn: growthEmaTokens,
				freeSweep: (() => {
					if (pendingPostCompactSweep) {
						const spec = pendingPostCompactSweep;
						pendingPostCompactSweep = null;
						return {
							coldProbability: 1.0,
							minCandidateIndex: spec.minCandidateIndex,
							reason: "post_compact_piggyback",
							hotTurnsOverride: 2,
						} satisfies FreeSweepSpec;
					}
					if (lastAssistantTs > 0 && idleSweepEvaluatedTurn !== m.meta.turn) {
						idleSweepEvaluatedTurn = m.meta.turn;
						const pCold = estimateIdleColdCacheProbability({
							idleGapMs: Math.max(0, Date.now() - lastAssistantTs),
							modelId: ctx.model?.id,
							provider: ctx.model?.provider,
							cacheWriteMultiplier,
						});
						if (pCold > 0) {
							return {
								coldProbability: pCold,
								minCandidateIndex: 0,
								reason: "idle_ttl_free_sweep",
							} satisfies FreeSweepSpec;
						}
					}
					return undefined;
				})(),
			};
			let proj = pe.projectMessages(
				msgs as unknown as Array<AgentMessage & { toolCallId?: string; toolName?: string }>,
				pagingRuntime,
			);
			if (proj.didFlush) {
				accumulatedExcessRentTokens = 0;
				appendTelemetry({
					type: "paging_flush",
					turn: m.meta.turn,
					reason: proj.gateDecision.reason,
					foldedInBatch: proj.foldedInBatch,
					reclaimedTokens: proj.reclaimedTokens,
					coldTokensB: proj.gateDecision.coldTokensB,
					suffixTokensS: proj.gateDecision.suffixTokensS,
					expectedSavings: Math.round(proj.gateDecision.expectedSavings),
					recomputePenalty: Math.round(proj.gateDecision.recomputePenalty),
				});
			}
			let didEmergencyModify = false;
			if (win > 0) {
				const estTotal = proj.gateDecision.totalTokens - proj.reclaimedTokens;
				if (estTotal >= Math.floor(win * 0.92)) {
					const emerg = pe.forceEmergencySweep(proj.messages, pagingRuntime);
					if (emerg.foldedInBatch > 0) {
						emergencySweepCount += 1;
						didEmergencyModify = true;
						proj = pe.projectMessages(
							msgs as unknown as Array<AgentMessage & { toolCallId?: string; toolName?: string }>,
							pagingRuntime,
						);
						appendTelemetry({
							type: "paging_emergency_sweep",
							turn: m.meta.turn,
							foldedInBatch: emerg.foldedInBatch,
							reclaimedTokens: emerg.reclaimedTokens,
						});
						const llEmerg = livelockMonitor.onCompactionEpoch({
							turn: m.meta.turn,
							tokensBefore: estTotal,
							softBudgetTokens: Math.round(win * SOFT_BUDGET_RATIO),
							contextWindow: win,
						});
						if (llEmerg.stage !== "healthy") {
							if (llEmerg.note) pendingLivelockNote = llEmerg.note;
							if (llEmerg.breakerGraceUntilTurn !== null) {
								graceUntilTurn = Math.max(graceUntilTurn ?? 0, llEmerg.breakerGraceUntilTurn);
							}
							appendTelemetry({
								type: llEmerg.stage === "breaker" ? "livelock_detected" : "livelock_relief",
								turn: m.meta.turn,
								consecutiveStalledEpochs: llEmerg.consecutiveStalledEpochs,
								budgetReliefTokens: llEmerg.budgetReliefTokens,
							});
						}
					}
				}
			}
			const lcp = lcpMeter.measure(proj.messages, { headSnapshotCache });
			appendTelemetry({
				type: "lcp",
				turn: m.meta.turn,
				promptTokens: lcp.promptTokens,
				lcpTokens: lcp.lcpTokens,
				hitRatio: lcp.hitRatio,
				prefixBroken: lcp.prefixBroken,
			});
			return { messages: proj.messages as unknown as AgentMessage[], changed: proj.didModify || didEmergencyModify };
		};

		if (isNativeBridge(m)) {
			// In v2 native mode, SessionManager.buildSessionProjection() owns committed context_edit
			// and compaction entries; v4 hybrid applies monotonic L3 tool-output paging on top.
			m.syncFromSession(ctx.sessionManager, ctx.model);
			const res = runPagingAndLcp(event.messages);
			return res.changed ? { messages: res.messages } : undefined;
		}
		const editCheck = m.detectAndApplyEdits(ctx.model);
		if (editCheck.applied) {
			pendingPostCompactSweep = {
				minCandidateIndex: useHeadSnapshotCache(ctx.model) ? 0 : stagedPreservedPrefixCount,
			};
			stagedPreservedPrefixCount = 0;
			pi.appendEntry<TranscriptEditEvent>(EDIT_ENTRY_TYPE, editCheck.applied);
			recordSuccessfulCuration(m.meta.turn);
			const ratioAfter = getContextFillRatio(m.meta);
			lastGateRecovery = ratioAfter !== null ? { turn: m.meta.turn, ratioAfter } : null;
			opportunisticNotices = 0;
		}
		m.syncWithSourceMessages(event.messages);
		m.flushNotes();
		m.saveState();
		const res = runPagingAndLcp(m.getActiveMessages(ctx.model));
		return { messages: res.messages };
	});

	pi.on("turn_end", (event, ctx) => {
		footerGitRefresh?.();
		const hadStagedEdit = stagedThisTurn;
		stagedThisTurn = false;
		const currentManager = manager ?? ensureManager(ctx);
		if (event.message.role !== "assistant") return;
		const assistant = event.message as AssistantMessage;

		if (isNativeBridge(currentManager)) {
			const canEmitBoundary = Array.isArray((event as Partial<TurnEndEvent>).entries);
			if (assistant.stopReason === "error") {
				currentManager.discardStaged();
				if (canEmitBoundary) {
					const dropDrafts: Array<{ type: "context_edit"; targetId: string; replacement: null }> = [];
					if (event.messageEntryId) {
						dropDrafts.push({ type: "context_edit", targetId: event.messageEntryId, replacement: null });
					}
					for (const trId of event.toolResultEntryIds ?? []) {
						dropDrafts.push({ type: "context_edit", targetId: trId, replacement: null });
					}
					if (dropDrafts.length > 0) {
						return { entries: [...event.entries, ...dropDrafts] };
					}
				}
				return;
			}
			if (assistant.stopReason === "aborted") {
				currentManager.discardStaged();
				if (canEmitBoundary) {
					return {
						entries: [
							...event.entries,
							{
								type: "custom_message",
								customType: NATIVE_METER_CUSTOM_TYPE,
								content: "[m] turn interrupted by user",
								display: false,
							},
						],
					};
				}
				return;
			}

			lastAssistantTs = Date.now();
			if ((assistant.usage?.cacheWrite ?? 0) > 0) observedBilledCacheWrite = true;
			recordTurnUsage(currentManager.meta, assistant.usage, ctx.model?.contextWindow ?? null);
			if (checkPostEditCacheToks >= 15_000) {
				if ((assistant.usage?.cacheRead ?? 0) < checkPostEditCacheToks * 0.25) {
					observedHeadSnapshotCache = true;
					currentManager.markObservedHeadSnapshotCache();
				}
				checkPostEditCacheToks = 0;
			}
			const { activeEntries, appliedEdit } = currentManager.prepareTurnEnd(ctx.model);
			if (appliedEdit) {
				checkPostEditCacheToks = stagedPreservedPrefixToks;
				stagedPreservedPrefixToks = 0;
				pendingPostCompactSweep = {
					minCandidateIndex: useHeadSnapshotCache(ctx.model) ? 0 : stagedPreservedPrefixCount,
				};
				stagedPreservedPrefixCount = 0;
				recordObservedFold(currentManager.meta.turn, appliedEdit, assistant.usage?.output ?? 0);
				recordSuccessfulCuration(currentManager.meta.turn);
				if (getContextFillRatio(currentManager.meta) !== null && getContextFillRatio(currentManager.meta)! < SOFT_BUDGET_RATIO) {
					resetAdvised = false;
				}
				const llFold = livelockMonitor.onCompactionEpoch({
					turn: currentManager.meta.turn,
					tokensBefore: appliedEdit.tokensBefore ?? currentManager.meta.lastContextTokens,
					softBudgetTokens: lastSoftBudgetTokens ?? Math.round((currentManager.meta.contextWindow ?? 0) * SOFT_BUDGET_RATIO),
					contextWindow: currentManager.meta.contextWindow ?? 0,
				});
				if (llFold.stage !== "healthy") {
					if (llFold.note) pendingLivelockNote = llFold.note;
					if (llFold.breakerGraceUntilTurn !== null) {
						graceUntilTurn = Math.max(graceUntilTurn ?? 0, llFold.breakerGraceUntilTurn);
					}
					appendTelemetry({
						type: llFold.stage === "breaker" ? "livelock_detected" : "livelock_relief",
						turn: currentManager.meta.turn,
						consecutiveStalledEpochs: llFold.consecutiveStalledEpochs,
						budgetReliefTokens: llFold.budgetReliefTokens,
					});
				}
				const ratioAfter = getContextFillRatio(currentManager.meta);
				lastGateRecovery = ratioAfter !== null ? { turn: currentManager.meta.turn, ratioAfter } : null;
				opportunisticNotices = 0;
				consecutiveColdMissTurns = 0;
			}

			const statusLine = evaluateTurnEndStatus(
				currentManager.meta,
				activeEntries,
				[activeEntries[0]?.id ?? 0, activeEntries[activeEntries.length - 1]?.id ?? (activeEntries[0]?.id ?? 0)],
				Boolean(appliedEdit),
				hadStagedEdit,
				assistant,
				ctx.model,
			);

			indexActiveDeltaEntries(ctx, currentManager, Boolean(appliedEdit));
			if (appliedEdit) recordStore?.flushIfDirty();
			const drafts = currentManager.finalizeTurnEnd(event, statusLine, appliedEdit);
			if (canEmitBoundary && drafts.length > 0) {
				return { entries: [...event.entries, ...drafts] };
			}
			return;
		}

		const legacy = currentManager;

		if (assistant.stopReason === "error") {
			legacy.markSourceMessageSkipped(assistant);
			for (const tr of event.toolResults) legacy.markSourceMessageSkipped(tr);
			if (legacy.meta.editedPending) {
				const reason = assistant.errorMessage ?? "provider rejected edited transcript";
				const reverted = legacy.revertToLastGood(reason, ctx.model);
				if (reverted) {
					pi.appendEntry<TranscriptRevertEvent>(REVERT_ENTRY_TYPE, reverted);
					if (ctx.hasUI) ctx.ui.notify(`pi-sawtooth reverted transcript: ${reason.slice(0, 120)}`, "warning");
				}
			}
			legacy.saveState();
			return;
		}

		if (assistant.stopReason === "aborted") {
			const editCheck = legacy.detectAndApplyEdits(ctx.model);
			if (editCheck.applied) {
				pi.appendEntry<TranscriptEditEvent>(EDIT_ENTRY_TYPE, editCheck.applied);
				recordSuccessfulCuration(legacy.meta.turn);
			}
			legacy.markSourceMessageSkipped(assistant);
			for (const tr of event.toolResults) legacy.markSourceMessageSkipped(tr);
			legacy.queueNote("[m] turn interrupted by user");
			legacy.flushNotes();
			legacy.saveState();
			return;
		}

		lastAssistantTs = Date.now();
		if ((assistant.usage?.cacheWrite ?? 0) > 0) observedBilledCacheWrite = true;
		recordTurnUsage(legacy.meta, assistant.usage, ctx.model?.contextWindow ?? null);
		if (checkPostEditCacheToks >= 15_000) {
			if ((assistant.usage?.cacheRead ?? 0) < checkPostEditCacheToks * 0.25) {
				observedHeadSnapshotCache = true;
			}
			checkPostEditCacheToks = 0;
		}
		legacy.markAccepted();

		const editCheck = legacy.detectAndApplyEdits(ctx.model);
		if (editCheck.applied) {
			checkPostEditCacheToks = stagedPreservedPrefixToks;
			stagedPreservedPrefixToks = 0;
			pendingPostCompactSweep = {
				minCandidateIndex: useHeadSnapshotCache(ctx.model) ? 0 : stagedPreservedPrefixCount,
			};
			stagedPreservedPrefixCount = 0;
			pi.appendEntry<TranscriptEditEvent>(EDIT_ENTRY_TYPE, editCheck.applied);
			recordObservedFold(legacy.meta.turn, editCheck.applied, assistant.usage?.output ?? 0);
			recordSuccessfulCuration(legacy.meta.turn);
			if (getContextFillRatio(legacy.meta) !== null && getContextFillRatio(legacy.meta)! < SOFT_BUDGET_RATIO) {
				resetAdvised = false;
			}
			const llLegacy = livelockMonitor.onCompactionEpoch({
				turn: legacy.meta.turn,
				tokensBefore: editCheck.applied.tokensBefore ?? legacy.meta.lastContextTokens,
				softBudgetTokens: lastSoftBudgetTokens ?? Math.round((legacy.meta.contextWindow ?? 0) * SOFT_BUDGET_RATIO),
				contextWindow: legacy.meta.contextWindow ?? 0,
			});
			if (llLegacy.stage !== "healthy") {
				if (llLegacy.note) pendingLivelockNote = llLegacy.note;
				if (llLegacy.breakerGraceUntilTurn !== null) {
					graceUntilTurn = Math.max(graceUntilTurn ?? 0, llLegacy.breakerGraceUntilTurn);
				}
				appendTelemetry({
					type: llLegacy.stage === "breaker" ? "livelock_detected" : "livelock_relief",
					turn: legacy.meta.turn,
					consecutiveStalledEpochs: llLegacy.consecutiveStalledEpochs,
					budgetReliefTokens: llLegacy.budgetReliefTokens,
				});
			}
			const ratioAfter = getContextFillRatio(legacy.meta);
			lastGateRecovery = ratioAfter !== null ? { turn: legacy.meta.turn, ratioAfter } : null;
			opportunisticNotices = 0;
			consecutiveColdMissTurns = 0;
		}

		const activeBeforeTurn = legacy.getActiveEntries(ctx.model);
		const firstId = activeBeforeTurn[0]?.id ?? legacy.meta.nextEntryId;
		const lastId = legacy.meta.nextEntryId + event.toolResults.length;
		const statusLine = evaluateTurnEndStatus(
			legacy.meta,
			activeBeforeTurn,
			[firstId, lastId],
			Boolean(editCheck.applied),
			hadStagedEdit,
			assistant,
			ctx.model,
		);
		legacy.appendTurn(assistant, event.toolResults, statusLine);
		indexActiveDeltaEntries(ctx, legacy, Boolean(editCheck.applied));
		if (editCheck.applied) recordStore?.flushIfDirty();

		if (!legacy.meta.editedPending) legacy.markAccepted();
		legacy.saveState();
	});

	// ---- Command ------------------------------------------------------------------------ //

	function compileHandoffBaton(ctx: ExtensionContext, m: SawtoothBackend, nextStep?: string): string {
		indexActiveDeltaEntries(ctx, m, true);
		const { store, projectDir, sessionId } = ensureRecordStore(ctx);
		store.flushIfDirty();
		pagingEngine?.flushCheckpointIfDirty();
		const entries = loadMergedLedgerEntries(ctx.cwd, projectDir);
		const musts = entries.filter((e) => e.kind === "MUST");
		const deadEnds = entries.filter(
			(e) => e.kind === "DEAD_END" && verifyLedgerEntry(e, ctx.cwd).status === "VERIFIED-CURRENT",
		);
		const active = m.getActiveEntries(ctx.model);
		let latestSummaryIdx = -1;
		for (let i = active.length - 1; i >= 0; i--) {
			if (isCondensedSummaryEntry(active[i]!)) {
				latestSummaryIdx = i;
				break;
			}
		}
		const latestSummary = latestSummaryIdx >= 0 ? active[latestSummaryIdx] : undefined;
		const state =
			latestSummary != null
				? sanitizeHandoffState(entryTextPreview(latestSummary).text, 10, 160)
				: `Active entries: ${active.length}; turns: ${m.meta.turn}; folds: ${m.meta.transcriptEdits}`;
		const tailSlice = latestSummaryIdx >= 0 ? active.slice(latestSummaryIdx + 1) : active;
		const recentActivity: string[] = [];
		for (const entry of tailSlice) {
			const role = entry.record.role;
			if (role !== "user" && role !== "assistant") continue;
			if (isCondensedSummaryEntry(entry)) continue;
			const rawText = entryTextPreview(entry).text;
			const cleanedLines = rawText
				.split("\n")
				.map((l) => l.trim())
				.filter((l) => l.length > 0 && !l.startsWith("[m] t") && !l.startsWith("[sawtooth"));
			if (cleanedLines.length === 0) continue;
			const firstLine = cleanedLines[0]!;
			if (role === "user" && /^\/(?:handoff|memory\s+handoff)\b/i.test(firstLine)) continue;
			const snippet = truncateHandoffLine(cleanedLines.slice(0, 2).join(" "), 140);
			if (snippet) recentActivity.push(`[${role} #${entry.id}] ${snippet}`);
		}
		const repo = collectRepoSnapshot(ctx.cwd);
		const packetInput = {
			sessionId,
			createdAt: new Date().toISOString().slice(0, 19) + "Z",
			repo,
			musts,
			state,
			stateIsPriorFold: latestSummary != null && recentActivity.length > 0,
			recentActivity: recentActivity.slice(-6),
			deadEnds,
			nextStep,
		};
		if (memStore) {
			const saved = saveHandoffMemory(memStore.slug.slug, memStore.slug.name, packetInput, ctx.cwd);
			refreshMemStoreIfChanged(true);
			memorySyncStateCache = "dirty";
			triggerBackgroundMemorySync("push");
			emitMemoryUi(ctx, {
				kind: "handoff",
				label: saved.outcome === "saved" ? "↑ handoff" : "= dup",
				summary: "saved session baton",
				details: { ...(saved.path ? { path: saved.path } : {}), ...(saved.archived.length > 0 ? { archived: saved.archived.join(", ") } : {}) },
			});
			return saved.path ?? `memory:${memStore.slug.slug}/${saved.id}`;
		}
		return writeHandoffPacket(projectDir, packetInput);
	}
	pi.registerCommand("handoff", {
		description: "Compile <=40-line repo-verified handoff baton into memory store (also written automatically on shutdown)",
		handler: async (args, ctx) => {
			const m = ensureManager(ctx);
			const handoffPath = compileHandoffBaton(ctx, m, args.trim() || undefined);
			resetAdvised = false;
			if (ctx.hasUI) ctx.ui.notify(`Wrote handoff baton to ${handoffPath} (read_ref({id:"handoff"}) in next session).`, "info");
		},
	});
	pi.registerCommand("ledger", {
		description: "Inspect or search repo-verified project facts (status|search <query>)",
		handler: async (args, ctx) => {
			const { projectDir } = ensureRecordStore(ctx);
			const sourceLabel = memStore ? `memory:${memStore.slug.slug}` : resolveLedgerPath(ctx.cwd, projectDir);
			const trimmed = args.trim();
			const merged = loadMergedLedgerEntries(ctx.cwd, projectDir);
			if (trimmed.toLowerCase().startsWith("search ")) {
				const q = trimmed.slice(7).trim();
				const hits = searchLedgerEntries(merged, ctx.cwd, q, 5);
				const msg =
					hits.length > 0
						? hits.map((h) => `[${h.entry.kind}] [${h.status}] ${h.entry.quote ?? h.entry.choice ?? h.entry.tried ?? ""}`).join("\n")
						: `No ledger matches for ${JSON.stringify(q)}.`;
				if (ctx.hasUI) ctx.ui.notify(msg, "info");
				return;
			}
			refreshLedgerFooterCache(ctx.cwd, projectDir);
			if (merged.length === 0) {
				if (ctx.hasUI) ctx.ui.notify(`Project ledger (${sourceLabel}): 0 entries.`, "info");
				return;
			}
			let stale = 0;
			for (const e of merged) if (verifyLedgerEntry(e, ctx.cwd).status === "STALE") stale++;
			const verified = merged.length - stale;
			if (ctx.hasUI) {
				ctx.ui.notify(`Project ledger (${sourceLabel}): ${merged.length} entries (${verified} current, ${stale} stale).`, "info");
			}
		},
	});
	pi.registerCommand("memory", {
		description:
			"Native memory store (/memory status|doctor | list [--stale|--global|--archive] | show <id> | save [--global] [--file p#sym] [--tags a,b] <text> | archive|restore <id> | prune [--apply] | handoff [next] | migrate [sid] | init [remote] | sync | ui off|events|all)",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const notify = (msg: string, level: "info" | "warning" = "info"): void => {
				if (ctx.hasUI) ctx.ui.notify(msg, level);
			};
			if (/^ui(?:\s|$)/i.test(trimmed)) {
				const mode = trimmed.slice(2).trim().toLowerCase();
				if (mode === "off" || mode === "events" || mode === "all") {
					memoryUiVerbosity = mode;
					notify(`memory UI verbosity: ${memoryUiVerbosity}`);
				} else {
					notify(`memory UI verbosity: ${memoryUiVerbosity} (usage: /memory ui off|events|all)`);
				}
				return;
			}
			if (/^init(?:\s|$)/i.test(trimmed)) {
				const remoteUrl = trimmed.slice(4).trim() || undefined;
				const res = initMemoryGitSync(remoteUrl);
				refreshMemStoreIfChanged(true);
				memorySyncStateCache = res.ok ? "ok" : "error";
				memorySyncCountCache = 0;
				pollMemorySyncStampUi(ctx, memoryStoreHome(), false);
				emitMemoryUi(ctx, {
					kind: res.ok ? "sync" : "sync_error",
					label: res.ok ? "↻ init" : "✗ sync",
					summary: res.message,
					...(res.remote ? { details: { remote: res.remote } } : {}),
				});
				notify(`memory git init: ${res.message}`, res.ok ? "info" : "warning");
				return;
			}
			if (/^sync(?:\s|$)/i.test(trimmed)) {
				const res = syncMemoryNow();
				refreshMemStoreIfChanged(true);
				memorySyncStateCache = res.ok ? "ok" : "error";
				memorySyncCountCache = 0;
				pollMemorySyncStampUi(ctx, memoryStoreHome(), false);
				emitMemoryUi(ctx, {
					kind: res.ok ? "sync" : "sync_error",
					label: res.ok ? "↻ sync" : "✗ sync",
					summary: res.message,
					...(res.remote ? { details: { remote: res.remote } } : {}),
				});
				notify(`memory sync: ${res.message}`, res.ok ? "info" : "warning");
				return;
			}
			if (/^handoff(?:\s|$)/i.test(trimmed)) {
				const m = ensureManager(ctx);
				const handoffPath = compileHandoffBaton(ctx, m, trimmed.slice(7).trim() || undefined);
				resetAdvised = false;
				notify(`Wrote handoff baton to ${handoffPath} (read_ref({id:"handoff"}) in next session).`);
				return;
			}
			if (/^save(?:\s|$)/i.test(trimmed)) {
				const rest = trimmed.slice(4).trim();
				const tokens = rest.split(/\s+/);
				let isGlobal = false;
				const files: string[] = [];
				const tags: string[] = [];
				let slot: string | undefined;
				let memScope: string | undefined;
				let category: MemoryCategory | undefined;
				const textParts: string[] = [];
				for (let i = 0; i < tokens.length; i++) {
					const tok = tokens[i]!;
					if (tok === "--global" || tok === "-g") isGlobal = true;
					else if ((tok === "--file" || tok === "-f") && i + 1 < tokens.length) files.push(tokens[++i]!);
					else if ((tok === "--tags" || tok === "-t") && i + 1 < tokens.length) tags.push(...tokens[++i]!.split(","));
					else if (tok === "--slot" && i + 1 < tokens.length) slot = tokens[++i]!;
					else if (tok === "--scope" && i + 1 < tokens.length) memScope = tokens[++i]!;
					else if ((tok === "--category" || tok === "-c") && i + 1 < tokens.length) {
						const rawCat = tokens[++i]!.toLowerCase();
						if (rawCat === "user" || rawCat === "feedback" || rawCat === "project" || rawCat === "reference") category = rawCat;
					}
					else textParts.push(tok);
				}
				const text = textParts.join(" ").trim();
				if (!text) {
					notify("Usage: /memory save [--global] [--category user|feedback|project|reference] [--file path#sym] [--tags a,b] [--slot k] [--scope s] <text>", "warning");
					return;
				}
				const res = saveHumanMemory({
					text,
					files,
					tags,
					slot,
					scope: memScope,
					category,
					global: isGlobal,
					cwd: ctx.cwd,
					session: ctx.sessionManager.getSessionId() || undefined,
				});
				if (res.outcome === "blocked_secret") {
					notify(`Blocked save — secret scanner matched: ${(res.secretRules ?? []).join(", ")}`, "warning");
					return;
				}
				if (res.outcome === "error") {
					notify(`Failed to save memory: ${res.error ?? "unknown error"}`, "warning");
					return;
				}
				refreshMemStoreIfChanged(true);
				const { projectDir } = ensureRecordStore(ctx);
				refreshLedgerFooterCache(ctx.cwd, projectDir);
				if (res.outcome === "saved") {
					memorySyncStateCache = "dirty";
					triggerBackgroundMemorySync("push");
				}
				emitMemoryUi(ctx, {
					kind: res.outcome === "saved" ? "save" : "dup",
					label: res.outcome === "saved" ? "↑ saved" : "= dup",
					summary: `${isGlobal ? "GLOBAL" : "NOTE"} · "${singleLine(text, 72)}"`,
					details: { id: res.id, slug: res.slug, ...(files.length ? { files: files.join(", ") } : {}) },
				});
				notify(`Memory ${res.outcome}: ${res.id} (${res.slug})`);
				return;
			}
			if (/^show(?:\s|$)/i.test(trimmed)) {
				const needle = trimmed.slice(4).trim();
				if (!needle) {
					notify("Usage: /memory show <id-or-prefix>", "warning");
					return;
				}
				const allMems = memStore ? loadProjectAndGlobalMemories(memStore.slug.slug, undefined, true) : [];
				const found = findMemoryById(allMems, needle);
				if (found.ambiguous) {
					notify(`Ambiguous ID "${needle}": ${found.ambiguous.join(", ")}`, "warning");
					return;
				}
				if (!found.mem) {
					notify(`Memory "${needle}" not found.`, "warning");
					return;
				}
				notify(formatMemoryDetail(found.mem, ctx.cwd));
				return;
			}
			if (/^archive(?:\s|$)/i.test(trimmed)) {
				const needle = trimmed.slice(7).trim();
				if (!needle || !memStore) {
					notify("Usage: /memory archive <id-or-prefix>", "warning");
					return;
				}
				const res = archiveMemoryById(needle, memStore.slug.slug);
				refreshMemStoreIfChanged(true);
				const { projectDir } = ensureRecordStore(ctx);
				refreshLedgerFooterCache(ctx.cwd, projectDir);
				if (res.ok) {
					memorySyncStateCache = "dirty";
					triggerBackgroundMemorySync("push");
				}
				notify(res.message, res.ok ? "info" : "warning");
				return;
			}
			if (/^restore(?:\s|$)/i.test(trimmed)) {
				const needle = trimmed.slice(7).trim();
				if (!needle || !memStore) {
					notify("Usage: /memory restore <id-or-prefix>", "warning");
					return;
				}
				const res = restoreMemoryById(needle, memStore.slug.slug);
				refreshMemStoreIfChanged(true);
				const { projectDir } = ensureRecordStore(ctx);
				refreshLedgerFooterCache(ctx.cwd, projectDir);
				if (res.ok) {
					memorySyncStateCache = "dirty";
					triggerBackgroundMemorySync("push");
				}
				notify(res.message, res.ok ? "info" : "warning");
				return;
			}
			if (/^candidates(?:\s|$)/i.test(trimmed)) {
				if (!memStore) {
					notify("Memory store is disabled.", "warning");
					return;
				}
				const sub = trimmed.slice(10).trim();
				if (/^promote\s+/i.test(sub)) {
					const cid = sub.slice(7).trim();
					const pr = promoteMemoryCandidate(memStore.slug.slug, cid, ctx.cwd);
					if (pr.ok) {
						refreshMemStoreIfChanged(true);
						const { projectDir } = ensureRecordStore(ctx);
						refreshLedgerFooterCache(ctx.cwd, projectDir);
						memorySyncStateCache = "dirty";
						triggerBackgroundMemorySync("push");
					}
					notify(pr.message, pr.ok ? "info" : "warning");
					return;
				}
				if (/^dismiss\s+/i.test(sub)) {
					const cid = sub.slice(7).trim();
					const dr = dismissMemoryCandidate(memStore.slug.slug, cid);
					notify(dr.message, dr.ok ? "info" : "warning");
					return;
				}
				const cands = loadMemoryCandidates(memStore.slug.slug);
				if (cands.length === 0) {
					notify("No staged memory candidates (state/candidates.json is empty).");
					return;
				}
				const lines = [
					`Staged memory candidates (${cands.length}) — /memory candidates promote <id> | dismiss <id>:`,
					...cands.slice(0, 12).map((c) => `  - [${c.id}] [${c.category}/${c.kind}] ${sanitizeMemoryLine(c.text, 84)}`),
				];
				notify(lines.join("\n"));
				return;
			}
			if (/^doctor(?:\s|$)/i.test(trimmed)) {
				const rep = diagnoseMemoryStore(ctx.cwd, memoryStoreHome());
				notify(formatMemoryDoctorReport(rep), rep.ok ? "info" : "warning");
				return;
			}
			if (/^verify(?:\s|$)/i.test(trimmed)) {
				if (!memStore) {
					notify("Memory store is disabled.", "warning");
					return;
				}
				const rest = trimmed.slice(6).trim();
				const force = /--force\b/i.test(rest);
				const all = /--all\b/i.test(rest);
				const fileMatch = /--file\s+(\S+)/i.exec(rest);
				const overrideFiles = fileMatch ? [fileMatch[1]!] : undefined;
				const needle = rest.replace(/--(force|all)\b/gi, "").replace(/--file\s+\S+/gi, "").trim();
				const targets = all
					? memStore.mems.filter((m) => {
							const st = verifyMemory(m, ctx.cwd);
							return st === "MODIFIED-SYMBOL-PRESENT" || st === "STALE";
						})
					: (() => {
							if (!needle) return [];
							const f = findMemoryById(memStore.mems, needle);
							return f.mem ? [f.mem] : [];
						})();
				if (targets.length === 0) {
					notify(all ? "No drifted (~sym) or stale memories to verify." : "Usage: /memory verify <id> | --all [--force] [--file p#sym]", "warning");
					return;
				}
				const results = targets.map((m) => refreshMemoryProvenance(m, ctx.cwd, { force, overrideFiles }));
				refreshMemStoreIfChanged(true);
				const { projectDir } = ensureRecordStore(ctx);
				refreshLedgerFooterCache(ctx.cwd, projectDir);
				if (results.some((r) => r.ok && r.action !== "unchanged" && r.action !== "skipped")) {
					memorySyncStateCache = "dirty";
					triggerBackgroundMemorySync("push");
				}
				notify(results.map((r) => r.message).join("\n"), results.every((r) => r.ok) ? "info" : "warning");
				return;
			}
			if (/^prune(?:\s|$)/i.test(trimmed)) {
				if (!memStore) {
					notify("Memory store is disabled.", "warning");
					return;
				}
				const apply = /--apply\b/i.test(trimmed);
				const unvMatch = /--unverified-days\s+(\d+)/i.exec(trimmed);
				const unverifiedDays = unvMatch ? Number.parseInt(unvMatch[1]!, 10) : undefined;
				const rep = auditAndPruneMemories(memStore.slug.slug, ctx.cwd, { apply, unverifiedDays });
				if (apply && rep.archivedIds.length > 0) {
					refreshMemStoreIfChanged(true);
					const { projectDir } = ensureRecordStore(ctx);
					refreshLedgerFooterCache(ctx.cwd, projectDir);
					memorySyncStateCache = "dirty";
					triggerBackgroundMemorySync("push");
				}
				const unvNote = rep.staleUnverifiedFacts > 0 ? `, unverified_aging=${rep.staleUnverifiedFacts}` : "";
				const summary = `Prune (${apply ? "APPLIED" : "dry-run"}) | scanned=${rep.scanned} (verified=${rep.verifiedCurrent}, sym=${rep.modifiedSymbolPresent}, unverified=${rep.unverified}) | candidates=${rep.candidates.length} (stale=${rep.staleFacts}, dup=${rep.supersededDuplicates}, aging=${rep.agingSessions}${unvNote})${apply ? ` | archived=${rep.archivedIds.length}` : " — pass --apply to archive (reversible)"}`;
				const candLines = rep.candidates.slice(0, 8).map((c) => `  - [${c.reason}] ${c.id}: ${sanitizeMemoryLine(c.title, 72)}`);
				notify([summary, ...candLines].join("\n"));
				return;
			}
			if (/^migrate(?:\s|$)/i.test(trimmed)) {
				const targetSid = trimmed.slice(7).trim() || ctx.sessionManager.getSessionId() || "";
				if (!targetSid) {
					notify("Usage: /memory migrate <sessionId>", "warning");
					return;
				}
				const res = migrateSessionToMemory({
					sessionId: targetSid,
					agentDir: getAgentDir(),
					cwd: targetSid === ctx.sessionManager.getSessionId() ? ctx.cwd : undefined,
				});
				refreshMemStoreIfChanged(true);
				const { projectDir } = ensureRecordStore(ctx);
				refreshLedgerFooterCache(ctx.cwd, projectDir);
				if (res.ok && (res.handoffSaved > 0 || res.factsSaved > 0 || res.milestonesSaved > 0)) {
					triggerBackgroundMemorySync("push");
				}
				notify(res.message, res.ok ? "info" : "warning");
				return;
			}
			if (/^list(?:\s|$)/i.test(trimmed)) {
				refreshMemStoreIfChanged();
				const showArchive = /--archive\b/i.test(trimmed);
				const onlyStale = /--stale\b/i.test(trimmed);
				const onlyGlobal = /--global\b/i.test(trimmed);
				let mems = memStore
					? showArchive
						? loadProjectAndGlobalMemories(memStore.slug.slug, undefined, true).filter((m) => m.archived)
						: memStore.mems
					: [];
				if (onlyGlobal) mems = mems.filter((m) => m.slugDir === "_global");
				if (onlyStale) mems = mems.filter((m) => verifyMemory(m, ctx.cwd) === "STALE");
				if (mems.length === 0) {
					notify("memory: 0 matching memories for this workspace.");
					return;
				}
				const lines = mems.slice(0, 15).map((mem) => {
					const v = formatMemoryStatusBadge(mem, verifyMemory(mem, ctx.cwd));
					const scopeTag = mem.slugDir === "_global" ? "[global] " : "";
					const archTag = mem.archived ? "[archived] " : "";
					return `${archTag}${scopeTag}[${mem.type}] [${v}] ${sanitizeMemoryLine(mem.title, 84)} (${mem.id})`;
				});
				if (mems.length > 15) lines.push(`… (+${mems.length - 15} more)`);
				notify(lines.join("\n"));
				return;
			}
			refreshMemStoreIfChanged();
			const st = getMemorySyncStatus();
			const slugLabel = memStore ? `${memStore.slug.slug} (${memStore.slug.how})` : "disabled";
			let verified = 0;
			let symbolMod = 0;
			let unverified = 0;
			let stale = 0;
			let sessions = 0;
			for (const mem of memStore?.mems ?? []) {
				if (mem.type === "session") sessions++;
				const v = verifyMemory(mem, ctx.cwd);
				if (v === "VERIFIED-CURRENT") verified++;
				else if (v === "MODIFIED-SYMBOL-PRESENT") symbolMod++;
				else if (v === "UNVERIFIED") unverified++;
				else stale++;
			}
			if (!memStore) {
				memorySyncStateCache = "off";
				memorySyncCountCache = 0;
			} else if (st.lastSyncOk === false) {
				memorySyncStateCache = "error";
				memorySyncCountCache = 0;
			} else if (st.dirtyCount > 0) {
				memorySyncStateCache = "dirty";
				memorySyncCountCache = st.dirtyCount;
			} else if (st.ahead > 0) {
				memorySyncStateCache = "ahead";
				memorySyncCountCache = st.ahead;
			} else if (st.behind > 0) {
				memorySyncStateCache = "behind";
				memorySyncCountCache = st.behind;
			} else {
				memorySyncStateCache = "ok";
				memorySyncCountCache = 0;
			}
			const errPart = st.lastError ? `, lastErr=${singleLine(st.lastError, 80)}` : "";
			const syncDesc = !st.gitInitialized
				? "git-sync: off (run /memory init <git-remote-url> for multi-machine sync)"
				: `git-sync: ${st.remote ?? "local-only"} (branch=${st.branch ?? "?"}, dirty=${st.dirtyCount}, ahead=${st.ahead}, behind=${st.behind}${errPart})`;
			const sessPart = sessions > 0 ? `, sessions=${sessions}` : "";
			notify(
				`memory (${st.home}) | slug=${slugLabel} | loaded=${memStore?.mems.length ?? 0} (verified=${verified}, sym=${symbolMod}, unverified=${unverified}, stale=${stale}${sessPart}) | ${syncDesc}`,
				"info",
			);
		},
	});
	pi.registerCommand("frame", {
		description:
			"Scoped exploration frame: /frame <label> opens; /frame return <finding> folds it cache-safely; /frame status|cancel",
		handler: async (args, ctx) => {
			const m = ensureManager(ctx);
			const trimmed = args.trim();
			const notify = (msg: string): void => {
				if (ctx.hasUI) ctx.ui.notify(msg, "info");
			};
			if (!trimmed || /^status\b/i.test(trimmed)) {
				notify(
					activeFrame
						? `frame open: ${activeFrame.label} (from #${activeFrame.startId})`
						: pendingFrame
							? `frame pending fold: #${pendingFrame.start}..#${pendingFrame.end}`
							: "no active frame",
					);
				return;
			}
			if (/^cancel\b/i.test(trimmed)) {
				activeFrame = null;
				pendingFrame = null;
				notify("frame cancelled");
				return;
			}
			if (/^return\b/i.test(trimmed)) {
				if (!activeFrame) {
					notify("no open frame; use /frame <label> first");
					return;
				}
				const finding = trimmed.replace(/^return\s*/i, "").trim();
				const startId = activeFrame.startId;
				const endId = m.meta.nextEntryId - 1;
				const label = activeFrame.label;
				activeFrame = null;
				if (endId < startId) {
					notify(`frame "${label}" closed (empty span)`);
					return;
				}
				const summary = `[Frame: ${label}] ${finding || "(no finding recorded)"}`;
				const entries = m.getActiveEntries(ctx.model);
				if (decideFrameFold(entries, startId, endId)) {
					const staged = m.stageCompactionPatches([{ start: startId, end: endId, summary }], ctx.model);
					const frameEarliestId = staged.edits.length > 0 ? Math.min(...staged.edits.map((e) => e.appliedRange[0]!)) : startId;
					stagedPreservedPrefixCount = entries.filter((e) => e.id < frameEarliestId).length;
					stagedThisTurn = true;
					recordSuccessfulCuration(m.meta.turn);
					notify(
						`frame "${label}" folded #${startId}..#${endId} (${staged.entriesBefore}->${staged.entriesAfter} entries); applies next turn`,
						);
				} else {
					pendingFrame = { start: startId, end: endId, summary };
					m.queueNote(`[m] frame "${label}" queued (#${startId}..#${endId}); folds at next batch boundary`);
					notify(`frame "${label}" queued; still hot — folds at next batch boundary`);
				}
				return;
			}
			activeFrame = { startId: m.meta.nextEntryId, label: trimmed.slice(0, 80) };
			notify(`frame open: ${activeFrame.label} (from #${activeFrame.startId}); /frame return <finding> to close`);
		},
	});
	pi.registerCommand("footer", {
		description: "Toggle sawtooth footer (off restores stock pi footer)",
		handler: async (_args, ctx) => {
			footerEnabled = !footerEnabled;
			if (footerEnabled) installSawtoothFooter(ctx);
			else if (ctx.hasUI && typeof ctx.ui.setFooter === "function") ctx.ui.setFooter(undefined);
			if (ctx.hasUI) ctx.ui.notify(footerEnabled ? "Sawtooth footer enabled" : "Stock footer restored", "info");
		},
	});
	pi.registerCommand("transcript", {
		description: "Editable context log (status|edit|revert|reset)",
		handler: async (args, ctx) => {
			const [rawSub] = args.trim().split(/\s+/);
			switch ((rawSub ?? "").toLowerCase()) {
				case "":
				case "status": {
					const m = manager ?? ensureManager(ctx);
					const active = m.getActiveEntries(ctx.model);
					const idSpan: [number, number] | null =
						active.length > 0 ? [active[0]!.id, active[active.length - 1]!.id] : null;
					const modeTag = isNativeBridge(m) ? "native-v2 (SessionManager DAG)" : "legacy-v1 (shadow JSONL)";
					ctx.ui.notify(
						[
							`Transcript [${modeTag}]: ${m.transcriptPath}`,
							`Entries: ${active.length} active (${m.getLogRecordCount()} lines) · edits: ${m.meta.transcriptEdits} · reverts: ${m.meta.transcriptReverts} · turns>=15%: ${turnsOverSoftBudget}/${OVER_BUDGET_GRACE_TURNS}`,
							`Telemetry: ${formatFullMeterLine(m.meta)}`,
							`Model meter: ${formatMeterWithFill(m.meta, { idSpan, turnsOverSoftBudget })}`,
						].join("\n"),
						"info",
					);
					return;
				}
				case "edit": {
					if (!ctx.hasUI) {
						ctx.ui.notify("/transcript edit requires an interactive UI.", "warning");
						return;
					}
					const m = manager ?? ensureManager(ctx);
					if (isNativeBridge(m)) {
						ctx.ui.notify("Native v2 stores context_edit nodes directly in the Pi session tree; use compact_context or /tree.", "info");
						return;
					}
					const current = existsSync(m.transcriptPath) ? readFileSync(m.transcriptPath, "utf8") : "";
					const edited = await ctx.ui.editor(`Edit ${m.transcriptPath}`, current);
					if (edited === undefined || edited === current) return;
					writeFileSync(m.transcriptPath, edited, "utf8");
					const res = m.detectAndApplyEdits(ctx.model);
					if (res.applied) {
						pi.appendEntry<TranscriptEditEvent>(EDIT_ENTRY_TYPE, editCheckApplied(res.applied));
						recordSuccessfulCuration(m.meta.turn);
						m.saveState();
						ctx.ui.notify(`Applied edit (${res.applied.itemsBefore} → ${res.applied.itemsAfter} items).`, "info");
					} else if (res.errorNote) {
						ctx.ui.notify(res.errorNote, "error");
					}
					return;
				}
				case "revert": {
					const m = manager ?? ensureManager(ctx);
					if (isNativeBridge(m)) {
						ctx.ui.notify("Native v2 edits are tree nodes in SessionManager; use /tree to branch before an edit.", "info");
						return;
					}
					const reverted = m.revertToLastGood("manual /transcript revert", ctx.model);
					if (reverted) {
						pi.appendEntry<TranscriptRevertEvent>(REVERT_ENTRY_TYPE, reverted);
						ctx.ui.notify(`Reverted transcript (${reverted.itemsRestored} items).`, "info");
					} else {
						ctx.ui.notify("No last-good snapshot available.", "warning");
					}
					return;
				}
				case "reset": {
					const m = manager ?? ensureManager(ctx);
					if (isNativeBridge(m)) {
						m.discardStaged();
						m.syncFromSession(ctx.sessionManager, ctx.model);
						resetGateState();
						ctx.ui.notify(`Resynced native v2 projection (${m.getActiveEntries(ctx.model).length} active entries).`, "info");
						return;
					}
					const branch = getBranchMessages(ctx);
					m.resetFromMessages(branch);
					resetGateState();
					ctx.ui.notify(`Reset transcript.jsonl (${branch.length} messages).`, "info");
					return;
				}
				default:
					ctx.ui.notify("Usage: /transcript [status|edit|revert|reset]", "warning");
			}
		},
	});
}

function editCheckApplied(applied: TranscriptEditEvent): TranscriptEditEvent {
	return applied;
}

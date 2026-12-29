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





import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";



import { Text } from "@earendil-works/pi-tui";
import { isMutatingShellCommand, LivelockProgressMonitor } from "./livelock.ts";


import { hasNativeBranchEdits, NativeSessionBridge } from "./session-bridge.ts";
import { buildStructuralStub, STRUCTURAL_OUTLIER_CHARS, STRUCTURAL_STUB_MIN_CHARS } from "./structural-stub.ts";

import { computeEoqSoftBudget, enrichSummaryWithFolioL2, estimateLandingTokens, extractFolioL2Manifest, findUnverifiedSummaryPaths, findUnverifiedSummarySymbols, reduceBulkyCodemodeOutput, reduceBulkyShellOutput, shouldFoldOnColdCacheWritePremium, shouldTriggerSkiRental } from "./v3-mechanisms.ts";
import { appendLedgerEntries, collectRepoSnapshot, compileHandoffPacket, computeFileProvenance, entryToBlock, evaluateSessionResetSignal, parseLedger, readHandoffPacket, resolveLedgerPath, sanitizeHandoffState, searchLedger, serializeLedger, verifyLedgerEntry, writeHandoffPacket } from "./project-ledger.ts";
import { extractRepoFileTokens, ProjectRecordStore, resolveProjectStorageDir, sanitizeForIndex, tokenizeCodeQuery } from "./project-record.ts";
import { applyHsaEmptyWrapper, computeAdaptiveMinBatchTokens, computeHotStartIndex, evaluateBatchPagingGate, evaluateLazySweepGate, getMessageFingerprint, normalizeRepoPath, OwnCacheLcpMeter, VirtualPagingEngine } from "./v4-paging.ts";

import { getMemorySyncStatus, initMemoryGitSync, syncMemoryNow } from "./memory-sync.ts";
import { MEM_UI_ENTRY_TYPE, renderMemoryUiLines, type MemoryUiEvent } from "./memory-ui.ts";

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


import { createSawtoothState } from "./sawtooth/state.ts";







export { planAutoFrameFold, type AutoFrameOptions } from "./planner.ts";


import { registerReadRefTool, registerCompactContextTool } from "./sawtooth/tools.ts";
import { registerTranscriptEvents } from "./sawtooth/transcript-events.ts";
import { registerSessionEvents } from "./sawtooth/session-events.ts";
import { registerContextEvents } from "./sawtooth/context-events.ts";
import { registerCommands } from "./sawtooth/commands.ts";
export { isCompactingToolCall, buildTranscriptSection } from "./sawtooth/tools.ts";
export { formatMeterWithFill } from "./meter.ts";
export type { FormatMeterOptions } from "./meter.ts";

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
	const sst = createSawtoothState();
	sst.appendUiEntry = (type, data) => pi.appendEntry(type, data);	registerReadRefTool(pi, sst);
	registerCompactContextTool(pi, sst);
	registerTranscriptEvents(pi, sst);
	registerSessionEvents(pi, sst);
	registerContextEvents(pi, sst);
	registerCommands(pi, sst);


}

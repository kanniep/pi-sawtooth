import type { FSWatcher } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FooterGitStatus } from "../footer.ts";
import type { ResetCommand } from "../project-ledger.ts";
import { LivelockProgressMonitor } from "../livelock.ts";
import { OwnCacheLcpMeter } from "../v4-paging.ts";
import type { VirtualPagingEngine } from "../v4-paging.ts";
import type { MemoryUiVerbosity } from "../memory-ui.ts";
import { formatSessionDate } from "../prompt-hygiene.ts";
import type { ProjectRecordStore } from "../project-record.ts";
import type { MemoryEntry, ProjectSlug } from "../memory-store.ts";
import type { NativeSessionBridge } from "../session-bridge.ts";
import type { TranscriptManager } from "../transcript.ts";
import { createDupGuard, type DupGuardState } from "./dup-guard.ts";

export type SawtoothBackend = NativeSessionBridge | TranscriptManager;

export function isNativeBridge(b: SawtoothBackend): b is NativeSessionBridge {
	return "isNativeV2" in b && b.isNativeV2 === true;
}

/** Shared mutable session state for the sawtooth extension (all clusters). */
export interface SawtoothState {
	memoryUiVerbosity: MemoryUiVerbosity;
	memorySyncStateCache: "ok" | "dirty" | "ahead" | "behind" | "error" | "off" | undefined;
	memorySyncCountCache: number;
	lastSeenSyncStampMtimeMs: number;
	lastSeenSyncStampTs: number;
	syncStampWatcher: FSWatcher | null;
	syncWatchCtx: ExtensionContext | null;
	memFooterRefreshTimer: ReturnType<typeof setTimeout> | null;
	manager: SawtoothBackend | null;
	appendUiEntry: ((type: string, data?: unknown) => void) | null;
	pagingEngine: VirtualPagingEngine | null;
	footerEnabled: boolean;
	observedFoldCount: number;
	gitStatusCache: FooterGitStatus | null;
	gitProbeInFlight: boolean;
	lastGitProbeAt: number;
	footerGitRefresh: (() => void) | null;
	pagingSessionDir: string | null;
	recordStore: ProjectRecordStore | null;
	recordStoreKey: string | null;
	lastIndexedEntryId: number;
	recentCommands: ResetCommand[];
	recentFilesWindow: Array<{ turn: number; files: string[] }>;
	foldedPrefixFiles: Set<string>;
	lastResetSignalTurn: number | undefined;
	ledgerCountCache: number;
	ledgerStaleCountCache: number;
	handoffPending: boolean;
	memStore: { slug: ProjectSlug; mems: MemoryEntry[]; stamp: string; shownIds: Set<string>; staleNotedIds: Set<string>; notesSent: number; consecutiveToolErrors: number; struggleNotesSent: number; durableWritesThisSession: number; repoEditsThisSession: number; } | null;
	lastExternalMemSyncAt: number;
	transcriptPathChecked: string | null;
	transcriptPathExists: boolean;
	resetAdvised: boolean;
	emergencySweepCount: number;
	lcpMeter: OwnCacheLcpMeter;
	livelockMonitor: LivelockProgressMonitor;
	pendingLivelockNote: string | null;
	stagedThisTurn: boolean;
	activeFrame: { startId: number; label: string } | null;
	pendingFrame: { start: number; end: number; summary: string } | null;
	lastAutoFrameTurn: number | undefined;
	turnsOverSoftBudget: number;
	graceUntilTurn: number | null;
	consecutiveBlockedTurns: number;
	lastBlockedTurn: number | null;
	lastGateRecovery: { turn: number; ratioAfter: number } | null;
	lastCuratedTurn: number | null;
	opportunisticNotices: number;
	consecutiveColdMissTurns: number;
	singleCodemodeRun: number;
	dupGuard: DupGuardState;
	justSwitchedModel: boolean;
	observedHeadSnapshotCache: boolean;
	observedBilledCacheWrite: boolean;
	stagedPreservedPrefixToks: number;
	stagedPreservedPrefixCount: number;
	checkPostEditCacheToks: number;
	lastAssistantTs: number;
	idleSweepEvaluatedTurn: number | null;
	pendingPostCompactSweep: { minCandidateIndex: number } | null;
	growthEmaTokens: number;
	growthSumTokens: number;
	growthSamples: number;
	prevWarmCtxTokens: number;
	accumulatedExcessRentTokens: number;
	observedLandingEmaTokens: number | null;
	lastSoftBudgetTokens: number | null;
	budgetCacheKey: string;
	budgetCacheVal: import("./budget.ts").EffectiveBudget | null;
	lastBudgetWindow: number | null;
	lastNudgeTurn: number | null;
	lastNudgeReason: "nudge" | "ski-rental" | "gate" | "voluntary";
	lastFoldSummaryChars: number;
	sessionDate: string;
}

export function createSawtoothState(): SawtoothState {
	return {
		memoryUiVerbosity: "events",
		memorySyncStateCache: undefined,
		memorySyncCountCache: 0,
		lastSeenSyncStampMtimeMs: -1,
		lastSeenSyncStampTs: -1,
		syncStampWatcher: null,
		syncWatchCtx: null,
		memFooterRefreshTimer: null,
		manager: null,
		appendUiEntry: null,
		pagingEngine: null,
		footerEnabled: true,
		observedFoldCount: 0,
		gitStatusCache: null,
		gitProbeInFlight: false,
		lastGitProbeAt: 0,
		footerGitRefresh: null,
		pagingSessionDir: null,
		recordStore: null,
		recordStoreKey: null,
		lastIndexedEntryId: -1,
		recentCommands: [],
		recentFilesWindow: [],
		foldedPrefixFiles: new Set<string>(),
		lastResetSignalTurn: undefined,
		ledgerCountCache: 0,
		ledgerStaleCountCache: 0,
		handoffPending: false,
		memStore: null,
		lastExternalMemSyncAt: 0,
		transcriptPathChecked: null,
		transcriptPathExists: false,
		resetAdvised: false,
		emergencySweepCount: 0,
		lcpMeter: new OwnCacheLcpMeter(),
		livelockMonitor: new LivelockProgressMonitor(),
		pendingLivelockNote: null,
		stagedThisTurn: false,
		activeFrame: null,
		pendingFrame: null,
		lastAutoFrameTurn: undefined,
		turnsOverSoftBudget: 0,
		graceUntilTurn: null,
		consecutiveBlockedTurns: 0,
		lastBlockedTurn: null,
		lastGateRecovery: null,
		lastCuratedTurn: null,
		opportunisticNotices: 0,
		consecutiveColdMissTurns: 0,
		singleCodemodeRun: 0,
		dupGuard: createDupGuard(),
		justSwitchedModel: false,
		observedHeadSnapshotCache: false,
		observedBilledCacheWrite: false,
		stagedPreservedPrefixToks: 0,
		stagedPreservedPrefixCount: 0,
		checkPostEditCacheToks: 0,
		lastAssistantTs: 0,
		idleSweepEvaluatedTurn: null,
		pendingPostCompactSweep: null,
		growthEmaTokens: 3_500,
		growthSumTokens: 3_500 * 3,
		growthSamples: 3,
		prevWarmCtxTokens: 0,
		accumulatedExcessRentTokens: 0,
		observedLandingEmaTokens: null,
		lastSoftBudgetTokens: null,
		budgetCacheKey: "",
		budgetCacheVal: null,
		lastBudgetWindow: null,
		lastNudgeTurn: null,
		lastNudgeReason: "voluntary",
		lastFoldSummaryChars: 0,
		sessionDate: formatSessionDate(),
	};
}

export const EDIT_ENTRY_TYPE = "sawtooth-edit";
export const REVERT_ENTRY_TYPE = "sawtooth-revert";
export const MAX_CONSECUTIVE_BLOCKED_TURNS = 2;

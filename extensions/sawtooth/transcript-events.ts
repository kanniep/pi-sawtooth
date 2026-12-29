import { MAX_CONSECUTIVE_BLOCKED_TURNS, type SawtoothState } from "./state.ts";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ensureManager, getBranchMessages } from "./backend.ts";
import { ensurePagingEngine, ensureRecordStore, recordRecentFiles } from "./ledger-store.ts";
import { extractRepoFileTokens } from "../project-record.ts";
import { isShellErrorOutput } from "../v4-paging.ts";
import { existsSync } from "node:fs";
import { reduceBulkyCodemodeOutput, reduceBulkyShellOutput } from "../v3-mechanisms.ts";
import { appendTelemetry, computeEffectiveBudget } from "./budget.ts";
import { redactSecrets } from "../secret-scan.ts";
import { emitMemoryUi, pollMemorySyncStampUi, refreshMemStoreIfChanged } from "./memory-sync.ts";
import { extractTouchedPathsFromToolCall, findStaleMemoriesForPaths, memoryFaultIn, struggleRecall } from "../memory-store.ts";
import { formatCompactTokens, formatFillPercent, getContextFillRatio } from "../meter.ts";
import { evaluateOverSoftState, useHeadSnapshotCache } from "./gates.ts";
import { HARD_PCT_LABEL, OVER_BUDGET_GRACE_TURNS, SOFT_PCT_LABEL, computeCachePenaltyFactor } from "../economics.ts";
import { isCompactingToolCall } from "./tools.ts";
import { type AssistantMessage } from "@earendil-works/pi-ai";
import { buildGateEscalationNote, planSurgicalCuration } from "../planner.ts";



export function registerTranscriptEvents(pi: ExtensionAPI, sst: SawtoothState): void {
pi.on("tool_result", (event, ctx) => {
	const m = ensureManager(sst, ctx);
	const pe = ensurePagingEngine(sst, m.sessionDir, ctx.cwd);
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
		recordRecentFiles(sst, m.meta.turn, extractRepoFileTokens(evAny.input.path).map((f) => f.split("#")[0]!));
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
		sst.recentCommands.push({ command: cmdStr, failed, turn: m.meta.turn });
		if (sst.recentCommands.length > 12) sst.recentCommands = sst.recentCommands.slice(-12);
		if (failed && cmdStr) {
			const { store, sessionId } = ensureRecordStore(sst, ctx);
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
				appendTelemetry(sst, {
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
					appendTelemetry(sst, {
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
			sst.singleCodemodeRun = 0;
		} else {
			sst.singleCodemodeRun++;
			const nudgeInterval = sst.singleCodemodeRun > 6 ? 2 : 3;
			if (sst.singleCodemodeRun >= 3 && sst.singleCodemodeRun % nudgeInterval === 0) {
				const toolMatch = codeStr.match(/\btools\.(\w+)\s*\(/);
				const toolHint = toolMatch ? ` (e.g. combine ${toolMatch[1]} calls)` : "";
				const nudge = `\n[sawtooth] ${sst.singleCodemodeRun} single-call turns in a row${toolHint} — batch independent calls via Promise.all in one codemode script to cut round-trips ~50%.`;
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
	sst.livelockMonitor.recordWriteLikeAction(event.toolName, evAny.input, isFailedAction);
	// Count both direct and nested (codemode) edit/write completions so GovMem
	// fold-candidate staging and session-shutdown milestones work in codemode sessions.
	if (sst.memStore && !isFailedAction && (event.toolName === "edit" || event.toolName === "write")) {
		sst.memStore.repoEditsThisSession++;
	}
	if (!evAny.parentToolCallId && event.toolName !== "compact_context") {
		sst.livelockMonitor.recordReadLikeOutput(event.toolName, resultRawText);
		if (sst.memStore) {
			if (isFailedAction) {
				sst.memStore.consecutiveToolErrors++;
				if (sst.memStore.consecutiveToolErrors >= 2 && sst.memStore.struggleNotesSent < 2) {
					refreshMemStoreIfChanged(sst);
					const touched = extractTouchedPathsFromToolCall(event.toolName, evAny.input);
					const sNotes = struggleRecall(sst.memStore.mems, ctx.cwd, touched, resultRawText, sst.memStore.shownIds, 2, { trackUsage: true });
					if (sNotes.length > 0) {
						sst.memStore.struggleNotesSent += sNotes.length;
						m.queueNote(sNotes.join("\n"));
						emitMemoryUi(sst, ctx, {
							kind: "fault_in",
							label: "⚡ struggle",
							summary: `${sNotes.length} hint(s) after ${sst.memStore.consecutiveToolErrors} errors`,
						});
					}
				}
			} else {
				sst.memStore.consecutiveToolErrors = 0;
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
		appendTelemetry(sst, { type: "hsa_empty", toolName: event.toolName });
	}
	if (recorded.detectedFault) {
		appendTelemetry(sst, {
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

	const m = ensureManager(sst, ctx);
	// v6.0: 0-turn native memory fault-in — verified memory notes whose prov anchors
	// match the file being read/edited surface once per session as a tail note
	// (0 extra turns, prefix-cache-safe, capped at 4 notes/session).
	if (sst.memStore && sst.memStore.notesSent < 4) {
		const paths = extractTouchedPathsFromToolCall(event.toolName, event.input);
		if (paths.length > 0) {
			refreshMemStoreIfChanged(sst);
			if (sst.memStore.mems.length > 0) {
				const budgetLeft = Math.min(2, 4 - sst.memStore.notesSent);
				const notes = memoryFaultIn(sst.memStore.mems, ctx.cwd, paths, sst.memStore.shownIds, budgetLeft, { trackUsage: true });
				if (notes.length > 0) {
					sst.memStore.notesSent += notes.length;
					m.queueNote(notes.join("\n"));
					const firstNote = notes[0] ?? "";
					const badge = firstNote.startsWith("[mem ~sym]")
						? "MODIFIED-SYMBOL-PRESENT"
						: firstNote.startsWith("[mem unverified]")
							? "UNVERIFIED"
							: "VERIFIED-CURRENT";
					const displayNote = firstNote.replace(/^\[mem(?:\s+(?:~sym|unverified))?\]\s*/, "");
					emitMemoryUi(sst, ctx, {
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
					emitMemoryUi(sst, ctx, {
						kind: "fault_in",
						label: "⚡ hint",
						summary: `${paths.slice(0, 2).join(", ")} (0 hits)`,
						verboseOnly: true,
					});
				}
				// v6.2 MemHouse: surface a compact unchecked/re-verify cue when touching a file with a STALE memory (max 2/session)
				if (sst.memStore.staleNotedIds.size < 2) {
					const staleHits = findStaleMemoriesForPaths(sst.memStore.mems, ctx.cwd, paths, sst.memStore.staleNotedIds, 1);
					if (staleHits.length > 0) {
						m.queueNote(staleHits[0]!.note);
					}
				}
			}
		}
	}
	pollMemorySyncStampUi(sst, ctx);
	const ratio = getContextFillRatio(m.meta);
	const activeForGate = m.getActiveEntries(ctx.model);
	const bud = computeEffectiveBudget(sst, m.meta, activeForGate, ctx.model);
	const ctxTokGate = m.meta.contextEstimate ?? m.meta.lastContextTokens;
	const { overSoft } = evaluateOverSoftState(sst, m.meta, ctxTokGate, bud, ctx.model);
	const overCeiling = (m.meta.contextWindow ?? 0) > 0 && ctxTokGate >= bud.hardGateTokens;
	const stallTriggered = overSoft && sst.turnsOverSoftBudget >= OVER_BUDGET_GRACE_TURNS;
	if (overCeiling || stallTriggered) {
		sst.lastNudgeTurn = m.meta.turn;
		sst.lastNudgeReason = "gate";
	}

	if (!overCeiling && !stallTriggered) {
		sst.consecutiveBlockedTurns = 0;
		sst.lastBlockedTurn = null;
		return;
	}

	if (
		sst.stagedThisTurn ||
		(sst.graceUntilTurn !== null && m.meta.turn < sst.graceUntilTurn) ||
		sst.livelockMonitor.isBreakerGraceActive(m.meta.turn)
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

	if (sst.lastBlockedTurn !== m.meta.turn && sst.consecutiveBlockedTurns >= MAX_CONSECUTIVE_BLOCKED_TURNS) {
		sst.consecutiveBlockedTurns = 0;
		sst.lastBlockedTurn = null;
		sst.graceUntilTurn = m.meta.turn + 1;
		return;
	}

	if (sst.lastBlockedTurn !== m.meta.turn) {
		sst.consecutiveBlockedTurns += 1;
		sst.lastBlockedTurn = m.meta.turn;
	}

	const entries = activeForGate;
	const ctxTok = ctxTokGate;
	const winTok = m.meta.contextWindow ?? 0;
	const budTok = bud.softBudgetTokens;
	const targetTok = bud.targetPostPruneTokens;
	const excessTok = Math.max(4_000, ctxTok - targetTok);
	const plan = planSurgicalCuration(entries, excessTok, {
		penaltyFactor: computeCachePenaltyFactor(ctx.model, sst.observedBilledCacheWrite),
		headSnapshotCache: useHeadSnapshotCache(sst, ctx.model),
		supersededToolCallIds: sst.pagingEngine?.getSupersededToolCallIds(),
	});
	const escalation = buildGateEscalationNote(sst.lastGateRecovery, m.meta.turn);
	const pct = formatFillPercent(ratio) ?? `>=${SOFT_PCT_LABEL}`;
	const why = overCeiling
		? `${formatCompactTokens(ctxTok)} (${pct} of ${formatCompactTokens(winTok)}) reached the ${HARD_PCT_LABEL} ceiling (${SOFT_PCT_LABEL} budget = ${formatCompactTokens(budTok)})`
		: `${formatCompactTokens(ctxTok)} (${pct} of ${formatCompactTokens(winTok)}) exceeded the ${SOFT_PCT_LABEL} working budget (${formatCompactTokens(budTok)}) for ${sst.turnsOverSoftBudget} turns without curation`;
	const action =
		event.toolName === "codemode"
			? `Prepend at the top of your codemode script (0 extra turns): await tools.compact_context(${plan.suggestedCallArg});`
			: `Call compact_context(${plan.suggestedCallArg}) before or alongside your next tool call.`;
	return {
		block: true,
		reason: `[m] Context curation required: ${why}. Cache-optimal plan (${plan.regime}): ${action}${plan.landmarks ? ` Landmarks — ${plan.landmarks}` : ""}${escalation ? " " + escalation : ""}`,
	};
});
}

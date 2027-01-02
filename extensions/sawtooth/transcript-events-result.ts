// Split from transcript-events.ts: tool_result handler (bulky-output reduction, receipts, redaction, telemetry).
import { type SawtoothState } from "./state.ts";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ensureManager } from "./backend.ts";
import { ensurePagingEngine, ensureRecordStore, recordRecentFiles } from "./ledger-store.ts";
import { extractRepoFileTokens } from "../project-record.ts";
import { isShellErrorOutput } from "../v4-paging.ts";
import { existsSync } from "node:fs";
import { reduceBulkyCodemodeOutput, reduceBulkyReadOutput, reduceBulkyShellOutput } from "../v3-mechanisms.ts";
import { appendTelemetry } from "./budget.ts";
import { redactSecrets } from "../secret-scan.ts";
import { emitMemoryUi, refreshMemStoreIfChanged } from "./memory-sync.ts";
import { extractTouchedPathsFromToolCall, struggleRecall } from "../memory-store.ts";
import { invalidateDupGuard, isDupInvalidatingShellCommand, recordDupResult } from "./dup-guard.ts";
import { codemodeFailureHint } from "./codemode-hints.ts";

export function registerToolResultEvents(pi: ExtensionAPI, sst: SawtoothState): void {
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
		details?: { exitCode?: number };
	};

	let currentContent: unknown = event.content;
	let replacedContent: Array<{ type: "text"; text: string }> | undefined;
	const tcId = typeof evAny.toolCallId === "string" && evAny.toolCallId ? evAny.toolCallId : `tc_${Date.now()}`;

	// v6.29 B / v6.32: output-exact dup-guard across top-level + nested bash; invalidate on file/git mutations.
	if ((event.toolName === "edit" || event.toolName === "write") && !event.isError) {
		invalidateDupGuard(sst.dupGuard);
	}
	if (event.toolName === "bash" || event.toolName === "powershell") {
		const dupText = Array.isArray(event.content)
			? event.content
					.filter((b): b is { type: "text"; text: string } => Boolean(b) && typeof b === "object" && (b as { type?: string }).type === "text" && typeof (b as { text?: unknown }).text === "string")
					.map((b) => b.text)
					.join("\n")
			: typeof event.content === "string" ? event.content : "";
		const exitCode = evAny.details?.exitCode;
		const dupFailed = Boolean(event.isError) || (typeof exitCode === "number" && exitCode !== 0) || isShellErrorOutput(event.toolName, dupText);
		if (event.toolName === "bash") {
			const dupNote = recordDupResult(
				sst.dupGuard,
				tcId,
				!dupFailed,
				dupText.replace(/\s+/g, " ").trim().slice(0, 160),
				dupText,
			);
			if (dupNote) m.queueNote(dupNote);
		}
		const cmdRaw = typeof evAny.input?.command === "string" ? evAny.input.command : "";
		if (!dupFailed && cmdRaw && isDupInvalidatingShellCommand(cmdRaw)) {
			invalidateDupGuard(sst.dupGuard);
		}
	}

	// v6.30 C2/C3: reactive codemode failure hints (never blocks, isError only).
	if (event.toolName === "codemode" && event.isError && !evAny.parentToolCallId) {
		const errText = Array.isArray(event.content)
			? event.content
					.filter((b): b is { type: "text"; text: string } => Boolean(b) && typeof b === "object" && (b as { type?: string }).type === "text" && typeof (b as { text?: unknown }).text === "string")
					.map((b) => b.text)
					.join("\n")
			: typeof event.content === "string" ? event.content : "";
		const hint = codemodeFailureHint(errText);
		if (hint) m.queueNote(hint);
	}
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
	} else if (event.toolName === "read" && Array.isArray(event.content) && event.content.length > 0 && !evAny.isError) {
		// iter6: byte-cap for bulky read results (<= 2000 lines but up to 50 KB).
		// Ingest-time replacement only; source file on disk is the lossless store.
		const hasNonText = event.content.some(
			(b) => !b || typeof b !== "object" || (b as { type?: string }).type !== "text",
		);
		const readPath = typeof evAny.input?.path === "string" ? evAny.input.path : "";
		if (!hasNonText && readPath) {
			const textBlocks = event.content.filter(
				(b): b is { type: "text"; text: string } =>
					Boolean(b) && typeof b === "object" && (b as { type?: string }).type === "text" && typeof (b as { text?: unknown }).text === "string",
			);
			if (textBlocks.length > 0) {
				const rawText = textBlocks.map((b) => b.text).join("\n");
				const receipt = reduceBulkyReadOutput(rawText, {
					path: readPath,
					offset: typeof evAny.input?.offset === "number" ? evAny.input.offset : undefined,
					archiveDir: m.sessionDir,
				});
				if (receipt) {
					if (receipt.archivePath) {
						pe.registerExternalRef({
							refId: `epr_${receipt.sha8}`,
							toolName: "read",
							summaryTarget: readPath.slice(0, 64),
							filePath: receipt.archivePath,
							bytes: receipt.rawBytes,
							lines: receipt.rawLines,
						});
					}
					appendTelemetry(sst, {
						type: "epr",
						toolName: "read",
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
	// v6.28.1: codemode bash JSON receipts carry details.exitCode (>0 = failure).
	const isFailedAction =
		Boolean(evAny.isError) ||
		isShellErrorOutput(event.toolName, resultRawText) ||
		(typeof evAny.details?.exitCode === "number" && evAny.details.exitCode > 0);
	sst.livelockMonitor.recordWriteLikeAction(event.toolName, evAny.input, isFailedAction);
	// callMeta: nested codemode results own the !err×N streak; the outer wrapper
	// must not wipe/restart it when nested results already reported.
	sst.livelockMonitor.recordToolSensors(event.toolName, evAny.input, resultRawText, isFailedAction, {
		toolCallId: tcId,
		parentToolCallId: evAny.parentToolCallId,
	});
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
}

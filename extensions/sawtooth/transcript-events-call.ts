// Split from transcript-events.ts: tool_call handler (gate escalation, surgical curation plan, batch nudges).
import { MAX_CONSECUTIVE_BLOCKED_TURNS, type SawtoothState } from "./state.ts";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ensureManager, getBranchMessages } from "./backend.ts";
import { computeEffectiveBudget } from "./budget.ts";
import { emitMemoryUi, pollMemorySyncStampUi, refreshMemStoreIfChanged } from "./memory-sync.ts";
import { extractTouchedPathsFromToolCall, findStaleMemoriesForPaths, memoryFaultIn } from "../memory-store.ts";
import { formatCompactTokens, formatFillPercent, getContextFillRatio } from "../meter.ts";
import { evaluateOverSoftState, useHeadSnapshotCache } from "./gates.ts";
import { HARD_PCT_LABEL, OVER_BUDGET_GRACE_TURNS, SOFT_PCT_LABEL, computeCachePenaltyFactor } from "../economics.ts";
import { isCompactingToolCall } from "./tools.ts";
import { preflightCodemode } from "./preflight.ts";
import { dupKey, noteDuplicate, recordDupCall } from "./dup-guard.ts";
import { preflightEdit } from "./edit-preflight.ts";
import { type AssistantMessage } from "@earendil-works/pi-ai";
import { buildGateEscalationNote, planSurgicalCuration } from "../planner.ts";

export function registerToolCallEvents(pi: ExtensionAPI, sst: SawtoothState): void {
pi.on("tool_call", (event, ctx) => {
	if ((event as { parentToolCallId?: string }).parentToolCallId) return;

	// v6.29 A: parse-only preflight — a script that cannot compile as an async
	// function body can never execute; block with the exact script line instead
	// of a bare executor SyntaxError (zero false positives: sloppy-mode parse).
	if (event.toolName === "codemode") {
		const code = (event.input as { code?: unknown })?.code;
		if (typeof code === "string") {
			const pf = preflightCodemode(code);
			if (!pf.ok) {
				return {
					block: true,
					reason: `[sawtooth] preflight: codemode script does not parse — nothing executed. ${pf.message}${pf.line ? ` (script line ~${pf.line})` : ""}. Fix the syntax and resend.`,
				};
			}
		}
	}

	// v6.30 C1: edit preflight — oldText must exist, be unique, non-overlapping.
	if (event.toolName === "edit") {
		const ef = preflightEdit(event.input, ctx.cwd);
		if (!ef.ok) {
			return {
				block: true,
				reason: `[sawtooth] edit preflight: ${ef.message} — nothing changed. Re-read the target region and resend with an exact, unique oldText.`,
			};
		}
	}

	const m = ensureManager(sst, ctx);
	// v6.29 B: soft dup-call note (bash only, never blocks; one-shot per command).
	const dk = dupKey(event.toolName, event.input);
	if (dk !== null) {
		const note = noteDuplicate(sst.dupGuard, dk, m.meta.turn);
		if (note) m.queueNote(note);
		recordDupCall(sst.dupGuard, dk, m.meta.turn, (event as { toolCallId?: string }).toolCallId);
	}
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

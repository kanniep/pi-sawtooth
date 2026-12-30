// Split from tools.ts: shared tool-call classification + transcript prompt section; facade re-exports registrations.
import { HARD_PCT_LABEL, SOFT_PCT_LABEL } from "../economics.ts";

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

export function buildTranscriptSection(transcriptPath: string): string {
	return [
		`Working-memory target: <=${SOFT_PCT_LABEL} of window (ctx X/Y-bud in [m]); fold trigger only, never a task limit—continue working after folding.`,
		`- Sawtooth batching: skip warm below-budget [id,id] trims unless [m] suggests one; at >=${SOFT_PCT_LABEL} (!), prepend await tools.compact_context(...) to your next codemode call (0 extra turns). After 3 uncurated turns >=${SOFT_PCT_LABEL} (or >=${HARD_PCT_LABEL} !!), non-curating calls pause.`,
		'- Stale memory: "[m] unchecked memory" notes are optional suggestions — re-anchor via compact_context({memoryAction:{verify:"<id>"|"all"}}) or archive via {memoryAction:{archive:"<id>"}} alongside your next work call (0 extra turns; never blocking, skip if mid-task).',
		'- Keep 4 anchors in summaries: file paths/symbols, decisions + why, VERIFIED status vs OPEN hypotheses, next step + standing session rules. Recall via compact_context({recall:[start,end], grep?}); prior continuity via read_ref({query}) or read_ref({id:"ledger"|"handoff"}); persist rules via ledger:[...] or "- LEDGER DECISION: x | why: y | files: a.ts" (DEAD_END / MUST).',
		`Backing log (JSONL, integer id per line): ${transcriptPath}`,
	].join("\n");
}

export * from "./tools-read-ref.ts";
export * from "./tools-compact-context.ts";

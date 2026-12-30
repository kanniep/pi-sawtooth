// v6.29 B: soft duplicate-call detector (top-level bash only). NEVER blocks:
// a one-shot tail note surfaces the prior successful result head; the re-run
// always proceeds (periodic fleet checks / re-verify after state change are
// legitimate). Corpus evidence: 624 exact-duplicate tool calls across 251
// sessions, dominated by bash forgetfulness/retries.

export interface DupCallRecord {
	turn: number;
	ok: boolean | null;
	snippet: string;
	noteSent: boolean;
}

export interface DupGuardState {
	byKey: Map<string, DupCallRecord>;
	pending: Map<string, string>;
}

const MAX_KEYS = 256;
const MAX_PENDING = 512;
const MAX_NOTE_AGE_TURNS = 200;

export function createDupGuard(): DupGuardState {
	return { byKey: new Map(), pending: new Map() };
}

/** Exact bash command text is the key; other tools are never guarded. */
export function dupKey(toolName: string, input: unknown): string | null {
	if (toolName !== "bash") return null;
	const cmd = (input as { command?: unknown } | null)?.command;
	return typeof cmd === "string" && cmd.length > 0 ? cmd : null;
}

/** One-shot soft note when an identical bash call previously succeeded.
 * Call BEFORE recordDupCall for the new execution (which resets ok/snippet). */
export function noteDuplicate(g: DupGuardState, key: string, turn: number): string | null {
	const prev = g.byKey.get(key);
	if (!prev || prev.ok !== true || prev.noteSent) return null;
	if (turn - prev.turn > MAX_NOTE_AGE_TURNS) return null;
	prev.noteSent = true;
	const head = prev.snippet ? ` Prior output head: "${prev.snippet}".` : "";
	return `[sawtooth] dup-call: identical bash succeeded at turn ${prev.turn}.${head} Re-run proceeding (soft note, never blocked). If intentional (re-verify/fleet check), ignore; otherwise reuse the prior result or vary the command.`;
}

export function recordDupCall(g: DupGuardState, key: string, turn: number, toolCallId: string | undefined): void {
	const prev = g.byKey.get(key);
	g.byKey.set(key, { turn, ok: null, snippet: "", noteSent: prev?.noteSent ?? false });
	if (g.byKey.size > MAX_KEYS) {
		const oldest = g.byKey.keys().next().value;
		if (oldest !== undefined) g.byKey.delete(oldest);
	}
	if (toolCallId) {
		g.pending.set(toolCallId, key);
		if (g.pending.size > MAX_PENDING) {
			const oldest = g.pending.keys().next().value;
			if (oldest !== undefined) g.pending.delete(oldest);
		}
	}
}

export function recordDupResult(g: DupGuardState, toolCallId: string, ok: boolean, snippet: string): void {
	const key = g.pending.get(toolCallId);
	if (key === undefined) return;
	g.pending.delete(toolCallId);
	const rec = g.byKey.get(key);
	if (!rec) return;
	rec.ok = ok;
	rec.snippet = snippet;
}

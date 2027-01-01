// v6.29 B / v6.32: soft duplicate-call detector (top-level + nested codemode bash).
// NEVER blocks: queues a one-shot tail note ONLY when an identical bash command
// succeeds on a later turn AND produces the exact same normalized output without
// an intervening file or git state mutation. Eliminates changed-output polling
// FPs (docker logs/stats, Herdr status, git status), silent post-edit re-verify
// FPs (tsc --noEmit / cargo check), same-turn batch checks, and pure sleep waits.
import { createHash } from "node:crypto";
import { isFileMutatingShellCommand } from "../livelock.ts";

export interface DupCallRecord {
	turn: number;
	ok: boolean | null;
	snippet: string;
	outHash?: string;
	noteSent: boolean;
}

export interface PendingDupCall {
	key: string;
	turn: number;
	prev: DupCallRecord | null;
}

export interface DupGuardState {
	byKey: Map<string, DupCallRecord>;
	pending: Map<string, PendingDupCall>;
}

const MAX_KEYS = 256;
const MAX_PENDING = 512;
const MAX_NOTE_AGE_TURNS = 200;
const PURE_SLEEP_RE = /^\s*sleep\s+\d+(?:\.\d+)?[smhd]?\s*$/i;
const GIT_STATE_MUTATE_RE =
	/(?:^|[;&|]+\s*)git\s+(?:-C\s+\S+\s+)*(?:add|commit|reset|checkout|switch|merge|rebase|cherry-pick|stash|restore|clean|rm|mv|tag|pull|am|apply|revert)\b/i;

export function createDupGuard(): DupGuardState {
	return { byKey: new Map(), pending: new Map() };
}

function hashOutput(text: string): string {
	const norm = text.replace(/\s+/g, " ").trim();
	return createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

/** Exact bash command text is the key; pure sleep waits and non-bash tools are ignored. */
export function dupKey(toolName: string, input: unknown): string | null {
	if (toolName !== "bash") return null;
	const cmd = (input as { command?: unknown } | null)?.command;
	if (typeof cmd !== "string" || cmd.length === 0 || PURE_SLEEP_RE.test(cmd)) return null;
	return cmd;
}

export function isDupInvalidatingShellCommand(cmd: string): boolean {
	return isFileMutatingShellCommand(cmd) || GIT_STATE_MUTATE_RE.test(cmd);
}

export function invalidateDupGuard(g: DupGuardState): void {
	g.byKey.clear();
}

/** Backwards-compatible pre-call helper for direct unit tests; live runtime uses recordDupResult output-equality check. */
export function noteDuplicate(g: DupGuardState, key: string, turn: number): string | null {
	const prev = g.byKey.get(key);
	if (!prev || prev.ok !== true || prev.noteSent) return null;
	if (turn <= prev.turn || turn - prev.turn > MAX_NOTE_AGE_TURNS) return null;
	prev.noteSent = true;
	const head = prev.snippet ? ` Prior output head: "${prev.snippet}".` : "";
	return `[sawtooth] dup-call: identical bash succeeded at turn ${prev.turn}.${head} Re-run proceeding (soft note, never blocked). If intentional (re-verify/fleet check), ignore; otherwise reuse the prior result or vary the command.`;
}

export function recordDupCall(g: DupGuardState, key: string, turn: number, toolCallId: string | undefined): void {
	const prev = g.byKey.get(key) ?? null;
	g.byKey.set(key, { turn, ok: null, snippet: "", outHash: undefined, noteSent: prev?.noteSent ?? false });
	if (g.byKey.size > MAX_KEYS) {
		const oldest = g.byKey.keys().next().value;
		if (oldest !== undefined) g.byKey.delete(oldest);
	}
	if (toolCallId) {
		g.pending.set(toolCallId, { key, turn, prev: prev ? { ...prev } : null });
		if (g.pending.size > MAX_PENDING) {
			const oldest = g.pending.keys().next().value;
			if (oldest !== undefined) g.pending.delete(oldest);
		}
	}
}

/** Records bash outcome and returns a one-shot soft note iff Run 2 succeeded on a later turn with identical output. */
export function recordDupResult(
	g: DupGuardState,
	toolCallId: string,
	ok: boolean,
	snippet: string,
	fullOutput?: string,
): string | null {
	const pending = g.pending.get(toolCallId);
	if (pending === undefined) return null;
	g.pending.delete(toolCallId);
	const outHash = hashOutput(fullOutput ?? snippet);
	const prev = pending.prev;
	if (!ok) {
		g.byKey.set(pending.key, {
			turn: pending.turn,
			ok: false,
			snippet,
			outHash,
			noteSent: prev?.noteSent ?? false,
		});
		return null;
	}
	const sameOutput = Boolean(prev && prev.ok === true && prev.outHash !== undefined && prev.outHash === outHash);
	if (
		sameOutput &&
		prev &&
		!prev.noteSent &&
		pending.turn > prev.turn &&
		pending.turn - prev.turn <= MAX_NOTE_AGE_TURNS
	) {
		g.byKey.set(pending.key, {
			turn: pending.turn,
			ok: true,
			snippet,
			outHash,
			noteSent: true,
		});
		const head = prev.snippet ? ` Output head: "${prev.snippet}".` : "";
		return `[sawtooth] dup-call: identical bash returned the exact same output as turn ${prev.turn}.${head} Reuse the prior result unless polling external state.`;
	}
	g.byKey.set(pending.key, {
		turn: pending.turn,
		ok: true,
		snippet,
		outHash,
		noteSent: sameOutput && prev ? prev.noteSent : false,
	});
	return null;
}

/**
 * Self-induced compaction livelock governor (arXiv:2612.29384).
 *
 * Tracks genuine task progress across compaction epochs via two deterministic signals:
 *   1. Unseen tool-output payload hashes (normalized read-like observations), or
 *   2. Unseen successful mutating actions ((tool, canonicalArgs) for edit/write/mutating shell).
 *
 * If two consecutive compaction epochs occur with zero unseen outputs and zero new
 * mutating writes:
 *   - Stage 1 (epoch 2): temporarily expands the soft compaction budget above the
 *     stalled working-set footprint (capped at 60% of context window) for 12 turns.
 *   - Stage 2 (epoch >= 3): activates the loop breaker (4-turn tool-call gate grace,
 *     explicit [m] LIVELOCK WARNING, and compact footer LL! badge) until the agent
 *     makes a new mutating write or the user sends a new prompt.
 *
 * Zero dependencies, $0 LLM spend, 0% prefix-cache mutation.
 */

import { createHash } from "node:crypto";

export interface CompactionEpochInput {
	turn: number;
	tokensBefore: number;
	softBudgetTokens: number;
	contextWindow: number;
}

export interface CompactionEpochDecision {
	stage: "healthy" | "relief" | "breaker";
	progressed: boolean;
	consecutiveStalledEpochs: number;
	budgetReliefTokens: number;
	reliefUntilTurn: number | null;
	breakerGraceUntilTurn: number | null;
	note?: string;
}

const MAX_TRACKED_HASHES = 4_096;
const RELIEF_DURATION_TURNS = 12;
const BREAKER_GRACE_TURNS = 4;

const VOLATILE_LINE_RE = /^(?:\[m\]|\[Ref #obs_|\[Paged out #obs_|\[EPR receipt |\[Condensed |\[sawtooth)/;

const READ_ONLY_CMD_RE =
	/^(?:rg|ripgrep|grep|egrep|fgrep|fd|find|ls|ll|la|dir|cat|head|tail|less|more|wc|pwd|echo|printf|stat|file|which|whereis|type|env|printenv|uname|whoami|id|date|uptime|du|df|tree|realpath|readlink|basename|dirname|jq|awk|sed\s+-n)\b/i;

const READ_ONLY_GIT_RE =
	/^git\s+(?:status|log|diff|show|rev-parse|branch(?:\s+-[alrv]+)?|tag(?:\s+-l)?|ls-files|ls-tree|describe|blame|shortlog|remote\s+-v)\b/i;

const MUTATION_OP_RE =
	/(?:^|[^0-9])(?:>>?|\|\s*tee\b)|&&\s*(?:rm|mv|cp|mkdir|rmdir|touch|chmod|chown|git\s+(?:add|commit|checkout|switch|reset|revert|merge|rebase|cherry-pick|apply|stash|push|pull))|\bsed\s+-i\b|\bperl\s+-[a-z]*i\b|\b(?:rm|mv|cp|mkdir|rmdir|touch|truncate|dd|patch|install)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:install|add|remove|uninstall|update|run|test|build)\b|\b(?:cargo|go|pytest|vitest|jest|tsc|make|cmake|ninja|docker)\b/i;

function shortHash(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function stableJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return "[" + value.map((v) => stableJson(v)).join(",") + "]";
	const obj = value as Record<string, unknown>;
	const keys = Object.keys(obj).sort();
	return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableJson(obj[k])).join(",") + "}";
}

function addBounded(set: Set<string>, value: string): boolean {
	if (set.has(value)) return false;
	if (set.size >= MAX_TRACKED_HASHES) {
		const oldest = set.values().next().value;
		if (oldest !== undefined) set.delete(oldest);
	}
	set.add(value);
	return true;
}

/**
 * Heuristic classifier separating read-only inspection shell commands from state-mutating
 * or verification-executing commands (edits, builds, test runs, git mutations).
 */
export function isMutatingShellCommand(command: string): boolean {
	const trimmed = command.trim();
	if (!trimmed) return false;
	if (MUTATION_OP_RE.test(trimmed)) return true;
	const firstSegment = trimmed.split(/\|\||&&|;|\|/)[0]?.trim() ?? trimmed;
	if (READ_ONLY_GIT_RE.test(firstSegment)) return false;
	if (READ_ONLY_CMD_RE.test(firstSegment)) return false;
	return true;
}

/**
 * v6.28.1: positive-match file mutations for !unverified. isMutatingShellCommand
 * stays conservative (unknown = progress) for livelock; the sensor must NOT trip
 * on unrecognized read/CLI commands (hc ls, gh, curl, ketch, node --test, ...).
 * Redirects/tee match anywhere; command words are segment-anchored so quoted
 * arguments (git log --grep "rm") cannot false-positive.
 */
const FILE_MUTATION_REDIRECT_RE = /(?:^|[^0-9])>>?(?!&)|\|\s*tee\b/;
/** v6.28.2: quoted literals are data, not shell syntax — a > inside a sed
 *  substitution argument must not look like a redirect. Handles escaped double
 *  quotes; single-quoted text is literal in sh. Unclosed quotes stay as-is. */
function stripQuotedLiterals(command: string): string {
	return command.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');
}
const FILE_MUTATION_CMD_RE =
	/(?:^|(?:&&|\|\||;|\|)\s*)(?:sed\s+-[a-z]*i|perl\s+-[a-z]*i|(?:rm|mv|cp|patch|truncate|dd)\s|git\s+(?:apply|cherry-pick|revert|checkout|reset|stash\s+pop|merge|rebase)\b)/i;
export function isFileMutatingShellCommand(command: string): boolean {
	const trimmed = command.trim();
	if (!trimmed) return false;
	return FILE_MUTATION_REDIRECT_RE.test(stripQuotedLiterals(trimmed)) || FILE_MUTATION_CMD_RE.test(trimmed);
}

// v6.28.1: env-assignment / time / timeout prefixes after segment boundaries;
// node --test (this repo's runner), tsx --test, deno/swift/dotnet test, rspec,
// phpunit, mvn/gradle test, terraform validate|plan|test, zig build.
const VERIFICATION_CMD_RE =
	/(?:^|(?:&&|\|\||;|\|)\s*)(?:[A-Z_][A-Z0-9_]*=\S+\s+|time\s+|timeout\s+\S+\s+)*(?:npx\s+|pnpm\s+|yarn\s+|bun\s+)?(?:vitest|jest|pytest|tsc|vue-tsc|eslint|biome|ruff|mypy|pyright|cargo\s+(?:test|check|build|clippy)|go\s+(?:test|build|vet)|bun\s+test|make\s+(?:test|check|lint|build)|(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:test|build|lint|check|typecheck)|pi-bolt\s+compile|node\s+(?:[^\s;&|]*\s+)?--test|tsx\s+--test|deno\s+test|swift\s+test|dotnet\s+test|rspec|phpunit|mvn\s+test|gradle\s+test|terraform\s+(?:validate|plan|test)|zig\s+build)\b/i;

/** True when a shell command is a test/build/typecheck/lint verification run (segment-anchored). */
export function isVerificationCommand(command: string): boolean {
	return VERIFICATION_CMD_RE.test(command.trim());
}

export function normalizePayloadForHash(rawText: string): string {
	if (!rawText) return "";
	const kept: string[] = [];
	for (const line of rawText.split("\n")) {
		const t = line.trim();
		if (!t || VOLATILE_LINE_RE.test(t)) continue;
		kept.push(t);
		if (kept.length >= 200) break;
	}
	return kept.join("\n").slice(0, 8_192);
}

export class LivelockProgressMonitor {
	private seenOutputHashes = new Set<string>();
	private seenWriteSignatures = new Set<string>();
	private initialized = false;
	private epochHasNewRead = false;
	private epochHasNewWrite = false;
	private consecutiveStalledEpochs = 0;
	private peakStalledTokens = 0;
	private budgetReliefTokens = 0;
	private reliefUntilTurn: number | null = null;
	private breakerGraceUntilTurn: number | null = null;
	private livelockBreakerActive = false;
	// Zero-bloat sensors (O(1) state; surfaced on [m] only when tripped).
	private unverifiedEdits = false;
	private lastErrorHash: string | null = null;
	private consecutiveSameError = 0;
	/** v6.28.1: codemode parents that already reported nested tool_results — the
	 *  error streak belongs to the nested results; the outer wrapper (caught
	 *  success OR thrown "Script failed") must not wipe/restart it. Bounded;
	 *  entries deleted when the outer result lands. */
	private codemodeParentsWithNested = new Set<string>();

	public reset(): void {
		this.seenOutputHashes.clear();
		this.seenWriteSignatures.clear();
		this.initialized = false;
		this.epochHasNewRead = false;
		this.epochHasNewWrite = false;
		this.consecutiveStalledEpochs = 0;
		this.peakStalledTokens = 0;
		this.budgetReliefTokens = 0;
		this.reliefUntilTurn = null;
		this.breakerGraceUntilTurn = null;
		this.livelockBreakerActive = false;
		this.unverifiedEdits = false;
		this.lastErrorHash = null;
		this.consecutiveSameError = 0;
		this.codemodeParentsWithNested.clear();
	}

	/** Clear active loop-breaker state when the user intervenes with a new prompt. */
	public recordUserPrompt(): void {
		this.livelockBreakerActive = false;
		this.consecutiveStalledEpochs = 0;
		this.lastErrorHash = null;
		this.consecutiveSameError = 0;
		// unverifiedEdits is sticky across user prompts until a verification pass.
	}

	/** Record a tool output payload; returns true if it carried unseen content. */
	public recordReadLikeOutput(toolName: string, rawText: string): boolean {
		const t = toolName.trim().toLowerCase();
		if (t === "compact_context") return false;
		const norm = normalizePayloadForHash(rawText);
		if (!norm) return false;
		const hash = shortHash(`${t}:${norm}`);
		const isNew = addBounded(this.seenOutputHashes, hash);
		if (isNew) {
			this.epochHasNewRead = true;
		}
		return isNew;
	}

	/** Record a mutating action (edit, write, or mutating shell command); returns true if unseen. */
	public recordWriteLikeAction(
		toolName: string,
		input: Record<string, unknown> | undefined,
		isError = false,
	): boolean {
		if (isError) return false;
		const t = toolName.trim().toLowerCase();
		if (t !== "edit" && t !== "write" && t !== "bash" && t !== "powershell") return false;
		if ((t === "bash" || t === "powershell") && typeof input?.command === "string") {
			if (!isMutatingShellCommand(input.command)) return false;
		}
		const sig = shortHash(`${t}:${stableJson(input ?? {})}`);
		const isNew = addBounded(this.seenWriteSignatures, sig);
		if (isNew) {
			this.epochHasNewWrite = true;
			this.consecutiveStalledEpochs = 0;
			this.livelockBreakerActive = false;
		}
		return isNew;
	}

	/**
	 * Zero-bloat sensors fed from every tool_result (including nested codemode calls):
	 * 1. unverifiedEdits — set on successful edit/write or file-mutating shell; cleared
	 *    only by a successful verification command (failed verification keeps it sticky).
	 * 2. consecutiveSameError — streak of identical normalized error payloads; any success
	 *    resets to 0, a different error restarts the streak at 1.
	 * v6.28.1: nested codemode tool_results own the error streak — the outer codemode
	 * wrapper (caught success OR thrown "Script failed") is skipped when its call already
	 * reported nested results; a pure script error (no nested calls) still counts.
	 */
	public recordToolSensors(
		toolName: string,
		input: Record<string, unknown> | undefined,
		rawText: string,
		isFailed: boolean,
		callMeta?: { toolCallId?: string; parentToolCallId?: string },
	): void {
		const t = toolName.trim().toLowerCase();
		if (callMeta?.parentToolCallId) addBounded(this.codemodeParentsWithNested, callMeta.parentToolCallId);
		const outerCodemodeHadNested =
			t === "codemode" &&
			!callMeta?.parentToolCallId &&
			!!callMeta?.toolCallId &&
			this.codemodeParentsWithNested.delete(callMeta.toolCallId);
		if (!outerCodemodeHadNested) {
			if (!isFailed) {
				this.consecutiveSameError = 0;
				this.lastErrorHash = null;
			} else {
				const h = shortHash(normalizePayloadForHash(rawText));
				this.consecutiveSameError = h === this.lastErrorHash ? this.consecutiveSameError + 1 : 1;
				this.lastErrorHash = h;
			}
		}
		if (isFailed) return;
		const cmd =
			(t === "bash" || t === "powershell") && typeof input?.command === "string" ? input.command : null;
		// Verification wins over mutation (npm run test also matches MUTATION_OP_RE).
		if (cmd !== null && isVerificationCommand(cmd)) {
			this.unverifiedEdits = false;
			return;
		}
		// Codemode mutations/verifications arrive as nested edit/write/bash tool_results.
		// v6.28.1: positive-match file mutations only — unknown CLI/read commands
		// (hc ls, gh, curl, ketch, ...) must not trip !unverified.
		if (t === "edit" || t === "write" || (cmd !== null && isFileMutatingShellCommand(cmd))) {
			this.unverifiedEdits = true;
		}
	}

	public hasUnverifiedEdits(): boolean {
		return this.unverifiedEdits;
	}

	public getConsecutiveSameError(): number {
		return this.consecutiveSameError;
	}

	/** Evaluate progress at a compaction epoch boundary (fold, emergency sweep, or session_compact). */
	public onCompactionEpoch(input: CompactionEpochInput): CompactionEpochDecision {
		const progressed = this.epochHasNewRead || this.epochHasNewWrite;
		this.epochHasNewRead = false;
		this.epochHasNewWrite = false;

		if (!this.initialized) {
			this.initialized = true;
			return {
				stage: "healthy",
				progressed: true,
				consecutiveStalledEpochs: 0,
				budgetReliefTokens: this.getActiveBudgetRelief(input.turn),
				reliefUntilTurn: this.reliefUntilTurn,
				breakerGraceUntilTurn: this.breakerGraceUntilTurn,
			};
		}

		if (progressed) {
			this.consecutiveStalledEpochs = 0;
			this.livelockBreakerActive = false;
			return {
				stage: "healthy",
				progressed: true,
				consecutiveStalledEpochs: 0,
				budgetReliefTokens: this.getActiveBudgetRelief(input.turn),
				reliefUntilTurn: this.reliefUntilTurn,
				breakerGraceUntilTurn: this.breakerGraceUntilTurn,
			};
		}

		this.consecutiveStalledEpochs += 1;
		this.peakStalledTokens = Math.max(this.peakStalledTokens, Math.max(0, input.tokensBefore));

		if (this.consecutiveStalledEpochs === 1) {
			return {
				stage: "healthy",
				progressed: false,
				consecutiveStalledEpochs: 1,
				budgetReliefTokens: this.getActiveBudgetRelief(input.turn),
				reliefUntilTurn: this.reliefUntilTurn,
				breakerGraceUntilTurn: this.breakerGraceUntilTurn,
			};
		}

		const cap = input.contextWindow > 0 ? Math.round(input.contextWindow * 0.60) : Math.max(input.softBudgetTokens + 48_000, Math.round(this.peakStalledTokens * 1.25));
		const desired = Math.max(Math.round(this.peakStalledTokens * 1.25), input.softBudgetTokens + 48_000);
		this.budgetReliefTokens = Math.max(input.softBudgetTokens, Math.min(cap, desired));
		this.reliefUntilTurn = input.turn + RELIEF_DURATION_TURNS;

		if (this.consecutiveStalledEpochs === 2) {
			return {
				stage: "relief",
				progressed: false,
				consecutiveStalledEpochs: 2,
				budgetReliefTokens: this.budgetReliefTokens,
				reliefUntilTurn: this.reliefUntilTurn,
				breakerGraceUntilTurn: this.breakerGraceUntilTurn,
				note: `[m] livelock guard: 2 zero-progress folds detected; temporarily raising soft budget to ${Math.round(this.budgetReliefTokens / 1000)}k for ${RELIEF_DURATION_TURNS}t so active working set fits`,
			};
		}

		this.livelockBreakerActive = true;
		this.breakerGraceUntilTurn = input.turn + BREAKER_GRACE_TURNS;
		return {
			stage: "breaker",
			progressed: false,
			consecutiveStalledEpochs: this.consecutiveStalledEpochs,
			budgetReliefTokens: this.budgetReliefTokens,
			reliefUntilTurn: this.reliefUntilTurn,
			breakerGraceUntilTurn: this.breakerGraceUntilTurn,
			note: `[m] LIVELOCK WARNING: ${this.consecutiveStalledEpochs} zero-progress compaction epochs; gate paused for ${BREAKER_GRACE_TURNS}t (budget ${Math.round(this.budgetReliefTokens / 1000)}k) — make a concrete write/test or change strategy instead of re-reading and re-folding`,
		};
	}

	public getActiveBudgetRelief(currentTurn: number): number {
		if (this.reliefUntilTurn === null || currentTurn > this.reliefUntilTurn) return 0;
		return this.budgetReliefTokens;
	}

	public isBreakerGraceActive(currentTurn: number): boolean {
		return this.breakerGraceUntilTurn !== null && currentTurn <= this.breakerGraceUntilTurn;
	}

	public isLivelockWarningActive(): boolean {
		return this.livelockBreakerActive;
	}

	public getState() {
		return {
			initialized: this.initialized,
			consecutiveStalledEpochs: this.consecutiveStalledEpochs,
			budgetReliefTokens: this.budgetReliefTokens,
			reliefUntilTurn: this.reliefUntilTurn,
			breakerGraceUntilTurn: this.breakerGraceUntilTurn,
			livelockBreakerActive: this.livelockBreakerActive,
			seenOutputs: this.seenOutputHashes.size,
			seenWrites: this.seenWriteSignatures.size,
		};
	}
}

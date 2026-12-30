// Split from project-ledger.ts: U-curve reset advisor (section 3.4).
import { join } from "node:path";

// ---- 3.4 U-Curve Reset Advisor ---- //

export interface ResetCommand {
	command: string;
	failed: boolean;
	turn?: number;
}

export interface ResetSignalInput {
	turn: number;
	transcriptEdits: number;
	fillRatio: number;
	recentCommands?: ResetCommand[];
	recentFiles?: string[];
	foldedPrefixFiles?: string[];
	lastSignalTurn?: number;
}

export interface ResetSignalResult {
	signal: boolean;
	reason?: "multi_fold_depth" | "idea_basin" | "topic_shift";
	tip?: string;
}

function normalizedPrefix(command: string): string {
	const tokens = command.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return "";
	const runners = new Set(["npm", "npx", "pnpm", "yarn", "bun"]);
	if (runners.has(tokens[0]!) && tokens[1] === "run") return tokens.slice(0, 3).join(" ");
	return tokens.slice(0, 2).join(" ");
}

function jaccard(a: string[], b: string[]): number {
	const A = new Set(a);
	const B = new Set(b);
	if (A.size === 0 && B.size === 0) return 1;
	let inter = 0;
	for (const x of A) if (B.has(x)) inter++;
	const union = A.size + B.size - inter;
	return union === 0 ? 1 : inter / union;
}

function ideaBasin(commands: ResetCommand[], turn: number): boolean {
	const recent = commands.filter((c) => c.turn == null || c.turn >= turn - 6).slice(-6);
	let run = 0;
	let lastPrefix = "";
	for (const c of recent) {
		if (!c.failed) { run = 0; lastPrefix = ""; continue; }
		const p = normalizedPrefix(c.command);
		if (p && p === lastPrefix) run++;
		else { run = 1; lastPrefix = p; }
		if (run >= 3) return true;
	}
	return false;
}

export function evaluateSessionResetSignal(input: ResetSignalInput): ResetSignalResult {
	if (input.lastSignalTurn != null && input.turn - input.lastSignalTurn < 15) return { signal: false };
	const tip = (reason: string): string =>
		`[m] boundary tip (${reason}): /handoff writes a verified baton for a fresh 0-carry session`;
	if (input.transcriptEdits >= 3 && input.fillRatio >= 0.12) {
		return { signal: true, reason: "multi_fold_depth", tip: tip("multi_fold_depth") };
	}
	if (input.recentCommands && ideaBasin(input.recentCommands, input.turn)) {
		return { signal: true, reason: "idea_basin", tip: tip("idea_basin") };
	}
	const recentFiles = [...new Set(input.recentFiles ?? [])];
	if (
		input.transcriptEdits >= 1 &&
		input.turn >= 35 &&
		recentFiles.length >= 3 &&
		jaccard(recentFiles, input.foldedPrefixFiles ?? []) < 0.1
	) {
		return { signal: true, reason: "topic_shift", tip: tip("topic_shift") };
	}
	return { signal: false };
}

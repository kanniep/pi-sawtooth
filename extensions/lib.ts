// ---- Shared leaf helpers (single canonical home) ---- //

import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Atomic text write: temp file + rename. Creates the parent directory if missing. */
export function atomicWriteText(filePath: string, content: string): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, filePath);
}

/**
 * Agent root directory.
 * Read at call time (never cached at module load): --agent-dir sets PI_CODING_AGENT_DIR late.
 */
export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isObj(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Token estimate: round to nearest, minimum 1 (planner semantics). */
export function estimateTokensMinOne(chars: number): number {
	return Math.max(1, Math.round(chars / 4));
}

/** Token estimate: ceil, minimum 0 (session-bridge semantics). */
export function estimateTokensNonNeg(chars: number): number {
	return Math.max(0, Math.ceil(chars / 4));
}

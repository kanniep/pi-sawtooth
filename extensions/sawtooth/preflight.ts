// v6.29 A: codemode pre-execution syntax preflight. The script is the raw
// body of an async function (codemode contract), so we compile it inside an
// async function wrapper with node:vm — parse only, never execute. Sloppy
// mode (no "use strict") keeps the check strictly more permissive than the
// executor: zero false positives on valid scripts (corpus-validated against
// real codemode traffic). Catches the SyntaxError class (151/792 script
// failures in the 251-session corpus) with a script-relative line before any
// tool runs.
import { Script } from "node:vm";

export interface PreflightResult {
	ok: boolean;
	message?: string;
	line?: number;
}

// No parameters: sandbox names (tools, models, load, ...) are free variables
// at parse time — declaring them as params would collide with user consts
// (48 corpus false positives). Parameterless = strictly more permissive.
const WRAP_HEAD = "(async function () {\n";
const WRAP_TAIL = "\n})";
const FILENAME = "codemode-preflight.js";

export function preflightCodemode(code: string): PreflightResult {
	if (typeof code !== "string" || code.trim().length === 0) return { ok: true };
	try {
		new Script(WRAP_HEAD + code + WRAP_TAIL, { filename: FILENAME });
		return { ok: true };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		const stack = err instanceof Error ? (err.stack ?? "") : "";
		const m = stack.match(/codemode-preflight\.js:(\d+)/);
		const line = m ? Math.max(1, Number(m[1]) - 1) : undefined;
		return { ok: false, message, line };
	}
}

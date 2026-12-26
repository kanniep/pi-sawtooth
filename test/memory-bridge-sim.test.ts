import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runSimulation } from "../scripts/sim.ts";

/**
 * v5.4 tinymemory bridge end-to-end: a prov-anchored memory in the shared store
 * faults in as a 0-turn tail note when the agent's codemode script touches the
 * anchored file; a stale memory (file mutated since save) never surfaces.
 */

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

interface Fixture {
	root: string;
	sessionFile: () => string;
}

function makeFixture(stale: boolean): Fixture {
	const root = mkdtempSync(join(tmpdir(), "tm-sim-"));
	const ws = join(root, "workspace");
	mkdirSync(ws, { recursive: true });
	git(ws, "init", "-q");
	git(ws, "config", "user.email", "t@t");
	git(ws, "config", "user.name", "t");
	writeFileSync(join(ws, "a.ts"), "export const A = 1;\n");
	git(ws, "add", ".");
	git(ws, "commit", "-qm", "init");
	const buf = readFileSync(join(ws, "a.ts"));
	const prov = `a.ts@${createHash("sha256").update(buf).digest("hex").slice(0, 12)}:${buf.length}`;
	if (stale) writeFileSync(join(ws, "a.ts"), "export const A = 2; // mutated\n");
	const sha8 = git(ws, "rev-list", "--max-parents=0", "--all").slice(0, 8);
	const memDir = join(root, "tinymemory", "memories", `workspace-${sha8}`);
	mkdirSync(memDir, { recursive: true });
	writeFileSync(
		join(memDir, "20261226-000000-aaaa.md"),
		[
			"---",
			"id: 20261226-000000-aaaa",
			"type: fact",
			'title: "DECISION: keep A=1"',
			"tags: [sawtooth]",
			"created: 2026-12-26T00:00:00.000Z",
			"source: pi-sawtooth",
			`prov: ["${prov}"]`,
			"---",
			"",
			"choice: keep A=1",
			"why: integration probe",
			"",
		].join("\n"),
	);
	return { root, sessionFile: () => join(root, "agent", "sessions", "--workspace--", "sim-session.jsonl") };
}

async function run(root: string): Promise<string> {
	const res = await runSimulation({
		scenario: "ci-coding",
		policy: "opportunistic-v2",
		steps: [{ toolName: "read", codeOverride: 'await tools.read({ path: "a.ts" });', toolOutput: "export const A = 1;" }],
		initialModel: "qwen4-max",
		rootDir: root,
		keepFiles: true,
	});
	return readFileSync(res.sessionFile, "utf8");
}

describe("v5.4 tinymemory bridge (sim end-to-end)", () => {
	it("faults a verified memory in as a 0-turn tail note on file touch (0 prompt mutation)", async () => {
		const fx = makeFixture(false);
		try {
			const wire = await run(fx.root);
			assert.ok(wire.includes("[tm] DECISION: keep A=1"), "fault-in note must appear in the session wire");
			assert.equal((wire.match(/\[tm\] DECISION: keep A=1/g) ?? []).length, 1, "note fires exactly once per session");
		} finally {
			rmSync(fx.root, { recursive: true, force: true });
		}
	});

	it("suppresses stale memories (prov hash mismatch -> 0 fault-in)", async () => {
		const fx = makeFixture(true);
		try {
			const wire = await run(fx.root);
			assert.ok(!wire.includes("[tm]"), "stale memory must never fault in");
		} finally {
			rmSync(fx.root, { recursive: true, force: true });
		}
	});
});

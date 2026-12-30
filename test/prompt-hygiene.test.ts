import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { compactCodemodeSection, formatSessionDate, installCodemodeSectionCompactor } from "../extensions/prompt-hygiene.ts";

describe("prompt-hygiene", () => {
	it("formats session date as local YYYY-MM-DD", () => {
		assert.equal(formatSessionDate(new Date(2026, 11, 24, 0, 30, 0)), "2026-12-24");
		assert.equal(formatSessionDate(new Date(2026, 0, 5, 23, 59, 59)), "2026-01-05");
	});

	it("compacts known built-in and sawtooth codemode blocks into one declare const tools block", () => {
		const raw = [
			"### `read`",
			"Read the contents of a file. Very verbose description...",
			"```ts",
			"declare const tools: { read(args: { path: string }): Promise<string>; };",
			"```",
			"",
			"### `bash`",
			"Execute a bash command...",
			"```ts",
			"declare const tools: { bash(args: { command: string }): Promise<any>; };",
			"```",
			"",
			"### `read_ref`",
			"Retrieve paged-out output...",
			"```ts",
			"declare const tools: { read_ref(args: { id: string }): Promise<string>; };",
			"```",
		].join("\n");

		const compacted = compactCodemodeSection(raw);
		assert.ok(compacted.startsWith("declare const tools: {"));
		assert.ok(compacted.includes("offset?: number /* 1-indexed */"));
		assert.ok(compacted.includes("timeout?: number /* s */"));
		assert.ok(compacted.includes("| string>; // string when EPR receipts large output"));
		assert.ok(compacted.includes("read_ref(args:"));
		assert.ok(compacted.includes("query?: string"));
		assert.ok(compacted.includes("sessionId?: string"));
		assert.ok(!compacted.includes("### `"));
		assert.ok(!compacted.includes("```"));
		// Idempotent when called twice
		assert.equal(compactCodemodeSection(compacted), compacted);
	});

	it("compact_context signature includes memoryAction (schema drift guard)", () => {
		const raw = [
			"### `compact_context`",
			"Curate working memory...",
			"```ts",
			"declare const tools: { compact_context(args: { replaces?: [number, number] }): Promise<string>; };",
			"```",
		].join("\n");
		const compacted = compactCodemodeSection(raw);
		assert.ok(compacted.includes("memoryAction?: { verify?: string; archive?: string }"));
		assert.ok(compacted.includes("ledger?: Array<"));
		assert.equal(compactCodemodeSection(compacted), compacted);
	});

	it("preserves preamble and unknown/MCP tool blocks verbatim", () => {
		const raw = [
			"Namespaces: mcp__github",
			"",
			"### `read`",
			"Verbose read docs",
			"",
			"### `custom_deploy`",
			"Deploy service to cluster.",
		].join("\n");

		const compacted = compactCodemodeSection(raw);
		assert.ok(compacted.startsWith("Namespaces: mcp__github\n\ndeclare const tools: {"));
		assert.ok(compacted.includes("### `custom_deploy`\nDeploy service to cluster."));
	});

	it("returns raw unchanged when no known tool headings exist", () => {
		const raw = "No tool blocks here";
		assert.equal(compactCodemodeSection(raw), raw);
	});

	it("compacts sections.codemode written by later before_agent_start handlers (direct prop & whole-object replace)", () => {
		const opts: { sections?: Record<string, string> } = { sections: {} };
		installCodemodeSectionCompactor(opts, { date: "2026-12-24" });

		// Case 1: later handler mutates sections.codemode directly
		opts.sections!.codemode = "### `read`\nVerbose read\n\n### `bash`\nVerbose bash";
		assert.ok(opts.sections!.codemode.startsWith("declare const tools: {"));
		assert.equal(opts.sections!.date, "2026-12-24");

		// Case 2: later handler replaces options.sections whole object
		opts.sections = {
			...opts.sections,
			codemode: "### `edit`\nVerbose edit\n\n### `write`\nVerbose write",
		};
		const entries = Object.fromEntries(Object.entries(opts.sections));
		assert.ok(entries.codemode!.startsWith("declare const tools: {"));
		assert.ok(entries.codemode!.includes("edit(args:"));
		assert.ok(entries.codemode!.includes("write(args:"));
		assert.equal(entries.date, "2026-12-24");
	});
});

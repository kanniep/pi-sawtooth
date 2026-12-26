import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
	loadProjectAndGlobal,
	loadTinySlug,
	ledgerEntryToFact,
	parseTinyMemory,
	resolveTinySlug,
	saveTinyMemory,
	serializeTinyMemory,
	strictAnchorHarvest,
	tinyMemoryFaultIn,
	tinyMemoryHome,
	verifyTinyMemory,
} from "../extensions/memory-bridge.ts";
import { resolveProjectStorageDir } from "../extensions/project-record.ts";
import type { LedgerEntry } from "../extensions/project-ledger.ts";

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
}

function makeRepo(): { root: string; home: string } {
	const root = mkdtempSync(join(tmpdir(), "tm-repo-"));
	const home = mkdtempSync(join(tmpdir(), "tm-home-"));
	git(root, "init", "-q");
	git(root, "config", "user.email", "t@t");
	git(root, "config", "user.name", "t");
	writeFileSync(join(root, "a.ts"), "export const A = 1;\n");
	git(root, "add", ".");
	git(root, "commit", "-qm", "init");
	process.env.TINYMEMORY_HOME = home;
	return { root, home };
}

function cleanup(root: string, home: string): void {
	delete process.env.TINYMEMORY_HOME;
	rmSync(root, { recursive: true, force: true });
	rmSync(home, { recursive: true, force: true });
}

function provOf(root: string, rel: string): string {
	const buf = readFileSync(join(root, rel));
	return `${rel}@${createHash("sha256").update(buf).digest("hex").slice(0, 12)}:${buf.length}`;
}

function memFixture(overrides: Partial<Parameters<typeof saveTinyMemory>[0]> = {}): Parameters<typeof saveTinyMemory>[0] {
	return {
		id: "",
		type: "fact",
		title: "DECISION: use tabs",
		tags: ["sawtooth"],
		created: Date.now(),
		createdRaw: new Date().toISOString(),
		body: "choice: tabs\n",
		...overrides,
	};
}

describe("memory-bridge: slug resolution", () => {
	it("resolves the git root-commit slug matching tinymemory's scheme", () => {
		const { root, home } = makeRepo();
		try {
			const out = execFileSync("git", ["-C", root, "rev-list", "--max-parents=0", "--all"], { encoding: "utf8" }).trim();
			const sha8 = out.slice(0, 8);
			const s = resolveTinySlug(root);
			assert.ok(s);
			assert.equal(s.how, "git root-commit");
			assert.ok(s.slug.endsWith("-" + sha8), `slug=${s.slug}`);
			assert.ok(s.slug.startsWith(basename(root).toLowerCase().replace(/[^a-z0-9]+/g, "-")), `slug=${s.slug}`);
		} finally {
			cleanup(root, home);
		}
	});

	it("reuses an existing slug dir by -<sha8> suffix (repo renamed)", () => {
		const { root, home } = makeRepo();
		try {
			const out = execFileSync("git", ["-C", root, "rev-list", "--max-parents=0", "--all"], { encoding: "utf8" }).trim();
			const sha8 = out.slice(0, 8);
			mkdirSync(join(home, "memories", "old-name-" + sha8), { recursive: true });
			const s = resolveTinySlug(root);
			assert.equal(s?.slug, "old-name-" + sha8);
		} finally {
			cleanup(root, home);
		}
	});
});

describe("memory-bridge: format round-trip", () => {
	it("serializes and parses (incl. prov extension key, BOM, unknown keys)", () => {
		const mem = memFixture({
			prov: ["src/a.ts@0123456789ab:42"],
			project: "demo",
			source: "pi-sawtooth",
			session: "sess-1",
			branch: "main",
		});
		const text = serializeTinyMemory(mem);
		const parsed = parseTinyMemory(text, 0);
		assert.ok(parsed);
		assert.equal(parsed.title, mem.title);
		assert.deepEqual(parsed.prov, ["src/a.ts@0123456789ab:42"]);
		assert.equal(parsed.session, "sess-1");
		assert.equal(parsed.type, "fact");
		// Unknown frontmatter keys ignored (binary forward-compat), BOM stripped.
		const bom = "\uFEFF" + text.replace("created:", "x-custom: 1\ncreated:");
		assert.ok(parseTinyMemory(bom, 0));
	});
});

describe("memory-bridge: save + recall collapse", () => {
	it("saves via O_EXCL, dedupes identical bodies, supersedes same-slot titles", () => {
		const { root, home } = makeRepo();
		try {
			const s = resolveTinySlug(root)!;
			const r1 = saveTinyMemory(memFixture(), s.slug);
			assert.equal(r1.outcome, "saved");
			const r2 = saveTinyMemory(memFixture(), s.slug);
			assert.equal(r2.outcome, "duplicate");
			assert.equal(r2.id, r1.id);
			// Same slot (type+title), new body -> saved, old hidden from recall.
			const r3 = saveTinyMemory(memFixture({ body: "choice: spaces\n" }), s.slug);
			assert.equal(r3.outcome, "saved");
			assert.deepEqual(r3.superseded, [r1.id]);
			const mems = loadTinySlug(s.slug);
			assert.equal(mems.length, 1);
			assert.equal(mems[0]!.body, "choice: spaces\n");
		} finally {
			cleanup(root, home);
		}
	});

	it("loadProjectAndGlobal merges the _global store", () => {
		const { root, home } = makeRepo();
		try {
			const s = resolveTinySlug(root)!;
			saveTinyMemory(memFixture({ title: "project fact" }), s.slug);
			saveTinyMemory(memFixture({ title: "global fact" }), "_global");
			const mems = loadProjectAndGlobal(s.slug);
			assert.equal(mems.length, 2);
		} finally {
			cleanup(root, home);
		}
	});
});

describe("memory-bridge: staleness firewall", () => {
	it("VERIFIED-CURRENT -> STALE on file mutation or deletion", () => {
		const { root, home } = makeRepo();
		try {
			const prov = provOf(root, "a.ts");
			const mem = memFixture({ prov: [prov] });
			assert.equal(verifyTinyMemory(mem, root), "VERIFIED-CURRENT");
			writeFileSync(join(root, "a.ts"), "export const A = 2;\n");
			assert.equal(verifyTinyMemory(mem, root), "STALE");
			rmSync(join(root, "a.ts"));
			assert.equal(verifyTinyMemory(mem, root), "STALE");
			assert.equal(verifyTinyMemory(memFixture(), root), "UNVERIFIED");
		} finally {
			cleanup(root, home);
		}
	});
});

describe("memory-bridge: fault-in", () => {
	it("surfaces verified memories matching touched files, dedupes shown ids", () => {
		const { root, home } = makeRepo();
		try {
			const prov = provOf(root, "a.ts");
			const mems = [memFixture({ id: "m1", prov: [prov] })];
			const shown = new Set<string>();
			const notes = tinyMemoryFaultIn(mems, root, ["a.ts"], shown);
			assert.equal(notes.length, 1);
			assert.match(notes[0]!, /\[tm\] DECISION: use tabs/);
			assert.deepEqual(tinyMemoryFaultIn(mems, root, ["a.ts"], shown), []);
			// Stale memory never faults in.
			writeFileSync(join(root, "a.ts"), "export const A = 2;\n");
			const shown2 = new Set<string>();
			assert.deepEqual(tinyMemoryFaultIn(mems, root, ["a.ts"], shown2), []);
		} finally {
			cleanup(root, home);
		}
	});
});

describe("memory-bridge: ledger conversion + strict harvest", () => {
	it("converts a LEDGER entry to a prov-anchored fact", () => {
		const entry: LedgerEntry = {
			kind: "DECISION",
			id: "d1",
			src: "pi",
			ts: "2026-12-26",
			choice: "use tinymemory",
			why: "CLI-first, no MCP",
			files: ["src/a.ts"],
			prov: ["src/a.ts@0123456789ab:42"],
		};
		const fact = ledgerEntryToFact(entry, { project: "demo" });
		assert.equal(fact.type, "fact");
		assert.match(fact.title, /^DECISION: use tinymemory/);
		assert.deepEqual(fact.prov, entry.prov);
		assert.match(fact.body, /choice: use tinymemory/);
	});

	it("strictAnchorHarvest: exact anchors only, no-op on free prose", () => {
		const summary = [
			"2) DECISIONS & WHY",
			"- LEDGER DECISION: use O_EXCL writes | why: no locks needed | files: a.ts, b.ts",
			"- LEDGER DEAD_END: tried MCP server | failed_because: violates no-MCP rule",
			"- LEDGER MUST: never spend live API budget",
			"- plain prose decision that must NOT be harvested",
		].join("\n");
		const inputs = strictAnchorHarvest(summary);
		assert.equal(inputs.length, 3);
		assert.equal(inputs[0]!.kind, "DECISION");
		assert.equal(inputs[0]!.choice, "use O_EXCL writes");
		assert.equal(inputs[0]!.why, "no locks needed");
		assert.deepEqual(inputs[0]!.files, ["a.ts", "b.ts"]);
		assert.equal(inputs[1]!.kind, "DEAD_END");
		assert.equal(inputs[1]!.tried, "tried MCP server");
		assert.equal(inputs[1]!.failedBecause, "violates no-MCP rule");
		assert.equal(inputs[2]!.kind, "MUST");
		assert.equal(inputs[2]!.quote, "never spend live API budget");
		assert.equal(strictAnchorHarvest("2) DECISIONS & WHY\n- we decided stuff").length, 0);
	});
});

describe("project-record: v5.4 slug fix", () => {
	it("uses the repo root name, reuses legacy git-<sha12> dirs", () => {
		const root = mkdtempSync(join(tmpdir(), "prj-"));
		const home = mkdtempSync(join(tmpdir(), "tm-home-"));
		try {
			git(root, "init", "-q");
			git(root, "config", "user.email", "t@t");
			git(root, "config", "user.name", "t");
			writeFileSync(join(root, "f.txt"), "x\n");
			git(root, "add", ".");
			git(root, "commit", "-qm", "init");
			process.env.PI_CODING_AGENT_DIR = home;
			const fresh = resolveProjectStorageDir(root);
			assert.match(fresh, /prj-[a-z0-9-]+-[a-f0-9]{12}$/);
			// Legacy dir present -> resolves to it instead.
			const identity = execFileSync("git", ["-C", root, "rev-parse", "--git-common-dir"], { encoding: "utf8" }).trim();
			const abs = identity.startsWith("/") ? identity : join(root, identity);
			const sha12 = createHash("sha256").update(realpathSync(abs)).digest("hex").slice(0, 12);
			const legacy = join(home, "pi-sawtooth", "projects", "git-" + sha12);
			mkdirSync(legacy, { recursive: true });
			assert.equal(resolveProjectStorageDir(root), legacy);
		} finally {
			delete process.env.PI_CODING_AGENT_DIR;
			rmSync(root, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
		}
	});
});

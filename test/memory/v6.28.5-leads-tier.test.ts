/**
 * Role-gated `_leads` tier: lead-only memories (PI_LEAD=1), exact parity with
 * `_global` but invisible to worker sessions on every read path. `_leads` is
 * loaded by loadProjectAndGlobalMemories ONLY when PI_LEAD=1, which gates list,
 * search, recall-block injection and fault-in alike. Workers cannot write it.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
	loadProjectAndGlobalMemories,
	resolveProjectSlug,
	saveHumanMemory,
} from "../../extensions/memory-store.ts";

const root = mkdtempSync(join(tmpdir(), "saw-leads-"));
const home = join(root, "mem");
const cwd = join(root, "proj");
mkdirSync(cwd, { recursive: true });
const prevMem = process.env.PI_SAWTOOTH_MEMORY_DIR;
const prevLead = process.env.PI_LEAD;
const prevBg = process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
process.env.PI_SAWTOOTH_MEMORY_DIR = home;
process.env.PI_SAWTOOTH_DISABLE_BG_SYNC = "1";
const slug = resolveProjectSlug(cwd)!.slug;

function restoreLead(): void {
	if (prevLead === undefined) delete process.env.PI_LEAD;
	else process.env.PI_LEAD = prevLead;
}
function asLead<T>(fn: () => T): T {
	process.env.PI_LEAD = "1";
	try { return fn(); } finally { restoreLead(); }
}
function asWorker<T>(fn: () => T): T {
	delete process.env.PI_LEAD;
	try { return fn(); } finally { restoreLead(); }
}

after(() => {
	if (prevMem === undefined) delete process.env.PI_SAWTOOTH_MEMORY_DIR;
	else process.env.PI_SAWTOOTH_MEMORY_DIR = prevMem;
	restoreLead();
	if (prevBg === undefined) delete process.env.PI_SAWTOOTH_DISABLE_BG_SYNC;
	else process.env.PI_SAWTOOTH_DISABLE_BG_SYNC = prevBg;
	rmSync(root, { recursive: true, force: true });
});

describe("_leads role-gated tier", () => {
	it("blocks worker writes to _leads", () => {
		const res = asWorker(() => saveHumanMemory({ text: "LEADSECRET orchestration rule", title: "leadrule", leads: true, cwd, home }));
		assert.equal(res.outcome, "error");
		assert.match(res.error ?? "", /Only lead sessions/);
	});
	it("allows lead writes to _leads", () => {
		const res = asLead(() => saveHumanMemory({ text: "LEADSECRET orchestration rule", title: "leadrule", leads: true, cwd, home }));
		assert.equal(res.outcome, "saved");
		assert.equal(res.slug, "_leads");
	});
	it("keeps _global universal (control)", () => {
		const res = asLead(() => saveHumanMemory({ text: "UNIVERSAL sync fact", title: "globalfact", global: true, cwd, home }));
		assert.equal(res.outcome, "saved");
		assert.equal(res.slug, "_global");
	});
	it("hides _leads from worker loads but still shows _global", () => {
		const mems = asWorker(() => loadProjectAndGlobalMemories(slug, home, false));
		assert.ok(mems.some((m) => m.slugDir === "_global"), "worker sees _global");
		assert.ok(!mems.some((m) => m.slugDir === "_leads"), "worker must NOT see _leads");
	});
	it("shows both _leads and _global to lead loads", () => {
		const mems = asLead(() => loadProjectAndGlobalMemories(slug, home, false));
		assert.ok(mems.some((m) => m.slugDir === "_leads"), "lead sees _leads");
		assert.ok(mems.some((m) => m.slugDir === "_global"), "lead sees _global");
	});
});

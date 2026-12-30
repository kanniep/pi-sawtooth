// ---- v6.3: MemHouse verify/re-anchor & doctor diagnostics ---- //

import {
	existsSync,
	readdirSync,
	readFileSync,
	writeFileSync
} from "node:fs";
import {
	homedir
} from "node:os";
import {
	join
} from "node:path";
import {
	computeFileProvenance,
	runGitSync,
	verifyProvenanceSpecs
} from "../repo-identity.ts";
import {
	type MemoryEntry,
	serializeMemory,
	parseMemory
} from "./codec.ts";
import {
	memoryStoreHome,
	memoryBaseStoreHome,
	isPathInsideDir
} from "./env.ts";
import {
	loadMemoryCandidates
} from "./gate.ts";
import {
	resolveProjectSlug
} from "./identity.ts";
import {
	detectMovedAnchorPath
} from "./lifecycle.ts";
import {
	verifyMemory,
	sanitizeMemoryLine
} from "./provenance.ts";
import {
	fileParseCache,
	loadProjectAndGlobalMemories
} from "./slots.ts";

export interface RefreshMemoryProvenanceResult {
	ok: boolean;
	id: string;
	action: "unchanged" | "refreshed" | "moved" | "skipped" | "forced";
	message: string;
	newProv?: string[];
	newFiles?: string[];
}

/**
 * Refresh provenance hashes for MODIFIED-SYMBOL-PRESENT (~sym) memories or follow
 * git mv renames when the anchored symbol exists at the moved path. Refuses to
 * blindly re-verify genuinely STALE anchors unless force or explicit overrideFiles.
 */
export function refreshMemoryProvenance(
	mem: MemoryEntry,
	cwd: string,
	opts?: { force?: boolean; overrideFiles?: string[]; home?: string },
): RefreshMemoryProvenanceResult {
	const home = opts?.home ?? memoryStoreHome();
	if (!mem.path || !mem.slugDir || mem.archived) {
		return { ok: false, id: mem.id, action: "skipped", message: `${mem.id}: not an active on-disk memory` };
	}
	if (!isPathInsideDir(mem.path, home)) {
		return { ok: false, id: mem.id, action: "skipped", message: `${mem.id}: read-only base store memory cannot be modified from overlay` };
	}
	if (mem.type !== "fact" && !mem.tags.includes("milestone")) {
		return { ok: true, id: mem.id, action: "skipped", message: `${mem.id}: non-fact session memory skipped` };
	}
	if (opts?.overrideFiles?.length) {
		const newProv: string[] = [];
		const newFiles: string[] = [];
		for (const spec of opts.overrideFiles) {
			const fp = computeFileProvenance(cwd, spec);
			if (!fp.exists) {
				return { ok: false, id: mem.id, action: "skipped", message: `${mem.id}: override path ${spec} missing` };
			}
			newFiles.push(fp.symbol ? `${fp.path}#${fp.symbol}` : fp.path);
			newProv.push(fp.symbol ? `${fp.path}#${fp.symbol}@${fp.sha256_12}:${fp.size}` : fp.prov);
		}
		const body = mem.body.replace(/^files:.*$/m, "files: " + newFiles.join(", "));
		const updated: MemoryEntry = { ...mem, prov: newProv, body };
		writeFileSync(mem.path, serializeMemory(updated), "utf8");
		fileParseCache.delete(mem.path); // same-size rewrite within one mtime tick must not serve a stale parse
		return {
			ok: true,
			id: mem.id,
			action: opts.force ? "forced" : "refreshed",
			message: `${mem.id}: re-anchored to ${newFiles.join(", ")}`,
			newProv,
			newFiles,
		};
	}

	const st = verifyMemory(mem, cwd);
	if (st === "VERIFIED-CURRENT" || st === "UNVERIFIED") {
		return { ok: true, id: mem.id, action: "unchanged", message: `${mem.id}: already ${st}` };
	}

	const newProv: string[] = [];
	const newFiles: string[] = [];
	let movedAny = false;
	for (const p of mem.prov ?? []) {
		const at = p.lastIndexOf("@");
		const rawSpec = at >= 0 ? p.slice(0, at) : p;
		const hashIdx = rawSpec.indexOf("#");
		const oldRel = hashIdx >= 0 ? rawSpec.slice(0, hashIdx) : rawSpec;
		const symbol = hashIdx >= 0 ? rawSpec.slice(hashIdx + 1) : undefined;
		let targetRel = oldRel;
		if (!existsSync(join(cwd, oldRel))) {
			// Deleted path: attempt git mv / touched-path rename following before refusing.
			const moved = detectMovedAnchorPath(cwd, oldRel, symbol);
			if (moved) {
				targetRel = moved;
				movedAny = true;
			} else if (!opts?.force) {
				return { ok: false, id: mem.id, action: "skipped", message: `${mem.id}: anchor ${oldRel} missing and rename not found — re-save with --file <path>#<sym> or pass --force` };
			}
		} else if (symbol && !opts?.force) {
			// Path exists: refuse to re-hash when the anchored symbol itself is gone (true content drift).
			const single = verifyProvenanceSpecs([p], cwd).status;
			if (single === "STALE") {
				return { ok: false, id: mem.id, action: "skipped", message: `${mem.id}: STALE anchor ${oldRel}#${symbol} broken — re-save with --file <path>#<sym> or pass --force` };
			}
		}
		const fp = computeFileProvenance(cwd, symbol ? `${targetRel}#${symbol}` : targetRel);
		if (!fp.exists && !opts?.force) {
			return { ok: false, id: mem.id, action: "skipped", message: `${mem.id}: target ${targetRel} missing` };
		}
		newFiles.push(fp.symbol ? `${fp.path}#${fp.symbol}` : fp.path);
		newProv.push(fp.symbol ? `${fp.path}#${fp.symbol}@${fp.sha256_12}:${fp.size}` : fp.prov);
	}
	if (newProv.length === 0) {
		return { ok: true, id: mem.id, action: "unchanged", message: `${mem.id}: no provenance anchors` };
	}
	let body = mem.body;
	if (movedAny) {
		const filesLine = body.match(/^files:.*$/m)?.[0];
		if (filesLine) {
			body = body.replace(filesLine, "files: " + newFiles.join(", "));
		}
	}
	const updated: MemoryEntry = { ...mem, prov: newProv, body };
	writeFileSync(mem.path, serializeMemory(updated), "utf8");
	fileParseCache.delete(mem.path); // same-size rewrite within one mtime tick must not serve a stale parse
	const action = movedAny ? "moved" : opts?.force ? "forced" : "refreshed";
	return {
		ok: true,
		id: mem.id,
		action,
		message: `${mem.id}: ${action} (${newFiles.join(", ")})`,
		newProv,
		newFiles,
	};
}

export interface MemoryDoctorIssue {
	level: "warn" | "error";
	kind: string;
	id?: string;
	message: string;
	fix?: string;
}

export interface MemoryDoctorSync {
	gitInitialized: boolean;
	remote: string | null;
	branch: string | null;
	dirtyCount: number;
	ahead: number;
	behind: number;
	lastError?: string | null;
}

/** Local zero-circular-dependency git sync probe (memory-sync imports this module, so no reverse import). */
function probeSyncForDoctor(home: string): MemoryDoctorSync {
	const gitInitialized = existsSync(join(home, ".git"));
	if (!gitInitialized) {
		return { gitInitialized: false, remote: null, branch: null, dirtyCount: 0, ahead: 0, behind: 0 };
	}
	const remote = runGitSync(home, ["remote", "get-url", "origin"]) || null;
	const branch = runGitSync(home, ["symbolic-ref", "--short", "HEAD"]) || null;
	const dirtyOut = runGitSync(home, ["status", "--porcelain", "--", ".gitignore", "memories"]);
	const dirtyCount = dirtyOut ? dirtyOut.split("\n").filter(Boolean).length : 0;
	let ahead = 0;
	let behind = 0;
	const ab = runGitSync(home, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]);
	if (ab) {
		const [a, b] = ab.split(/\s+/).map((n) => Number.parseInt(n, 10) || 0);
		ahead = a ?? 0;
		behind = b ?? 0;
	}
	let lastError: string | null = null;
	try {
		const stamp = JSON.parse(readFileSync(join(home, ".sync.stamp"), "utf8")) as { ok?: boolean; error?: string | null };
		if (stamp.ok === false) lastError = stamp.error ?? "last sync failed";
	} catch { /* no stamp yet */ }
	return { gitInitialized, remote, branch, dirtyCount, ahead, behind, lastError };
}

export interface MemoryDoctorReport {
	home: string;
	baseHome?: string;
	cwd: string;
	slug: string;
	counts: {
		total: number;
		verified: number;
		sym: number;
		unverified: number;
		stale: number;
		sessions: number;
		global: number;
		leads: number;
		candidates: number;
		unreadable: number;
	};
	sync: MemoryDoctorSync;
	issues: MemoryDoctorIssue[];
	ok: boolean;
}

/** Real store diagnostics: unreadable files, drifted/broken anchors, staged candidates, legacy dir, sync health. */
export function diagnoseMemoryStore(cwd: string, home = memoryStoreHome()): MemoryDoctorReport {
	const slugObj = resolveProjectSlug(cwd, home);
	const slug = slugObj?.slug ?? "unknown";
	const mems = slugObj ? loadProjectAndGlobalMemories(slugObj.slug, home, false) : [];
	const counts = { total: mems.length, verified: 0, sym: 0, unverified: 0, stale: 0, sessions: 0, global: 0, leads: 0, candidates: 0, unreadable: 0 };
	const issues: MemoryDoctorIssue[] = [];
	const slugDir = join(home, "memories", slug);
	if (existsSync(slugDir)) {
		for (const f of readdirSync(slugDir)) {
			if (!f.endsWith(".md")) continue;
			try {
				const text = readFileSync(join(slugDir, f), "utf8");
				const parsed = parseMemory(text, Date.now());
				if (!parsed) {
					counts.unreadable++;
					issues.push({ level: "error", kind: "unreadable_file", id: f, message: `Cannot parse ${f}: missing/invalid YAML frontmatter`, fix: `inspect or remove memories/${slug}/${f}` });
				}
			} catch (err) {
				counts.unreadable++;
				issues.push({ level: "error", kind: "unreadable_file", id: f, message: `Cannot parse ${f}: ${String(err).slice(0, 80)}`, fix: `inspect or remove memories/${slug}/${f}` });
			}
		}
	}
	for (const m of mems) {
		if (m.slugDir === "_global") counts.global++;
		if (m.slugDir === "_leads") counts.leads++;
		if (m.type === "session") {
			counts.sessions++;
			// Historical session snapshots (handoffs, milestones, migrated sessions) are aged by prune,
			// not live code invariants — don't emit false-positive anchor-drift warnings for them.
			continue;
		}
		const st = verifyMemory(m, cwd);
		if (st === "VERIFIED-CURRENT") counts.verified++;
		else if (st === "MODIFIED-SYMBOL-PRESENT") {
			counts.sym++;
			issues.push({ level: "warn", kind: "modified_symbol", id: m.id, message: `Anchor modified (symbol present): ${sanitizeMemoryLine(m.title, 72)}`, fix: `sawtooth-memory verify ${m.id}` });
		} else if (st === "STALE") {
			counts.stale++;
			issues.push({ level: "warn", kind: "stale_anchor", id: m.id, message: `Broken anchor: ${sanitizeMemoryLine(m.title, 72)}`, fix: `sawtooth-memory verify ${m.id} --file <path>#<sym> or archive ${m.id}` });
		} else {
			counts.unverified++;
		}
	}
	const cands = slugObj ? loadMemoryCandidates(slugObj.slug, home) : [];
	counts.candidates = cands.length;
	if (cands.length > 0) {
		issues.push({ level: "warn", kind: "staged_candidates", message: `${cands.length} GovMem candidate(s) awaiting review`, fix: "sawtooth-memory candidates" });
	}
	const legacyDir = join(homedir(), ".tinymemory");
	if (existsSync(legacyDir) && legacyDir !== home) {
		issues.push({ level: "warn", kind: "legacy_store", message: `Legacy ~/.tinymemory still exists at ${legacyDir}`, fix: "sawtooth-memory migrate-store" });
	}
	const baseHome = memoryBaseStoreHome(home);
	const sync = probeSyncForDoctor(home);
	if (!sync.gitInitialized && !baseHome) {
		issues.push({ level: "warn", kind: "sync_off", message: "Git sync not initialized", fix: "sawtooth-memory init <git-remote-url>" });
	} else {
		if (sync.lastError) {
			issues.push({ level: "error", kind: "sync_error", message: `Last sync failed: ${sync.lastError}`, fix: "sawtooth-memory sync" });
		}
		if (sync.dirtyCount > 0) issues.push({ level: "warn", kind: "dirty", message: `${sync.dirtyCount} uncommitted memory change(s)`, fix: "sawtooth-memory sync" });
		if (sync.ahead > 0) issues.push({ level: "warn", kind: "ahead", message: `${sync.ahead} commit(s) ahead of remote`, fix: "sawtooth-memory sync" });
		if (sync.behind > 0) issues.push({ level: "warn", kind: "behind", message: `${sync.behind} commit(s) behind remote`, fix: "sawtooth-memory sync" });
	}
	return { home, baseHome, cwd, slug, counts, sync, issues, ok: issues.every((i) => i.level !== "error") && counts.unreadable === 0 };
}

export function formatMemoryDoctorReport(rep: MemoryDoctorReport): string {
	const lines = [
		`memory doctor (${rep.home}) | slug=${rep.slug} | total=${rep.counts.total} (verified=${rep.counts.verified}, sym=${rep.counts.sym}, unverified=${rep.counts.unverified}, stale=${rep.counts.stale}, sessions=${rep.counts.sessions}, global=${rep.counts.global}, leads=${rep.counts.leads}, candidates=${rep.counts.candidates}, unreadable=${rep.counts.unreadable})`,
		...(rep.baseHome ? [`base-store: ${rep.baseHome} (read-only layered)`] : []),
		rep.sync.gitInitialized
			? `git-sync: ${rep.sync.remote ?? "local-only"} (branch=${rep.sync.branch ?? "?"}, dirty=${rep.sync.dirtyCount}, ahead=${rep.sync.ahead}, behind=${rep.sync.behind})`
			: rep.baseHome
				? "git-sync: overlay (isolated from canonical store)"
				: "git-sync: off (run: sawtooth-memory init <git-remote-url>)",
	];
	if (rep.issues.length === 0) {
		lines.push("health: OK (0 issues)");
	} else {
		lines.push(`health: ${rep.ok ? "WARN" : "ERROR"} (${rep.issues.length} issue(s))`);
		for (const i of rep.issues.slice(0, 12)) {
			lines.push(`  - [${i.level}] ${i.kind}${i.id ? " " + i.id : ""}: ${i.message}${i.fix ? " -> " + i.fix : ""}`);
		}
		if (rep.issues.length > 12) lines.push(`  … (+${rep.issues.length - 12} more)`);
	}
	return lines.join("\n");
}


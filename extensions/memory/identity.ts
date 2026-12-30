// ---- Project Identity & Slugging (Worktree-safe root-commit SHA8 + UTF-8 FNV-1a) ---- //

import {
	existsSync,
	readdirSync,
	realpathSync
} from "node:fs";
import {
	tmpdir
} from "node:os";
import {
	basename,
	dirname,
	join,
	resolve,
	sep
} from "node:path";
import {
	resolveWorkspaceIdentity
} from "../repo-identity.ts";
import {
	memoryStoreHome,
	memoryBaseStoreHome
} from "./env.ts";

function slugSanitize(raw: string): string {
	let out = "";
	let prevDash = false;
	for (const ch of raw) {
		if (/[\p{L}\p{N}]/u.test(ch)) {
			out += ch.toLowerCase();
			prevDash = false;
		} else if (!prevDash && out.length > 0) {
			out += "-";
			prevDash = true;
		}
	}
	return out.replace(/-+$/, "") || "project";
}

/** 32-bit FNV-1a hash over UTF-8 bytes -> 8 lowercase hex chars. */
export function fnv8(s: string): string {
	const bytes = Buffer.from(s, "utf8");
	let h = 0x811c9dc5;
	for (let i = 0; i < bytes.length; i++) {
		h ^= bytes[i]!;
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(16).padStart(8, "0");
}

function listProjectDirs(home: string): string[] {
	const memRoot = join(home, "memories");
	if (!existsSync(memRoot)) return [];
	try {
		return readdirSync(memRoot, { withFileTypes: true })
			.filter((d) => d.isDirectory() && d.name !== "_global" && d.name !== "_leads")
			.map((d) => d.name)
			.sort();
	} catch {
		return [];
	}
}

export function findSlugsBySuffix(sha8: string, home = memoryStoreHome()): string[] {
	const suffix = "-" + sha8;
	return listProjectDirs(home).filter((name) => name.endsWith(suffix));
}

export interface ProjectSlug {
	slug: string;
	name: string;
	how: string;
}

/**
 * v6.28.4: ephemeral/temp workspace roots. Benchmark/smoke runs under /tmp,
 * /private/tmp, /var/folders (macOS per-user temp), /dev/shm or os.tmpdir()
 * must never create project memories in a persistent store. Matching is
 * segment-boundary based ("/tmp" or "/tmp/...", NEVER "/tmpfoo") and
 * symlink-normalized via realpath of the longest existing ancestor, so
 * macOS /tmp -> /private/tmp and symlinked cwd paths both resolve correctly.
 */
const EPHEMERAL_ROOTS = ["/tmp", "/private/tmp", "/var/folders", "/dev/shm"];

function realpathBestEffort(p: string): string {
	let cur = p;
	const tail: string[] = [];
	while (!existsSync(cur)) {
		const parent = dirname(cur);
		if (parent === cur) break;
		tail.unshift(basename(cur));
		cur = parent;
	}
	try {
		cur = realpathSync(cur);
	} catch { /* keep the resolved path */ }
	return tail.length > 0 ? join(cur, ...tail) : cur;
}

export function isEphemeralWorkspace(cwd: string): boolean {
	if (!cwd) return false;
	const norm = (p: string) => resolve(p).split(sep).join("/");
	const roots = new Set<string>();
	for (const r of [...EPHEMERAL_ROOTS, tmpdir()]) {
		roots.add(norm(r));
		roots.add(norm(realpathBestEffort(resolve(r))));
	}
	const resolved = resolve(cwd);
	const candidates = [norm(resolved), norm(realpathBestEffort(resolved))];
	for (const c of candidates) {
		for (const r of roots) {
			if (c === r || c.startsWith(r + "/")) return true;
		}
	}
	return false;
}

export function resolveProjectSlug(cwd: string, home = memoryStoreHome()): ProjectSlug | null {
	if (!cwd) return null;
	// v6.28.4: ephemeral workspaces must never pollute a persistent memory
	// store. Temp test homes (os.tmpdir()) stay fully functional; explicit
	// PI_SAWTOOTH_ALLOW_TMP_MEMORY=1 opts back in. Checked BEFORE workspace
	// identity resolution so not even the state/repo-roots.json cache is
	// written for suppressed workspaces.
	if (
		process.env.PI_SAWTOOTH_ALLOW_TMP_MEMORY !== "1" &&
		isEphemeralWorkspace(cwd) &&
		!isEphemeralWorkspace(home)
	) {
		return null;
	}
	const ws = resolveWorkspaceIdentity(cwd, home);
	const base = ws.name;
	if (ws.isGit && ws.rootSha8s.length > 0) {
		const basePrefix = slugSanitize(base);
		const primarySha8 = ws.rootSha8s[0]!;
		const matchProjectDir = (dirs: string[]): string | undefined => {
			// 1) Exact "<repoName>-<sha8>" match across any root (also heals pre-fix sorted caches).
			for (const sha8 of ws.rootSha8s) {
				const exact = basePrefix + "-" + sha8;
				if (dirs.includes(exact)) return exact;
			}
			// 2) Rename-survival fallback: only match another repo name's dir on the primary lineage root,
			// never on secondary roots brought in via subtree/unrelated-history merges.
			return dirs.find((d) => d.endsWith("-" + primarySha8));
		};
		const dirs = listProjectDirs(home);
		const match = matchProjectDir(dirs);
		if (match) return { slug: match, name: base, how: "git root-commit (existing)" };
		const baseHome = memoryBaseStoreHome(home);
		if (baseHome) {
			const baseMatch = matchProjectDir(listProjectDirs(baseHome));
			if (baseMatch) return { slug: baseMatch, name: base, how: "git root-commit (base)" };
		}
		return { slug: basePrefix + "-" + primarySha8, name: base, how: "git root-commit" };
	}
	return { slug: slugSanitize(base) + "-" + fnv8(cwd), name: base, how: "path hash (not a git repo)" };
}


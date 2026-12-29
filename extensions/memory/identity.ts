// ---- Project Identity & Slugging (Worktree-safe root-commit SHA8 + UTF-8 FNV-1a) ---- //

import {
	existsSync,
	readdirSync
} from "node:fs";
import {
	join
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
			.filter((d) => d.isDirectory() && d.name !== "_global")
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

export function resolveProjectSlug(cwd: string, home = memoryStoreHome()): ProjectSlug | null {
	if (!cwd) return null;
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


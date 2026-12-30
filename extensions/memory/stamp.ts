// ---- mtimeNs-Cached Store Stamp (0 readdirSync calls warm) ---- //

import {
	readdirSync,
	statSync
} from "node:fs";
import {
	join
} from "node:path";
import {
	memoryStoreHome,
	memoryBaseStoreHome
} from "./env.ts";
import {
	findSlugsBySuffix
} from "./identity.ts";

interface DirStampCache {
	memRootMtimeNs: bigint;
	slugs: string[];
	stamp: string;
}

const storeStampCache = new Map<string, DirStampCache>();

function computeSingleStoreStamp(slug: string, storeHome: string, extraSlugs?: readonly string[]): string {
	const memRoot = join(storeHome, "memories");
	let rootMtimeNs = 0n;
	try {
		rootMtimeNs = statSync(memRoot, { bigint: true }).mtimeNs;
	} catch {
		return "missing";
	}
	const cacheKey = storeHome + "|" + slug;
	const cached = storeStampCache.get(cacheKey);
	const suffixMatch = /-([0-9a-f]{8})$/.exec(slug);
	const slugs =
		cached && cached.memRootMtimeNs === rootMtimeNs
			? cached.slugs
			: Array.from(new Set([slug, ...(extraSlugs ?? []), ...(suffixMatch ? findSlugsBySuffix(suffixMatch[1]!, storeHome) : []), "_global", ...(process.env.PI_LEAD === "1" ? ["_leads"] : [])]));

	const parts: string[] = [String(rootMtimeNs)];
	for (const s of slugs) {
		const dir = join(memRoot, s);
		try {
			const st = statSync(dir, { bigint: true });
			parts.push(s + ":" + st.mtimeNs + ":" + st.size);
		} catch {
			// absent
		}
	}
	const stamp = parts.join("|");
	storeStampCache.set(cacheKey, { memRootMtimeNs: rootMtimeNs, slugs, stamp });
	return stamp;
}

export function computeMemoryStoreStamp(slug: string, home = memoryStoreHome()): string {
	const primary = computeSingleStoreStamp(slug, home);
	const baseHome = memoryBaseStoreHome(home);
	if (!baseHome) return primary;
	const baseStamp = computeSingleStoreStamp(slug, baseHome);
	return primary + "||base:" + baseStamp;
}


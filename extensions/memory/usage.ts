// ---- Local Usage / Utility Tracking (AMIE shown-vs-opened + bounded crowding suppression) ---- //

import {
	mkdirSync,
	readFileSync,
	statSync,
	writeFileSync
} from "node:fs";
import {
	join
} from "node:path";
import {
	searchMemories
} from "./diversity.ts";
import {
	memoryStoreHome
} from "./env.ts";

export interface MemoryUsageEntry {
	/** Explicit recall/open count (backward-compatible primary utility counter). */
	hits: number;
	lastUsed: number;
	/** L1 impression count (fault-in surfaced without necessarily being opened). */
	shown?: number;
	/** Explicit open/search count (read_ref("mem:<id>") or searchMemories hit). */
	opened?: number;
	lastShown?: number;
	lastOpened?: number;
}

type UsageMap = Record<string, MemoryUsageEntry>;
const usageCache = new Map<string, { mtimeMs: number; map: UsageMap }>();

export function loadMemoryUsage(home = memoryStoreHome()): UsageMap {
	const p = join(home, "state", "usage.json");
	try {
		const st = statSync(p);
		const cached = usageCache.get(p);
		if (cached && cached.mtimeMs === st.mtimeMs) return cached.map;
		const parsed = JSON.parse(readFileSync(p, "utf8")) as UsageMap;
		if (parsed && typeof parsed === "object") {
			usageCache.set(p, { mtimeMs: st.mtimeMs, map: parsed });
			return parsed;
		}
	} catch {
		// fresh usage state
	}
	return {};
}

function persistUsageMap(home: string, map: UsageMap): void {
	const stateDir = join(home, "state");
	const p = join(stateDir, "usage.json");
	const keys = Object.keys(map);
	if (keys.length > 500) {
		keys.sort(
			(a, b) =>
				Math.max(map[b]?.lastUsed ?? 0, map[b]?.lastShown ?? 0) -
				Math.max(map[a]?.lastUsed ?? 0, map[a]?.lastShown ?? 0),
		);
		for (const k of keys.slice(500)) delete map[k];
	}
	try {
		mkdirSync(stateDir, { recursive: true });
		writeFileSync(p, JSON.stringify(map), "utf8");
		usageCache.set(p, { mtimeMs: statSync(p).mtimeMs, map });
	} catch {
		// best effort
	}
}

/** Record explicit recall/open utility (read_ref("mem:<id>") or searchMemories). */
export function recordMemoryUsage(ids: readonly string[], home = memoryStoreHome()): void {
	if (ids.length === 0) return;
	const map = { ...loadMemoryUsage(home) };
	const now = Date.now();
	for (const id of ids) {
		if (!id) continue;
		const cur = map[id] ?? { hits: 0, lastUsed: 0 };
		const opened = (cur.opened ?? cur.hits ?? 0) + 1;
		map[id] = {
			...cur,
			hits: cur.hits + 1,
			opened,
			lastUsed: now,
			lastOpened: now,
		};
	}
	persistUsageMap(home, map);
}

/** Record passive L1 fault-in impression without inflating explicit open utility (AMIE anti-crowding). */
export function recordMemoryImpression(ids: readonly string[], home = memoryStoreHome()): void {
	if (ids.length === 0) return;
	const map = { ...loadMemoryUsage(home) };
	const now = Date.now();
	for (const id of ids) {
		if (!id) continue;
		const cur = map[id] ?? { hits: 0, lastUsed: 0 };
		map[id] = {
			...cur,
			shown: (cur.shown ?? 0) + 1,
			lastShown: now,
		};
	}
	persistUsageMap(home, map);
}

/** v6.4: GC AMIE usage keys for ids that left the active set (archive/supersede/prune). */
export function dropMemoryUsage(ids: readonly string[], home = memoryStoreHome()): void {
	if (ids.length === 0) return;
	const map = { ...loadMemoryUsage(home) };
	let changed = false;
	for (const id of ids) {
		if (id && map[id]) {
			delete map[id];
			changed = true;
		}
	}
	if (changed) persistUsageMap(home, map);
}

/**
 * AMIE-inspired utility multiplier:
 *  - Rewards explicitly opened/recalled facts: 1 + 0.35 * ln(1 + opened)
 *  - Applies bounded suppression (floor 0.55x) to repeatedly surfaced L1 facts that are never opened,
 *    preventing rich-get-richer crowding while never deleting any memory.
 */
export function computeUtilityFactor(entry?: MemoryUsageEntry): number {
	if (!entry) return 1.0;
	const opened = entry.opened ?? entry.hits ?? 0;
	const shown = entry.shown ?? 0;
	const boost = 1.0 + 0.35 * Math.log1p(Math.max(0, opened));
	const unusedExcess =
		opened === 0
			? Math.max(0, shown - 3)
			: shown >= 6 && opened / shown < 0.1
				? Math.max(0, shown - opened * 8 - 2)
				: 0;
	const suppression = unusedExcess > 0 ? Math.max(0.55, 1.0 / (1.0 + 0.25 * Math.log1p(unusedExcess))) : 1.0;
	return boost * suppression;
}


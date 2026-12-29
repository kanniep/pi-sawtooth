// ---- Memory Data Model & Markdown/YAML Codec ---- //

import {
	join
} from "node:path";
import {
	normalizeLedgerCategory,
	type LedgerCategory
} from "../project-ledger.ts";

export type MemoryType = "session" | "fact";
export type MemoryCategory = LedgerCategory;

export function normalizeMemoryCategory(raw?: string): MemoryCategory | undefined {
	return normalizeLedgerCategory(raw);
}

/** Durable categories that do not depend on code file hashes and must never decay on refactors. */
export function isUnanchoredDurableCategory(cat?: MemoryCategory): boolean {
	return cat === "user" || cat === "feedback" || cat === "reference";
}

export interface MemoryEntry {
	id: string;
	type: MemoryType;
	title: string;
	project?: string;
	tags: string[];
	created: number;
	createdRaw: string;
	source?: string;
	session?: string;
	transcript?: string;
	branch?: string;
	gitHead?: string;
	/** Provenance specs: ["rel/path[#symbol]@sha256_12:lfBytes"] */
	prov?: string[];
	/** Archived predecessor memory ID when this entry superseded an older one. */
	supersedes?: string;
	/** Optional deterministic replacement slot key (MemStrata; same slot+scope supersedes cleanly). */
	slot?: string;
	/** Optional conditional scope (MemConflict; e.g. "prod", "test", "linux" — distinct scopes never supersede). */
	scope?: string;
	/** Optional non-derivable category: user | feedback | project | reference (v6.2). */
	category?: MemoryCategory;
	body: string;
	path?: string;
	slugDir?: string;
	archived?: boolean;
}

function yamlStr(s: string): string {
	const clean = s.replace(/\r?\n/g, " ").trim();
	if (/^[a-zA-Z0-9._\/@:-]+$/.test(clean) && !/^(true|false|null|~)$/i.test(clean)) return clean;
	return JSON.stringify(clean);
}

export function serializeMemory(mem: MemoryEntry): string {
	const lines = [
		"---",
		"id: " + mem.id,
		"type: " + mem.type,
		"title: " + yamlStr(mem.title),
		...(mem.project ? ["project: " + yamlStr(mem.project)] : []),
		"tags: [" + mem.tags.map(yamlStr).join(", ") + "]",
		"created: " + mem.createdRaw,
	];
	if (mem.source) lines.push("source: " + yamlStr(mem.source));
	if (mem.session) lines.push("session: " + yamlStr(mem.session));
	if (mem.transcript) lines.push("transcript: " + yamlStr(mem.transcript));
	if (mem.branch) lines.push("branch: " + yamlStr(mem.branch));
	if (mem.gitHead) lines.push("git_head: " + yamlStr(mem.gitHead));
	if (mem.supersedes) lines.push("supersedes: " + yamlStr(mem.supersedes));
	if (mem.slot) lines.push("slot: " + yamlStr(mem.slot));
	if (mem.scope) lines.push("scope: " + yamlStr(mem.scope));
	if (mem.category) lines.push("category: " + yamlStr(mem.category));
	if (mem.prov && mem.prov.length > 0) {
		lines.push("prov: [" + mem.prov.map(yamlStr).join(", ") + "]");
	}
	lines.push("---", "");
	return lines.join("\n") + mem.body.replace(/\r\n/g, "\n").trimEnd() + "\n";
}

function unquoteYaml(v: string): string {
	const t = v.trim();
	if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
		try {
			return JSON.parse(t) as string;
		} catch {
			return t.slice(1, -1);
		}
	}
	if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
		return t.slice(1, -1).replace(/''/g, "'");
	}
	return t;
}

function parseYamlArray(raw: string): string[] {
	const t = raw.trim();
	if (!t.startsWith("[") || !t.endsWith("]")) return [];
	const inner = t.slice(1, -1).trim();
	if (!inner) return [];
	const items: string[] = [];
	let cur = "";
	let quote: string | null = null;
	let esc = false;
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i]!;
		if (quote) {
			cur += ch;
			if (esc) esc = false;
			else if (ch === "\\" && quote === '"') esc = true;
			else if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			cur += ch;
		} else if (ch === ",") {
			const val = unquoteYaml(cur);
			if (val) items.push(val);
			cur = "";
		} else {
			cur += ch;
		}
	}
	const tail = unquoteYaml(cur);
	if (tail) items.push(tail);
	return items;
}

export function parseMemory(text: string, fallbackCreated: number): MemoryEntry | null {
	const norm = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
	if (!norm.startsWith("---\n")) return null;
	const endIdx = norm.indexOf("\n---", 4);
	if (endIdx < 0) return null;
	const header = norm.slice(4, endIdx);
	const afterEnd = norm.slice(endIdx + 4);
	const body = afterEnd.startsWith("\n") ? afterEnd.slice(1).trim() : afterEnd.trim();

	const map = new Map<string, string>();
	const lines = header.split("\n");
	let curListKey: string | null = null;
	const listValues = new Map<string, string[]>();

	for (const line of lines) {
		if (/^\s*-\s+/.test(line) && curListKey) {
			const item = unquoteYaml(line.replace(/^\s*-\s+/, ""));
			if (item) {
				const arr = listValues.get(curListKey) ?? [];
				arr.push(item);
				listValues.set(curListKey, arr);
			}
			continue;
		}
		curListKey = null;
		const colon = line.indexOf(":");
		if (colon <= 0) continue;
		const key = line.slice(0, colon).trim();
		const val = line.slice(colon + 1).trim();
		if (!val) curListKey = key;
		else map.set(key, val);
	}

	const id = unquoteYaml(map.get("id") ?? "");
	const rawType = unquoteYaml(map.get("type") ?? "fact");
	const type: MemoryType = rawType === "session" ? "session" : "fact";
	const title = unquoteYaml(map.get("title") ?? "");
	if (!title) return null;

	const project = unquoteYaml(map.get("project") ?? "");
	const createdRaw = unquoteYaml(map.get("created") ?? "");
	const parsedDate = Date.parse(createdRaw);
	const created = Number.isFinite(parsedDate) ? parsedDate : fallbackCreated;
	const tags = map.has("tags") ? parseYamlArray(map.get("tags")!) : (listValues.get("tags") ?? []);
	const prov = map.has("prov") ? parseYamlArray(map.get("prov")!) : listValues.get("prov");

	return {
		id,
		type,
		title,
		project,
		tags,
		created,
		createdRaw: createdRaw || new Date(created).toISOString(),
		source: map.has("source") ? unquoteYaml(map.get("source")!) : undefined,
		session: map.has("session") ? unquoteYaml(map.get("session")!) : undefined,
		transcript: map.has("transcript") ? unquoteYaml(map.get("transcript")!) : undefined,
		branch: map.has("branch") ? unquoteYaml(map.get("branch")!) : undefined,
		gitHead: map.has("git_head") ? unquoteYaml(map.get("git_head")!) : undefined,
		supersedes: map.has("supersedes") ? unquoteYaml(map.get("supersedes")!) : undefined,
		slot: map.has("slot") ? unquoteYaml(map.get("slot")!).trim().toLowerCase() || undefined : undefined,
		scope: map.has("scope") ? unquoteYaml(map.get("scope")!).trim().toLowerCase() || undefined : undefined,
		category: map.has("category") ? normalizeMemoryCategory(unquoteYaml(map.get("category")!)) : undefined,
		prov: prov && prov.length > 0 ? prov : undefined,
		body,
	};
}


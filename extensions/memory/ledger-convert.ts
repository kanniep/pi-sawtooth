// ---- Ledger <-> Memory Conversion & Deduplication ---- //

import {
	createHash
} from "node:crypto";
import {
	join
} from "node:path";
import {
	type LedgerEntry,
	type LedgerEntryInput,
	type LedgerKind
} from "../project-ledger.ts";
import {
	type MemoryCategory,
	normalizeMemoryCategory,
	type MemoryEntry
} from "./codec.ts";
import {
	stripPrivateTags
} from "./privacy.ts";

export interface MemorySessionMeta {
	project: string;
	session?: string;
	transcript?: string;
	branch?: string;
}

export function ledgerEntryToFact(entry: LedgerEntry, meta: MemorySessionMeta): MemoryEntry {
	const head =
		entry.kind === "DECISION"
			? entry.choice ?? entry.id
			: entry.kind === "DEAD_END"
				? entry.tried ?? entry.id
				: entry.quote ?? entry.id;
	const title = (entry.kind + ": " + head).slice(0, 100);
	const bodyLines: string[] = [];
	if (entry.kind === "DECISION") {
		bodyLines.push("choice: " + (entry.choice ?? ""));
		bodyLines.push("why: " + (entry.why ?? ""));
	} else if (entry.kind === "DEAD_END") {
		bodyLines.push("tried: " + (entry.tried ?? ""));
		bodyLines.push("failed_because: " + (entry.failedBecause ?? ""));
		if (entry.revisitOnlyIf) bodyLines.push("revisit_only_if: " + entry.revisitOnlyIf);
	} else {
		bodyLines.push("quote: " + (entry.quote ?? ""));
	}
	if (entry.files && entry.files.length > 0) bodyLines.push("files: " + entry.files.join(", "));
	if (entry.details && entry.details.trim()) {
		bodyLines.push("", "## Details", entry.details.trim());
	}

	let prov = entry.prov;
	if (entry.prov && entry.files && entry.files.length > 0) {
		const symByPath = new Map<string, string>();
		for (const f of entry.files) {
			const i = f.indexOf("#");
			if (i > 0) symByPath.set(f.slice(0, i), f.slice(i + 1));
		}
		prov = entry.prov.map((p) => {
			const at = p.lastIndexOf("@");
			if (at < 0) return p;
			const spec = p.slice(0, at);
			if (spec.includes("#")) return p;
			const sym = symByPath.get(spec);
			return sym ? spec + "#" + sym + p.slice(at) : p;
		});
	}

	const now = new Date();
	const inferredCat: MemoryCategory =
		entry.category ?? (entry.kind === "MUST" ? "feedback" : "project");
	return {
		id: "",
		type: "fact",
		title,
		project: meta.project,
		tags: Array.from(new Set(["sawtooth", entry.kind.toLowerCase(), inferredCat, ...(entry.tags ?? [])])),
		created: now.getTime(),
		createdRaw: now.toISOString(),
		source: "pi-sawtooth",
		session: meta.session,
		transcript: meta.transcript,
		branch: meta.branch,
		slot: entry.slot,
		scope: entry.scope,
		category: inferredCat,
		prov,
		body: bodyLines.join("\n") + "\n",
	};
}

export function factToLedgerEntry(mem: MemoryEntry): LedgerEntry | null {
	if (mem.type !== "fact") return null;
	const isSawtooth = mem.source === "pi-sawtooth" || mem.tags.includes("sawtooth");
	if (!isSawtooth) return null;
	const detailsMarker = mem.body.indexOf("\n## Details\n");
	const headerPart = detailsMarker >= 0 ? mem.body.slice(0, detailsMarker) : mem.body;
	const detailsPart = detailsMarker >= 0 ? mem.body.slice(detailsMarker + "\n## Details\n".length).trim() : undefined;
	const KNOWN_KEYS = new Set(["choice", "why", "tried", "failed_because", "revisit_only_if", "quote", "files"]);
	const fields = new Map<string, string>();
	const proseLines: string[] = [];
	for (const line of headerPart.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const idx = line.indexOf(":");
		const maybeKey = idx > 0 ? line.slice(0, idx).trim() : "";
		if (maybeKey && KNOWN_KEYS.has(maybeKey)) {
			fields.set(maybeKey, line.slice(idx + 1).trim());
		} else {
			proseLines.push(trimmed);
		}
	}
	const prose = proseLines.join(" ").trim();
	let kind: LedgerKind | null = null;
	if (fields.has("choice") || /^DECISION:/i.test(mem.title)) kind = "DECISION";
	else if (fields.has("tried") || /^DEAD_END:/i.test(mem.title)) kind = "DEAD_END";
	else if (fields.has("quote") || /^MUST:/i.test(mem.title)) kind = "MUST";
	else if (mem.category === "user" || mem.category === "feedback") kind = "MUST";
	if (!kind) return null;

	const choice =
		fields.get("choice") ??
		(kind === "DECISION" ? mem.title.replace(/^DECISION:\s*/i, "").trim() || prose || undefined : undefined);
	const why = fields.get("why") ?? (kind === "DECISION" && prose && prose !== choice ? prose : undefined);
	const tried =
		fields.get("tried") ??
		(kind === "DEAD_END" ? mem.title.replace(/^DEAD_END:\s*/i, "").trim() || prose || undefined : undefined);
	const failedBecause =
		fields.get("failed_because") ?? (kind === "DEAD_END" && prose && prose !== tried ? prose : undefined);
	const quote =
		fields.get("quote") ??
		(kind === "MUST" ? prose || mem.title.replace(/^MUST:\s*/i, "").trim() || undefined : undefined);

	const files = (fields.get("files") ?? "").split(",").map((f) => f.trim()).filter(Boolean);
	const prov = mem.prov?.map((p) => {
		const at = p.lastIndexOf("@");
		if (at < 0) return p;
		const spec = p.slice(0, at);
		const h = spec.indexOf("#");
		return (h >= 0 ? spec.slice(0, h) : spec) + p.slice(at);
	});
	const ts = (mem.createdRaw || new Date(mem.created).toISOString()).slice(0, 10);
	const keyText =
		kind === "MUST"
			? quote ?? ""
			: kind === "DECISION"
				? files.join(",") + "|" + (choice ?? "")
				: files.join(",") + "|" + (tried ?? "");
	const prefix = kind === "MUST" ? "m" : kind === "DECISION" ? "d" : "x";
	const sha6 = createHash("sha256").update(kind + "|" + keyText.toLowerCase()).digest("hex").slice(0, 6);
	return {
		kind,
		id: prefix + "_" + sha6,
		src: "mem:" + mem.id,
		ts,
		quote,
		files: files.length > 0 ? files : undefined,
		prov,
		choice,
		why,
		tried,
		failedBecause,
		revisitOnlyIf: fields.get("revisit_only_if"),
		details: detailsPart || undefined,
		slot: mem.slot,
		scope: mem.scope,
		category: mem.category,
	};
}

function normKey(s: string): string {
	return s.replace(/\s+/g, " ").trim().toLowerCase();
}

export function canonicalLedgerKey(entry: LedgerEntry): string {
	if (entry.kind === "MUST") return "MUST|" + normKey(entry.quote ?? "");
	if (entry.kind === "DECISION") return "DECISION|" + normKey(entry.choice ?? "");
	return "DEAD_END|" + normKey(entry.tried ?? "");
}

export function canonicalMemoryKey(mem: MemoryEntry): string | null {
	const asEntry = factToLedgerEntry(mem);
	return asEntry ? canonicalLedgerKey(asEntry) : null;
}

export function strictAnchorHarvest(summary: string): LedgerEntryInput[] {
	const out: LedgerEntryInput[] = [];
	for (const line of stripPrivateTags(summary).text.split("\n")) {
		const m = /^- LEDGER (MUST|DECISION|DEAD_END):\s*(.+)$/.exec(line.trim());
		if (!m) continue;
		const kind = m[1] as LedgerKind;
		const rest = m[2]!.trim();
		if (!rest) continue;
		if (kind === "MUST") {
			out.push({ kind, quote: rest.slice(0, 360), sourceText: summary });
			continue;
		}
		const parts = rest.split(" | ");
		const head = (parts[0] ?? "").trim();
		if (!head) continue;
		const fields = new Map<string, string>();
		for (const part of parts.slice(1)) {
			const idx = part.indexOf(":");
			if (idx > 0) fields.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
		}
		const files = (fields.get("files") ?? "").split(",").map((f) => f.trim()).filter(Boolean).slice(0, 4);
		const slot = (fields.get("slot") ?? "").trim().toLowerCase().slice(0, 80) || undefined;
		const scope = (fields.get("scope") ?? "").trim().toLowerCase().slice(0, 80) || undefined;
		const category = normalizeMemoryCategory(fields.get("category"));
		if (kind === "DECISION") {
			const why = (fields.get("why") ?? "").trim();
			if (!why) continue;
			out.push({ kind, choice: head.slice(0, 200), why: why.slice(0, 200), files, slot, scope, category });
		} else {
			const failedBecause = (fields.get("failed_because") ?? fields.get("failedBecause") ?? "").trim();
			if (!failedBecause) continue;
			out.push({
				kind,
				tried: head.slice(0, 200),
				failedBecause: failedBecause.slice(0, 200),
				revisitOnlyIf: (fields.get("revisit_only_if") ?? "").trim().slice(0, 140) || undefined,
				files,
				slot,
				scope,
				category,
			});
		}
	}
	return out;
}


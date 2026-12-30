// Split from project-ledger.ts: stat-cached provenance verification, entry validation, legacy append/search (section 3.2).
import { atomicWriteText } from "./lib.ts";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { tokenizeCodeQuery } from "./project-record.ts";
import { computeFileProvenance, inferAnchorSymbol, normalizeRepoRelPath, verifyProvenanceSpecs } from "./repo-identity.ts";
import { type LedgerEntry, type LedgerEntryInput, type LedgerKind, type LedgerSearchHit, type VerifyStatus, resolveLedgerPath, normalizeLedgerCategory, parseLedger, entryToBlock, serializeLedger, normWs } from "./project-ledger-schema.ts";

// ---- 3.2 Stat-Cached Provenance Verification & Entry Validation ---- //

export function verifyLedgerEntry(entry: LedgerEntry, cwd: string): { status: VerifyStatus; reason?: string } {
	if (!entry.prov || entry.prov.length === 0) return { status: "VERIFIED-CURRENT" };
	const symByPath = new Map<string, string>();
	for (const f of entry.files ?? []) {
		const idx = f.indexOf("#");
		if (idx > 0 && idx < f.length - 1) {
			const rel = normalizeRepoRelPath(cwd, f.slice(0, idx));
			if (rel) symByPath.set(rel, f.slice(idx + 1).trim());
		}
	}
	const res = verifyProvenanceSpecs(entry.prov, cwd, symByPath);
	return { status: res.status === "UNVERIFIED" ? "VERIFIED-CURRENT" : res.status, reason: res.reason };
}

function dedupKey(e: LedgerEntry): string {
	const files = (e.files ?? []).join(",").toLowerCase();
	if (e.kind === "MUST") return `MUST|${normWs(e.quote ?? "").toLowerCase()}`;
	if (e.kind === "DECISION") return `DECISION|${files}|${normWs(e.choice ?? "").toLowerCase()}`;
	return `DEAD_END|${files}|${normWs(e.tried ?? "").toLowerCase()}`;
}

function todayISO(): string {
	return new Date().toISOString().slice(0, 10);
}

function genId(kind: LedgerKind, key: string): string {
	const prefix = kind === "MUST" ? "m" : kind === "DECISION" ? "d" : "x";
	const sha6 = createHash("sha256").update(key).digest("hex").slice(0, 6);
	return `${prefix}_${sha6}`;
}

/**
 * Validate verbatim MUST guard + <=10-line / <=600-char firewall and compute
 * portable repo-relative LF-normalized provenance without touching LEDGER.md.
 */
export function validateAndNormalizeLedgerEntries(cwd: string, inputs: LedgerEntryInput[]): LedgerEntry[] {
	const normalized: LedgerEntry[] = [];
	for (const input of inputs) {
		if (input.kind === "DECISION") {
			if (!input.choice?.trim() || !input.why?.trim()) {
				throw new Error("DECISION entry requires non-empty choice and why fields.");
			}
		} else if (input.kind === "DEAD_END") {
			if (!input.tried?.trim() || !input.failedBecause?.trim()) {
				throw new Error("DEAD_END entry requires non-empty tried and failedBecause fields.");
			}
		} else if (input.kind === "MUST") {
			if (!input.quote || !input.quote.trim()) {
				throw new Error('MUST entry requires a non-empty verbatim quote (put the exact standing rule in quote:"...", not choice).');
			}
			if (input.sourceText != null) {
				const nq = normWs(input.quote);
				const ns = normWs(input.sourceText);
				if (!ns.includes(nq)) {
					throw new Error(
						`MUST quote is paraphrased, not a verbatim substring of the source entry. ` +
							`Pass the exact verbatim substring (whitespace-normalized) from sourceId=${input.sourceId ?? "?"}. ` +
							`quote=${JSON.stringify(input.quote)}`,
					);
				}
			}
		}
		const contextText = [input.choice, input.tried, input.quote, input.why, input.failedBecause]
			.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
			.join(" ");
		const files = (input.files ?? []).slice(0, 8).map((f) => {
			const i = f.indexOf("#");
			const p = normalizeRepoRelPath(cwd, i >= 0 ? f.slice(0, i) : f);
			if (i >= 0) return `${p}#${f.slice(i + 1)}`;
			const inferred = inferAnchorSymbol(cwd, p, contextText);
			return inferred ? `${p}#${inferred}` : p;
		});
		const prov = files.map((f) => computeFileProvenance(cwd, f).prov);
		const provisional: LedgerEntry = {
			kind: input.kind,
			id: input.id ?? "",
			src: input.src ?? "",
			ts: input.ts ?? todayISO(),
			quote: input.quote != null ? normWs(input.quote) : undefined,
			files,
			prov,
			choice: input.choice != null ? normWs(input.choice) : undefined,
			why: input.why != null ? normWs(input.why) : undefined,
			tried: input.tried != null ? normWs(input.tried) : undefined,
			failedBecause: input.failedBecause != null ? normWs(input.failedBecause) : undefined,
			revisitOnlyIf: input.revisitOnlyIf != null ? normWs(input.revisitOnlyIf) : undefined,
			details: input.details != null && input.details.trim() ? input.details.replace(/\r\n/g, "\n").trim().slice(0, 1200) : undefined,
			tags: Array.isArray(input.tags)
				? Array.from(new Set(input.tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean))).slice(0, 8)
				: undefined,
			slot: input.slot != null && input.slot.trim() ? normWs(input.slot).toLowerCase().slice(0, 80) : undefined,
			scope: input.scope != null && input.scope.trim() ? normWs(input.scope).toLowerCase().slice(0, 80) : undefined,
			category: normalizeLedgerCategory(input.category),
		};
		const id = input.id ?? genId(input.kind, dedupKey(provisional));
		const src = input.src ?? (input.sourceId != null ? `#${input.sourceId}` : "manual");
		const entry: LedgerEntry = { ...provisional, id, src };
		const block = entryToBlock(entry);
		const lineCount = block.split("\n").length;
		if (lineCount > 10) {
			throw new Error(`Ledger ${entry.kind} entry exceeds the 10-line cap (${lineCount} lines). Trim it before writing.`);
		}
		// Apply the 600-char firewall to authored payload fields only — auto-generated
		// header, files, and SHA prov lines should not steal budget unpredictably.
		const payloadParts =
			entry.kind === "MUST"
				? [entry.quote]
				: entry.kind === "DECISION"
					? [entry.choice, entry.why]
					: [entry.tried, entry.failedBecause, entry.revisitOnlyIf];
		const payloadLen = payloadParts.filter((s): s is string => Boolean(s)).join("\n").length;
		const charCap = 600;
		if (payloadLen > charCap) {
			throw new Error(`Ledger ${entry.kind} entry exceeds the ${charCap}-char cap (${payloadLen} payload chars). Trim it before writing.`);
		}
		const maxBlockCap = 1600;
		if (block.length > maxBlockCap) {
			throw new Error(`Ledger ${entry.kind} entry exceeds the ${maxBlockCap}-char total block cap (${block.length} chars). Trim file anchors before writing.`);
		}
		normalized.push(entry);
	}
	return normalized;
}

// ---- Legacy / Fallback LEDGER.md atomic writer & search (kept for fallback & compat tests) ---- //

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withLock<T>(lockPath: string, fn: () => T): T {
	for (let i = 0; i < 100; i++) {
		try {
			mkdirSync(lockPath);
			try {
				return fn();
			} finally {
				try { rmdirSync(lockPath); } catch { /* ignore */ }
			}
		} catch {
			try {
				if (Date.now() - statSync(lockPath).mtimeMs > 10_000) {
					rmdirSync(lockPath);
					continue;
				}
			} catch {
				continue;
			}
			if (i === 99) throw new Error(`Ledger lock busy after retries: ${lockPath}`);
			sleepSync(20);
		}
	}
	throw new Error(`Ledger lock not acquired: ${lockPath}`);
}

export interface AppendResult {
	path: string;
	written: number;
	archived: number;
	entries: LedgerEntry[];
}

export function appendLedgerEntries(
	cwd: string,
	projectStorageDir: string,
	inputs: LedgerEntryInput[],
): AppendResult {
	const ledgerPath = resolveLedgerPath(cwd, projectStorageDir);
	mkdirSync(dirname(ledgerPath), { recursive: true });
	const normalized = validateAndNormalizeLedgerEntries(cwd, inputs);

	return withLock(`${ledgerPath}.lock`, () => {
		const existing = existsSync(ledgerPath) ? parseLedger(readFileSync(ledgerPath, "utf8")) : [];
		const merged = [...existing];
		for (const e of normalized) {
			const key = dedupKey(e);
			const idx = merged.findIndex((x) => x.id === e.id || dedupKey(x) === key);
			if (idx >= 0) merged[idx] = e;
			else merged.push(e);
		}
		const musts = merged.filter((e) => e.kind === "MUST");
		const others = merged
			.filter((e) => e.kind !== "MUST")
			.map((e, i) => ({ e, i }))
			.sort((a, b) => (a.e.ts < b.e.ts ? 1 : a.e.ts > b.e.ts ? -1 : a.i - b.i));
		const keep = others.slice(0, 50).map((x) => x.e);
		const evict = others.slice(50).map((x) => x.e);
		atomicWriteText(ledgerPath, serializeLedger([...musts, ...keep]));
		let archived = 0;
		if (evict.length > 0) {
			const archivePath = join(dirname(ledgerPath), "LEDGER.archive.md");
			const prev = existsSync(archivePath) ? readFileSync(archivePath, "utf8") : "";
			atomicWriteText(archivePath, prev + serializeLedger(evict));
			archived = evict.length;
		}
		return { path: ledgerPath, written: normalized.length, archived, entries: normalized };
	});
}

function entryText(e: LedgerEntry): string {
	return [
		e.kind, e.quote ?? "", e.choice ?? "", e.why ?? "",
		e.tried ?? "", e.failedBecause ?? "", e.revisitOnlyIf ?? "", (e.files ?? []).join(" "),
	].join(" ").toLowerCase();
}

export function searchLedgerEntries(entries: readonly LedgerEntry[], cwd: string, query: string, limit = 5): LedgerSearchHit[] {
	const qTokens = tokenizeCodeQuery(query);
	if (qTokens.length === 0) return [];
	const hits: LedgerSearchHit[] = [];
	for (const entry of entries) {
		const eTokens = new Set(tokenizeCodeQuery(entryText(entry)));
		let matched = 0;
		for (const q of qTokens) if (eTokens.has(q)) matched++;
		if (matched === 0) continue;
		const base = matched / qTokens.length;
		const { status } = verifyLedgerEntry(entry, cwd);
		let mult = entry.kind === "MUST" ? 1.6 : 1.0;
		if (status === "VERIFIED-CURRENT") mult *= 1.4;
		else if (status === "STALE") mult *= 0.7;
		hits.push({ entry, score: base * mult, status });
	}
	hits.sort((a, b) => b.score - a.score);
	return hits.slice(0, Math.max(1, limit));
}

export function searchLedger(cwd: string, projectStorageDir: string, query: string, limit = 5): LedgerSearchHit[] {
	const ledgerPath = resolveLedgerPath(cwd, projectStorageDir);
	if (!existsSync(ledgerPath)) return [];
	return searchLedgerEntries(parseLedger(readFileSync(ledgerPath, "utf8")), cwd, query, limit);
}

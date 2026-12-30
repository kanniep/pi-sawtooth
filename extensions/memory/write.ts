// ---- Writing, Archiving, Restoring & Pruning ---- //

import {
	randomBytes
} from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	renameSync,
	writeSync
} from "node:fs";
import {
	basename,
	dirname,
	join,
	resolve
} from "node:path";
import {
	computeFileProvenance,
	inferAnchorSymbol
} from "../repo-identity.ts";
import {
	redactSecrets,
	scanForSecrets
} from "../secret-scan.ts";
import {
	type MemoryCategory,
	normalizeMemoryCategory,
	type MemoryEntry,
	serializeMemory
} from "./codec.ts";
import {
	memoryStoreHome,
	isPathInsideDir
} from "./env.ts";
import {
	resolveProjectSlug
} from "./identity.ts";
import {
	stripPrivateTags
} from "./privacy.ts";
import {
	verifyMemory
} from "./provenance.ts";
import {
	sameSlot,
	loadSlugMemories,
	loadProjectAndGlobalMemories
} from "./slots.ts";
import {
	dropMemoryUsage
} from "./usage.ts";

function generateMemoryId(now = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	const stamp =
		String(now.getUTCFullYear()) +
		pad(now.getUTCMonth() + 1) +
		pad(now.getUTCDate()) +
		"-" +
		pad(now.getUTCHours()) +
		pad(now.getUTCMinutes()) +
		pad(now.getUTCSeconds());
	return stamp + "-" + randomBytes(2).toString("hex");
}

export interface SaveMemoryResult {
	outcome: "saved" | "duplicate" | "blocked_secret" | "error";
	id: string;
	path?: string;
	superseded: string[];
	archived: string[];
	secretRules?: string[];
	privateRedacted?: number;
	error?: string;
}

export interface SaveMemoryOptions {
	home?: string;
	archiveSuperseded?: boolean;
	redactSecretsInsteadOfBlock?: boolean;
}

export function archiveMemoryFile(memPath: string): boolean {
	try {
		if (!existsSync(memPath)) return false;
		const archiveDir = join(dirname(memPath), "archive");
		mkdirSync(archiveDir, { recursive: true });
		const dest = join(archiveDir, basename(memPath));
		if (existsSync(dest)) return false;
		renameSync(memPath, dest);
		// v6.4: every archive path (supersede, /memory archive, prune --apply) funnels here;
		// drop the id's AMIE usage key so state/usage.json never accumulates dead entries.
		try {
			dropMemoryUsage([basename(memPath, ".md")], dirname(dirname(dirname(memPath))));
		} catch {
			// best effort — usage GC must never fail an archive
		}
		return true;
	} catch {
		return false;
	}
}

export function restoreMemoryFile(archivedPath: string): boolean {
	try {
		if (!existsSync(archivedPath)) return false;
		const archDir = dirname(archivedPath);
		if (basename(archDir) !== "archive") return false;
		const dest = join(dirname(archDir), basename(archivedPath));
		if (existsSync(dest)) return false;
		renameSync(archivedPath, dest);
		return true;
	} catch {
		return false;
	}
}

export function saveMemory(mem: MemoryEntry, slug: string, opts?: SaveMemoryOptions): SaveMemoryResult {
	const home = opts?.home ?? memoryStoreHome();
	const dir = join(home, "memories", slug);

	const titlePriv = stripPrivateTags(mem.title);
	const bodyPriv = stripPrivateTags(mem.body);
	const privateRedacted = titlePriv.redactedCount + bodyPriv.redactedCount;
	let title = titlePriv.text || mem.title.replace(/<\/?private>/gi, "").trim();
	let body = bodyPriv.text;

	const combined = title + "\n" + body + "\n" + mem.tags.join(" ");
	if (opts?.redactSecretsInsteadOfBlock) {
		title = redactSecrets(title).text;
		body = redactSecrets(body).text;
	} else {
		const scan = scanForSecrets(combined);
		if (!scan.clean) {
			return {
				outcome: "blocked_secret",
				id: "",
				superseded: [],
				archived: [],
				secretRules: scan.rules,
				privateRedacted,
				error: "SECRET_DETECTED: " + scan.rules.join(", "),
			};
		}
	}

	const prepared: MemoryEntry = { ...mem, title, body };

	try {
		mkdirSync(dir, { recursive: true });
		const existing = loadSlugMemories(slug, home);
		const matchingSlot = existing.filter((e) => sameSlot(e, prepared));
		for (const e of matchingSlot) {
			if (e.body.trim() === prepared.body.trim() && JSON.stringify(e.prov ?? []) === JSON.stringify(prepared.prov ?? [])) {
				return { outcome: "duplicate", id: e.id, path: e.path, superseded: [], archived: [], privateRedacted };
			}
		}

		if (matchingSlot.length > 0 && !prepared.supersedes) {
			const latestOld = [...matchingSlot].sort((a, b) => b.created - a.created)[0]!;
			if ((prepared.created || Date.now()) >= latestOld.created) {
				prepared.supersedes = latestOld.id;
			}
		}

		let id = prepared.id;
		let filePath = "";
		for (let attempt = 0; attempt < 8; attempt++) {
			if (!id || attempt > 0) id = generateMemoryId(new Date(prepared.created || Date.now()));
			filePath = join(dir, id + ".md");
			try {
				const fd = openSync(filePath, "wx", 0o644);
				try {
					prepared.id = id;
					writeSync(fd, serializeMemory(prepared), 0, "utf8");
				} finally {
					closeSync(fd);
				}
				break;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code;
				if (code === "EEXIST" && attempt < 7) continue;
				throw err;
			}
		}

		const shouldArchive =
			opts?.archiveSuperseded ?? (prepared.source === "pi-sawtooth" || prepared.tags.includes("sawtooth"));
		const superseded: string[] = [];
		const archived: string[] = [];
		for (const old of matchingSlot) {
			superseded.push(old.id);
			if (shouldArchive && old.path && isPathInsideDir(old.path, home) && archiveMemoryFile(old.path)) {
				archived.push(old.id);
			}
		}

		return { outcome: "saved", id: prepared.id, path: filePath, superseded, archived, privateRedacted };
	} catch (err) {
		return {
			outcome: "error",
			id: "",
			superseded: [],
			archived: [],
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

export function findMemoryById(
	mems: readonly MemoryEntry[],
	idOrPrefix: string,
): { mem?: MemoryEntry; ambiguous?: string[] } {
	const needle = idOrPrefix.trim().replace(/^mem:/i, "");
	if (!needle) return {};
	const exact = mems.find((m) => m.id === needle);
	if (exact) return { mem: exact };
	const matches = mems.filter((m) => m.id.startsWith(needle) || m.id.endsWith(needle));
	if (matches.length === 1) return { mem: matches[0] };
	if (matches.length > 1) return { ambiguous: matches.map((m) => m.id) };
	return {};
}

export function archiveMemoryById(
	idOrPrefix: string,
	slug: string,
	home = memoryStoreHome(),
): { ok: boolean; id?: string; message: string } {
	const active = loadProjectAndGlobalMemories(slug, home, false);
	const found = findMemoryById(active, idOrPrefix);
	if (found.ambiguous) {
		return { ok: false, message: "Ambiguous ID prefix " + JSON.stringify(idOrPrefix) + ": " + found.ambiguous.join(", ") };
	}
	if (!found.mem?.path) {
		return { ok: false, message: "Active memory " + JSON.stringify(idOrPrefix) + " not found." };
	}
	if (!isPathInsideDir(found.mem.path, home)) {
		return { ok: false, id: found.mem.id, message: "Memory " + found.mem.id + " lives in read-only base store and cannot be archived from overlay." };
	}
	const ok = archiveMemoryFile(found.mem.path);
	return ok
		? { ok: true, id: found.mem.id, message: "Archived memory " + found.mem.id + " (" + found.mem.title + ")" }
		: { ok: false, id: found.mem.id, message: "Failed to archive " + found.mem.id };
}

export function restoreMemoryById(
	idOrPrefix: string,
	slug: string,
	home = memoryStoreHome(),
): { ok: boolean; id?: string; message: string } {
	const all = loadProjectAndGlobalMemories(slug, home, true).filter((m) => m.archived);
	const found = findMemoryById(all, idOrPrefix);
	if (found.ambiguous) {
		return { ok: false, message: "Ambiguous archived ID " + JSON.stringify(idOrPrefix) + ": " + found.ambiguous.join(", ") };
	}
	if (!found.mem?.path) {
		return { ok: false, message: "Archived memory " + JSON.stringify(idOrPrefix) + " not found." };
	}
	if (!isPathInsideDir(found.mem.path, home)) {
		return { ok: false, id: found.mem.id, message: "Memory " + found.mem.id + " lives in read-only base store and cannot be restored from overlay." };
	}
	const ok = restoreMemoryFile(found.mem.path);
	return ok
		? { ok: true, id: found.mem.id, message: "Restored memory " + found.mem.id + " (" + found.mem.title + ")" }
		: { ok: false, id: found.mem.id, message: "Failed to restore " + found.mem.id };
}

export interface SaveHumanMemoryInput {
	text: string;
	title?: string;
	files?: string[];
	tags?: string[];
	slot?: string;
	scope?: string;
	category?: MemoryCategory;
	global?: boolean;
	leads?: boolean;
	cwd: string;
	home?: string;
	session?: string;
	branch?: string;
}

export function saveHumanMemory(input: SaveHumanMemoryInput): SaveMemoryResult & { slug: string } {
	const home = input.home ?? memoryStoreHome();
	if (input.leads && process.env.PI_LEAD !== "1") {
		return { outcome: "error", id: "", slug: "", superseded: [], archived: [], error: "Only lead sessions (PI_LEAD=1) can write _leads memories" };
	}
	const slugObj = input.leads ? { slug: "_leads", name: "leads" } : input.global ? { slug: "_global", name: "global" } : resolveProjectSlug(input.cwd, home);
	if (!slugObj) {
		return { outcome: "error", id: "", slug: "", superseded: [], archived: [], error: "Could not resolve project slug" };
	}
	const prov: string[] = [];
	const normFiles: string[] = [];
	const autoCtx = [input.title, input.text].filter(Boolean).join(" ");
	for (const rawFile of input.files ?? []) {
		const trimmed = rawFile.trim();
		if (!trimmed) continue;
		const hasExplicitSym = trimmed.includes("#");
		const fp = computeFileProvenance(input.cwd, trimmed);
		const sym = hasExplicitSym ? fp.symbol : inferAnchorSymbol(input.cwd, fp.path, autoCtx);
		normFiles.push(sym ? fp.path + "#" + sym : fp.path);
		if (fp.exists) {
			prov.push(sym ? fp.path + "#" + sym + "@" + fp.sha256_12 + ":" + fp.size : fp.prov);
		}
	}
	const now = new Date();
	const firstLine = input.text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "Note";
	const title = (input.title?.trim() || firstLine).slice(0, 100);
	const cat = normalizeMemoryCategory(input.category);
	const tags = Array.from(new Set(["sawtooth", "manual", ...(cat ? [cat] : []), ...(input.tags ?? []).map((t) => t.trim()).filter(Boolean)]));
	const bodyLines = [input.text.trim()];
	if (normFiles.length > 0) bodyLines.push("files: " + normFiles.join(", "));

	const res = saveMemory(
		{
			id: "",
			type: "fact",
			title,
			project: slugObj.name,
			tags,
			created: now.getTime(),
			createdRaw: now.toISOString(),
			source: "pi-sawtooth",
			session: input.session,
			branch: input.global || input.leads ? undefined : input.branch,
			slot: input.slot?.trim().toLowerCase() || undefined,
			scope: input.scope?.trim().toLowerCase() || undefined,
			category: cat,
			prov: prov.length > 0 ? prov : undefined,
			body: bodyLines.join("\n") + "\n",
		},
		slugObj.slug,
		{ home, archiveSuperseded: true },
	);
	return { ...res, slug: slugObj.slug };
}

export function formatMemoryDetail(mem: MemoryEntry, cwd: string): string {
	const status = verifyMemory(mem, cwd);
	const lines = [
		"[Memory " + mem.id + " | " + mem.type + " | " + status + (mem.archived ? " | ARCHIVED" : "") + "]",
		"title: " + mem.title,
		"project: " + mem.project + " (" + (mem.slugDir ?? "unknown") + ")",
		"created: " + mem.createdRaw,
		"tags: [" + mem.tags.join(", ") + "]",
	];
	if (mem.branch) lines.push("branch: " + mem.branch);
	if (mem.slot) lines.push("slot: " + mem.slot);
	if (mem.scope) lines.push("scope: " + mem.scope);
	if (mem.category) lines.push("category: " + mem.category);
	if (mem.session) lines.push("session: " + mem.session);
	if (mem.supersedes) lines.push("supersedes: " + mem.supersedes);
	if (mem.prov && mem.prov.length > 0) lines.push("prov: " + mem.prov.join("; "));
	lines.push("", mem.body.trim());
	return lines.join("\n");
}


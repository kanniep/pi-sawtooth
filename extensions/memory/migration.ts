// ---- Legacy Project Continuity & Session Migration ---- //

import {
	existsSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync
} from "node:fs";
import {
	join,
	resolve
} from "node:path";
import {
	appendLedgerEntries,
	parseHandoffPacketText,
	parseLedger
} from "../project-ledger.ts";
import {
	ProjectRecordStore,
	resolveProjectStorageDir
} from "../project-record.ts";
import {
	readGitHeadFast
} from "../repo-identity.ts";
import {
	type MemoryEntry
} from "./codec.ts";
import {
	agentDir,
	memoryStoreHome
} from "./env.ts";
import {
	resolveProjectSlug
} from "./identity.ts";
import {
	ledgerEntryToFact,
	strictAnchorHarvest
} from "./ledger-convert.ts";
import {
	sanitizeMemorySnippet
} from "./provenance.ts";
import {
	saveMemory
} from "./write.ts";

export interface LegacyMigrationResult {
	ledgerMigrated: number;
	handoffMigrated: boolean;
	skippedDuplicates: number;
}

export function migrateLegacyProjectContinuity(
	cwd: string,
	projectDir: string,
	home = memoryStoreHome(),
): LegacyMigrationResult {
	const slug = resolveProjectSlug(cwd, home);
	if (!slug) return { ledgerMigrated: 0, handoffMigrated: false, skippedDuplicates: 0 };

	let ledgerMigrated = 0;
	let skippedDuplicates = 0;
	let handoffMigrated = false;

	const ledgerPath = join(projectDir, "LEDGER.md");
	if (existsSync(ledgerPath)) {
		try {
			const entries = parseLedger(readFileSync(ledgerPath, "utf8"));
			const head = readGitHeadFast(cwd);
			for (const entry of entries) {
				const fact = ledgerEntryToFact(entry, { project: slug.name, branch: head?.branch });
				const r = saveMemory(fact, slug.slug, { home, archiveSuperseded: true });
				if (r.outcome === "saved") ledgerMigrated++;
				else if (r.outcome === "duplicate") skippedDuplicates++;
			}
			renameSync(ledgerPath, join(projectDir, "LEDGER.migrated.md"));
		} catch {
			// best effort
		}
	}

	const handoffPath = join(projectDir, "HANDOFF.md");
	if (existsSync(handoffPath)) {
		try {
			const raw = readFileSync(handoffPath, "utf8");
			const parsed = parseHandoffPacketText(raw, undefined, cwd);
			if (parsed.found) {
				const now = new Date();
				const mem: MemoryEntry = {
					id: "",
					type: "session",
					title: "handoff",
					project: slug.name,
					tags: ["sawtooth", "handoff", "migrated"],
					created: now.getTime(),
					createdRaw: now.toISOString(),
					source: "pi-sawtooth",
					session: parsed.previousSessionId,
					branch: parsed.gitBranch,
					gitHead: parsed.gitHead,
					body: raw.trim() + "\n",
				};
				const r = saveMemory(mem, slug.slug, { home, archiveSuperseded: true, redactSecretsInsteadOfBlock: true });
				if (r.outcome === "saved") handoffMigrated = true;
			}
			renameSync(handoffPath, join(projectDir, "HANDOFF.migrated.md"));
		} catch {
			// best effort
		}
	}

	return { ledgerMigrated, handoffMigrated, skippedDuplicates };
}

export interface MigrateSessionOptions {
	sessionId: string;
	agentDir?: string;
	home?: string;
	cwd?: string;
	renameLegacyFiles?: boolean;
}

export interface MigrateSessionResult {
	ok: boolean;
	sessionId: string;
	cwd?: string;
	slug?: string;
	projectDir?: string;
	handoffSaved: number;
	factsSaved: number;
	milestonesSaved: number;
	duplicatesSkipped: number;
	message: string;
}

export function migrateSessionToMemory(opts: MigrateSessionOptions): MigrateSessionResult {
	const home = opts.home ?? memoryStoreHome();
	const aDir = opts.agentDir ?? agentDir();
	const projectsRoot = join(aDir, "pi-sawtooth", "projects");

	let targetProjectDir: string | undefined;
	let discoveredCwd = opts.cwd;

	if (discoveredCwd) {
		targetProjectDir = resolveProjectStorageDir(discoveredCwd);
	} else if (existsSync(projectsRoot)) {
		const safeSid = opts.sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
		for (const ent of readdirSync(projectsRoot, { withFileTypes: true })) {
			if (!ent.isDirectory()) continue;
			const pDir = join(projectsRoot, ent.name);
			const shardPath = join(pDir, "shards", safeSid + ".json");
			const hoPath = join(pDir, "HANDOFF.md");
			const hasShard = existsSync(shardPath);
			let hoMatches = false;
			if (existsSync(hoPath)) {
				const rawHo = readFileSync(hoPath, "utf8");
				if (rawHo.includes(opts.sessionId)) {
					hoMatches = true;
					const m = /^cwd:\s*(.+)$/m.exec(rawHo);
					if (m?.[1]) discoveredCwd = m[1].trim();
				}
			}
			if (hasShard || hoMatches) {
				targetProjectDir = pDir;
				if (!discoveredCwd && hasShard) {
					try {
						const raw = JSON.parse(readFileSync(shardPath, "utf8")) as { docs?: Array<{ sessionPath?: string }> };
						const sp = raw.docs?.find((d) => d.sessionPath)?.sessionPath;
						if (sp && existsSync(sp)) {
							const firstLine = readFileSync(sp, "utf8").split("\n")[0];
							if (firstLine) {
								const hdr = JSON.parse(firstLine) as { cwd?: string };
								if (hdr.cwd) discoveredCwd = hdr.cwd;
							}
						}
					} catch {
						// ignore
					}
				}
				break;
			}
		}
	}

	if (!discoveredCwd || !targetProjectDir) {
		return {
			ok: false,
			sessionId: opts.sessionId,
			handoffSaved: 0,
			factsSaved: 0,
			milestonesSaved: 0,
			duplicatesSkipped: 0,
			message: "Could not locate project directory or cwd for session " + opts.sessionId,
		};
	}

	const slug = resolveProjectSlug(discoveredCwd, home);
	if (!slug) {
		return {
			ok: false,
			sessionId: opts.sessionId,
			cwd: discoveredCwd,
			projectDir: targetProjectDir,
			handoffSaved: 0,
			factsSaved: 0,
			milestonesSaved: 0,
			duplicatesSkipped: 0,
			message: "Could not resolve project slug for " + discoveredCwd,
		};
	}

	let handoffSaved = 0;
	let factsSaved = 0;
	let milestonesSaved = 0;
	let duplicatesSkipped = 0;
	const head = readGitHeadFast(discoveredCwd);

	for (const hoName of ["HANDOFF.md", "HANDOFF.migrated.md"]) {
		const hoPath = join(targetProjectDir, hoName);
		if (!existsSync(hoPath)) continue;
		const rawHo = readFileSync(hoPath, "utf8");
		const parsed = parseHandoffPacketText(rawHo, undefined, discoveredCwd);
		if (parsed.found) {
			const now = new Date();
			const r = saveMemory(
				{
					id: "",
					type: "session",
					title: "handoff",
					project: slug.name,
					tags: ["sawtooth", "handoff", "migrated"],
					created: now.getTime(),
					createdRaw: now.toISOString(),
					source: "pi-sawtooth",
					session: parsed.previousSessionId ?? opts.sessionId,
					branch: parsed.gitBranch ?? head?.branch,
					gitHead: parsed.gitHead ?? head?.head,
					body: rawHo.trim() + "\n",
				},
				slug.slug,
				{ home, archiveSuperseded: true, redactSecretsInsteadOfBlock: true },
			);
			if (r.outcome === "saved") handoffSaved++;
			else if (r.outcome === "duplicate") duplicatesSkipped++;
			if (opts.renameLegacyFiles && hoName === "HANDOFF.md") {
				try { renameSync(hoPath, join(targetProjectDir, "HANDOFF.migrated.md")); } catch { /* ignore */ }
			}
			break;
		}
	}

	for (const ledName of ["LEDGER.md", "LEDGER.migrated.md"]) {
		const ledPath = join(targetProjectDir, ledName);
		if (!existsSync(ledPath)) continue;
		const entries = parseLedger(readFileSync(ledPath, "utf8"));
		for (const entry of entries) {
			const fact = ledgerEntryToFact(entry, { project: slug.name, session: opts.sessionId, branch: head?.branch });
			const r = saveMemory(fact, slug.slug, { home, archiveSuperseded: true });
			if (r.outcome === "saved") factsSaved++;
			else if (r.outcome === "duplicate") duplicatesSkipped++;
		}
		if (opts.renameLegacyFiles && ledName === "LEDGER.md") {
			try { renameSync(ledPath, join(targetProjectDir, "LEDGER.migrated.md")); } catch { /* ignore */ }
		}
		break;
	}

	const safeSid = opts.sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
	const shardPath = join(targetProjectDir, "shards", safeSid + ".json");
	if (existsSync(shardPath)) {
		try {
			const store = new ProjectRecordStore(targetProjectDir, opts.sessionId);
			const rawShard = JSON.parse(readFileSync(shardPath, "utf8")) as {
				docs?: Array<{ kind?: string; snippet?: string; timestamp?: number; files?: string[] }>;
			};
			const foldDocs = (rawShard.docs ?? [])
				.filter((d) => d.kind === "fold_summary" && typeof d.snippet === "string" && !d.snippet.startsWith("[Auto-frame]"))
				.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));

			for (const d of foldDocs) {
				const harvested = strictAnchorHarvest(d.snippet!);
				if (harvested.length > 0) {
					const tmpDir = join(targetProjectDir, ".migrate-tmp");
					const res = appendLedgerEntries(discoveredCwd, tmpDir, harvested);
					rmSync(tmpDir, { recursive: true, force: true });
					for (const e of res.entries) {
						const fact = ledgerEntryToFact(e, { project: slug.name, session: opts.sessionId, branch: head?.branch });
						const sr = saveMemory(fact, slug.slug, { home, archiveSuperseded: true });
						if (sr.outcome === "saved") factsSaved++;
						else if (sr.outcome === "duplicate") duplicatesSkipped++;
					}
				}
			}

			if (foldDocs.length > 0) {
				const distinctSnippets: string[] = [];
				const seen = new Set<string>();
				for (const d of foldDocs.slice(-8)) {
					const norm = sanitizeMemorySnippet(d.snippet!, 5);
					if (norm && !seen.has(norm.slice(0, 80))) {
						seen.add(norm.slice(0, 80));
						distinctSnippets.push(norm);
					}
				}
				if (distinctSnippets.length > 0) {
					const now = new Date();
					const milestoneMem: MemoryEntry = {
						id: "",
						type: "session",
						title: "migrated-session-" + opts.sessionId.slice(0, 8),
						project: slug.name,
						tags: ["sawtooth", "migrated", "milestone"],
						created: now.getTime(),
						createdRaw: now.toISOString(),
						source: "pi-sawtooth",
						session: opts.sessionId,
						branch: head?.branch,
						gitHead: head?.head,
						body: distinctSnippets.slice(-5).join("\n\n---\n\n") + "\n",
					};
					const mr = saveMemory(milestoneMem, slug.slug, { home, archiveSuperseded: true, redactSecretsInsteadOfBlock: true });
					if (mr.outcome === "saved") milestonesSaved++;
					else if (mr.outcome === "duplicate") duplicatesSkipped++;
				}
			}
			void store;
		} catch {
			// best effort
		}
	}

	return {
		ok: true,
		sessionId: opts.sessionId,
		cwd: discoveredCwd,
		slug: slug.slug,
		projectDir: targetProjectDir,
		handoffSaved,
		factsSaved,
		milestonesSaved,
		duplicatesSkipped,
		message: "Migrated session " + opts.sessionId.slice(0, 8) + " -> " + slug.slug + " (handoff=" + handoffSaved + ", facts=" + factsSaved + ", milestones=" + milestonesSaved + ", skipped_dups=" + duplicatesSkipped + ").",
	};
}


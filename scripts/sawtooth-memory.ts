#!/usr/bin/env node
/**
 * Standalone zero-dependency CLI for pi-sawtooth native memory store (v6.0).
 *
 * Works across Pi, Claude Code, Codex, CI, or plain shell — zero external binaries,
 * zero MCP servers, zero SQLite/vector DBs.
 *
 * Usage:
 *   node --experimental-strip-types scripts/sawtooth-memory.ts <command> [args]
 *
 * Commands:
 *   status | doctor [--json]
 *   list [--global] [--leads] [--stale] [--archive] [--json]
 *   search <query> [--limit N] [--json]
 *   show <id-or-prefix>
 *   save [--global] [--leads] [--title T] [--file path#sym] [--tags a,b] <text>
 *   archive <id-or-prefix>
 *   restore <id-or-prefix>
 *   prune [--apply] [--days N] [--json]
 *   recall [--budget N] [--sessions N]
 *   init [remote-url]
 *   sync
 *   migrate-store [--from <dir>] [--to <dir>]
 *   verify [<id> | --all] [--force] [--file p#sym]
 *   hook session-start [--budget N]
 *   hook user-prompt [prompt | stdin JSON {prompt}] [--budget N]
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	archiveMemoryById,
	auditAndPruneMemories,
	buildRecallBlock,
	detectSearchConflicts,
	diagnoseMemoryStore,
	dismissMemoryCandidate,
	findMemoryById,
	formatMemoryDetail,
	formatMemoryDoctorReport,
	formatMemoryStatusBadge,
	loadMemoryCandidates,
	loadProjectAndGlobalMemories,
	memoryStoreHome,
	migrateLegacyStoreDir,
	promoteMemoryCandidate,
	refreshMemoryProvenance,
	resolveProjectSlug,
	restoreMemoryById,
	sanitizeMemoryLine,
	saveHumanMemory,
	searchMemories,
	verifyMemory,
	type MemoryCategory,
} from "../extensions/memory-store.ts";
import { getMemorySyncStatus, initMemoryGitSync, syncMemoryNow } from "../extensions/memory-sync.ts";
import { scrubAgentArtifacts } from "../extensions/secret-scrub.ts";

function parseFlags(argv: string[]): { flags: Map<string, string[]>; positionals: string[] } {
	const flags = new Map<string, string[]>();
	const positionals: string[] = [];
	const valueFlags = new Set(["--title", "-T", "--file", "-f", "--tags", "-t", "--slot", "--scope", "--category", "-c", "--unverified-days", "--limit", "-l", "--days", "--budget", "--sessions", "--cwd", "--from", "--to"]);
	for (let i = 0; i < argv.length; i++) {
		const tok = argv[i]!;
		if (tok.startsWith("-")) {
			if (valueFlags.has(tok) && i + 1 < argv.length) {
				const arr = flags.get(tok) ?? [];
				arr.push(argv[++i]!);
				flags.set(tok, arr);
			} else {
				const eq = tok.indexOf("=");
				if (eq > 0) {
					const k = tok.slice(0, eq);
					const arr = flags.get(k) ?? [];
					arr.push(tok.slice(eq + 1));
					flags.set(k, arr);
				} else {
					flags.set(tok, ["true"]);
				}
			}
		} else {
			positionals.push(tok);
		}
	}
	return { flags, positionals };
}

function getFlag(flags: Map<string, string[]>, ...names: string[]): string | undefined {
	for (const n of names) {
		const v = flags.get(n);
		if (v && v.length > 0) return v[v.length - 1];
	}
	return undefined;
}

function hasFlag(flags: Map<string, string[]>, ...names: string[]): boolean {
	return names.some((n) => flags.has(n));
}

function main(): void {
	const argv = process.argv.slice(2);
	const cmd = (argv[0] ?? "status").toLowerCase();
	const { flags, positionals } = parseFlags(argv.slice(1));
	const cwd = getFlag(flags, "--cwd") ?? process.cwd();
	const asJson = hasFlag(flags, "--json");
	const home = memoryStoreHome();
	const slug = resolveProjectSlug(cwd, home);

	if (cmd === "help" || cmd === "--help" || cmd === "-h") {
		console.log(
			[
				"sawtooth-memory — native pi-sawtooth memory CLI (zero external dependencies)",
				"",
				"Commands:",
				"  status [--json]                                   Show store counts, provenance & sync status",
				"  doctor [--json]                                   Diagnose unreadable files, drifted/stale anchors, candidates & sync",
				"  list [--global] [--leads] [--stale] [--archive] [--json]    List memories for current repo",
				"  search <query> [--limit N] [--json]               IDF-BM25 + provenance-verified search",
				"  show <id-or-prefix>                               Show full L2 memory details",
				"  save [--global] [--leads] [--category user|feedback|project|reference] [--title T] [--file p#sym] [--tags a,b] [--slot k] [--scope s] <text>",
				"  candidates [promote <id> | dismiss <id>] [--json] Review GovMem needs-review candidates",
				"  verify [<id> | --all] [--force] [--file p#sym]    Re-hash ~sym anchors / follow git mv renames",
				"  archive <id-or-prefix>                            Move memory to reversible archive/",
				"  restore <id-or-prefix>                            Restore memory from archive/",
				"  prune [--apply] [--days 30] [--unverified-days N] [--json] Audit & archive stale/duplicate/aging entries",
				"  recall [--budget 4000] [--sessions 2]             Compile compact verified recall block",
				"  init [remote-url]                                 Initialize git sync for memory store",
				"  sync                                              Commit, rebase/merge, and push memory store",
				"  migrate-store [--from <dir>] [--to <dir>]         Move legacy ~/.tinymemory -> ~/.pi/agent/memory",
				"  hook session-start [--budget 3000]                Emit session-start recall for external hooks",
				"  hook user-prompt [prompt] [--budget 1200]         Emit relevant verified recall for a prompt (arg or stdin)",
				"  scrub [--apply] [--sessions] [--json]             Redact secrets from recall artifacts (shards/refs/paging/EPR; --sessions adds Pi session logs, same-length)",
			].join("\n"),
		);
		return;
	}

	if (cmd === "migrate-store") {
		const fromDir = getFlag(flags, "--from") ?? join(homedir(), ".tinymemory");
		const toDir = getFlag(flags, "--to") ?? join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "memory");
		const res = migrateLegacyStoreDir(fromDir, toDir);
		if (asJson) console.log(JSON.stringify(res, null, 2));
		else console.log(res.message);
		if (!res.ok) process.exitCode = 1;
		return;
	}

	if (cmd === "init") {
		const res = initMemoryGitSync(positionals[0], home);
		if (asJson) console.log(JSON.stringify(res, null, 2));
		else console.log(res.message);
		if (!res.ok) process.exitCode = 1;
		return;
	}

	if (cmd === "scrub") {
		const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
		const res = scrubAgentArtifacts(agentDir, { apply: hasFlag(flags, "--apply"), sessions: hasFlag(flags, "--sessions") });
		if (asJson) console.log(JSON.stringify(res, null, 2));
		else
			console.log(
				`scrub: scanned ${res.scanned} file(s), ${res.filesWithSecrets} with secrets${Object.keys(res.rules).length > 0 ? " (" + Object.entries(res.rules).map(([k, v]) => `${k}=${v}`).join(", ") + ")" : ""}, ${res.filesScrubbed} scrubbed${hasFlag(flags, "--apply") ? "" : " (dry-run; pass --apply)"}`,
			);
		return;
	}

	if (cmd === "sync") {
		const res = syncMemoryNow(home);
		if (asJson) console.log(JSON.stringify(res, null, 2));
		else console.log(res.message);
		if (!res.ok) process.exitCode = 1;
		return;
	}

	if (!slug) {
		console.error("Could not resolve project slug for cwd: " + cwd);
		process.exitCode = 1;
		return;
	}

	if (cmd === "doctor") {
		const rep = diagnoseMemoryStore(cwd, home);
		if (asJson) console.log(JSON.stringify(rep, null, 2));
		else console.log(formatMemoryDoctorReport(rep));
		if (!rep.ok) process.exitCode = 1;
		return;
	}

	if (cmd === "status") {
		const mems = loadProjectAndGlobalMemories(slug.slug, home, false);
		const sync = getMemorySyncStatus(home);
		const counts = { total: mems.length, verified: 0, sym: 0, unverified: 0, stale: 0, sessions: 0, global: 0, leads: 0 };
		for (const m of mems) {
			if (m.type === "session") counts.sessions++;
			if (m.slugDir === "_global") counts.global++;
			if (m.slugDir === "_leads") counts.leads++;
			const st = verifyMemory(m, cwd);
			if (st === "VERIFIED-CURRENT") counts.verified++;
			else if (st === "MODIFIED-SYMBOL-PRESENT") counts.sym++;
			else if (st === "UNVERIFIED") counts.unverified++;
			else counts.stale++;
		}
		const payload = { home, cwd, slug, counts, sync, storeExists: existsSync(home) };
		if (asJson) {
			console.log(JSON.stringify(payload, null, 2));
		} else {
			console.log(
				"memory (" + home + ") | slug=" + slug.slug + " (" + slug.how + ") | total=" + counts.total +
				" (verified=" + counts.verified + ", sym=" + counts.sym + ", unverified=" + counts.unverified +
				", stale=" + counts.stale + ", sessions=" + counts.sessions + ", global=" + counts.global + ", leads=" + counts.leads + ")",
			);
			console.log(
				sync.gitInitialized
					? "git-sync: " + (sync.remote ?? "local-only") + " (branch=" + (sync.branch ?? "?") + ", dirty=" + sync.dirtyCount + ", ahead=" + sync.ahead + ", behind=" + sync.behind + ")"
					: "git-sync: off (run: sawtooth-memory init <git-remote-url>)",
			);
		}
		return;
	}

	if (cmd === "list") {
		const showArchive = hasFlag(flags, "--archive");
		const onlyGlobal = hasFlag(flags, "--global", "-g");
		const onlyLeads = hasFlag(flags, "--leads");
		const onlyStale = hasFlag(flags, "--stale");
		let mems = showArchive
			? loadProjectAndGlobalMemories(slug.slug, home, true).filter((m) => m.archived)
			: loadProjectAndGlobalMemories(slug.slug, home, false);
		if (onlyGlobal) mems = mems.filter((m) => m.slugDir === "_global");
		if (onlyLeads) mems = mems.filter((m) => m.slugDir === "_leads");
		if (onlyStale) mems = mems.filter((m) => verifyMemory(m, cwd) === "STALE");
		if (asJson) {
			console.log(JSON.stringify(mems.map((m) => ({ ...m, status: verifyMemory(m, cwd) })), null, 2));
		} else if (mems.length === 0) {
			console.log("(no matching memories)");
		} else {
			for (const m of mems) {
				const st = formatMemoryStatusBadge(m, verifyMemory(m, cwd));
				const scope = m.slugDir === "_global" ? "[global] " : m.slugDir === "_leads" ? "[leads] " : "";
				const arch = m.archived ? "[archived] " : "";
				console.log(arch + scope + "[" + m.type + "] [" + st + "] " + sanitizeMemoryLine(m.title, 90) + " (" + m.id + ")");
			}
		}
		return;
	}

	if (cmd === "search") {
		const query = positionals.join(" ").trim();
		if (!query) {
			console.error("Usage: sawtooth-memory search <query> [--limit N] [--json]");
			process.exitCode = 1;
			return;
		}
		const limit = Number.parseInt(getFlag(flags, "--limit", "-l") ?? "10", 10) || 10;
		const mems = loadProjectAndGlobalMemories(slug.slug, home, false);
		const hits = searchMemories(mems, cwd, query, limit, { home, trackUsage: true });
		if (asJson) {
			console.log(JSON.stringify(hits, null, 2));
		} else if (hits.length === 0) {
			console.log("(no matches)");
		} else {
			const conflicts = detectSearchConflicts(hits);
			if (conflicts.length > 0) {
				console.log("[conflict-check: " + conflicts.map((c) => c.anchor + " (" + c.ids.join(", ") + ")").join("; ") + "]");
			}
			for (const h of hits) {
				console.log("[" + h.mem.id + " | " + h.mem.type + " | " + h.status + " | score=" + h.score.toFixed(2) + "] " + h.mem.title);
			}
		}
		return;
	}

	if (cmd === "show") {
		const needle = positionals[0];
		if (!needle) {
			console.error("Usage: sawtooth-memory show <id-or-prefix>");
			process.exitCode = 1;
			return;
		}
		const all = loadProjectAndGlobalMemories(slug.slug, home, true);
		const found = findMemoryById(all, needle);
		if (found.ambiguous) {
			console.error("Ambiguous ID: " + found.ambiguous.join(", "));
			process.exitCode = 1;
			return;
		}
		if (!found.mem) {
			console.error("Memory not found: " + needle);
			process.exitCode = 1;
			return;
		}
		console.log(formatMemoryDetail(found.mem, cwd));
		return;
	}

	if (cmd === "save") {
		const text = positionals.join(" ").trim();
		if (!text) {
			console.error("Usage: sawtooth-memory save [--global] [--leads] [--title T] [--file path#sym] [--tags a,b] <text>");
			process.exitCode = 1;
			return;
		}
		const files = [...(flags.get("--file") ?? []), ...(flags.get("-f") ?? [])];
		const tags = [...(flags.get("--tags") ?? []), ...(flags.get("-t") ?? [])].flatMap((s) => s.split(","));
		const rawCat = getFlag(flags, "--category", "-c")?.toLowerCase();
		const category: MemoryCategory | undefined =
			rawCat === "user" || rawCat === "feedback" || rawCat === "project" || rawCat === "reference" ? rawCat : undefined;
		const res = saveHumanMemory({
			text,
			title: getFlag(flags, "--title", "-T"),
			files,
			tags,
			slot: getFlag(flags, "--slot"),
			scope: getFlag(flags, "--scope"),
			category,
			global: hasFlag(flags, "--global", "-g"),
			leads: hasFlag(flags, "--leads"),
			cwd,
			home,
		});
		if (asJson) {
			console.log(JSON.stringify(res, null, 2));
		} else if (res.outcome === "blocked_secret") {
			console.error("Blocked — secret scanner matched: " + (res.secretRules ?? []).join(", "));
		} else if (res.outcome === "error") {
			console.error("Error: " + (res.error ?? "unknown"));
		} else {
			console.log(res.outcome + ": " + res.id + " (" + res.slug + ")");
		}
		if (res.outcome === "blocked_secret" || res.outcome === "error") process.exitCode = 1;
		return;
	}

	if (cmd === "candidates") {
		const sub = (positionals[0] ?? "list").toLowerCase();
		if (sub === "promote" && positionals[1]) {
			const pr = promoteMemoryCandidate(slug.slug, positionals[1], cwd, home);
			if (asJson) console.log(JSON.stringify(pr, null, 2));
			else console.log(pr.message);
			if (!pr.ok) process.exitCode = 1;
			return;
		}
		if (sub === "dismiss" && positionals[1]) {
			const dr = dismissMemoryCandidate(slug.slug, positionals[1], home);
			if (asJson) console.log(JSON.stringify(dr, null, 2));
			else console.log(dr.message);
			if (!dr.ok) process.exitCode = 1;
			return;
		}
		const cands = loadMemoryCandidates(slug.slug, home);
		if (asJson) {
			console.log(JSON.stringify(cands, null, 2));
		} else if (cands.length === 0) {
			console.log("(no staged memory candidates)");
		} else {
			for (const c of cands) {
				console.log("[" + c.id + "] [" + c.category + "/" + c.kind + "] " + sanitizeMemoryLine(c.text, 90));
			}
		}
		return;
	}

	if (cmd === "archive") {
		const needle = positionals[0];
		if (!needle) {
			console.error("Usage: sawtooth-memory archive <id-or-prefix>");
			process.exitCode = 1;
			return;
		}
		const res = archiveMemoryById(needle, slug.slug, home);
		console.log(res.message);
		if (!res.ok) process.exitCode = 1;
		return;
	}

	if (cmd === "verify") {
		const mems = loadProjectAndGlobalMemories(slug.slug, home, false);
		const force = hasFlag(flags, "--force");
		const all = hasFlag(flags, "--all");
		const overrideFiles = [...(flags.get("--file") ?? []), ...(flags.get("-f") ?? [])];
		const needle = positionals[0];
		let targets: ReturnType<typeof loadProjectAndGlobalMemories>;
		if (all) {
			targets = mems.filter((m) => {
				const st = verifyMemory(m, cwd);
				return st === "MODIFIED-SYMBOL-PRESENT" || st === "STALE";
			});
		} else if (needle) {
			const found = findMemoryById(mems, needle);
			if (found.ambiguous) {
				console.error("Ambiguous ID: " + found.ambiguous.join(", "));
				process.exitCode = 1;
				return;
			}
			if (!found.mem) {
				console.error("Memory not found: " + needle);
				process.exitCode = 1;
				return;
			}
			targets = [found.mem];
		} else {
			console.error("Usage: sawtooth-memory verify <id> | --all [--force] [--file p#sym]");
			process.exitCode = 1;
			return;
		}
		const results = targets.map((m) =>
			refreshMemoryProvenance(m, cwd, { force, overrideFiles: overrideFiles.length > 0 ? overrideFiles : undefined, home }),
		);
		if (asJson) console.log(JSON.stringify(results, null, 2));
		else if (results.length === 0) console.log("(no drifted or stale memories to verify)");
		else for (const r of results) console.log(r.message);
		if (results.some((r) => !r.ok)) process.exitCode = 1;
		return;
	}

	if (cmd === "restore") {
		const needle = positionals[0];
		if (!needle) {
			console.error("Usage: sawtooth-memory restore <id-or-prefix>");
			process.exitCode = 1;
			return;
		}
		const res = restoreMemoryById(needle, slug.slug, home);
		console.log(res.message);
		if (!res.ok) process.exitCode = 1;
		return;
	}

	if (cmd === "prune") {
		const apply = hasFlag(flags, "--apply");
		const days = Number.parseInt(getFlag(flags, "--days") ?? "30", 10) || 30;
		const unvFlag = getFlag(flags, "--unverified-days");
		const unverifiedDays = unvFlag ? Number.parseInt(unvFlag, 10) || undefined : undefined;
		const rep = auditAndPruneMemories(slug.slug, cwd, { apply, staleSessionDays: days, unverifiedDays, home });
		if (asJson) {
			console.log(JSON.stringify(rep, null, 2));
		} else {
			console.log(
				"prune (" + (apply ? "APPLIED" : "dry-run") + ") | scanned=" + rep.scanned +
				" | verified=" + rep.verifiedCurrent + " sym=" + rep.modifiedSymbolPresent + " unverified=" + rep.unverified +
				" | candidates=" + rep.candidates.length + " (stale=" + rep.staleFacts + ", dup=" + rep.supersededDuplicates + ", aging=" + rep.agingSessions + (rep.staleUnverifiedFacts > 0 ? ", unverified_aging=" + rep.staleUnverifiedFacts : "") + ")" +
				(apply ? " | archived=" + rep.archivedIds.length : ""),
			);
			for (const c of rep.candidates) {
				console.log("  - [" + c.reason + "] " + c.id + ": " + sanitizeMemoryLine(c.title, 80));
			}
		}
		return;
	}

	if (cmd === "hook" && positionals[0] === "user-prompt") {
		const budget = Number.parseInt(getFlag(flags, "--budget") ?? "1200", 10) || 1200;
		let prompt = positionals.slice(1).join(" ").trim();
		if (!prompt && !process.stdin.isTTY) {
			try {
				const raw = readFileSync(0, "utf8").trim();
				if (raw) {
					try {
						const parsed = JSON.parse(raw) as { prompt?: string };
						prompt = (parsed.prompt ?? raw).trim();
					} catch {
						prompt = raw;
					}
				}
			} catch { /* no stdin */ }
		}
		if (!prompt) {
			console.log(JSON.stringify({ additionalContext: "" }));
			return;
		}
		const mems = loadProjectAndGlobalMemories(slug.slug, home, false);
		const hits = searchMemories(mems, cwd, prompt, 3, { home, trackUsage: false });
		const relevant = hits.filter((h) => h.score >= 4 && h.status !== "STALE");
		if (relevant.length === 0) {
			console.log(JSON.stringify({ additionalContext: "" }));
			return;
		}
		const lines: string[] = ["[sawtooth-memory] relevant verified memories:"];
		let used = 0;
		for (const h of relevant) {
			const bodyLine = h.mem.body.split(/\r?\n/).find((l) => l.trim() && !l.startsWith("files:"))?.trim() ?? h.mem.title;
			const line = `- [${h.mem.id} | ${h.status}] ${sanitizeMemoryLine(h.mem.title, 80)} — ${sanitizeMemoryLine(bodyLine, 160)}`;
			if (used + line.length > budget) break;
			lines.push(line);
			used += line.length;
		}
		console.log(JSON.stringify({ additionalContext: lines.join("\n") }));
		return;
	}

	if (cmd === "recall" || (cmd === "hook" && positionals[0] === "session-start")) {
		const budget = Number.parseInt(getFlag(flags, "--budget") ?? "4000", 10) || 4000;
		const maxSessions = Number.parseInt(getFlag(flags, "--sessions") ?? "2", 10) || 2;
		const mems = loadProjectAndGlobalMemories(slug.slug, home, false);
		const block = buildRecallBlock(mems, cwd, { budgetChars: budget, maxSessions });
		if (cmd === "hook") {
			console.log(JSON.stringify({ additionalContext: block }));
		} else {
			console.log(block || "(no verified memories)");
		}
		return;
	}

	console.error("Unknown command: " + cmd + " (run with --help)");
	process.exitCode = 1;
}

main();

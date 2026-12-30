// Split from project-ledger.ts: /handoff packet (2-spawn git snapshot + <=40-line baton) (section 3.3).
import { atomicWriteText } from "./lib.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readGitHeadFast, runGitSync } from "./repo-identity.ts";
import { type LedgerEntry } from "./project-ledger-schema.ts";

// ---- 3.3 /handoff Packet (2-spawn git snapshot + <=40-line baton) ---- //

export interface HandoffRepoSnapshot {
	cwd: string;
	branch?: string;
	head?: string;
	headSubject?: string;
	recentCommits?: string[];
	dirtyFiles?: string[];
	dirtyCount?: number;
}

export interface HandoffInput {
	sessionId: string;
	previousSessionId?: string;
	createdAt?: string;
	repo?: HandoffRepoSnapshot;
	musts?: LedgerEntry[];
	state?: string;
	stateIsPriorFold?: boolean;
	recentActivity?: string[];
	deadEnds?: LedgerEntry[];
	nextStep?: string;
}

export interface HandoffReadResult {
	found: boolean;
	text: string;
	ageMs?: number;
	previousSessionId?: string;
	gitHead?: string;
	gitBranch?: string;
	repoFreshness?: "CURRENT" | "MOVED";
	currentGitHead?: string;
	source?: "memory" | "file";
	memoryId?: string;
}

const HANDOFF_MAX_LINES = 40;
const HANDOFF_ANSI_RE =
	/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const HANDOFF_BASE64_RE = /[A-Za-z0-9+/]{64,}={0,2}/g;

/** Collect workspace/git provenance in 2 git spawns (down from 5). */
export function collectRepoSnapshot(cwd: string): HandoffRepoSnapshot {
	const snap: HandoffRepoSnapshot = { cwd };
	const statusRaw = runGitSync(cwd, ["status", "--porcelain=v2", "--branch"]);
	if (!statusRaw) return snap;
	const dirty: string[] = [];
	for (const line of statusRaw.split("\n")) {
		if (line.startsWith("# branch.oid ")) {
			const oid = line.slice("# branch.oid ".length).trim();
			if (oid && oid !== "(initial)") snap.head = oid.slice(0, 7);
		} else if (line.startsWith("# branch.head ")) {
			const b = line.slice("# branch.head ".length).trim();
			if (b && b !== "(detached)") snap.branch = b;
			else if (b === "(detached)") snap.branch = "HEAD";
		} else if (line.startsWith("1 ") || line.startsWith("2 ")) {
			const parts = line.split(" ");
			const xy = (parts[1] ?? "").replace(/\./g, " ").trim() || "M";
			const pathPart = line.startsWith("2 ") ? parts.slice(9).join(" ").split("\t")[0]! : parts.slice(8).join(" ");
			if (pathPart) dirty.push(`${xy} ${pathPart}`);
		} else if (line.startsWith("u ")) {
			const pathPart = line.split(" ").slice(10).join(" ");
			if (pathPart) dirty.push(`UU ${pathPart}`);
		} else if (line.startsWith("? ")) {
			dirty.push(`?? ${line.slice(2)}`);
		}
	}
	if (!snap.head) return snap;
	snap.dirtyCount = dirty.length;
	snap.dirtyFiles = dirty.slice(0, 6);
	const logRaw = runGitSync(cwd, ["log", "-n", "4", "--oneline"]);
	if (logRaw) {
		const commits = logRaw.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 4);
		snap.recentCommits = commits;
		if (commits[0]) {
			const sp = commits[0].indexOf(" ");
			snap.headSubject = sp > 0 ? commits[0].slice(sp + 1).trim() : commits[0];
		}
	}
	return snap;
}

export function truncateHandoffLine(line: string, maxChars: number): string {
	const cleaned = line
		.replace(HANDOFF_ANSI_RE, "")
		.replace(HANDOFF_BASE64_RE, "[base64]")
		.replace(/\s+/g, " ")
		.trim();
	if (cleaned.length <= maxChars) return cleaned;
	const limit = Math.max(12, maxChars - 1);
	const slice = cleaned.slice(0, limit);
	const lastSpace = slice.lastIndexOf(" ");
	const cut = lastSpace >= Math.floor(limit * 0.55) ? slice.slice(0, lastSpace) : slice;
	return `${cut.replace(/[.,;:\-–—]+$/g, "").trimEnd()}…`;
}

export function sanitizeHandoffState(text: string, maxLines = 12, maxLineChars = 160): string {
	const cleanedLines = text
		.replace(HANDOFF_ANSI_RE, "")
		.split("\n")
		.filter((ln) => !(ln.length > 220 && /^\s*[\[{]/.test(ln)))
		.map((ln) => truncateHandoffLine(ln, maxLineChars))
		.filter((ln) => ln.length > 0);
	if (cleanedLines.length <= maxLines) return cleanedLines.join("\n");
	return [
		...cleanedLines.slice(0, Math.max(1, maxLines - 1)),
		"… (clipped to fit handoff; use read_ref({query}) for full prior fold)",
	].join("\n");
}

export function compileHandoffPacket(input: HandoffInput): string {
	const header: string[] = ["# HANDOFF"];
	header.push(`previous_session: ${input.previousSessionId ?? input.sessionId}`);
	if (input.createdAt) header.push(`created_at: ${input.createdAt}`);
	if (input.repo) {
		header.push(`cwd: ${input.repo.cwd}`);
		if (input.repo.branch) header.push(`git_branch: ${input.repo.branch}`);
		if (input.repo.head) {
			const subj = input.repo.headSubject ? ` ${truncateHandoffLine(input.repo.headSubject, 110)}` : "";
			header.push(`git_head: ${input.repo.head}${subj}`);
		}
		if (input.repo.dirtyCount !== undefined) {
			if (input.repo.dirtyCount === 0) {
				header.push("git_status: clean");
			} else {
				const files = (input.repo.dirtyFiles ?? []).slice(0, 4).join(", ");
				const more = input.repo.dirtyCount > 4 ? `, +${input.repo.dirtyCount - 4} more` : "";
				header.push(truncateHandoffLine(`git_status: ${input.repo.dirtyCount} dirty (${files}${more})`, 160));
			}
		}
	}

	const mustLines: string[] = [];
	if (input.musts && input.musts.length > 0) {
		mustLines.push("", "## MUST (verbatim)");
		for (const m of input.musts) if (m.quote) mustLines.push(`- ${JSON.stringify(m.quote)}`);
	}

	const nextLines: string[] = [];
	if (input.nextStep && input.nextStep.trim()) {
		nextLines.push("", "## Next");
		for (const l of input.nextStep.trim().split("\n")) {
			const t = truncateHandoffLine(l, 160);
			if (t) nextLines.push(t);
		}
	}

	const middle: string[] = [];
	let remaining = Math.max(0, HANDOFF_MAX_LINES - header.length - mustLines.length - nextLines.length);

	const pushSection = (heading: string, items: string[], maxItems: number): void => {
		if (items.length === 0 || remaining < 3) return;
		const allow = Math.min(items.length, maxItems, remaining - 2);
		if (allow <= 0) return;
		middle.push("", heading);
		if (items.length > allow && allow >= 2) {
			middle.push(...items.slice(0, allow - 1));
			middle.push(`… (+${items.length - (allow - 1)} more; use read_ref({query}) for full history)`);
		} else {
			middle.push(...items.slice(0, allow));
		}
		remaining -= 2 + allow;
	};

	if (input.repo?.recentCommits?.length) {
		pushSection("## Recent Commits", input.repo.recentCommits.map((c) => `- ${truncateHandoffLine(c, 140)}`), 4);
	}
	if (input.recentActivity?.length) {
		pushSection(
			"## Recent Activity (post-fold)",
			input.recentActivity.map((a) => truncateHandoffLine(a, 150)).filter(Boolean).map((a) => (a.startsWith("- ") ? a : `- ${a}`)),
			6,
		);
	}
	if (input.state) {
		const heading = input.stateIsPriorFold
			? "## Prior Fold Summary (predates post-fold activity above)"
			: "## State (VERIFIED vs OPEN + next)";
		pushSection(heading, sanitizeHandoffState(input.state, 12, 160).split("\n").filter(Boolean), 12);
	}
	if (input.deadEnds?.length) {
		pushSection(
			"## VERIFIED-CURRENT DEAD_ENDs",
			input.deadEnds.map((d) => {
				const files = d.files?.length ? ` (${d.files.join(", ")})` : "";
				return `- ${truncateHandoffLine(`${d.tried ?? ""}${files}`, 150)}`;
			}),
			6,
		);
	}

	return `${[...header, ...mustLines, ...middle, ...nextLines].slice(0, HANDOFF_MAX_LINES).join("\n")}\n`;
}

/** Parse handoff body metadata and verify derivation currency against cwd HEAD (0 git spawns). */
export function parseHandoffPacketText(text: string, ageMs?: number, cwd?: string): HandoffReadResult {
	const m = /^previous_session:\s*(.+)$/m.exec(text);
	const headMatch = /^git_head:\s*([0-9a-f]{4,40})\b/im.exec(text);
	const branchMatch = /^git_branch:\s*(.+)$/m.exec(text);
	const gitHead = headMatch ? headMatch[1]!.trim() : undefined;
	const gitBranch = branchMatch ? branchMatch[1]!.trim() : undefined;
	let repoFreshness: "CURRENT" | "MOVED" | undefined;
	let currentGitHead: string | undefined;
	if (cwd && gitHead) {
		currentGitHead = readGitHeadFast(cwd).head;
		if (currentGitHead) {
			repoFreshness = currentGitHead.startsWith(gitHead) || gitHead.startsWith(currentGitHead) ? "CURRENT" : "MOVED";
		}
	}
	return {
		found: true,
		text,
		ageMs,
		previousSessionId: m ? m[1]!.trim() : undefined,
		gitHead,
		gitBranch,
		repoFreshness,
		currentGitHead,
	};
}

export function writeHandoffPacket(projectStorageDir: string, input: HandoffInput): string {
	const path = join(projectStorageDir, "HANDOFF.md");
	atomicWriteText(path, compileHandoffPacket(input));
	return path;
}

export function readHandoffPacket(projectStorageDir: string, cwd?: string): HandoffReadResult {
	const path = join(projectStorageDir, "HANDOFF.md");
	if (!existsSync(path)) return { found: false, text: "" };
	try {
		const text = readFileSync(path, "utf8");
		const ageMs = Date.now() - statSync(path).mtimeMs;
		return { ...parseHandoffPacketText(text, ageMs, cwd), source: "file" };
	} catch {
		return { found: false, text: "" };
	}
}

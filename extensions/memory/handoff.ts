// ---- Unified Handoff Writer & Zero-Spawn Reader (type: session) ---- //

import {
	compileHandoffPacket,
	parseHandoffPacketText,
	type HandoffInput,
	type HandoffReadResult
} from "../project-ledger.ts";
import {
	readGitHeadFast
} from "../repo-identity.ts";
import {
	type MemoryEntry
} from "./codec.ts";
import {
	memoryStoreHome
} from "./env.ts";
import {
	type SaveMemoryResult,
	saveMemory
} from "./write.ts";

export interface SaveHandoffResult {
	id: string;
	path?: string;
	outcome: SaveMemoryResult["outcome"];
	archived: string[];
	packet: string;
}

export function saveHandoffMemory(
	slug: string,
	projectName: string,
	input: HandoffInput,
	cwd: string,
	home = memoryStoreHome(),
): SaveHandoffResult {
	const now = new Date();
	const branch = input.repo?.branch;
	const gitHead = input.repo?.head;
	const packet = compileHandoffPacket(input);

	const mem: MemoryEntry = {
		id: "",
		type: "session",
		title: "handoff",
		project: projectName,
		tags: ["sawtooth", "handoff"],
		created: now.getTime(),
		createdRaw: now.toISOString(),
		source: "pi-sawtooth",
		session: input.sessionId,
		branch,
		gitHead,
		body: packet,
	};
	const res = saveMemory(mem, slug, { home, archiveSuperseded: true, redactSecretsInsteadOfBlock: true });
	return { id: res.id, path: res.path, outcome: res.outcome, archived: res.archived, packet };
}

export function readHandoffMemory(
	mems: readonly MemoryEntry[],
	cwd: string,
	branch?: string,
): HandoffReadResult {
	const handoffs = mems
		.filter((m) => m.type === "session" && m.tags.includes("handoff"))
		.sort((a, b) => b.created - a.created);
	if (handoffs.length === 0) return { found: false, text: "" };
	const curBranch = branch ?? readGitHeadFast(cwd)?.branch;
	const chosen = (curBranch ? handoffs.find((h) => h.branch === curBranch) : undefined) ?? handoffs[0]!;
	const ageMs = Math.max(0, Date.now() - chosen.created);
	const parsed = parseHandoffPacketText(chosen.body, ageMs, cwd);
	if (!parsed.previousSessionId && chosen.session) parsed.previousSessionId = chosen.session;
	return parsed;
}


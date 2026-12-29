/** Transcript log record shapes and (de)serialization helpers. Split from transcript.ts. */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ImageContent, Model, TextContent, ToolResultMessage, Usage, UserMessage } from "@earendil-works/pi-ai";
import { isObj, normalizeTextOrImage, normalizeAssistantContent, unwrapSingleText } from "./transcript-images.ts";
import type { LoadImage } from "./transcript-images.ts";

export interface StoredSidecar {
	role: AgentMessage["role"];
	meta: Record<string, unknown>;
	signatures?: Record<number, Record<string, unknown>>;
}

export interface MessageFields {
	role?: string;
	content: unknown;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
}

export interface TranscriptMessageRecord extends MessageFields {
	kind: "message";
	id: number;
	role: string;
}

export interface TranscriptPatchRecord {
	kind: "patch";
	id: number;
	start: number;
	end: number;
	replacements: MessageFields[];
}

export type TranscriptLogRecord = TranscriptMessageRecord | TranscriptPatchRecord;
export const EMPTY_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
export function serializeRecord(rec: TranscriptLogRecord): string {
	const pickFields = (f: MessageFields) => ({
		...(f.role !== undefined ? { role: f.role } : {}),
		...(f.toolCallId !== undefined ? { toolCallId: f.toolCallId } : {}),
		...(f.toolName !== undefined ? { toolName: f.toolName } : {}),
		content: f.content,
		...(f.isError ? { isError: true } : {}),
	});
	if (rec.kind === "message") return JSON.stringify({ id: rec.id, ...pickFields(rec) });
	const obj: Record<string, unknown> = { id: rec.id, replaces: [rec.start, rec.end] };
	if (rec.replacements.length === 1) Object.assign(obj, pickFields(rec.replacements[0]!));
	else if (rec.replacements.length > 1) obj.items = rec.replacements;
	return JSON.stringify(obj);
}

export function decomposeMessage(id: number, message: AgentMessage): { record: TranscriptMessageRecord; sidecar: StoredSidecar } {
	const raw = message as unknown as Record<string, unknown>;
	const ts = typeof raw.timestamp === "number" ? raw.timestamp : Date.now();

	if (message.role === "assistant") {
		const signatures: Record<number, Record<string, unknown>> = {};
		const compactContent = (message as AssistantMessage).content.map((block, i) => {
			if (block.type === "thinking") {
				if (block.thinkingSignature || block.redacted !== undefined) {
					signatures[i] = {
						...(block.thinkingSignature ? { thinkingSignature: block.thinkingSignature } : {}),
						...(block.redacted !== undefined ? { redacted: block.redacted } : {}),
					};
				}
				return { type: "thinking", thinking: block.thinking };
			}
			if (block.type === "toolCall") {
				if (block.thoughtSignature) signatures[i] = { thoughtSignature: block.thoughtSignature };
				return { type: "toolCall", id: block.id, name: block.name, arguments: block.arguments, ...(block.namespace ? { namespace: block.namespace } : {}) };
			}
			if (block.textSignature) signatures[i] = { textSignature: block.textSignature };
			return { type: "text", text: block.text };
		});
		const { role: _r, content: _c, ...meta } = raw;
		return {
			record: { kind: "message", id, role: "assistant", content: compactContent },
			sidecar: { role: "assistant", meta: { ...meta, timestamp: ts }, ...(Object.keys(signatures).length ? { signatures } : {}) },
		};
	}

	if (message.role === "toolResult") {
		const tr = message as ToolResultMessage;
		return {
			record: {
				kind: "message",
				id,
				role: "toolResult",
				toolCallId: tr.toolCallId,
				toolName: tr.toolName,
				content: unwrapSingleText(tr.content),
				...(tr.isError ? { isError: true } : {}),
			},
			sidecar: { role: "toolResult", meta: { timestamp: ts } },
		};
	}

	if (message.role === "bashExecution") {
		const bm = raw as { command?: string; output?: string; exitCode?: number };
		const text = `Ran \`${bm.command ?? ""}\`\n${bm.output ?? ""}${bm.exitCode !== undefined ? `\n[exit ${bm.exitCode}]` : ""}`;
		return { record: { kind: "message", id, role: "user", content: text }, sidecar: { role: "user", meta: { timestamp: ts } } };
	}

	if (message.role === "compactionSummary" || message.role === "branchSummary") {
		const { role: _r, summary, ...meta } = raw;
		return {
			record: { kind: "message", id, role: "user", content: typeof summary === "string" ? summary : "" },
			sidecar: { role: message.role, meta: { ...meta, timestamp: ts } },
		};
	}

	if (message.role === "custom") {
		const { role: _r, content, ...meta } = raw;
		return {
			record: { kind: "message", id, role: "user", content: unwrapSingleText(content) },
			sidecar: { role: "custom", meta: { ...meta, timestamp: ts } },
		};
	}

	return {
		record: { kind: "message", id, role: "user", content: "content" in raw ? unwrapSingleText(raw.content) : JSON.stringify(message) },
		sidecar: { role: "user", meta: { timestamp: ts } },
	};
}

export function rehydrateMessage(
	record: TranscriptMessageRecord,
	sidecar: StoredSidecar | undefined,
	activeModel: Model<any> | undefined,
	loadImage: LoadImage,
): AgentMessage {
	const ts = typeof sidecar?.meta.timestamp === "number" ? sidecar.meta.timestamp : Date.now();

	if (record.role === "user" && sidecar) {
		if (sidecar.role === "custom") {
			return { customType: "sawtooth-note", display: false, ...sidecar.meta, role: "custom", content: normalizeTextOrImage(record.content, false, loadImage), timestamp: ts } as AgentMessage;
		}
		if ((sidecar.role === "compactionSummary" || sidecar.role === "branchSummary") && typeof record.content === "string") {
			return { ...sidecar.meta, role: sidecar.role, summary: record.content, timestamp: ts } as AgentMessage;
		}
	}

	if (record.role === "assistant") {
		const content = normalizeAssistantContent(record.content);
		for (const [idx, props] of Object.entries(sidecar?.signatures ?? {})) {
			const target = content[Number(idx)] as unknown as Record<string, unknown> | undefined;
			if (!target) continue;
			for (const [k, v] of Object.entries(props)) if (target[k] === undefined) target[k] = v;
		}
		return {
			api: activeModel?.api ?? "openai-responses",
			provider: activeModel?.provider ?? "openai",
			model: activeModel?.id ?? "unknown",
			usage: EMPTY_USAGE,
			stopReason: content.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
			...sidecar?.meta,
			role: "assistant",
			content,
			timestamp: ts,
		} as AssistantMessage;
	}

	if (record.role === "toolResult" || record.role === "tool") {
		return {
			role: "toolResult",
			toolCallId: record.toolCallId ?? "",
			toolName: record.toolName ?? "bash",
			content: normalizeTextOrImage(record.content, true, loadImage) as Array<TextContent | ImageContent>,
			isError: Boolean(record.isError),
			timestamp: ts,
		} as ToolResultMessage;
	}

	return { role: "user", content: normalizeTextOrImage(record.content, false, loadImage), timestamp: ts } as UserMessage;
}

export function extractMessageFields(obj: Record<string, unknown>, defaultRole?: string): MessageFields {
	return {
		...(typeof obj.role === "string" ? { role: obj.role } : defaultRole ? { role: defaultRole } : {}),
		content: obj.content ?? "",
		...(typeof obj.toolCallId === "string" ? { toolCallId: obj.toolCallId } : {}),
		...(typeof obj.toolName === "string" ? { toolName: obj.toolName } : {}),
		...(obj.isError === true ? { isError: true } : {}),
	};
}

export function parseRawObject(raw: unknown, fallbackId: number): TranscriptLogRecord {
	if (!isObj(raw)) throw new Error("each entry must be a JSON object");
	const id = typeof raw.id === "number" && Number.isInteger(raw.id) && raw.id >= 0 ? raw.id : fallbackId;

	if (raw.replaces !== undefined) {
		const rep = raw.replaces;
		const validNum = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;
		let start: number;
		let end: number;
		if (validNum(rep)) {
			start = end = rep;
		} else if (Array.isArray(rep) && rep.length === 2 && validNum(rep[0]) && validNum(rep[1])) {
			[start, end] = rep;
		} else {
			throw new Error("replaces must be [start, end] of non-negative integer entry IDs");
		}

		const replacements: MessageFields[] = [];
		const list = Array.isArray(raw.items) ? raw.items : Array.isArray(raw.messages) ? raw.messages : null;
		if (list) {
			for (const item of list) {
				if (!isObj(item)) throw new Error("each replacement in items must be a JSON object");
				replacements.push(extractMessageFields(item, "user"));
			}
		} else if (raw.drop !== true && raw.content !== undefined && raw.content !== null && raw.content !== "") {
			replacements.push(extractMessageFields(raw));
		}
		return { kind: "patch", id, start, end, replacements };
	}

	return { kind: "message", id, ...extractMessageFields(raw, "user"), role: typeof raw.role === "string" ? raw.role : "user" };
}

/** True when a legacy v1 session directory already has persisted shadow edits in .state/state.json. */

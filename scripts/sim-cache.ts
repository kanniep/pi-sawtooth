import { createHash } from "node:crypto";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { type SimModelSpec } from "./sim-models.ts";
import { DEFAULT_CHARS_PER_TOKEN, DEFAULT_SYS_OVERHEAD_TOKENS } from "./sim-rng.ts";

const KV_CACHE_BLOCK_TOKENS = 128;


/**
 * Chained block-hash prefix tokenizer: serializes the wire stream into blockSizeTokens-sized
 * character windows and chains SHA1 hashes so ANY mid-stream edit invalidates all downstream
 * blocks (exact provider prefix-cache semantics). Static system preamble is hashed separately
 * with a calibrated token overhead (AGENTS.md + tool schemas, ~3.8-6.6k empirically).
 */
export function buildChainedBlockHashes(
	systemPrompt: string,
	wireMessages: readonly unknown[],
	charsPerToken: number,
	staticSysOverheadTokens: number,
	checkPrefixMsgCount?: number,
): { hashes: string[]; sysBlocks: number; totalTokens: number; prefixDigest: string | null; fullDigest: string } {
	const blockChars = Math.max(64, Math.round(KV_CACHE_BLOCK_TOKENS * charsPerToken));
	const hashes: string[] = [];
	let prevHash = "SEED";

	const sysTokens = Math.max(staticSysOverheadTokens, Math.ceil(systemPrompt.length / charsPerToken));
	const sysBlocks = Math.floor(sysTokens / KV_CACHE_BLOCK_TOKENS);
	const sysTag = createHash("sha1").update(systemPrompt).digest("hex").slice(0, 12);
	for (let b = 0; b < sysBlocks; b++) {
		prevHash = createHash("sha1").update(prevHash + "|SYS|" + sysTag + "|" + String(b)).digest("hex").slice(0, 16);
		hashes.push(prevHash);
	}
	let carry = "S".repeat(Math.round((sysTokens - sysBlocks * KV_CACHE_BLOCK_TOKENS) * charsPerToken));
	let prefixDigest: string | null = checkPrefixMsgCount === 0
		? createHash("sha1").update(prevHash + "|TAIL|" + carry).digest("hex").slice(0, 16)
		: null;

	for (let idx = 0; idx < wireMessages.length; idx++) {
		const m = wireMessages[idx];
		const chunk = carry + "\n<<MSG>>" + JSON.stringify(m);
		let offset = 0;
		while (offset + blockChars <= chunk.length) {
			const slice = chunk.slice(offset, offset + blockChars);
			prevHash = createHash("sha1").update(prevHash + "|" + slice).digest("hex").slice(0, 16);
			hashes.push(prevHash);
			offset += blockChars;
		}
		carry = chunk.slice(offset);
		if (checkPrefixMsgCount !== undefined && idx === checkPrefixMsgCount - 1) {
			prefixDigest = createHash("sha1").update(prevHash + "|TAIL|" + carry).digest("hex").slice(0, 16);
		}
	}

	const fullDigest = createHash("sha1").update(prevHash + "|TAIL|" + carry).digest("hex").slice(0, 16);
	const tailTokens = Math.ceil(carry.length / charsPerToken);
	return { hashes, sysBlocks, totalTokens: hashes.length * KV_CACHE_BLOCK_TOKENS + tailTokens, prefixDigest, fullDigest };
}


interface CachedPrefix {
	hashes: string[];
	msgCount: number;
	fullDigest: string;
	lastAccessMs: number;
}


/**
 * Provider-realistic KV-prefix cache:
 * - min cacheable prefix (1024/2048 tok) gates BOTH reads and writes
 * - sliding TTL refreshed on hit; expired prefix = cold write
 * - seeded spontaneous replica/capacity misses at empirical per-model rates
 * - explicit 1.25x cacheWrite (Anthropic/Bedrock) vs implicit 1.0x input (Gemini/Qwen/GLM)
 * - >200k tiered pricing cliffs (gemini-3.1-pro-preview doubles input+cacheRead rates)
 */
export class KvPrefixCacheSimulator {
	private prefixes = new Map<string, CachedPrefix>();

	public evaluateCall(
		model: SimModelSpec,
		systemPrompt: string,
		messages: readonly unknown[],
		opts?: {
			outputTokens?: number;
			nowMs?: number;
			rng?: () => number;
			stochasticEviction?: boolean;
			ttlExpired?: boolean;
			charsPerTokenOverride?: number;
			staticSysOverheadTokens?: number;
		},
	) {
		const cpt = opts?.charsPerTokenOverride ?? DEFAULT_CHARS_PER_TOKEN;
		const sysTok = opts?.staticSysOverheadTokens ?? DEFAULT_SYS_OVERHEAD_TOKENS;
		const nowMs = opts?.nowMs ?? 1_700_000_000_000;
		const key = model.provider + ":" + model.id;
		const prev = this.prefixes.get(key);
		const { hashes, sysBlocks, totalTokens, prefixDigest, fullDigest } = buildChainedBlockHashes(
			systemPrompt,
			messages,
			cpt,
			sysTok,
			prev?.msgCount,
		);
		const totalInputTokens = totalTokens;
		// Explicit cache_control (Anthropic/Bedrock) has a real wall-clock TTL (~5 min).
		// Implicit KV caching (Gemini/Qwen/GLM) is best-effort and persists opportunistically:
		// fleet traces show >300s gaps still hit ~98% (median), so eviction is modeled via the
		// empirical spontaneous-miss rate + explicit ttlExpired events, NOT a hard wall-clock bust.
		let warm =
			prev !== undefined &&
			opts?.ttlExpired !== true &&
			(!model.explicitCacheWrite || nowMs - prev.lastAccessMs <= model.ttlMs);

		let spontaneousMiss = false;
		if (
			warm &&
			opts?.stochasticEviction !== false &&
			opts?.rng &&
			model.spontaneousMissProb > 0 &&
			opts.rng() < model.spontaneousMissProb
		) {
			spontaneousMiss = true;
			warm = false;
		}

		let matchedBlocks = 0;
		if (warm && prev) {
			const limit = Math.min(prev.hashes.length, hashes.length);
			while (matchedBlocks < limit && prev.hashes[matchedBlocks] === hashes[matchedBlocks]) {
				matchedBlocks++;
			}
			if (model.headSnapshotCache) {
				const isPureAppend = messages.length >= prev.msgCount && prefixDigest === prev.fullDigest;
				if (!isPureAppend) {
					matchedBlocks = Math.min(matchedBlocks, sysBlocks);
				}
			}
		}

		const candidateRead = matchedBlocks * KV_CACHE_BLOCK_TOKENS;
		const cacheRead =
			totalInputTokens >= model.minPrefixTokens && candidateRead >= model.minPrefixTokens
				? Math.min(candidateRead, totalInputTokens)
				: 0;
		const uncached = Math.max(0, totalInputTokens - cacheRead);

		// Tiered pricing cliff resolution (rates apply to the WHOLE call once crossed)
		let rates = model.cost;
		let crossedTierCliff = false;
		if (model.tiers) {
			for (const tier of model.tiers) {
				if (totalInputTokens > tier.inputTokensAbove) {
					rates = tier;
					crossedTierCliff = true;
				}
			}
		}

		let cacheWrite = 0;
		let input = uncached;
		if (model.explicitCacheWrite && rates.cacheWrite > 0 && totalInputTokens >= model.minPrefixTokens) {
			cacheWrite = uncached;
			input = 0;
		}
		const output = opts?.outputTokens ?? 180;

		const costInput = (input / 1_000_000) * rates.input;
		const costRead = (cacheRead / 1_000_000) * rates.cacheRead;
		const costWrite = (cacheWrite / 1_000_000) * rates.cacheWrite;
		const costOutput = (output / 1_000_000) * rates.output;

		if (totalInputTokens >= model.minPrefixTokens) {
			this.prefixes.set(key, { hashes, msgCount: messages.length, fullDigest, lastAccessMs: nowMs });
		}

		return {
			totalInputTokens,
			uncachedTokens: uncached,
			crossedTierCliff,
			spontaneousMiss,
			usage: {
				input,
				output,
				cacheRead,
				cacheWrite,
				totalTokens: totalInputTokens + output,
				cost: {
					input: costInput,
					output: costOutput,
					cacheRead: costRead,
					cacheWrite: costWrite,
					total: costInput + costRead + costWrite + costOutput,
				},
			},
		};
	}
}

// ---- Strict LLM Provider Wire Validator ---- //


export interface WireValidationIssue {
	turn: number;
	kind: "unpaired_tool_call" | "orphaned_tool_result" | "empty_message" | "consecutive_assistant";
	detail: string;
}


export function validateProjectedWireMessages(
	turn: number,
	messages: readonly AgentMessage[],
): WireValidationIssue[] {
	const issues: WireValidationIssue[] = [];
	const seenToolCalls = new Set<string>();
	const pendingToolCalls = new Set<string>();

	let prevRole = "";
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i]!;
		if (m.role === "assistant" && prevRole === "assistant") {
			issues.push({
				turn,
				kind: "consecutive_assistant",
				detail: "two consecutive assistant messages at idx " + (i - 1) + " and " + i,
			});
		}
		prevRole = m.role;
		if (m.role === "assistant") {
			if (pendingToolCalls.size > 0) {
				issues.push({
					turn,
					kind: "unpaired_tool_call",
					detail: "assistant at idx " + i + " arrived while toolCalls [" + Array.from(pendingToolCalls).join(",") + "] lacked toolResults",
				});
				pendingToolCalls.clear();
			}
			const blocks = Array.isArray(m.content) ? m.content : [];
			if (blocks.length === 0) {
				issues.push({ turn, kind: "empty_message", detail: "empty assistant message at idx " + i });
			}
			for (const b of blocks) {
				if (b && typeof b === "object" && (b as { type?: string }).type === "toolCall") {
					const id = (b as { id?: string }).id;
					if (id) {
						seenToolCalls.add(id);
						pendingToolCalls.add(id);
					}
				}
			}
		} else if (m.role === "toolResult") {
			const tcId = (m as ToolResultMessage).toolCallId;
			if (!seenToolCalls.has(tcId)) {
				issues.push({
					turn,
					kind: "orphaned_tool_result",
					detail: "toolResult at idx " + i + " references unknown/dropped toolCallId=" + tcId,
				});
			}
			pendingToolCalls.delete(tcId);
		}
	}

	if (pendingToolCalls.size > 0) {
		issues.push({
			turn,
			kind: "unpaired_tool_call",
			detail: "end of projection still missing toolResults for [" + Array.from(pendingToolCalls).join(",") + "]",
		});
	}
	return issues;
}

// ---- Compact-Bench Artifact Extractor A(T) ---- //


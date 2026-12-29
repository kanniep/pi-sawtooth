import { join } from "node:path";
import { computeAdaptiveMinBatchTokens, computeHotStartIndex } from "./paging-gate.ts";
import { applyFoldedCallArgToBlock, extractFoldableAssistantThinking, extractFoldableCallArg, formatPagedOutHandle, isShellErrorOutput } from "./paging-provenance.ts";
import { estimateTextTokens, extractTextAndMedia, estimateMessageTokens, MESSAGE_FRAMING_TOKENS, SHELL_TOOLS } from "./paging-tokens.ts";
import type { PagingMessageLike, PagingRuntimeInfo } from "./paging-contracts.ts";
import type { ColdCandidate } from "./paging-tokens.ts";
import type { PagingState } from "./paging-state.ts";

export function analyzeColdCandidates(st: PagingState, messages: readonly PagingMessageLike[],
		runtime: PagingRuntimeInfo,
		hotRatioOverride?: number,
		hotTurnsOverride?: number): {
		candidates: ColdCandidate[];
		piggybacks: ColdCandidate[];
		coldTokensB: number;
		suffixTokensS: number;
		totalTokens: number;
		activeToolCallIds: Set<string>;
		activeThinkingKeys: Set<string>;
	} {
		const cpt = runtime.charsPerToken ?? 3.8;
		const len = messages.length;
		const projectedTokensPerMessage = new Array<number>(len);
		// Gate-blind view: piggyback folds added back so gate pricing / hot window / flush timing
		// stay identical to the pre-piggyback engine.
		const gateTokensPerMessage = new Array<number>(len);
		const activeToolCallIds = new Set<string>();
		const activeThinkingKeys = new Set<string>();
		const errorToolCallIds = new Set<string>();
		let totalTokens = 0;
		for (let i = 0; i < len; i++) {
			const m = messages[i]!;
			if (m.role === "toolResult" && m.toolCallId) {
				activeToolCallIds.add(m.toolCallId);
				const refId = st.toolCallToRef[m.toolCallId];
				const ref = refId ? st.refs[refId] : undefined;
				if (m.isError || ref?.isError) {
					errorToolCallIds.add(m.toolCallId);
				} else if (m.toolName && SHELL_TOOLS.has(m.toolName.trim().toLowerCase())) {
					const { text } = extractTextAndMedia(m.content);
					if (isShellErrorOutput(m.toolName, text)) errorToolCallIds.add(m.toolCallId);
				}
			} else if (m.role === "assistant" && Array.isArray(m.content)) {
				for (const item of m.content) {
					if (item && typeof item === "object") {
						const blk = item as Record<string, unknown>;
						if (blk.type === "toolCall" && typeof blk.id === "string" && blk.id) {
							activeToolCallIds.add(blk.id);
						}
					}
				}
				const thinkInfo = extractFoldableAssistantThinking(m);
				if (thinkInfo) activeThinkingKeys.add(thinkInfo.key);
			}
			let tok: number;
			let gateAdd = 0;
			if (m.role === "toolResult" && m.toolCallId && Object.prototype.hasOwnProperty.call(st.foldedMap, m.toolCallId)) {
				tok = MESSAGE_FRAMING_TOKENS + estimateTextTokens(st.foldedMap[m.toolCallId]!, cpt);
			} else if (m.role === "toolResult" && m.toolCallId && Object.prototype.hasOwnProperty.call(st.inlinePreviewMap, m.toolCallId)) {
				tok = MESSAGE_FRAMING_TOKENS + estimateTextTokens(st.inlinePreviewMap[m.toolCallId]!, cpt);
			} else if (m.role === "assistant") {
				const proj = projectAssistantMessage(st, m);
				tok = estimateMessageTokens(proj.projected, cpt);
				if (st.pbFoldedSavings.size > 0 && Array.isArray(m.content)) {
					const ti = extractFoldableAssistantThinking(m);
					if (ti) gateAdd += st.pbFoldedSavings.get(ti.key) ?? 0;
					for (const item of m.content) {
						if (!item || typeof item !== "object") continue;
						const blk = item as Record<string, unknown>;
						if (blk.type === "toolCall" && typeof blk.id === "string") gateAdd += st.pbFoldedSavings.get(blk.id) ?? 0;
					}
				}
			} else {
				tok = estimateMessageTokens(m, cpt);
			}
			projectedTokensPerMessage[i] = tok;
			gateTokensPerMessage[i] = tok + gateAdd;
			totalTokens += tok + gateAdd;
		}
		const hotTurns = hotTurnsOverride ?? st.config.hotWindowTurns;
		const hotRatio = hotRatioOverride ?? st.config.hotWindowMaxRatio;
		const maxHotTokens =
			hotTurnsOverride !== undefined
				? undefined
				: runtime.contextWindow > 0
					? Math.floor(runtime.contextWindow * hotRatio)
					: undefined;
		const hotStartIdx = computeHotStartIndex(messages, hotTurns, {
			projectedTokensPerMessage: gateTokensPerMessage,
			maxHotTokens,
			minHotTurns: Math.min(hotTurns, Math.max(1, st.config.minHotWindowTurns)),
		});
		const supHotTurns =
			hotTurnsOverride !== undefined
				? Math.min(hotTurnsOverride, Math.max(0, st.config.supersededHotTurns))
				: Math.max(1, st.config.supersededHotTurns);
		const supersededHotStartIdx = computeHotStartIndex(messages, supHotTurns, {
			minHotTurns: supHotTurns,
		});
		// v6.19: decouple fault-free assistant thinking hot windows from args/TRs.
		// Thinking recall via foldedThinkingKeys never faults; shrinking its
		// hot window lets recent blocks piggyback on existing sweeps (no extra busts/faults).
		const thinkHotTurns = hotTurnsOverride !== undefined ? (runtime.headSnapshotCache ? 1 : 2) : 4;
		const thinkMinHot = hotTurnsOverride !== undefined && runtime.headSnapshotCache ? 1 : 2;
		const thinkHotStartIdx = computeHotStartIndex(messages, thinkHotTurns, { minHotTurns: thinkMinHot });
		const assistHotStartIdx = Math.max(hotStartIdx, thinkHotStartIdx);
		const scanLimit = Math.max(hotStartIdx, supersededHotStartIdx, assistHotStartIdx);

		const candidates: ColdCandidate[] = [];
		const piggybacks: ColdCandidate[] = [];
		const earlyBand: ColdCandidate[] = [];

		const thinkingBilled = runtime.thinkingBilledInPrompt !== false;
		const minThinkingSavings = Math.min(st.config.minFoldableTokens, 160);
		for (let i = 0; i < scanLimit; i++) {
			const msg = messages[i]!;
			if (msg.role === "assistant" && i < assistHotStartIdx && Array.isArray(msg.content)) {
				if (thinkingBilled && i < thinkHotStartIdx) {
					const thinkInfo = extractFoldableAssistantThinking(msg);
					if (thinkInfo && !Object.prototype.hasOwnProperty.call(st.foldedThinkingKeys, thinkInfo.key)) {
						const savingsTokens = Math.ceil(thinkInfo.thinkingChars / cpt);
						if (savingsTokens >= minThinkingSavings || savingsTokens >= 2) {
							const tc: ColdCandidate = {
								kind: "thinking",
								index: i,
								toolCallId: thinkInfo.key,
								rentKey: `think:${thinkInfo.key}`,
								thinkingKey: thinkInfo.key,
								savingsTokens,
								retainedAfterTokens: 0,
							};
							if (thinkInfo.thinkingChars >= 600 && savingsTokens >= minThinkingSavings && i < hotStartIdx) candidates.push(tc);
							else piggybacks.push(tc);
						}
					}
				}
				if (i < hotStartIdx) for (const item of msg.content) {
					if (!item || typeof item !== "object") continue;
					const blk = item as Record<string, unknown>;
					if (blk.type !== "toolCall" || typeof blk.id !== "string" || !blk.id) continue;
					if (Object.prototype.hasOwnProperty.call(st.foldedCallArgsMap, blk.id)) continue;
					if (errorToolCallIds.has(blk.id)) continue;
					const info = extractFoldableCallArg(blk, st.cwd);
					if (!info) continue;
					const previewHandle = formatPagedOutHandle("call_000", info.toolName, info.summaryTarget, info.lines, info.bytes);
					const rawTok = estimateTextTokens(info.rawText, cpt);
					const stubTok = estimateTextTokens(previewHandle, cpt) + 4;
					const savingsTokens = Math.max(0, rawTok - stubTok);
					if (savingsTokens < 2) continue;
					const cc: ColdCandidate = {
						kind: "toolCall",
						index: i,
						toolCallId: info.toolCallId,
						rentKey: `call:${info.toolCallId}`,
						callArg: info,
						savingsTokens,
						retainedAfterTokens: 0,
					};
					const gateEligible =
						info.rawText.length >= 1_200 &&
						savingsTokens >= st.config.minFoldableTokens &&
						info.toolName !== "bash" &&
						info.toolName !== "powershell";
					if (gateEligible) candidates.push(cc);
					else piggybacks.push(cc);
				}
				continue;
			}
			if (msg.role !== "toolResult" || !msg.toolCallId) continue;
			if (Object.prototype.hasOwnProperty.call(st.foldedMap, msg.toolCallId)) continue;
			const refId = st.toolCallToRef[msg.toolCallId];
			if (!refId) continue;
			const ref = st.refs[refId];
			if (!ref || !ref.foldable || ref.isError) continue;
			if (ref.superseded) {
				if (i >= supersededHotStartIdx) continue;
			} else {
				if (i >= hotStartIdx) continue;
				if (st.pinnedArtifacts.has(ref.artifactKey)) continue;
				if (ref.bytes < 650 && ref.artifactKey.startsWith("cmd:")) continue;
			}

			const curTok = projectedTokensPerMessage[i]!;
			const handleTok = MESSAGE_FRAMING_TOKENS + estimateTextTokens(ref.handle, cpt);
			const savingsTokens = Math.max(0, curTok - handleTok);
			if (savingsTokens <= 0) continue;

			const cand: ColdCandidate = {
				kind: "toolResult",
				index: i,
				toolCallId: msg.toolCallId,
				rentKey: msg.toolCallId,
				ref,
				savingsTokens,
				retainedAfterTokens: 0,
			};
			// Superseded refs inside the normal hot window (early-exit band) only join a sweep
			// when piggybacking on regular cold candidates or when their combined savings clear
			// 2x the adaptive min-batch floor — prevents end-of-session solo micro-flushes.
			if (ref.superseded && i >= hotStartIdx) earlyBand.push(cand);
			else candidates.push(cand);
		}

		const earlySavings = earlyBand.reduce((s, c) => s + c.savingsTokens, 0);
		const bandMinBatch = computeAdaptiveMinBatchTokens(runtime.contextWindow, st.config.minBatchTokens);
		if (earlyBand.length > 0 && (candidates.length > 0 || earlySavings >= 2 * bandMinBatch)) {
			candidates.push(...earlyBand);
		}
		if (candidates.length > 1) {
			candidates.sort((a, b) => a.index - b.index);
		}
		let coldTokensB = 0;
		let earliestIdx = -1;
		for (const c of candidates) {
			coldTokensB += c.savingsTokens;
			if (earliestIdx < 0) earliestIdx = c.index;
		}

		let suffixTokensS = 0;
		if (earliestIdx >= 0) {
			if (runtime.headSnapshotCache) {
				// Head-snapshot implicit caches (Gemini): any mutation behind head recomputes the
				// entire dynamic prefix. A sweep starting at candidate j removes only savings[j..n-1],
				// so its rewrite cost is totalTokens - sum(savings[j..n-1]); partial suffixes are
				// never cheaper than the full sweep and must not be priced as if they were.
				let coldFromJ = 0;
				for (let j = candidates.length - 1; j >= 0; j--) {
					const c = candidates[j]!;
					coldFromJ += c.savingsTokens;
					c.retainedAfterTokens = Math.max(0, totalTokens - coldFromJ);
				}
				suffixTokensS = candidates[0]!.retainedAfterTokens;
			} else {
				// LCP caches (Qwen, Claude, OpenAI): compute exact retained suffix A_t(c_j) from each candidate onward.
				const suffixRawFrom = new Array<number>(messages.length + 1).fill(0);
				for (let i = messages.length - 1; i >= earliestIdx; i--) {
					suffixRawFrom[i] = suffixRawFrom[i + 1]! + gateTokensPerMessage[i]!;
				}
				let coldFromJ = 0;
				for (let j = candidates.length - 1; j >= 0; j--) {
					const c = candidates[j]!;
					coldFromJ += c.savingsTokens;
					c.retainedAfterTokens = Math.max(0, suffixRawFrom[c.index]! - coldFromJ);
				}
				suffixTokensS = candidates[0]!.retainedAfterTokens;
			}
		}

		if (piggybacks.length > 1) piggybacks.sort((a, b) => a.index - b.index);
		return { candidates, piggybacks, coldTokensB, suffixTokensS, totalTokens, activeToolCallIds, activeThinkingKeys };
	}

export function projectAssistantMessage<T extends PagingMessageLike>(st: PagingState, msg: T): { projected: T; changed: boolean } {
		if (msg.role !== "assistant" || !Array.isArray(msg.content)) return { projected: msg, changed: false };
		const foldedMap = st.foldedCallArgsMap;
		const thinkInfo = extractFoldableAssistantThinking(msg);
		const stripThinking = Boolean(
			thinkInfo && Object.prototype.hasOwnProperty.call(st.foldedThinkingKeys, thinkInfo.key),
		);
		let foldedSig = stripThinking ? `think:${thinkInfo!.key};` : "";
		for (const item of msg.content) {
			if (!item || typeof item !== "object") continue;
			const blk = item as Record<string, unknown>;
			if (blk.type === "toolCall" && typeof blk.id === "string" && Object.prototype.hasOwnProperty.call(foldedMap, blk.id)) {
				foldedSig += `${blk.id}:${foldedMap[blk.id]!.refId};`;
			}
		}
		if (!foldedSig) return { projected: msg, changed: false };
		const cached = st.foldedAssistantProjectionCache.get(msg as object);
		if (cached && cached.contentRef === msg.content && cached.foldedSig === foldedSig) {
			return { projected: cached.projected as T, changed: true };
		}
		const mapped: unknown[] = [];
		for (const item of msg.content) {
			if (!item || typeof item !== "object") {
				mapped.push(item);
				continue;
			}
			const blk = item as Record<string, unknown>;
			if (stripThinking && blk.type === "thinking") continue;
			if (blk.type === "toolCall" && typeof blk.id === "string" && Object.prototype.hasOwnProperty.call(foldedMap, blk.id)) {
				mapped.push(applyFoldedCallArgToBlock(blk, foldedMap[blk.id]!));
			} else {
				mapped.push(item);
			}
		}
		// Safety guard: never emit an empty assistant content array.
		const finalContent = mapped.length > 0 ? mapped : msg.content;
		const projected: T = { ...msg, content: finalContent };
		st.foldedAssistantProjectionCache.set(msg as object, {
			contentRef: msg.content,
			foldedSig,
			projected,
		});
		return { projected, changed: true };
	}

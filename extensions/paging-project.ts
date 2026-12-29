import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type BatchGateDecision, type FreeSweepSpec, computeAdaptiveMinBatchTokens, evaluateBatchPagingGate, evaluateLazySweepGate } from "./paging-gate.ts";
import { type FoldableCallArgInfo, isGenericFallbackArtifactKey } from "./paging-provenance.ts";
import type { PagingMessageLike, PagingRuntimeInfo, ProjectMessagesResult, PageInResult, FoldedCallArgEntry } from "./paging-contracts.ts";
import type { ColdCandidate } from "./paging-tokens.ts";
import { createFoldRef, pruneCheckpointState, updateManifestStatus } from "./paging-refstore.ts";
import { analyzeColdCandidates, projectAssistantMessage } from "./paging-analysis.ts";
import { saveCheckpoint } from "./paging-checkpoint.ts";
import type { PagingState } from "./paging-state.ts";

export function projectMessages<T extends PagingMessageLike>(st: PagingState, messages: readonly T[],
		runtime: PagingRuntimeInfo): ProjectMessagesResult<T> {
		for (let i = 0; i < messages.length; i++) {
			const m = messages[i]!;
			if (m.role !== "toolResult" || !m.toolCallId) continue;
			if (!st.seenToolResultIds.has(m.toolCallId)) {
				st.seenToolResultIds.add(m.toolCallId);
				if (runtime.headSnapshotCache && !Object.prototype.hasOwnProperty.call(st.foldedMap, m.toolCallId)) {
					const preview = st.pendingHeadSnapPreview.get(m.toolCallId);
					if (preview) {
						st.inlinePreviewMap[m.toolCallId] = preview;
						st.checkpointDirty = true;
					}
				}
				st.pendingHeadSnapPreview.delete(m.toolCallId);
			}
		}

		const minBatchTokens = computeAdaptiveMinBatchTokens(runtime.contextWindow, st.config.minBatchTokens);
		const remTurns =
			runtime.estimatedRemainingTurns !== undefined
				? Math.max(0, Math.min(st.config.estimatedRemainingTurns, runtime.estimatedRemainingTurns))
				: st.config.estimatedRemainingTurns;

		const getCandidateRent = (c: ColdCandidate): number =>
			c.kind === "thinking"
				? (st.paidThinkingRent[c.thinkingKey!] ?? 0)
				: c.kind === "toolCall"
					? (st.paidCallArgRent[c.toolCallId] ?? 0)
					: (st.paidRent[c.toolCallId] ?? 0);
		const addCandidateRent = (c: ColdCandidate, delta: number): void => {
			if (c.kind === "thinking" && c.thinkingKey) {
				st.paidThinkingRent[c.thinkingKey] = (st.paidThinkingRent[c.thinkingKey] ?? 0) + delta;
			} else if (c.kind === "toolCall") {
				st.paidCallArgRent[c.toolCallId] = (st.paidCallArgRent[c.toolCallId] ?? 0) + delta;
			} else {
				st.paidRent[c.toolCallId] = (st.paidRent[c.toolCallId] ?? 0) + delta;
			}
		};
		const clearCandidateRent = (c: ColdCandidate): void => {
			if (c.kind === "thinking" && c.thinkingKey) delete st.paidThinkingRent[c.thinkingKey];
			else if (c.kind === "toolCall") delete st.paidCallArgRent[c.toolCallId];
			else delete st.paidRent[c.toolCallId];
		};

		const evaluateGate = (
			a: ReturnType<typeof analyzeColdCandidates>,
			freeSweepOverride?: FreeSweepSpec,
		): BatchGateDecision => {
			if (st.config.schedulingPolicy === "lazysweep") {
				return evaluateLazySweepGate({
					candidates: a.candidates.map((c) => ({
						toolCallId: c.rentKey,
						savingsTokens: c.savingsTokens,
						paidRentTokens: getCandidateRent(c),
						retainedAfterTokens: c.retainedAfterTokens,
						messageIndex: c.index,
					})),
					totalTokens: a.totalTokens,
					contextWindow: runtime.contextWindow,
					cachePriceRatio: runtime.cachePriceRatio,
					cacheWriteMultiplier: runtime.cacheWriteMultiplier,
					hardCeilingRatio: st.config.hardCeilingRatio,
					maxPaybackTurns: runtime.headSnapshotCache
						? Math.min(15, st.config.maxPaybackTurns ?? 15)
						: st.config.maxPaybackTurns,
					softBudgetTokens: runtime.softBudgetTokens,
					growthPerTurn: runtime.growthPerTurn,
					headSnapshotCache: runtime.headSnapshotCache,
					freeSweep: freeSweepOverride,
				});
			}
			return evaluateBatchPagingGate({
				coldTokensB: a.coldTokensB,
				suffixTokensS: a.suffixTokensS,
				totalTokens: a.totalTokens,
				contextWindow: runtime.contextWindow,
				cachePriceRatio: runtime.cachePriceRatio,
				cacheWriteMultiplier: runtime.cacheWriteMultiplier,
				estimatedRemainingTurns: remTurns,
				minBatchTokens,
				hardCeilingRatio: st.config.hardCeilingRatio,
			});
		};

		let analysis = analyzeColdCandidates(st, messages, runtime);
		let gateDecision = evaluateGate(analysis, runtime.freeSweep?.hotTurnsOverride === undefined ? runtime.freeSweep : undefined);

		// When a free sweep specifies a tighter hot window (e.g. post-compact piggyback keeping last 2 turns),
		// evaluate it separately and only adopt if the free sweep itself fires so normal LazySweep rent is untouched.
		if (runtime.freeSweep && runtime.freeSweep.hotTurnsOverride !== undefined && !gateDecision.shouldFlush) {
			const freeAnalysis = analyzeColdCandidates(st, messages, runtime, undefined, runtime.freeSweep.hotTurnsOverride);
			const freeDecision = evaluateGate(freeAnalysis, runtime.freeSweep);
			if (freeDecision.shouldFlush && freeDecision.reason === runtime.freeSweep.reason) {
				analysis = freeAnalysis;
				gateDecision = freeDecision;
			}
		}

		// On forced hard ceiling, narrow hot window to 15% (min 2 turns) to take one deep flush instead of bouncing.
		const deepHotRatio = Math.min(st.config.hotWindowMaxRatio, 0.15);
		const atForcedCeiling =
			(gateDecision.reason === "hard_ceiling" ||
				(gateDecision.reason === "below_min_batch" &&
					runtime.contextWindow > 0 &&
					analysis.totalTokens >= runtime.contextWindow * st.config.hardCeilingRatio)) &&
			deepHotRatio < st.config.hotWindowMaxRatio;

		if (atForcedCeiling) {
			const deepAnalysis = analyzeColdCandidates(st, messages, runtime, deepHotRatio);
			const deepDecision = evaluateGate(deepAnalysis);
			if (deepDecision.shouldFlush && deepAnalysis.candidates.length > 0) {
				analysis = deepAnalysis;
				gateDecision = deepDecision;
			}
		}

		// Prune stale paidRent / paidCallArgRent keys for toolCallIds removed by LLM folds or compactions.
		let prunedStaleState = false;
		for (const tcId of Object.keys(st.paidRent)) {
			if (!analysis.activeToolCallIds.has(tcId)) {
				delete st.paidRent[tcId];
				prunedStaleState = true;
			}
		}
		for (const tcId of Object.keys(st.paidCallArgRent)) {
			if (!analysis.activeToolCallIds.has(tcId)) {
				delete st.paidCallArgRent[tcId];
				prunedStaleState = true;
			}
		}
		for (const tk of Object.keys(st.paidThinkingRent)) {
			if (!analysis.activeThinkingKeys.has(tk)) {
				delete st.paidThinkingRent[tk];
				prunedStaleState = true;
			}
		}
		if (messages.length > 0 && pruneCheckpointState(st, analysis.activeToolCallIds)) {
			prunedStaleState = true;
		}

		const shouldAccrueRent = runtime.turn === undefined || st.lastRentTurn !== runtime.turn;
		let didFlush = false;
		let foldedInBatch = 0;
		let reclaimedTokens = 0;
		const sweepStart = gateDecision.sweepStartCandidateIdx ?? 0;
		if (gateDecision.shouldFlush && analysis.candidates.length > 0) {
			const toSweep = analysis.candidates.slice(sweepStart);
			for (const c of toSweep) {
				if (c.kind === "thinking" && c.thinkingKey) {
					st.foldedThinkingKeys[c.thinkingKey] = true;
				} else if (c.kind === "toolCall" && c.callArg) {
					commitCallArgFold(st, c.callArg);
				} else if (c.ref) {
					st.foldedMap[c.toolCallId] = c.ref.handle;
					updateManifestStatus(st, c.ref.refId, "folded");
				}
				clearCandidateRent(c);
				reclaimedTokens += c.savingsTokens;
				foldedInBatch += 1;
			}
			const pbStartIdx = runtime.headSnapshotCache ? 0 : (analysis.candidates[sweepStart]?.index ?? 0);
			for (const pb of analysis.piggybacks) {
				if (pb.index < pbStartIdx) continue;
				if (foldPiggyback(st, pb)) {
					reclaimedTokens += pb.savingsTokens;
					foldedInBatch += 1;
				}
			}
			// SafeSunk: once a cache bust is already sunk, sweep cold call-args & superseded TRs past 4 turns
			// and cold thinking blocks past 1-2 turns without shrinking active TR hotWindowTurns=8.
			const sunkHot = Math.min(4, st.config.hotWindowTurns);
			if (sunkHot < st.config.hotWindowTurns) {
				const deepA = analyzeColdCandidates(st, messages, runtime, undefined, sunkHot);
				for (const dc of [...deepA.candidates, ...deepA.piggybacks]) {
					if (dc.index < pbStartIdx) continue;
					if (dc.kind === "toolResult" && !dc.ref?.superseded) continue;
					if (dc.kind === "toolResult" && dc.ref) {
						if (Object.prototype.hasOwnProperty.call(st.foldedMap, dc.toolCallId)) continue;
						st.foldedMap[dc.toolCallId] = dc.ref.handle;
						updateManifestStatus(st, dc.ref.refId, "folded");
						clearCandidateRent(dc);
						reclaimedTokens += dc.savingsTokens;
						foldedInBatch += 1;
					} else if (foldPiggyback(st, dc)) {
						clearCandidateRent(dc);
						reclaimedTokens += dc.savingsTokens;
						foldedInBatch += 1;
					}
				}
			}
			if (st.config.schedulingPolicy === "lazysweep" && sweepStart > 0 && shouldAccrueRent) {
				const r = Math.max(0.005, Math.min(1, Number.isFinite(runtime.cachePriceRatio) ? runtime.cachePriceRatio : 0.05));
				for (let i = 0; i < sweepStart; i++) {
					const c = analysis.candidates[i]!;
					addCandidateRent(c, r * c.savingsTokens);
				}
			}
			if (st.config.schedulingPolicy === "lazysweep" && shouldAccrueRent && runtime.turn !== undefined) {
				st.lastRentTurn = runtime.turn;
			}
			st.flushCount += 1;
			st.tokensSavedTotal += reclaimedTokens;
			didFlush = true;
			saveCheckpoint(st);
		} else if (st.config.schedulingPolicy === "lazysweep" && analysis.candidates.length > 0) {
			if (shouldAccrueRent) {
				const r = Math.max(0.005, Math.min(1, Number.isFinite(runtime.cachePriceRatio) ? runtime.cachePriceRatio : 0.05));
				for (const c of analysis.candidates) {
					addCandidateRent(c, r * c.savingsTokens);
				}
				if (runtime.turn !== undefined) {
					st.lastRentTurn = runtime.turn;
				}
				if (runtime.deferRentCheckpoint === true) {
					st.checkpointDirty = true;
				} else {
					saveCheckpoint(st);
				}
			} else if (prunedStaleState) {
				if (runtime.deferRentCheckpoint === true) st.checkpointDirty = true;
				else saveCheckpoint(st);
			}
		} else if (prunedStaleState) {
			if (runtime.deferRentCheckpoint === true) st.checkpointDirty = true;
			else saveCheckpoint(st);
		}

		let didModify = false;
		const projected = new Array<T>(messages.length);
		for (let i = 0; i < messages.length; i++) {
			const msg = messages[i]!;
			const toolReplacement =
				msg.role === "toolResult" && msg.toolCallId
					? Object.prototype.hasOwnProperty.call(st.foldedMap, msg.toolCallId)
						? st.foldedMap[msg.toolCallId]
						: Object.prototype.hasOwnProperty.call(st.inlinePreviewMap, msg.toolCallId)
							? st.inlinePreviewMap[msg.toolCallId]
							: undefined
					: undefined;
			if (toolReplacement !== undefined && msg.toolCallId) {
				didModify = true;
				const handle = toolReplacement;
				const cached = st.foldedProjectionCache.get(msg as object);
				if (
					cached !== undefined &&
					cached.role === msg.role &&
					cached.toolCallId === msg.toolCallId &&
					cached.contentRef === msg.content &&
					cached.handle === handle
				) {
					projected[i] = cached.projected as T;
				} else {
					const foldedMsg: T = {
						...msg,
						content: [{ type: "text", text: handle }],
					};
					st.foldedProjectionCache.set(msg as object, {
						role: msg.role,
						toolCallId: msg.toolCallId,
						contentRef: msg.content,
						handle,
						projected: foldedMsg,
					});
					projected[i] = foldedMsg;
				}
			} else if (msg.role === "assistant") {
				const proj = projectAssistantMessage(st, msg);
				if (proj.changed) didModify = true;
				projected[i] = proj.projected;
			} else {
				projected[i] = msg;
			}
		}

		return {
			messages: projected,
			didFlush,
			didModify,
			foldedInBatch,
			reclaimedTokens,
			gateDecision,
		};
	}

export function forceEmergencySweep(st: PagingState, messages: readonly PagingMessageLike[],
		runtime: PagingRuntimeInfo): { reclaimedTokens: number; foldedInBatch: number } {
		const minHotTurns = Math.max(0, st.config.minHotWindowTurns);
		const analysis = analyzeColdCandidates(st, messages, runtime, undefined, minHotTurns);
		let reclaimedTokens = 0;
		let foldedInBatch = 0;

		for (const c of analysis.candidates) {
			if (c.kind === "thinking" && c.thinkingKey) {
				st.foldedThinkingKeys[c.thinkingKey] = true;
				delete st.paidThinkingRent[c.thinkingKey];
			} else if (c.kind === "toolCall" && c.callArg) {
				commitCallArgFold(st, c.callArg);
				delete st.paidCallArgRent[c.toolCallId];
			} else if (c.ref) {
				st.foldedMap[c.toolCallId] = c.ref.handle;
				updateManifestStatus(st, c.ref.refId, "folded");
				delete st.paidRent[c.toolCallId];
			}
			reclaimedTokens += c.savingsTokens;
			foldedInBatch += 1;
		}

		for (const pb of analysis.piggybacks) {
			if (foldPiggyback(st, pb)) {
				reclaimedTokens += pb.savingsTokens;
				foldedInBatch += 1;
			}
		}

		if (foldedInBatch > 0) {
			st.flushCount += 1;
			st.tokensSavedTotal += reclaimedTokens;
		}
		saveCheckpoint(st);

		return { reclaimedTokens, foldedInBatch };
	}

export function pageInAndPin(st: PagingState, refId: string, startLine?: number, endLine?: number): PageInResult {
		const trimmed = refId.trim();
		if (trimmed === "manifest") {
			const lines = st.manifest.map(
				(e) => `${e.refId} [${e.status}] ${e.toolName} ${e.summaryTarget} (${e.lines}L, ${e.bytes}B)`,
			);
			const total = lines.length;
			const s = Math.max(1, Math.floor(startLine ?? 1));
			const e = Math.min(total, Math.floor(endLine ?? total));
			const slice = total > 0 ? lines.slice(s - 1, e) : ["(empty manifest)"];
			return {
				found: true,
				isManifest: true,
				refId: "manifest",
				text: `[L2 Manifest | ${total} entries (showing ${Math.min(s, total)}-${e})]\n${slice.join("\n")}`,
				pinned: false,
				faultRecorded: false,
			};
		}

		const ref = st.refs[trimmed];
		const buffered = ref ? (st.pendingRefWrites.get(trimmed)?.content ?? st.inMemoryRefText.get(trimmed)) : undefined;
		if (!ref) {
			// Fallback to on-disk archived ref file (for compacted obs/call/epr/cm refs pruned from v4-paging.json).
			let fallbackDiskPath: string | null = null;
			if (/^(?:obs|call)_\d+$/.test(trimmed)) {
				fallbackDiskPath = join(st.refsDir, `${trimmed}.txt`);
			} else if (/^cm_[0-9a-f]{8}$/.test(trimmed)) {
				fallbackDiskPath = join(dirname(st.refsDir), "epr", `codemode-${trimmed.slice(3)}.txt`);
			} else if (/^epr_[0-9a-f]{8}$/.test(trimmed)) {
				const eprDir = join(dirname(st.refsDir), "epr");
				const sha = trimmed.slice(4);
				const bashPath = join(eprDir, `bash-${sha}.log`);
				const psPath = join(eprDir, `powershell-${sha}.log`);
				fallbackDiskPath = existsSync(bashPath) ? bashPath : psPath;
			}
			if (fallbackDiskPath && existsSync(fallbackDiskPath)) {
				const diskPath = fallbackDiskPath;
				if (existsSync(diskPath)) {
					const raw = readFileSync(diskPath, "utf8");
					const allLines = raw.split("\n");
					const total = allLines.length;
					const s = Math.max(1, Math.floor(startLine ?? 1));
					const e = Math.min(total, Math.floor(endLine ?? Math.min(total, s + 249)));
					const body = allLines.slice(s - 1, e).join("\n");
					return {
						found: true,
						isManifest: false,
						refId: trimmed,
						text: `[Ref #${trimmed} | archived | lines ${s}-${e} of ${total}]\n${body}`,
						pinned: false,
						faultRecorded: false,
					};
				}
			}
			let hint = "";
			if (/^[a-f0-9]{16}$/i.test(trimmed)) {
				hint = ` Note: 16-hex hashes look like rtk recall IDs — run 'rtk recall ${trimmed}' via bash instead of read_ref.`;
			} else if (/^(?:epr|cm|obs|call)_?$/i.test(trimmed)) {
				const prefix = trimmed.toLowerCase().endsWith("_") ? trimmed.toLowerCase() : `${trimmed.toLowerCase()}_`;
				const recent = st.manifest
					.filter((e) => e.refId.toLowerCase().startsWith(prefix))
					.slice(-3)
					.map((e) => e.refId);
				hint = recent.length > 0
					? ` Recent matching refs: ${recent.join(", ")}.`
					: ' Pass id:"manifest" to list available refs.';
			}
			return {
				found: false,
				isManifest: false,
				refId: trimmed,
				text: `Reference "${trimmed}" not found.${hint}`,
				pinned: false,
				faultRecorded: false,
			};
		}
		if (buffered === undefined && !existsSync(ref.filePath)) {
			return {
				found: false,
				isManifest: false,
				refId: trimmed,
				text: `Reference "${trimmed}" not found.`,
				pinned: false,
				faultRecorded: false,
			};
		}

		const raw = buffered !== undefined ? buffered : readFileSync(ref.filePath, "utf8");
		const allLines = raw.split("\n");
		const total = allLines.length;
		const s = Math.max(1, Math.floor(startLine ?? 1));
		const e = Math.min(total, Math.floor(endLine ?? Math.min(total, s + 249)));
		const body = allLines.slice(s - 1, e).join("\n");

		let imageBlock: PageInResult["imageBlock"];
		if (ref.image && existsSync(ref.image.path)) {
			try {
				imageBlock = {
					type: "image",
					data: readFileSync(ref.image.path).toString("base64"),
					mimeType: ref.image.mimeType,
				};
			} catch {
				// text-only fallback
			}
		}

		// Cache-safe fault pinning: NEVER remove ref.toolCallId from foldedMap or foldedCallArgsMap.
		// Never pin non-foldable external epr:* refs or generic fallback keys (tool:*).
		const canPin = ref.foldable && !ref.artifactKey.startsWith("epr:") && !isGenericFallbackArtifactKey(ref.artifactKey);
		if (canPin) st.pinnedArtifacts.add(ref.artifactKey);
		const faultRecorded =
			Object.prototype.hasOwnProperty.call(st.foldedMap, ref.toolCallId) ||
			Object.prototype.hasOwnProperty.call(st.inlinePreviewMap, ref.toolCallId) ||
			Object.prototype.hasOwnProperty.call(st.foldedCallArgsMap, ref.toolCallId);
		if (faultRecorded) st.faultCount += 1;
		updateManifestStatus(st, ref.refId, "pinned");
		saveCheckpoint(st);

		return {
			found: true,
			isManifest: false,
			refId: trimmed,
			text: `[Ref #${trimmed} | ${ref.toolName} ${ref.summaryTarget} | lines ${s}-${e} of ${total}]\n${body}`,
			pinned: true,
			faultRecorded,
			artifactKey: ref.artifactKey,
			...(imageBlock ? { imageBlock } : {}),
		};
	}

	/** Fold one piggyback candidate (sub-threshold call arg / thinking). Returns true if newly folded. */
export function foldPiggyback(st: PagingState, pb: ColdCandidate): boolean {
		if (pb.kind === "thinking" && pb.thinkingKey) {
			if (st.foldedThinkingKeys[pb.thinkingKey]) return false;
			st.foldedThinkingKeys[pb.thinkingKey] = true;
			st.pbFoldedSavings.set(pb.thinkingKey, pb.savingsTokens);
			return true;
		}
		if (pb.kind === "toolCall" && pb.callArg) {
			if (Object.prototype.hasOwnProperty.call(st.foldedCallArgsMap, pb.toolCallId)) return false;
			commitCallArgFold(st, pb.callArg);
			st.pbFoldedSavings.set(pb.toolCallId, pb.savingsTokens);
			return true;
		}
		return false;
	}

export function commitCallArgFold(st: PagingState, info: FoldableCallArgInfo): FoldedCallArgEntry {
		const { refId, handle } = createFoldRef(st, info);
		const entry: FoldedCallArgEntry = {
			refId,
			toolName: info.toolName,
			handle,
			field: info.field,
		};
		st.foldedCallArgsMap[info.toolCallId] = entry;
		return entry;
	}

export function getStats(st: PagingState) {
		return {
			flushCount: st.flushCount,
			faultCount: st.faultCount,
			tokensSavedTotal: st.tokensSavedTotal,
			foldedCount: Object.keys(st.foldedMap).length,
			foldedCallArgsCount: Object.keys(st.foldedCallArgsMap).length,
			foldedThinkingCount: Object.keys(st.foldedThinkingKeys).length,
			pinnedCount: st.pinnedArtifacts.size,
			manifestCount: st.manifest.length,
		};
	}

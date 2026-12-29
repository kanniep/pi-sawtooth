import { existsSync, readFileSync } from "node:fs";
import { redactSecrets } from "./secret-scan.ts";
import { atomicWriteText, isGenericFallbackArtifactKey } from "./paging-provenance.ts";
import type { PagingCheckpoint } from "./paging-contracts.ts";
import { ensureRefsDir, flushPendingRefWrites, rebuildLookupIndices } from "./paging-refstore.ts";
import type { PagingState } from "./paging-state.ts";

export function loadCheckpoint(st: PagingState): boolean {
		if (!existsSync(st.checkpointPath)) return false;
		try {
			const raw = JSON.parse(readFileSync(st.checkpointPath, "utf8")) as Partial<PagingCheckpoint>;
			if (raw.version !== 1 || !raw.foldedMap || !raw.refs || !raw.toolCallToRef || !Array.isArray(raw.manifest)) {
				return false;
			}
			st.nextRefSeq = typeof raw.nextRefSeq === "number" ? raw.nextRefSeq : 1;
			st.foldedMap = { ...raw.foldedMap };
			st.foldedCallArgsMap =
				raw.foldedCallArgsMap && typeof raw.foldedCallArgsMap === "object" ? { ...raw.foldedCallArgsMap } : {};
			st.foldedThinkingKeys =
				raw.foldedThinkingKeys && typeof raw.foldedThinkingKeys === "object" ? { ...raw.foldedThinkingKeys } : {};
			const rawPinned = Array.isArray(raw.pinnedArtifacts) ? raw.pinnedArtifacts : [];
			const filteredPinned = rawPinned.filter(
				(k) => typeof k === "string" && !isGenericFallbackArtifactKey(k) && !k.startsWith("epr:"),
			);
			const purgedGenericPins = filteredPinned.length !== rawPinned.length;
			st.pinnedArtifacts = new Set(filteredPinned);
			st.refs = { ...raw.refs };
			st.toolCallToRef = { ...raw.toolCallToRef };
			st.manifest = [...raw.manifest];
			st.flushCount = typeof raw.flushCount === "number" ? raw.flushCount : 0;
			st.faultCount = typeof raw.faultCount === "number" ? raw.faultCount : 0;
			st.tokensSavedTotal = typeof raw.tokensSavedTotal === "number" ? raw.tokensSavedTotal : 0;
			st.paidRent = raw.paidRent && typeof raw.paidRent === "object" ? { ...raw.paidRent } : {};
			st.paidCallArgRent =
				raw.paidCallArgRent && typeof raw.paidCallArgRent === "object" ? { ...raw.paidCallArgRent } : {};
			st.paidThinkingRent =
				raw.paidThinkingRent && typeof raw.paidThinkingRent === "object" ? { ...raw.paidThinkingRent } : {};
			st.pbFoldedSavings =
				raw.pbSavings && typeof raw.pbSavings === "object" ? new Map(Object.entries(raw.pbSavings as Record<string, number>)) : new Map();
			st.inlinePreviewMap =
				raw.inlinePreviewMap && typeof raw.inlinePreviewMap === "object" ? { ...raw.inlinePreviewMap } : {};
			st.seenToolResultIds = new Set(
				Array.isArray(raw.seenToolResultIds) ? raw.seenToolResultIds.filter((x): x is string => typeof x === "string") : [],
			);
			st.lastMutationSeq = raw.lastMutationSeq && typeof raw.lastMutationSeq === "object" ? { ...raw.lastMutationSeq } : {};
			st.workspaceEpoch = typeof raw.workspaceEpoch === "number" ? raw.workspaceEpoch : 0;
			rebuildLookupIndices(st);
			st.checkpointDirty = purgedGenericPins;
			return true;
		} catch {
			return false;
		}
	}

export function saveCheckpoint(st: PagingState): void {
		st.checkpointDirty = false;
		flushPendingRefWrites(st);
		const cp: PagingCheckpoint = {
			version: 1,
			nextRefSeq: st.nextRefSeq,
			foldedMap: { ...st.foldedMap },
			...(Object.keys(st.foldedCallArgsMap).length > 0
				? { foldedCallArgsMap: { ...st.foldedCallArgsMap } }
				: {}),
			...(Object.keys(st.foldedThinkingKeys).length > 0
				? { foldedThinkingKeys: { ...st.foldedThinkingKeys } }
				: {}),
			pinnedArtifacts: [...st.pinnedArtifacts],
			refs: { ...st.refs },
			toolCallToRef: { ...st.toolCallToRef },
			manifest: [...st.manifest],
			flushCount: st.flushCount,
			faultCount: st.faultCount,
			tokensSavedTotal: st.tokensSavedTotal,
			paidRent: { ...st.paidRent },
			...(Object.keys(st.paidCallArgRent).length > 0 ? { paidCallArgRent: { ...st.paidCallArgRent } } : {}),
			...(Object.keys(st.paidThinkingRent).length > 0 ? { paidThinkingRent: { ...st.paidThinkingRent } } : {}),
			...(st.pbFoldedSavings.size > 0 ? { pbSavings: Object.fromEntries(st.pbFoldedSavings) } : {}),
			...(Object.keys(st.inlinePreviewMap).length > 0 ? { inlinePreviewMap: { ...st.inlinePreviewMap } } : {}),
			...(st.seenToolResultIds.size > 0 ? { seenToolResultIds: [...st.seenToolResultIds] } : {}),
			lastMutationSeq: { ...st.lastMutationSeq },
			workspaceEpoch: st.workspaceEpoch,
		};
		try {
			ensureRefsDir(st);
			atomicWriteText(st.checkpointPath, redactSecrets(JSON.stringify(cp)).text);
		} catch {
			// best-effort persistence
		}
	}

export function flushCheckpointIfDirty(st: PagingState): boolean {
		if (!st.checkpointDirty && st.pendingRefWrites.size === 0) return false;
		saveCheckpoint(st);
		return true;
	}

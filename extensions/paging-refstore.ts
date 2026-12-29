import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { redactSecrets } from "./secret-scan.ts";
import { type FoldableCallArgInfo, atomicWriteText, formatCallRefId, formatPagedOutHandle } from "./paging-provenance.ts";
import { estimateTextTokens, MAX_MANIFEST_ENTRIES, MAX_RESIDENT_REFS } from "./paging-tokens.ts";
import type { RefRecord, ManifestEntry } from "./paging-contracts.ts";
import type { PagingState } from "./paging-state.ts";

export function ensureRefsDir(st: PagingState): void {
		if (st.refsDirEnsured) return;
		mkdirSync(st.refsDir, { recursive: true });
		st.refsDirEnsured = true;
	}

export function indexRefArtifact(st: PagingState, refId: string, artifactKey: string): void {
		let bucket = st.refsByArtifact.get(artifactKey);
		if (!bucket) {
			bucket = new Set<string>();
			st.refsByArtifact.set(artifactKey, bucket);
		}
		bucket.add(refId);
	}

export function rebuildLookupIndices(st: PagingState): void {
		st.refsByArtifact.clear();
		st.manifestIndexByRefId.clear();
		for (const ref of Object.values(st.refs)) {
			indexRefArtifact(st, ref.refId, ref.artifactKey);
		}
		for (let i = 0; i < st.manifest.length; i++) {
			st.manifestIndexByRefId.set(st.manifest[i]!.refId, i);
		}
	}

export function flushPendingRefWrites(st: PagingState): void {
		if (st.pendingRefWrites.size === 0) return;
		ensureRefsDir(st);
		for (const [refId, item] of st.pendingRefWrites) {
			try {
				atomicWriteText(item.filePath, item.content);
				st.pendingRefWrites.delete(refId);
			} catch {
				// keep buffered in memory if disk write fails
			}
		}
	}

export function updateManifestStatus(st: PagingState, refId: string, status: ManifestEntry["status"]): void {
		const idx = st.manifestIndexByRefId.get(refId);
		if (idx !== undefined && st.manifest[idx]) st.manifest[idx]!.status = status;
	}

export function markRefSuperseded(st: PagingState, ref: RefRecord, tag: string): void {
		if (ref.superseded) return;
		ref.superseded = true;
		// Prefix-cache monotonicity invariant: NEVER mutate an already-committed foldedMap handle.
		if (!Object.prototype.hasOwnProperty.call(st.foldedMap, ref.toolCallId)) {
			ref.handle = formatPagedOutHandle(ref.refId, ref.toolName, ref.summaryTarget, ref.lines, ref.bytes, tag, ref.image?.count);
			const idx = st.manifestIndexByRefId.get(ref.refId);
			const entry = idx !== undefined ? st.manifest[idx] : undefined;
			if (entry && (entry.status === "resident" || entry.status === "pinned")) entry.status = "superseded";
		}
	}

export function createFoldRef(st: PagingState, info: FoldableCallArgInfo): { refId: string; handle: string } {
		const seq = st.nextRefSeq++;
		const refId = formatCallRefId(seq);
		const filePath = join(st.refsDir, `${refId}.txt`);
		const safeRawText = redactSecrets(info.rawText).text;
		const safeSummaryTarget = redactSecrets(info.summaryTarget).text;
		const lines = safeRawText.length === 0 ? 0 : safeRawText.split("\n").length;
		const bytes = Buffer.byteLength(safeRawText, "utf8");
		const handle = formatPagedOutHandle(refId, info.toolName, safeSummaryTarget, lines, bytes);
		const timestamp = new Date().toISOString();
		const artifactKey = `call:${info.toolName}:${info.toolCallId}`;

		st.inMemoryRefText.set(refId, safeRawText);
		st.pendingRefWrites.set(refId, { filePath, content: safeRawText });

		const record: RefRecord = {
			refId,
			toolCallId: info.toolCallId,
			toolName: info.toolName,
			artifactKey,
			summaryTarget: safeSummaryTarget,
			filePath,
			lines,
			bytes,
			estimatedTokens: estimateTextTokens(safeRawText),
			isError: false,
			foldable: true,
			createdAt: timestamp,
			handle,
			seq,
			epoch: st.workspaceEpoch,
		};
		st.refs[refId] = record;
		indexRefArtifact(st, refId, artifactKey);
		st.manifestIndexByRefId.set(refId, st.manifest.length);
		st.manifest.push({
			seq,
			refId,
			toolCallId: info.toolCallId,
			toolName: info.toolName,
			artifactKey,
			summaryTarget: safeSummaryTarget,
			lines,
			bytes,
			isError: false,
			status: "folded",
			timestamp,
		});

		return { refId, handle };
	}

	/**
	 * Keep checkpoint metadata bounded across 1,000+ turn sessions without breaking
	 * /tree rewind safety or lossless read_ref (refs/*.txt stay on disk forever).
	 */
export function pruneCheckpointState(st: PagingState, activeToolCallIds: Set<string>): boolean {
		let pruned = false;
		if (st.manifest.length > MAX_MANIFEST_ENTRIES) {
			st.manifest = st.manifest.slice(-MAX_MANIFEST_ENTRIES);
			st.manifestIndexByRefId.clear();
			for (let i = 0; i < st.manifest.length; i++) {
				st.manifestIndexByRefId.set(st.manifest[i]!.refId, i);
			}
			pruned = true;
		}
		const refEntries = Object.values(st.refs);
		if (refEntries.length > MAX_RESIDENT_REFS) {
			// Preserve all active toolCallIds, all foldedMap/foldedCallArgsMap refs, and the newest MAX_RESIDENT_REFS.
			const sortedBySeqDesc = [...refEntries].sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0));
			const keepRefIds = new Set<string>();
			for (let i = 0; i < Math.min(MAX_RESIDENT_REFS, sortedBySeqDesc.length); i++) {
				keepRefIds.add(sortedBySeqDesc[i]!.refId);
			}
			// Only protect refs currently present in the active message window; historical foldedMap/foldedCallArgsMap
			// remain intact for /tree monotonicity and compacted refs stay 100% lossless via on-disk fallback in pageInAndPin.
			for (const ref of refEntries) {
				if (activeToolCallIds.has(ref.toolCallId)) {
					keepRefIds.add(ref.refId);
				}
			}
			if (keepRefIds.size < refEntries.length) {
				for (const ref of refEntries) {
					if (keepRefIds.has(ref.refId)) continue;
					delete st.refs[ref.refId];
					st.inMemoryRefText.delete(ref.refId);
					if (st.toolCallToRef[ref.toolCallId] === ref.refId) {
						delete st.toolCallToRef[ref.toolCallId];
					}
				}
				rebuildLookupIndices(st);
				pruned = true;
			}
		}

		return pruned;
	}

	/**
	 * Register an externally archived payload (e.g. EPR full log) under a stable refId so
	 * read_ref can recall it losslessly. Never touches foldedMap, fault counters, or the
	 * monotonic ref sequence.
	 */
export function registerExternalRef(st: PagingState, input: {
		refId: string;
		toolName: string;
		summaryTarget: string;
		filePath: string;
		bytes: number;
		lines: number;
	}): void {
		if (st.refs[input.refId]) return;
		const timestamp = new Date().toISOString();
		const handle = `[EPR archive #${input.refId} | ${input.toolName} ${input.summaryTarget} | ${input.lines} lines, ${input.bytes}B | recall: read_ref({id:"${input.refId}"})]`;
		st.refs[input.refId] = {
			refId: input.refId,
			toolCallId: `external:${input.refId}`,
			toolName: input.toolName,
			artifactKey: `epr:${input.refId}`,
			summaryTarget: input.summaryTarget,
			filePath: input.filePath,
			lines: input.lines,
			bytes: input.bytes,
			estimatedTokens: Math.ceil(input.bytes / 3.8),
			isError: false,
			foldable: false,
			createdAt: timestamp,
			handle,
			seq: st.nextRefSeq,
			epoch: st.workspaceEpoch,
		};
		indexRefArtifact(st, input.refId, `epr:${input.refId}`);
		st.manifestIndexByRefId.set(input.refId, st.manifest.length);
		st.manifest.push({
			seq: st.nextRefSeq,
			refId: input.refId,
			toolCallId: `external:${input.refId}`,
			toolName: input.toolName,
			artifactKey: `epr:${input.refId}`,
			summaryTarget: input.summaryTarget,
			lines: input.lines,
			bytes: input.bytes,
			isError: false,
			status: "resident",
			timestamp,
		});
		st.checkpointDirty = true;
	}

export function hasFoldedArtifact(st: PagingState, artifactKey: string): boolean {
		const ids = st.refsByArtifact.get(artifactKey);
		if (!ids || ids.size === 0) return false;
		const isEpochScoped = artifactKey.startsWith("cmd:") || artifactKey.startsWith("search:");
		for (const refId of ids) {
			const ref = st.refs[refId];
			if (!ref || ref.superseded) continue;
			if (!Object.prototype.hasOwnProperty.call(st.foldedMap, ref.toolCallId)) continue;
			if (isEpochScoped && ref.epoch !== undefined && ref.epoch !== st.workspaceEpoch) continue;
			return true;
		}
		return false;
	}

	/**
	 * Return toolCallIds of resident (unfolded) refs marked superseded by a later edit
	 * or fresher duplicate observation so surgical curation can prioritize them.
	 */
export function getSupersededToolCallIds(st: PagingState): Set<string> {
		const out = new Set<string>();
		for (const ref of Object.values(st.refs)) {
			if (!ref.superseded) continue;
			if (Object.prototype.hasOwnProperty.call(st.foldedMap, ref.toolCallId)) continue;
			out.add(ref.toolCallId);
		}
		return out;
	}

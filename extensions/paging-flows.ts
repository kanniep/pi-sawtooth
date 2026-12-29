import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isMutatingShellCommand } from "./livelock.ts";
import { redactSecrets } from "./secret-scan.ts";
import { reduceBulkyCodemodeOutput, reduceBulkyShellOutput } from "./v3-mechanisms.ts";
import { applyHsaEmptyWrapper, atomicWriteText, extractArtifactInfo, extractShellMutationPaths, formatPagedOutHandle, formatRefId, isGenericFallbackArtifactKey, isShellErrorOutput, normalizeRepoPath } from "./paging-provenance.ts";
import { estimateTextTokens, extractTextAndMedia, extractImageInfo, estimateMessageTokens, IMAGE_ESTIMATED_TOKENS } from "./paging-tokens.ts";
import type { PagingTextBlock, PagingMessageLike, RefRecord, RecordToolResultInput, RecordToolResultOutput } from "./paging-contracts.ts";
import { ensureRefsDir, hasFoldedArtifact, indexRefArtifact, markRefSuperseded } from "./paging-refstore.ts";
import { saveCheckpoint } from "./paging-checkpoint.ts";
import type { PagingState } from "./paging-state.ts";

export function recordAndWrapToolResult(st: PagingState, input: RecordToolResultInput): RecordToolResultOutput {
		let effectiveContent: unknown = input.content;
		let wrappedContent: PagingTextBlock[] | undefined;
		let didWrapHsa = false;

		if (st.config.enableHsaEmptyWrap) {
			const hsa = applyHsaEmptyWrapper(input.toolName, input.content, input.isError);
			if (hsa.wrapped && hsa.content) {
				effectiveContent = hsa.content;
				wrappedContent = hsa.content;
				didWrapHsa = true;
			}
		}

		// Nested calls inside codemode: aggregate file read/write provenance and record mutations immediately.
		if (input.parentToolCallId) {
			let bucket = st.pendingChildren.get(input.parentToolCallId);
			if (!bucket) {
				bucket = { reads: new Set<string>(), writes: new Set<string>(), hasOtherCalls: false };
				st.pendingChildren.set(input.parentToolCallId, bucket);
				if (st.pendingChildren.size > 64) {
					const oldest = st.pendingChildren.keys().next().value;
					if (oldest !== undefined) st.pendingChildren.delete(oldest);
				}
			}
			const childTool = input.toolName.trim().toLowerCase();
			const rawChildPath =
				typeof input.input?.path === "string"
					? input.input.path
					: typeof input.input?.file_path === "string"
						? input.input.file_path
						: undefined;
			const childPath = rawChildPath && rawChildPath.trim() ? normalizeRepoPath(rawChildPath, st.cwd) : undefined;
			if (
				!input.isError &&
				(childTool === "bash" || childTool === "powershell") &&
				typeof input.input?.command === "string"
			) {
				recordShellMutation(st, input.input.command);
			}
			if (!input.isError && childTool === "read" && childPath) {
				bucket.reads.add(childPath);
			} else if (!input.isError && (childTool === "edit" || childTool === "write") && childPath) {
				bucket.writes.add(childPath);
				recordFileMutation(st, childPath);
			} else if (childTool !== "grep" && childTool !== "find" && childTool !== "ls") {
				bucket.hasOtherCalls = true;
			}
			return { wrappedContent, didWrapHsa, detectedFault: false };
		}

		if (input.toolName === "read_ref" || input.toolName === "compact_context") {
			return { wrappedContent, didWrapHsa, detectedFault: false };
		}

		const { text: rawText, hasNonText } = extractTextAndMedia(effectiveContent);
		// v6.6: persisted recall artifacts never carry secrets (prompt content is untouched).
		const safeRawText = redactSecrets(rawText).text;
		const imageInfo = extractImageInfo(effectiveContent);
		const info = extractArtifactInfo(input.toolName, input.input, input.toolCallId, st.cwd);
		const artifactKey = info.artifactKey;
		const summaryTarget = redactSecrets(info.summaryTarget).text;
		const isErrorPayload = Boolean(input.isError) || isShellErrorOutput(input.toolName, rawText);

		// Consume any buffered nested codemode provenance for this outer tool call.
		const childProv = st.pendingChildren.get(input.toolCallId);
		if (childProv) st.pendingChildren.delete(input.toolCallId);

		// Direct edit/write triggers file-mutation supersession & workspace epoch advance.
		if (!isErrorPayload && info.writePaths.length > 0) {
			for (const wp of info.writePaths) recordFileMutation(st, wp);
		}

		// Mutating shell commands advance workspace provenance too (git checkout, sed -i, rm, ...).
		if (
			!isErrorPayload &&
			(input.toolName === "bash" || input.toolName === "powershell") &&
			typeof input.input?.command === "string"
		) {
			recordShellMutation(st, input.input.command);
		}

		let readPaths = info.readPaths;
		if (
			!isErrorPayload &&
			readPaths.length === 0 &&
			childProv &&
			childProv.reads.size > 0 &&
			childProv.writes.size === 0 &&
			!childProv.hasOtherCalls
		) {
			readPaths = [...childProv.reads];
		}

		// Fault detection: re-reading an already-folded non-superseded artifact pins it without mutating handles.
		// Never fault/pin on generic fallback keys (tool:<name>) which would brick paging for the whole tool.
		let detectedFault = false;
		if (!isGenericFallbackArtifactKey(artifactKey) && hasFoldedArtifact(st, artifactKey)) {
			detectedFault = true;
			st.faultCount += 1;
			st.pinnedArtifacts.add(artifactKey);
		}

		// Fresher non-error duplicate cmd:<fullHash> or full/identical-slice file read supersedes older unfolded copies (O(1) artifact bucket).
		const siblingIds = !isErrorPayload ? st.refsByArtifact.get(artifactKey) : undefined;
		if (siblingIds && siblingIds.size > 0) {
			const isBroad = artifactKey.startsWith("cmd:") || (artifactKey.startsWith("file:") && info.isFullFileRead);
			if (isBroad) {
				for (const id of siblingIds) {
					const prev = st.refs[id];
					if (prev && prev.toolCallId !== input.toolCallId && !prev.superseded) {
						markRefSuperseded(st, prev, "superseded");
					}
				}
			} else if (artifactKey.startsWith("file:")) {
				for (const id of siblingIds) {
					const prev = st.refs[id];
					if (prev && prev.summaryTarget === summaryTarget && prev.toolCallId !== input.toolCallId && !prev.superseded) {
						markRefSuperseded(st, prev, "superseded");
					}
				}
			}
		}

		const existingRefId = st.toolCallToRef[input.toolCallId];
		if (existingRefId && st.refs[existingRefId]) {
			if (detectedFault || st.checkpointDirty) {
				if (input.deferCheckpoint) st.checkpointDirty = true;
				else saveCheckpoint(st);
			}
			return {
				refRecord: st.refs[existingRefId],
				wrappedContent,
				didWrapHsa,
				detectedFault,
				pinnedArtifactKey: detectedFault ? artifactKey : undefined,
			};
		}

		const seq = st.nextRefSeq++;
		const refId = formatRefId(seq);
		const filePath = join(st.refsDir, `${refId}.txt`);
		const lines = rawText.length === 0 ? 0 : rawText.split("\n").length;
		const bytes = Buffer.byteLength(rawText, "utf8");

		// Cold-image paging: archive the first image snapshot so the whole multimodal
		// toolResult becomes foldable; read_ref pages the image back losslessly.
		let imageArchive: RefRecord["image"] | undefined;
		if (!isErrorPayload && imageInfo.count > 0 && imageInfo.first) {
			const img = imageInfo.first;
			try {
				ensureRefsDir(st);
				if (typeof img.data === "string" && img.data.length > 0) {
					const ext = (img.mimeType ?? "image/png").split("/")[1]?.split("+")[0] ?? "png";
					const imgPath = join(st.refsDir, `${refId}.img.${ext}`);
					writeFileSync(imgPath, Buffer.from(img.data, "base64"));
					imageArchive = { path: imgPath, mimeType: img.mimeType ?? "image/png", count: imageInfo.count };
				} else if (typeof img.path === "string" && existsSync(img.path)) {
					imageArchive = { path: img.path, mimeType: img.mimeType ?? "image/png", count: imageInfo.count };
				}
			} catch {
				// archive failed -> keep multimodal result resident (non-foldable)
			}
		}

		const estimatedTokens =
			estimateTextTokens(rawText) + (imageArchive ? IMAGE_ESTIMATED_TOKENS * imageInfo.count : 0);
		const handle = formatPagedOutHandle(refId, input.toolName, summaryTarget, lines, bytes, undefined, imageArchive?.count);
		const handleTokens = estimateTextTokens(handle);
		const normalizedTool = input.toolName.trim().toLowerCase();
		const isProtectedUserDecision = normalizedTool === "ask_user_question";
		const foldable =
			!isProtectedUserDecision &&
			!isErrorPayload &&
			(!hasNonText || imageArchive != null) &&
			estimatedTokens >= st.config.minFoldableTokens &&
			estimatedTokens > handleTokens;

		if (
			foldable &&
			!hasNonText &&
			bytes >= 3_072 &&
			!rawText.startsWith("[EPR receipt") &&
			!rawText.startsWith("[Ref #") &&
			!rawText.startsWith("[Paged out")
		) {
			const recallHandle = `recall: read_ref({id:"${refId}"}) (slice with startLine/endLine)`;
			if (normalizedTool === "bash" || normalizedTool === "powershell") {
				const epr = reduceBulkyShellOutput(normalizedTool, safeRawText, {
					minBytes: 3_072,
					headSnapshotCache: true,
					archiveHandle: recallHandle,
				});
				if (epr) st.pendingHeadSnapPreview.set(input.toolCallId, epr.receiptText);
			} else if (normalizedTool === "codemode" && bytes >= 4_096) {
				const codeStr = typeof input.input?.code === "string" ? input.input.code : "";
				if (!/\bread_ref\s*\(/.test(codeStr)) {
					const epr = reduceBulkyCodemodeOutput(safeRawText, {
						minBytes: 4_096,
						headSnapshotCache: true,
						archiveHandle: recallHandle,
					});
					if (epr) st.pendingHeadSnapPreview.set(input.toolCallId, epr.receiptText);
				}
			}
		}

		if (foldable) {
			if (input.deferCheckpoint) {
				st.pendingRefWrites.set(refId, { filePath, content: safeRawText });
			} else {
				try {
					ensureRefsDir(st);
					atomicWriteText(filePath, safeRawText);
				} catch {
					st.pendingRefWrites.set(refId, { filePath, content: safeRawText });
				}
			}
		} else {
			// Non-foldable outputs never page out; keep bounded in-memory copy for explicit read_ref without disk churn.
			if (st.inMemoryRefText.size >= 256) {
				const oldest = st.inMemoryRefText.keys().next().value;
				if (oldest !== undefined) st.inMemoryRefText.delete(oldest);
			}
			st.inMemoryRefText.set(refId, safeRawText);
		}

		const timestamp = new Date().toISOString();
		const record: RefRecord = {
			refId,
			toolCallId: input.toolCallId,
			toolName: input.toolName,
			artifactKey,
			summaryTarget,
			filePath,
			lines,
			bytes,
			estimatedTokens,
			isError: isErrorPayload,
			foldable,
			createdAt: timestamp,
			handle,
			seq,
			epoch: st.workspaceEpoch,
			...(readPaths.length > 0 ? { readPaths } : {}),
			...(imageArchive ? { image: imageArchive } : {}),
		};

		st.refs[refId] = record;
		st.toolCallToRef[input.toolCallId] = refId;
		indexRefArtifact(st, refId, artifactKey);
		st.manifestIndexByRefId.set(refId, st.manifest.length);
		st.manifest.push({
			seq,
			refId,
			toolCallId: input.toolCallId,
			toolName: input.toolName,
			artifactKey,
			summaryTarget,
			lines,
			bytes,
			isError: isErrorPayload,
			status: isErrorPayload ? "error" : st.pinnedArtifacts.has(artifactKey) ? "pinned" : "resident",
			timestamp,
		});
		if (input.deferCheckpoint) {
			st.checkpointDirty = true;
		} else {
			saveCheckpoint(st);
		}

		return {
			refRecord: record,
			wrappedContent,
			didWrapHsa,
			detectedFault,
			pinnedArtifactKey: detectedFault ? artifactKey : undefined,
		};
	}

	/**
	 * Record a successful file mutation (direct edit/write or nested codemode child edit/write):
	 * - Bumps workspaceEpoch & lastMutationSeq[normPath].
	 * - Clears stale pre-edit file pin and prior-epoch cmd/search pins.
	 * - Marks earlier snapshots superseded iff EVERY path in ref.readPaths has been mutated after ref.seq.
	 */
export function recordFileMutation(st: PagingState, rawPath: string): void {
		const norm = normalizeRepoPath(rawPath, st.cwd);
		if (!norm) return;
		const mutSeq = st.nextRefSeq++;
		st.lastMutationSeq[norm] = mutSeq;
		st.workspaceEpoch += 1;

		st.pinnedArtifacts.delete(`file:${norm}`);
		for (const pinnedKey of [...st.pinnedArtifacts]) {
			if (pinnedKey.startsWith("cmd:") || pinnedKey.startsWith("search:")) {
				st.pinnedArtifacts.delete(pinnedKey);
			}
		}

		for (const ref of Object.values(st.refs)) {
			if (ref.superseded || !ref.readPaths || ref.readPaths.length === 0) continue;
			const refSeq = ref.seq ?? 0;
			if (ref.readPaths.every((p) => (st.lastMutationSeq[p] ?? 0) > refSeq)) {
				markRefSuperseded(st, ref, "superseded by edit");
			}
		}
		st.checkpointDirty = true;
	}

export function clearCommandPins(st: PagingState): void {
		for (const pinnedKey of [...st.pinnedArtifacts]) {
			if (pinnedKey.startsWith("cmd:") || pinnedKey.startsWith("search:")) {
				st.pinnedArtifacts.delete(pinnedKey);
			}
		}
	}

	/**
	 * Record a successful mutating shell command (bash/powershell):
	 * - Broad git working-tree ops (checkout/switch/reset/pull/merge/rebase/revert/apply/stash)
	 *   advance the epoch, clear cmd/search pins, and supersede live file-read snapshots.
	 * - Path-targeted mutations (sed -i, rm, mv, cp, touch, truncate, patch, > redirects)
	 *   route extracted paths through recordFileMutation.
	 * - Other mutating commands (npm install, make, docker, ...) advance the epoch and clear
	 *   cmd/search pins so post-run verification never permanently pins stale logs.
	 */
export function recordShellMutation(st: PagingState, command: string): void {
		if (!command || !isMutatingShellCommand(command)) return;
		if (/\bgit\s+(?:checkout|switch|reset|pull|merge|rebase|revert|apply|stash)\b/i.test(command)) {
			st.workspaceEpoch += 1;
			clearCommandPins(st);
			for (const ref of Object.values(st.refs)) {
				if (!ref.superseded && ref.readPaths && ref.readPaths.length > 0) {
					markRefSuperseded(st, ref, "superseded by shell");
				}
			}
			st.checkpointDirty = true;
			return;
		}
		const paths = extractShellMutationPaths(command);
		if (paths.length > 0) {
			for (const p of paths) recordFileMutation(st, p);
			return;
		}
		// Dependency installs change the workspace tree; pure verification runs
		// (npm run/test/build, make, tsc, git add/commit/push) do NOT advance the epoch
		// so legitimate build-log working-set fault pinning is preserved.
		const installLike =
			/\b(?:npm|pnpm|yarn|bun)\s+(?:install|add|remove|uninstall|update|ci)\b|\b(?:cargo|go)\s+(?:install|get|mod)\b|\bpip3?\s+install\b/i.test(
				command,
			);
		if (!installLike) return;
		st.workspaceEpoch += 1;
		clearCommandPins(st);
		st.checkpointDirty = true;
	}

export function estimatePinnedResidentTokens(st: PagingState, messages: readonly PagingMessageLike[], charsPerToken = 3.8): number {
		let total = 0;
		for (const msg of messages) {
			if (msg.role !== "toolResult" || !msg.toolCallId) continue;
			if (Object.prototype.hasOwnProperty.call(st.foldedMap, msg.toolCallId)) continue;
			const refId = st.toolCallToRef[msg.toolCallId];
			if (!refId) continue;
			const ref = st.refs[refId];
			if (!ref || ref.superseded || !st.pinnedArtifacts.has(ref.artifactKey)) continue;
			total += estimateMessageTokens(msg, charsPerToken);
		}
		return total;
	}

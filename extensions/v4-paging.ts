import type { PagingMessageLike, ManifestEntry, PagingConfig, PagingRuntimeInfo, RecordToolResultInput, RecordToolResultOutput, ProjectMessagesResult, PageInResult } from "./paging-contracts.ts";
import { ensureRefsDir, getSupersededToolCallIds, registerExternalRef } from "./paging-refstore.ts";
import { estimatePinnedResidentTokens, recordAndWrapToolResult, recordFileMutation, recordShellMutation } from "./paging-flows.ts";
import { forceEmergencySweep, getStats, pageInAndPin, projectMessages } from "./paging-project.ts";
import { flushCheckpointIfDirty, loadCheckpoint, saveCheckpoint } from "./paging-checkpoint.ts";
import { PagingState } from "./paging-state.ts";
export {
	applyHsaEmptyWrapper,
	extractArtifactInfo,
	extractFoldableAssistantThinking,
	extractFoldableCallArg,
	extractShellMutationPaths,
	formatPagedOutHandle,
	isGenericFallbackArtifactKey,
	isShellErrorOutput,
	normalizeRepoPath,
} from "./paging-provenance.ts";
import {
	type FoldableCallArgInfo,
	applyFoldedCallArgToBlock,
	applyHsaEmptyWrapper,
	atomicWriteText,
	extractArtifactInfo,
	extractFoldableAssistantThinking,
	extractFoldableCallArg,
	extractShellMutationPaths,
	formatCallRefId,
	formatPagedOutHandle,
	formatRefId,
	isGenericFallbackArtifactKey,
	isShellErrorOutput,
	normalizeRepoPath,
} from "./paging-provenance.ts";
export * from "./paging-contracts.ts";
export * from "./paging-tokens.ts";
export * from "./paging-lcp.ts";

export class VirtualPagingEngine {
	private readonly st: PagingState;

	public constructor(sessionDir: string, configInput: Partial<PagingConfig> = {}) {
		this.st = new PagingState(sessionDir, configInput);
		ensureRefsDir(this.st);
		this.loadCheckpoint();
	}

	public get config(): PagingConfig {
		return this.st.config;
	}

	public get refsDir(): string {
		return this.st.refsDir;
	}

	public get checkpointPath(): string {
		return this.st.checkpointPath;
	}

	public setCwd(cwd?: string): void {
		if (cwd) this.st.cwd = cwd;
	}

	public getManifest(): readonly ManifestEntry[] {
		return this.st.manifest;
	}

	public getSupersededToolCallIds(): Set<string> {
		return getSupersededToolCallIds(this.st);
	}
	public getStats() {
		return getStats(this.st);
	}
	public loadCheckpoint(): boolean {
		return loadCheckpoint(this.st);
	}
	public saveCheckpoint(): void {
		return saveCheckpoint(this.st);
	}
	public flushCheckpointIfDirty(): boolean {
		return flushCheckpointIfDirty(this.st);
	}
	public recordFileMutation(rawPath: string): void {
		return recordFileMutation(this.st, rawPath);
	}
	public recordShellMutation(command: string): void {
		return recordShellMutation(this.st, command);
	}
	public registerExternalRef(input: {
		refId: string;
		toolName: string;
		summaryTarget: string;
		filePath: string;
		bytes: number;
		lines: number;
	}): void {
		return registerExternalRef(this.st, input);
	}
	public estimatePinnedResidentTokens(messages: readonly PagingMessageLike[], charsPerToken = 3.8): number {
		return estimatePinnedResidentTokens(this.st, messages, charsPerToken);
	}
	public recordAndWrapToolResult(input: RecordToolResultInput): RecordToolResultOutput {
		return recordAndWrapToolResult(this.st, input);
	}
	public projectMessages<T extends PagingMessageLike>(
		messages: readonly T[],
		runtime: PagingRuntimeInfo,
	): ProjectMessagesResult<T> {
		return projectMessages(this.st, messages, runtime);
	}
	public forceEmergencySweep(
		messages: readonly PagingMessageLike[],
		runtime: PagingRuntimeInfo,
	): { reclaimedTokens: number; foldedInBatch: number } {
		return forceEmergencySweep(this.st, messages, runtime);
	}
	public pageInAndPin(refId: string, startLine?: number, endLine?: number): PageInResult {
		return pageInAndPin(this.st, refId, startLine, endLine);
	}
}

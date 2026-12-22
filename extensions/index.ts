/**
 * pi-freehand — Freehand mode for Pi.
 *
 * Minimalist general-purpose runtime prompt, single native `bash` tool,
 * append-only JSONL editable transcript, compact cache-aware `[m]` meter,
 * and default-off auto-compaction.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	isToolCallEventType,
} from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, Key } from "@earendil-works/pi-tui";
import {
	type AutoCompactionMode,
	formatFullMeterLine,
	formatStatusLine,
	recordTurnUsage,
} from "./meter.ts";
import { TranscriptManager } from "./transcript.ts";
import {
	EDIT_ENTRY_TYPE,
	FreehandChromeController,
	type FreehandFooterState,
	openTranscriptInspector,
	registerFreehandEntryRenderers,
	REVERT_ENTRY_TYPE,
} from "./ui.ts";

export const SETTINGS_KEY = "pi-freehand";
const STATE_ENTRY_TYPE = "freehand-state";
const FALLBACK_STANDARD_TOOLS = ["read", "bash", "edit", "write"];

export interface FreehandSettings {
	enabledByDefault: boolean;
	bashTimeoutSeconds: number;
	statusLine: boolean;
	autoCompaction: AutoCompactionMode;
	showBar: boolean;
	includeProjectContext: boolean;
	extraTools: string[];
}

interface FreehandSessionState {
	enabled: boolean;
	autoCompaction: AutoCompactionMode;
	showBar?: boolean;
	showWidget?: boolean;
	toolsBeforeFreehand?: string[];
}

export interface BuildFreehandPromptOptions {
	transcriptPath: string;
	tools: string[];
	interactive: boolean;
	statusLine?: boolean;
	projectContextFiles?: Array<{ path: string; content: string }>;
}

export const DEFAULT_SETTINGS: Readonly<FreehandSettings> = Object.freeze({
	enabledByDefault: true,
	bashTimeoutSeconds: 120,
	statusLine: true,
	autoCompaction: "off",
	showBar: true,
	includeProjectContext: false,
	extraTools: [],
});

const SUBCOMMANDS: Array<{ value: string; description: string }> = [
	{ value: "on", description: "Enable Freehand mode" },
	{ value: "off", description: "Disable Freehand mode and restore standard Pi" },
	{ value: "status", description: "Show mode, tools, path, meter, cache stats, and cost" },
	{ value: "inspect", description: "Browse active entries in transcript.jsonl" },
	{ value: "edit", description: "Open transcript.jsonl in the editor" },
	{ value: "revert", description: "Restore the last API-accepted transcript" },
	{ value: "reset", description: "Resync transcript.jsonl to Pi's active branch" },
	{ value: "compact", description: "Set auto-compaction policy (off | overflow | on)" },
	{ value: "bar", description: "Toggle the Freehand footer bar (on | off)" },
	{ value: "prompt", description: "Print the active system prompt" },
];

// ---- Settings & Prompt ------------------------------------------------------------------ //

function readSettingsSection(filePath: string): Record<string, unknown> | null {
	if (!existsSync(filePath)) return null;
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const section = (parsed as Record<string, unknown>)[SETTINGS_KEY];
		return section && typeof section === "object" && !Array.isArray(section)
			? (section as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

export function mergeSettings(
	base: FreehandSettings,
	patch: Record<string, unknown> | null | undefined,
): FreehandSettings {
	const next: FreehandSettings = { ...base, extraTools: [...base.extraTools] };
	if (!patch) return next;

	if (typeof patch.enabledByDefault === "boolean") next.enabledByDefault = patch.enabledByDefault;
	if (typeof patch.bashTimeoutSeconds === "number" && Number.isFinite(patch.bashTimeoutSeconds)) {
		const rounded = Math.round(patch.bashTimeoutSeconds);
		if (rounded >= 0 && rounded <= 86_400) next.bashTimeoutSeconds = rounded;
	}
	if (typeof patch.statusLine === "boolean") next.statusLine = patch.statusLine;
	if (patch.autoCompaction === "off" || patch.autoCompaction === "overflow" || patch.autoCompaction === "on") {
		next.autoCompaction = patch.autoCompaction;
	}
	if (typeof patch.showBar === "boolean") next.showBar = patch.showBar;
	else if (typeof patch.showWidget === "boolean") next.showBar = patch.showWidget;
	if (typeof patch.includeProjectContext === "boolean") next.includeProjectContext = patch.includeProjectContext;
	if (Array.isArray(patch.extraTools)) {
		next.extraTools = [
			...new Set(patch.extraTools.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim())),
		];
	}
	return next;
}

export function loadFreehandSettings(options: {
	cwd: string;
	isProjectTrusted: boolean;
	agentDir?: string;
	configDirName?: string;
}): FreehandSettings {
	let resolved = mergeSettings(
		{ ...DEFAULT_SETTINGS, extraTools: [] },
		readSettingsSection(join(options.agentDir ?? getAgentDir(), "settings.json")),
	);
	if (options.isProjectTrusted) {
		resolved = mergeSettings(
			resolved,
			readSettingsSection(join(options.cwd, options.configDirName ?? CONFIG_DIR_NAME, "settings.json")),
		);
	}
	return resolved;
}

/**
 * Build a deterministic, compact (~120-word) general-purpose Freehand runtime prompt.
 * Byte-identical across turns to preserve provider prompt caching.
 */
export function buildFreehandPrompt(options: BuildFreehandPromptOptions): string {
	const tools = options.tools.length > 0 ? options.tools : ["bash"];
	const toolLine = tools.length === 1 ? `Tool: ${tools[0]}.` : `Tools: ${tools.join(", ")}.`;
	const meterNote =
		options.statusLine === false
			? ""
			: "Each turn appends a [m] meter (turn, ctx/win, cache r=read w=write u=uncached, total in/out, cost, time). ";
	const ending = options.interactive
		? "A reply without a tool call ends your turn and is shown to the user."
		: "A reply without a tool call ends the task; state what was produced and where.";

	const parts = [
		"You are an agent running in a minimal loop: the harness sends this conversation, executes your tool calls, and appends their results. Nothing else is prescribed. Manage your approach and context freely to complete the task efficiently and accurately.",
		toolLine,
		`Editable context log (JSONL, one JSON object with integer "id" per line): ${options.transcriptPath}\nAppend {"replaces":[start,end],"role":"user","content":"..."} to replace or prune earlier entries without rewriting the file (omit "content" to drop; for one toolResult [id,id], omit "role" to keep pairing). Append {"role":"user","content":[{"type":"image","path":"/path/to/image.png"}]} to view an image. Edits apply next turn.`,
		`${meterNote}${ending}`,
	];

	if (options.projectContextFiles && options.projectContextFiles.length > 0) {
		const rendered = options.projectContextFiles.map((f) => `## ${f.path}\n\n${f.content.trim()}`).join("\n\n");
		parts.push(`# Project Context\n\n${rendered}`);
	}

	return parts.join("\n\n");
}

// ---- Helpers ---------------------------------------------------------------------------- //

function getBranchMessages(ctx: ExtensionContext): AgentMessage[] {
	try {
		return ctx.sessionManager.buildSessionProjection().messages.filter((m) => m.role !== "system");
	} catch {
		return [];
	}
}

function readPersistedState(ctx: ExtensionContext): FreehandSessionState | undefined {
	let latest: FreehandSessionState | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && entry.customType === STATE_ENTRY_TYPE && entry.data) {
			latest = entry.data as FreehandSessionState;
		}
	}
	return latest;
}

function getSessionDir(sessionId: string): string {
	const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96) || "default";
	return join(getAgentDir(), "freehand", "sessions", safe);
}

// ---- Extension Entry -------------------------------------------------------------------- //

export default function freehandExtension(pi: ExtensionAPI): void {
	let settings: FreehandSettings = { ...DEFAULT_SETTINGS, extraTools: [] };
	let enabled = false;
	let toolsBeforeFreehand: string[] | undefined;
	let manager: TranscriptManager | null = null;
	let startupHandle: ReturnType<typeof setImmediate> | undefined;
	const chrome = new FreehandChromeController();

	pi.registerFlag("freehand", { description: "Start in Freehand mode", type: "boolean", default: false });
	pi.registerFlag("no-freehand", { description: "Start in standard Pi mode", type: "boolean", default: false });
	registerFreehandEntryRenderers(pi);

	const getFooterState = (): FreehandFooterState => ({
		enabled,
		showBar: settings.showBar,
		autoCompaction: settings.autoCompaction,
		meta: manager?.meta ?? null,
	});

	const refreshChrome = (ctx: ExtensionContext, forceInstall = false) => chrome.sync(ctx, getFooterState, forceInstall);

	function getTargetTools(): string[] {
		const known = new Set(pi.getAllTools().map((t) => t.name));
		const shell = known.has("bash") ? "bash" : known.has("powershell") ? "powershell" : "bash";
		return [shell, ...settings.extraTools.filter((n) => n !== shell && known.has(n))];
	}

	function enforceTools(): string[] {
		const target = getTargetTools();
		const current = pi.getActiveTools();
		if (current.length !== target.length || !target.every((t, i) => current[i] === t)) {
			const backup = new Set([...(toolsBeforeFreehand ?? []), ...current, ...target]);
			if (backup.size > 0) toolsBeforeFreehand = Array.from(backup);
			pi.setActiveTools(target);
		}
		return target;
	}

	function ensureManager(ctx: ExtensionContext, loadFromDisk = false): TranscriptManager {
		const sessionDir = getSessionDir(ctx.sessionManager.getSessionId() || "ephemeral");
		if (!manager || manager.sessionDir !== sessionDir) {
			manager = new TranscriptManager({
				sessionDir,
				cwd: ctx.cwd,
				contextWindow: ctx.model?.contextWindow ?? null,
				onImageUnavailable: () => {
					if (ctx.hasUI) ctx.ui.notify("Freehand: some saved images are unavailable. Using text placeholders.", "warning");
				},
			});
			if (!loadFromDisk || !manager.loadExistingState(ctx.model)) {
				manager.resetFromMessages(getBranchMessages(ctx));
			}
		} else {
			manager.configure({ cwd: ctx.cwd, contextWindow: ctx.model?.contextWindow ?? null });
		}
		return manager;
	}

	function persistState(): void {
		pi.appendEntry<FreehandSessionState>(STATE_ENTRY_TYPE, {
			enabled,
			autoCompaction: settings.autoCompaction,
			showBar: settings.showBar,
			toolsBeforeFreehand,
		});
	}

	function activate(ctx: ExtensionContext, opts?: { notify?: boolean; loadFromDisk?: boolean }): void {
		if (toolsBeforeFreehand === undefined) toolsBeforeFreehand = pi.getActiveTools();
		enabled = true;
		const m = ensureManager(ctx, opts?.loadFromDisk ?? false);
		enforceTools();
		m.saveState();
		refreshChrome(ctx);
		if (opts?.notify && ctx.hasUI) ctx.ui.notify(`Freehand ON · ${m.transcriptPath}`, "info");
	}

	function deactivate(ctx: ExtensionContext, opts?: { notify?: boolean }): void {
		enabled = false;
		pi.setActiveTools(toolsBeforeFreehand?.length ? toolsBeforeFreehand : FALLBACK_STANDARD_TOOLS);
		toolsBeforeFreehand = undefined;
		manager?.saveState();
		refreshChrome(ctx);
		if (opts?.notify && ctx.hasUI) ctx.ui.notify("Freehand OFF · standard Pi restored.", "info");
	}

	function toggle(ctx: ExtensionContext): void {
		if (enabled) deactivate(ctx, { notify: true });
		else activate(ctx, { notify: true });
		persistState();
	}

	function applyPersisted(persisted: FreehandSessionState): void {
		settings = {
			...settings,
			autoCompaction: persisted.autoCompaction ?? settings.autoCompaction,
			showBar: persisted.showBar ?? persisted.showWidget ?? settings.showBar,
		};
		toolsBeforeFreehand = persisted.toolsBeforeFreehand;
	}

	function formatStatus(ctx: ExtensionContext): string {
		const m = manager;
		const lines = [
			`Mode: ${enabled ? "ON (Freehand)" : "OFF (Standard Pi)"} · tools: ${pi.getActiveTools().join(", ") || "(none)"}`,
			`Compact: ${settings.autoCompaction} · timeout: ${settings.bashTimeoutSeconds > 0 ? `${settings.bashTimeoutSeconds}s` : "Pi default"} · bar: ${settings.showBar ? "on" : "off"} · meter: ${settings.statusLine ? "on" : "off"}`,
		];
		if (m) {
			lines.push(
				`Transcript: ${m.transcriptPath}`,
				`Entries: ${m.getActiveEntries(ctx.model).length} active (${m.getLogRecordCount()} lines) · edits: ${m.meta.transcriptEdits} · reverts: ${m.meta.transcriptReverts}`,
				`Telemetry: ${formatFullMeterLine(m.meta)}`,
				`Model meter: ${formatStatusLine(m.meta)}`,
			);
		}
		return lines.join("\n");
	}

	// ---- Lifecycle Hooks ---------------------------------------------------------------- //

	pi.on("session_start", (event, ctx) => {
		settings = loadFreehandSettings({ cwd: ctx.cwd, isProjectTrusted: ctx.isProjectTrusted() });
		manager = null;
		toolsBeforeFreehand = undefined;

		const persisted = readPersistedState(ctx);
		if (persisted) applyPersisted(persisted);

		const shouldEnable =
			pi.getFlag("no-freehand") === true
				? false
				: pi.getFlag("freehand") === true
					? true
					: (persisted?.enabled ?? settings.enabledByDefault);

		if (shouldEnable) {
			activate(ctx, { loadFromDisk: event.reason === "resume" || event.reason === "reload" });
			startupHandle = setImmediate(() => {
				startupHandle = undefined;
				if (enabled) {
					enforceTools();
					refreshChrome(ctx, true);
				}
			});
		} else {
			enabled = false;
			refreshChrome(ctx);
		}
	});

	pi.on("session_shutdown", () => {
		if (startupHandle !== undefined) {
			clearImmediate(startupHandle);
			startupHandle = undefined;
		}
		chrome.dispose();
		manager?.saveState();
		manager = null;
	});

	pi.on("session_info_changed", () => {
		if (enabled) chrome.requestRender();
	});

	pi.on("thinking_level_select", () => {
		if (enabled) chrome.requestRender();
	});

	pi.on("session_tree", (_event, ctx) => {
		const persisted = readPersistedState(ctx);
		if (persisted) {
			applyPersisted(persisted);
			if (persisted.enabled && !enabled) activate(ctx);
			else if (!persisted.enabled && enabled) deactivate(ctx);
		}
		if (enabled) {
			ensureManager(ctx).resetFromMessages(getBranchMessages(ctx));
			refreshChrome(ctx);
		}
	});

	pi.on("model_select", (event, ctx) => {
		if (!enabled) return;
		manager?.configure({ contextWindow: event.model.contextWindow });
		manager?.saveState();
		refreshChrome(ctx);
	});

	pi.on("session_before_compact", (event) => {
		if (!enabled || event.reason === "manual") return;
		if (event.reason === "threshold" && settings.autoCompaction !== "on") return { cancel: true };
		if (event.reason === "overflow" && settings.autoCompaction === "off") return { cancel: true };
	});

	pi.on("session_compact", (_event, ctx) => {
		if (!enabled || !manager) return;
		manager.resetFromMessages(getBranchMessages(ctx));
		manager.queueNote("[m] compacted; transcript resynced");
		manager.saveState();
		refreshChrome(ctx);
	});

	pi.on("tool_call", (event) => {
		if (!enabled || settings.bashTimeoutSeconds <= 0) return;
		if ((isToolCallEventType("bash", event) || isToolCallEventType("powershell", event)) && event.input.timeout === undefined) {
			event.input.timeout = settings.bashTimeoutSeconds;
		}
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (!enabled) return;
		const m = ensureManager(ctx);
		return {
			systemPrompt: buildFreehandPrompt({
				transcriptPath: m.transcriptPath,
				tools: enforceTools(),
				interactive: ctx.hasUI,
				statusLine: settings.statusLine,
				projectContextFiles: settings.includeProjectContext
					? event.systemPromptOptions.contextFiles?.map((f) => ({ path: f.path, content: f.content }))
					: undefined,
			}),
		};
	});

	pi.on("context", (event, ctx) => {
		if (!enabled) return;
		const m = ensureManager(ctx);
		const editCheck = m.detectAndApplyEdits(ctx.model);
		if (editCheck.applied) pi.appendEntry(EDIT_ENTRY_TYPE, editCheck.applied);
		m.syncWithSourceMessages(event.messages);
		m.flushNotes();
		m.saveState();
		refreshChrome(ctx);
		return { messages: m.getActiveMessages(ctx.model) };
	});

	pi.on("turn_end", (event, ctx) => {
		if (!enabled || !manager || event.message.role !== "assistant") return;
		const assistant = event.message as AssistantMessage;

		if (assistant.stopReason === "error") {
			manager.markSourceMessageSkipped(assistant);
			for (const tr of event.toolResults) manager.markSourceMessageSkipped(tr);
			if (manager.meta.editedPending) {
				const reason = assistant.errorMessage ?? "provider rejected edited transcript";
				const reverted = manager.revertToLastGood(reason, ctx.model);
				if (reverted) {
					pi.appendEntry(REVERT_ENTRY_TYPE, reverted);
					if (ctx.hasUI) ctx.ui.notify(`Freehand reverted transcript: ${reason.slice(0, 120)}`, "warning");
				}
			}
			manager.saveState();
			refreshChrome(ctx);
			return;
		}

		if (assistant.stopReason === "aborted") {
			const editCheck = manager.detectAndApplyEdits(ctx.model);
			if (editCheck.applied) pi.appendEntry(EDIT_ENTRY_TYPE, editCheck.applied);
			manager.markSourceMessageSkipped(assistant);
			for (const tr of event.toolResults) manager.markSourceMessageSkipped(tr);
			manager.queueNote("[m] turn interrupted by user");
			manager.flushNotes();
			manager.saveState();
			refreshChrome(ctx);
			return;
		}

		recordTurnUsage(manager.meta, assistant.usage, ctx.model?.contextWindow ?? null);
		manager.markAccepted();

		// Detect mid-turn edits before appending this turn so prefix hash still matches disk.
		const editCheck = manager.detectAndApplyEdits(ctx.model);
		if (editCheck.applied) pi.appendEntry(EDIT_ENTRY_TYPE, editCheck.applied);

		manager.appendTurn(assistant, event.toolResults, settings.statusLine ? formatStatusLine(manager.meta) : undefined);

		if (!manager.meta.editedPending) manager.markAccepted();
		manager.saveState();
		refreshChrome(ctx);
	});

	// ---- Shortcut & Command ------------------------------------------------------------- //

	pi.registerShortcut(Key.ctrlAlt("f"), {
		description: "Toggle Freehand mode",
		handler: (ctx) => toggle(ctx),
	});

	pi.registerCommand("freehand", {
		description: "Freehand mode (on|off|status|inspect|edit|revert|reset|compact|bar|prompt)",
		getArgumentCompletions(prefix: string): AutocompleteItem[] | null {
			const trimmed = prefix.trimStart();
			const matchPrefix = (cmd: string, values: readonly string[], desc: (v: string) => string): AutocompleteItem[] | null => {
				const sub = trimmed.slice(cmd.length + 1);
				const items = values
					.filter((v) => v.startsWith(sub))
					.map((v) => ({ value: `${cmd} ${v}`, label: `${cmd} ${v}`, description: desc(v) }));
				return items.length ? items : null;
			};
			if (trimmed.startsWith("compact ")) return matchPrefix("compact", ["off", "overflow", "on"], (v) => `Auto-compaction: ${v}`);
			if (trimmed.startsWith("bar ")) return matchPrefix("bar", ["on", "off"], (v) => `Footer bar ${v}`);
			const matches = SUBCOMMANDS.filter((c) => c.value.startsWith(trimmed)).map((c) => ({
				value: c.value,
				label: c.value,
				description: c.description,
			}));
			return matches.length ? matches : null;
		},

		handler: async (args, ctx) => {
			const [rawSub, rawArg] = args.trim().split(/\s+/).filter(Boolean);
			const sub = (rawSub ?? "").toLowerCase();
			const arg = rawArg?.toLowerCase();

			switch (sub) {
				case "":
				case "toggle":
					toggle(ctx);
					return;

				case "on":
					if (!enabled) {
						activate(ctx, { notify: true });
						persistState();
					} else {
						ctx.ui.notify("Freehand is already ON.", "info");
					}
					return;

				case "off":
					if (enabled) {
						deactivate(ctx, { notify: true });
						persistState();
					} else {
						ctx.ui.notify("Freehand is already OFF.", "info");
					}
					return;

				case "status":
					ctx.ui.notify(formatStatus(ctx), "info");
					return;

				case "inspect":
					await openTranscriptInspector(ctx, manager ?? ensureManager(ctx), ctx.model);
					return;

				case "edit": {
					if (!ctx.hasUI) {
						ctx.ui.notify("/freehand edit requires an interactive UI.", "warning");
						return;
					}
					const m = manager ?? ensureManager(ctx);
					const current = existsSync(m.transcriptPath) ? readFileSync(m.transcriptPath, "utf8") : "";
					const edited = await ctx.ui.editor(`Edit ${m.transcriptPath}`, current);
					if (edited === undefined || edited === current) return;
					writeFileSync(m.transcriptPath, edited, "utf8");
					const res = m.detectAndApplyEdits(ctx.model);
					if (res.applied) {
						pi.appendEntry(EDIT_ENTRY_TYPE, res.applied);
						m.saveState();
						refreshChrome(ctx);
						ctx.ui.notify(`Applied edit (${res.applied.itemsBefore} → ${res.applied.itemsAfter} items).`, "info");
					} else if (res.errorNote) {
						ctx.ui.notify(res.errorNote, "error");
					}
					return;
				}

				case "revert": {
					const m = manager ?? ensureManager(ctx);
					const reverted = m.revertToLastGood("manual /freehand revert", ctx.model);
					if (reverted) {
						pi.appendEntry(REVERT_ENTRY_TYPE, reverted);
						refreshChrome(ctx);
						ctx.ui.notify(`Reverted transcript (${reverted.itemsRestored} items).`, "info");
					} else {
						ctx.ui.notify("No last-good snapshot available.", "warning");
					}
					return;
				}

				case "reset": {
					const m = manager ?? ensureManager(ctx);
					const branch = getBranchMessages(ctx);
					m.resetFromMessages(branch);
					refreshChrome(ctx);
					ctx.ui.notify(`Reset transcript.jsonl (${branch.length} messages).`, "info");
					return;
				}

				case "compact":
					if (!arg) {
						ctx.ui.notify(`Auto-compaction: ${settings.autoCompaction} (off | overflow | on)`, "info");
						return;
					}
					if (arg !== "off" && arg !== "overflow" && arg !== "on") {
						ctx.ui.notify("Use: /freehand compact off|overflow|on", "error");
						return;
					}
					settings = { ...settings, autoCompaction: arg };
					persistState();
					refreshChrome(ctx);
					ctx.ui.notify(`Auto-compaction: ${arg}`, "info");
					return;

				case "bar":
				case "widget": {
					const next = arg === "on" ? true : arg === "off" ? false : !settings.showBar;
					settings = { ...settings, showBar: next };
					persistState();
					refreshChrome(ctx);
					ctx.ui.notify(`Freehand footer bar: ${next ? "ON" : "OFF"}`, "info");
					return;
				}

				case "prompt": {
					const m = manager ?? ensureManager(ctx);
					ctx.ui.notify(
						buildFreehandPrompt({
							transcriptPath: m.transcriptPath,
							tools: getTargetTools(),
							interactive: ctx.hasUI,
							statusLine: settings.statusLine,
						}),
						"info",
					);
					return;
				}

				default:
					ctx.ui.notify(
						`Usage: /freehand [${SUBCOMMANDS.map((c) => c.value).join("|")}] (shortcut: Ctrl+Alt+F)`,
						"warning",
					);
			}
		},
	});
}

/**
 * Defensive isolation boundary around @earendil-works/pi-tui rendering.
 * Ensures upstream TUI or theme API drift degrades to plain text instead of crashing a turn.
 */

/**
 * Strip untrusted terminal escapes (OSC hyperlinks/title, CSI, DCS/APC), C0/C1 controls,
 * CR/LF/TAB, and Unicode bidi/zero-width spoofing codepoints from inline status/fallback text.
 */
export function sanitizeTerminalInlineText(text: string): string {
	return text
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b[P_^][^\x1b]*\x1b\\/g, "")
		.replace(/[\r\n\t]/g, " ")
		.replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "")
}

export function safeRenderLines(renderFn: () => string[], fallbackText: string, width: number): string[] {
	try {
		const lines = renderFn();
		if (Array.isArray(lines) && lines.every((l) => typeof l === "string")) return lines;
	} catch {
		// Fall through to plain-text fallback
	}
	const safeW = Number.isFinite(width) && width > 0 ? Math.floor(width) : 80;
	return [sanitizeTerminalInlineText(fallbackText).slice(0, safeW)];
}

export function safeTuiComponent<T extends { render(width: number): string[]; invalidate(): void }>(
	createFn: () => T,
	fallbackText: string,
): { render(width: number): string[]; invalidate(): void } {
	let inner: T | null = null;
	try {
		inner = createFn();
	} catch {
		inner = null;
	}
	return {
		invalidate() {
			try {
				inner?.invalidate();
			} catch {
				// ignore upstream TUI invalidation errors
			}
		},
		render(width: number): string[] {
			if (!inner) return safeRenderLines(() => { throw new Error("no inner"); }, fallbackText, width);
			return safeRenderLines(() => inner!.render(width), fallbackText, width);
		},
	};
}

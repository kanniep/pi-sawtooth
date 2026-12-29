/** Image + content normalization helpers for the legacy sidecar transcript. Split from transcript.ts. */
import { existsSync, readFileSync, statSync } from "node:fs";
import type { ImageContent, TextContent, ThinkingContent, ToolCall } from "@earendil-works/pi-ai";

export const IMAGE_TOKENS_EST = 1_500;
export const IMAGE_MAX_BYTES = 4_000_000;

export interface ImageSnapshot {
	path: string;
	digest: string | null;
	retry?: boolean;
}

export type LoadImage = (path: string, snapshot?: ImageSnapshot) => ImageContent | TextContent;
export function isObj(v: unknown): v is Record<string, unknown> {
	return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}
export function detectImageMime(buf: Buffer): string | null {
	if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
	if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
	if (buf.length >= 6 && /^GIF8[79]a/.test(buf.subarray(0, 6).toString("ascii"))) return "image/gif";
	if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
		return "image/webp";
	}
	return null;
}

export interface ImageFile {
	bytes: Buffer;
	mimeType: string;
}

export function readImageFile(file: string, maxBytes: number): ImageFile {
	const stat = statSync(file, { throwIfNoEntry: false });
	if (!stat) throw new Error(`image not found: ${file}`);
	if (!stat.isFile()) throw new Error(`not an image file: ${file}`);
	if (stat.size > maxBytes) throw new Error(`image exceeds ${maxBytes} bytes: ${file}`);
	const bytes = readFileSync(file);
	if (bytes.length > maxBytes) throw new Error(`image exceeds ${maxBytes} bytes: ${file}`);
	const mimeType = detectImageMime(bytes);
	if (!mimeType) throw new Error(`unsupported image format: ${file}`);
	return { bytes, mimeType };
}

export function parseDataUrl(url: string): { mimeType: string; data: string } | null {
	const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(url.trim());
	return match ? { mimeType: match[1]!, data: match[2]!.replace(/\s+/g, "") } : null;
}

export function isImageBlock(item: unknown): item is Record<string, unknown> & { type: "image" | "input_image" | "image_url" } {
	return isObj(item) && (item.type === "image" || item.type === "input_image" || item.type === "image_url");
}

export function imagePath(part: Record<string, unknown>): string | undefined {
	return typeof part.path === "string" && part.path.trim() ? part.path.trim().replace(/^@/, "") : undefined;
}

export function snapshotFor(part: Record<string, unknown>, path: string): ImageSnapshot | undefined {
	const snapshot = part.snapshot;
	if (!isObj(snapshot) || snapshot.path !== path) return undefined;
	const { digest } = snapshot;
	if (digest !== null && (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest))) return undefined;
	return { path, digest, retry: snapshot.retry === true };
}

export function normalizeImageBlock(part: Record<string, unknown>, loadImage: LoadImage): ImageContent | TextContent {
	const path = imagePath(part);
	if (path !== undefined) return loadImage(path, snapshotFor(part, path));

	const src = isObj(part.source) ? part.source : part;
	if (typeof src.data === "string" && src.data.length > 0) {
		const raw = src.data.trim();
		const fromUrl = raw.startsWith("data:") ? parseDataUrl(raw) : null;
		const data = fromUrl ? fromUrl.data : raw.replace(/\s+/g, "");
		const mimeType =
			(typeof src.mimeType === "string" && src.mimeType) ||
			(typeof src.mime_type === "string" && src.mime_type) ||
			(typeof src.media_type === "string" && src.media_type) ||
			fromUrl?.mimeType ||
			detectImageMime(Buffer.from(data.slice(0, 64), "base64")) ||
			"image/png";
		return { type: "image", mimeType, data };
	}

	const urlField = part.image_url;
	const urlStr = typeof urlField === "string" ? urlField : isObj(urlField) && typeof urlField.url === "string" ? urlField.url : null;
	const parsed = urlStr ? parseDataUrl(urlStr) : null;
	if (parsed) return { type: "image", ...parsed };

	throw new Error("invalid image block: provide path or base64 data");
}

export function normalizeTextOrImage(raw: unknown, requireArray: boolean, loadImage: LoadImage): string | Array<TextContent | ImageContent> {
	if (!Array.isArray(raw)) {
		const text = typeof raw === "string" ? raw : raw == null ? "" : String(raw);
		return requireArray ? [{ type: "text", text }] : text;
	}
	const blocks: Array<TextContent | ImageContent> = [];
	for (const item of raw) {
		if (typeof item === "string") {
			blocks.push({ type: "text", text: item });
		} else if (isObj(item)) {
			if (isImageBlock(item)) {
				blocks.push(normalizeImageBlock(item, loadImage));
			} else if (typeof item.text === "string" && (!item.type || item.type === "text" || item.type === "input_text" || item.type === "output_text")) {
				blocks.push({ type: "text", text: item.text, ...(typeof item.textSignature === "string" ? { textSignature: item.textSignature } : {}) });
			}
		}
	}
	return !requireArray && blocks.length === 1 && blocks[0]?.type === "text" && !blocks[0].textSignature ? blocks[0].text : blocks;
}

export function normalizeAssistantContent(raw: unknown): Array<TextContent | ThinkingContent | ToolCall> {
	if (!Array.isArray(raw)) return [{ type: "text", text: typeof raw === "string" ? raw : raw == null ? "" : String(raw) }];
	const blocks: Array<TextContent | ThinkingContent | ToolCall> = [];
	for (const item of raw) {
		if (typeof item === "string") {
			blocks.push({ type: "text", text: item });
		} else if (isObj(item)) {
			if (item.type === "toolCall" && typeof item.id === "string" && typeof item.name === "string") {
				blocks.push({
					type: "toolCall",
					id: item.id,
					name: item.name,
					arguments: isObj(item.arguments) ? (item.arguments as ToolCall["arguments"]) : {},
					...(typeof item.thoughtSignature === "string" ? { thoughtSignature: item.thoughtSignature } : {}),
					...(typeof item.namespace === "string" ? { namespace: item.namespace } : {}),
				});
			} else if (item.type === "thinking" && typeof item.thinking === "string") {
				blocks.push({
					type: "thinking",
					thinking: item.thinking,
					...(typeof item.thinkingSignature === "string" ? { thinkingSignature: item.thinkingSignature } : {}),
					...(typeof item.redacted === "boolean" ? { redacted: item.redacted } : {}),
				});
			} else if (typeof item.text === "string" && (!item.type || item.type === "text" || item.type === "output_text")) {
				blocks.push({ type: "text", text: item.text, ...(typeof item.textSignature === "string" ? { textSignature: item.textSignature } : {}) });
			}
		}
	}
	return blocks;
}

export function unwrapSingleText(content: unknown): unknown {
	return Array.isArray(content) && content.length === 1 && isObj(content[0]) && content[0].type === "text" && typeof content[0].text === "string" && !content[0].textSignature
		? content[0].text
		: content;
}


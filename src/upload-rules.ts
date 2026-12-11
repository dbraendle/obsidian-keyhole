import { sha256Hex } from "./crypto";
import { extensionForMime, kindOf } from "./mime";
import type { KeyholeSettings } from "./settings";

export const UPLOAD_CONCURRENCY = 3;

/**
 * Describes how a picture was prepared before upload. Two devices with the same settings
 * produce the same description, even if their image encoders produce different bytes.
 */
export function renditionOf(settings: Pick<KeyholeSettings, "optimizeImages" | "imageMaxEdge" | "imageQuality" | "imageMetadata">): string {
	const resize = settings.optimizeImages ? `resize=${settings.imageMaxEdge}@${settings.imageQuality}` : "resize=off";
	return `${resize};metadata=${settings.imageMetadata}`;
}

/**
 * Content id for the flat key layout (64 hex). It is derived from the file as it was
 * picked, not from the bytes that go up: re-encoding a picture gives different bytes on
 * different devices, so hashing those would store the same picture several times.
 * A picture that was changed before upload also folds in how (see renditionOf): the same
 * original prepared differently is a different file and must never overwrite the other
 * one (for example a copy that kept its location over one that had it removed).
 */
export async function contentId(originalSha256Hex: string, rendition: string | null): Promise<string> {
	if (rendition === null) return originalSha256Hex;
	return sha256Hex(`keyhole-rendition-v1\n${originalSha256Hex}\n${rendition}`);
}

/** Runs `worker` over `items` with at most `limit` running at the same time, in order of start. */
export async function runLimited<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const lanes = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
		while (next < items.length) {
			const item = items[next++] as T;
			await worker(item);
		}
	});
	await Promise.all(lanes);
}

/** Decides which files Keyhole takes over. Everything else is left to Obsidian. */
export function shouldUpload(file: { name: string; type: string; size: number }, settings: KeyholeSettings): boolean {
	if (file.size === 0 || file.size > settings.maxUploadMB * 1024 * 1024) return false;
	const kind = kindOf(nameFor(file));
	if (kind === "image") return settings.uploadImages;
	if (kind === "audio") return settings.uploadAudio;
	if (kind === "video") return settings.uploadVideo;
	if (kind === "pdf") return settings.uploadPdf;
	return settings.uploadOther;
}

/** Clipboard images are often called "image.png"; give them a dated name like Obsidian does. */
export function nameFor(file: { name: string; type: string }, now: Date = new Date()): string {
	const generic = !file.name || /^image\.(png|jpe?g|gif|webp)$/i.test(file.name);
	if (!generic) return file.name;
	const stamp = now.toISOString().replace(/[-:T]/g, "").slice(0, 14);
	return `Pasted image ${stamp}.${extensionForMime(file.type || "image/png")}`;
}

/**
 * Does the HTML show any text? Walks over the markup and looks only at what lies
 * between tags, skipping comments and the contents of script and style. The answer
 * is a plain yes or no: the HTML is never rendered, parsed into a document or kept.
 */
export function htmlHasText(html: string): boolean {
	const lower = html.toLowerCase();
	let at = 0;
	while (at < html.length) {
		const tag = html.indexOf("<", at);
		const between = html.slice(at, tag < 0 ? html.length : tag);
		if (between.split("&nbsp;").join(" ").split("\u00a0").join(" ").trim()) return true;
		if (tag < 0) return false;
		if (lower.startsWith("<!--", tag)) {
			const end = html.indexOf("-->", tag + 4);
			if (end < 0) return false;
			at = end + 3;
			continue;
		}
		const close = html.indexOf(">", tag);
		if (close < 0) return false;
		const raw = ["script", "style"].find((name) => lower.startsWith(`<${name}`, tag) && !/[a-z0-9-]/.test(lower.charAt(tag + name.length + 1)));
		if (raw) {
			const end = lower.indexOf(`</${raw}`, close);
			const endClose = end < 0 ? -1 : html.indexOf(">", end);
			if (endClose < 0) return false;
			at = endClose + 1;
			continue;
		}
		at = close + 1;
	}
	return false;
}

/**
 * Rich text copied from Office, browsers or mail clients often carries a picture
 * of the selection as well. If the clipboard holds real text, the user meant the text.
 */
export function clipboardIsRichText(data: DataTransfer): boolean {
	return data.types.includes("text/html") && htmlHasText(data.getData("text/html"));
}

import { extensionForMime, kindOf } from "./mime";
import type { KeyholeSettings } from "./settings";

export const UPLOAD_CONCURRENCY = 3;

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

/**
 * What Keyhole's own file picker asks for on iOS. Without original video formats in the list,
 * iOS (WebKit) converts a video picked from the photo library on every pick: it takes time, lowers
 * quality, and the same video arrives with other bytes each time, so it cannot be recognized as
 * one file. Naming the formats makes iOS hand over the original. Pictures, audio and common
 * documents stay pickable. Other platforms ask for anything (no conversion happens there).
 */
export const IOS_PICKER_ACCEPT = [
	"image/*",
	"video/quicktime",
	"video/mp4",
	"video/hevc",
	"video/x-m4v",
	".mov",
	".mp4",
	".m4v",
	".hevc",
	"audio/*",
	".pdf",
	".txt",
	".md",
	".csv",
	".json",
	".rtf",
	".html",
	".zip",
	".epub",
	".doc",
	".docx",
	".xls",
	".xlsx",
	".ppt",
	".pptx",
	".pages",
	".numbers",
	".key",
].join(",");

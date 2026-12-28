/** Pure helpers for moving local attachments to Keyhole (testable without Obsidian). */
import { escapeAltText, findLinks, formatUrl, type KeyholeRef } from "./link";

/** Files Obsidian itself renders as notes, not attachments. */
const NOT_ATTACHMENTS = new Set(["md", "canvas", "base"]);

export function isAttachment(extension: string): boolean {
	return !NOT_ATTACHMENTS.has(extension.toLowerCase());
}

/** For links that do not resolve: does the link name a file (has an extension) rather than a note? */
export function looksLikeAttachment(linkpath: string): boolean {
	const base = linkpath.split("/").pop() ?? "";
	const dot = base.lastIndexOf(".");
	return dot > 0 && isAttachment(base.slice(dot + 1));
}

/**
 * The size part of an embed, e.g. "300" or "300x200", from
 * `![[photo.jpg|300]]` or `![photo.jpg|300](photo.jpg)`. Empty if there is none.
 */
export function sizeOf(original: string): string {
	const wiki = /^!\[\[[^\]|]*\|([^\]]*)\]\]$/.exec(original);
	const md = /^!\[[^\]]*?\|([^\]]*)\]\(/.exec(original);
	const candidate = (wiki?.[1] ?? md?.[1] ?? "").trim();
	return /^\d+(x\d+)?$/.test(candidate) ? candidate : "";
}

export function keyholeEmbed(name: string, size: string, ref: KeyholeRef): string {
	return `![${escapeAltText(name)}${size ? `|${size}` : ""}](${formatUrl(ref)})`;
}

export interface Replacement {
	start: number;
	end: number;
	original: string;
	replacement: string;
}

/**
 * Applies replacements from the end of the text to the start, so earlier offsets
 * stay valid. If the text moved since the offsets were computed, falls back to the
 * first occurrence of the original text. Returns the new text and how many applied.
 */
export function applyReplacements(text: string, replacements: Replacement[]): { text: string; applied: number } {
	let out = text;
	let applied = 0;
	for (const r of [...replacements].sort((a, b) => b.start - a.start)) {
		if (out.slice(r.start, r.end) === r.original) {
			out = out.slice(0, r.start) + r.replacement + out.slice(r.end);
			applied++;
			continue;
		}
		const at = out.indexOf(r.original);
		if (at >= 0) {
			out = out.slice(0, at) + r.replacement + out.slice(at + r.original.length);
			applied++;
		}
	}
	return { text: out, applied };
}

/**
 * The part of `before` that differs from `after`, as offsets into `before`, and the text that
 * replaces it. Editing only that part keeps the cursor and the undo history of an open editor
 * intact wherever the change does not touch them. Null if the texts are equal.
 */
export function changedRange(before: string, after: string): { from: number; to: number; text: string } | null {
	if (before === after) return null;
	let start = 0;
	const shorter = Math.min(before.length, after.length);
	while (start < shorter && before.charCodeAt(start) === after.charCodeAt(start)) start++;
	let end = 0;
	while (end < shorter - start && before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)) end++;
	return { from: start, to: before.length - end, text: after.slice(start, after.length - end) };
}

/**
 * Does a note's text still refer to the attachment called `name`, in any link form (wikilink,
 * Markdown link with spaces escaped or not, a path ending in the name)? Keyhole links are left
 * out: their alt text carries the same name. Generous on purpose: it decides whether the local
 * file may go to the trash, so a mention that only looks like a link keeps it.
 */
export function mentionsFile(text: string, name: string): boolean {
	let rest = text;
	for (const link of findLinks(text).reverse()) rest = rest.slice(0, link.start) + rest.slice(link.end);
	const forms = new Set([name, name.replace(/ /g, "%20"), encodeURI(name)]);
	return [...forms].some((form) => rest.includes(form));
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * Does a canvas (its JSON text) show the file at `path`? If the canvas cannot be
 * read as JSON, any mention of the file name counts: better keep a file than lose it.
 */
export function canvasUsesFile(canvasText: string, path: string, name: string): boolean {
	if (!canvasText.trim()) return false;
	try {
		const data = JSON.parse(canvasText) as { nodes?: unknown };
		if (!Array.isArray(data.nodes)) return false;
		return (data.nodes as unknown[]).some(
			(node) => typeof node === "object" && node !== null && (node as { file?: unknown }).file === path,
		);
	} catch {
		return canvasText.includes(name);
	}
}

const KEYHOLE_URL_RE = /keyhole:\/\/[a-z0-9-]+\/[^\s)\]"'<>]+/gi;

/** Every keyhole:// URL in a text (a note or a canvas), exactly as written. */
export function findUrls(text: string): string[] {
	return [...new Set(text.match(KEYHOLE_URL_RE) ?? [])];
}

/**
 * Replaces whole keyhole:// URLs according to `map` (old URL as written → new URL).
 * Everything around them (alt text, sizes, the JSON of a canvas) stays untouched.
 */
export function rewriteUrls(text: string, map: Map<string, string>): { text: string; replaced: number } {
	let replaced = 0;
	const out = text.replace(KEYHOLE_URL_RE, (url) => {
		const next = map.get(url);
		if (next === undefined) return url;
		replaced++;
		return next;
	});
	return { text: out, replaced };
}

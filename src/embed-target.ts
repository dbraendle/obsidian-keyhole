/**
 * Which Keyhole embed a mouse event belongs to. Kept free of Obsidian and CodeMirror
 * imports so the decisions can be tested without an editor.
 */

/** Elements that carry `data-keyhole-src`: the image Obsidian owns, or Keyhole's own container. */
const KEYHOLE_ELEMENT = "img.keyhole-target, .keyhole-embed";

/**
 * Parts of an embed that handle a click themselves: buttons, links, form fields, the
 * audio/video controls and the scrolling PDF pages.
 */
const INTERACTIVE = "button, a, input, select, textarea, label, audio, video, canvas, .keyhole-pdf-pages";

/**
 * The element whose `data-keyhole-src` a context menu should use, or null.
 *
 * In Live Preview Obsidian lays its own controls over an embed (the resize corner in
 * the bottom right, the action buttons) and listens for the context menu on the
 * wrapper around it. A right click there belongs to the Keyhole file underneath too,
 * otherwise Obsidian's image menu opens, whose items do nothing for these files.
 */
export function menuTargetFor(target: Element): Element | null {
	const direct = target.closest(KEYHOLE_ELEMENT);
	if (direct) return direct;
	return target.closest(".image-embed")?.querySelector("img.keyhole-target") ?? null;
}

/**
 * The Keyhole container a left click in Live Preview should move the cursor for, or null.
 *
 * Obsidian moves the cursor when one clicks its own <img>, but CodeMirror ignores clicks
 * inside an embed, so a click on Keyhole's container (a file card, a PDF, a status line)
 * would otherwise go nowhere and leave no way to start typing next to it.
 */
export function cursorTargetFor(target: Element): HTMLElement | null {
	const embed = target.closest<HTMLElement>(".keyhole-embed");
	if (!embed || !embed.closest(".markdown-source-view.is-live-preview .cm-content")) return null;
	const interactive = target.closest(INTERACTIVE);
	if (interactive && embed.contains(interactive)) return null;
	return embed;
}

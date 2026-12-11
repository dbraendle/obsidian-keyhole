import { EditorView } from "@codemirror/view";

/**
 * Puts the cursor at the end of the line that holds a Keyhole embed in Live Preview
 * and focuses the editor, so one can type right after it. Like a click on an image
 * Obsidian renders itself, this reveals the embed's Markdown.
 *
 * `@codemirror/view` is provided by Obsidian at runtime (it is external in the build).
 * Returns false when the element is not inside an editor.
 */
export function placeCursorAfterEmbed(embed: HTMLElement): boolean {
	// findFromDOM wants the editor's own element, not something inside it.
	const editorEl = embed.closest<HTMLElement>(".cm-editor");
	const view = editorEl ? EditorView.findFromDOM(editorEl) : null;
	if (!view) return false;
	// The <img> Obsidian owns sits right before Keyhole's container and stands for the link in the text.
	const anchor = embed.previousElementSibling ?? embed;
	let pos: number;
	try {
		pos = view.posAtDOM(anchor);
	} catch {
		return false;
	}
	const line = view.state.doc.lineAt(pos);
	view.dispatch({ selection: { anchor: line.to } });
	view.focus();
	return true;
}

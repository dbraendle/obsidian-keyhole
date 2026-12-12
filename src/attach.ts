import { Notice, Platform, type App, type Editor, type MarkdownFileInfo, type MarkdownView, type TFile } from "obsidian";
import { t } from "./i18n";
import { editingView, type Migrator } from "./migrate";
import { messageOf } from "./render";
import type { KeyholeSettings } from "./settings";
import { clipboardIsRichText, IOS_PICKER_ACCEPT, nameFor, runLimited, shouldUpload, UPLOAD_CONCURRENCY } from "./upload-rules";

export interface AttachContext {
	app: App;
	settings: () => KeyholeSettings;
	migrator: Migrator;
	/** Called when a file's upload has settled, either way (the hint bar may need to show or hide). */
	onSettled?: () => void;
}

/** Large files are written into the vault in pieces of this size, so they never have to fit into memory. */
export const LOCAL_WRITE_CHUNK_BYTES = 16 * 1024 * 1024;

interface Added {
	file: TFile;
	/** The link as it was written into the note. */
	link: string;
	/** The file as it was added, uploaded from here (same bytes as the local copy). */
	data: File;
}

/**
 * Pasted, dropped and picked files. Each file is first saved as a normal local attachment
 * (where Obsidian's "Files & links" settings put attachments) and linked in the note; only
 * then is it uploaded, and only once the storage confirms the upload does the link switch
 * to keyhole:// and the local copy go to the trash (Migrator.moveAdded). Whatever happens
 * in between, a failed upload or the app being closed, the note keeps a working local
 * attachment, which the hint bar and "move" can upload later.
 */
export class Attacher {
	constructor(private readonly ctx: AttachContext) {}

	handlePaste(evt: ClipboardEvent, editor: Editor, info: MarkdownView | MarkdownFileInfo): void {
		if (evt.defaultPrevented || !evt.clipboardData) return;
		if (clipboardIsRichText(evt.clipboardData)) return;
		const files = this.pick(evt.clipboardData.files);
		if (!files.length || !info.file) return;
		evt.preventDefault();
		void this.attach(files, editor, info.file);
	}

	handleDrop(evt: DragEvent, editor: Editor, info: MarkdownView | MarkdownFileInfo): void {
		if (evt.defaultPrevented || !evt.dataTransfer) return;
		const files = this.pick(evt.dataTransfer.files);
		if (!files.length || !info.file) return;
		evt.preventDefault();
		void this.attach(files, editor, info.file);
	}

	/** Only take over if every file qualifies; mixed drops stay with Obsidian. */
	private pick(list: FileList): File[] {
		const files = Array.from(list);
		const settings = this.ctx.settings();
		if (!files.length || !files.every((f) => shouldUpload(f, settings))) return [];
		return files;
	}

	/**
	 * Opens the system file picker with multi-select. On iOS and Android this is
	 * the native picker (photo library, camera, files), where you can pick many
	 * files at once – unlike Obsidian's own attachment button, which takes one.
	 */
	pickAndUpload(editor: Editor, note: TFile): void {
		const input = activeDocument.body.createEl("input", {
			cls: "keyhole-file-input",
			attr: { type: "file", multiple: "" },
		});
		// On iOS, naming the original formats makes iOS hand over videos unconverted (see
		// IOS_PICKER_ACCEPT). Off by default: converted videos are much smaller.
		if (Platform.isIosApp && this.ctx.settings().iosOriginalVideos) input.setAttribute("accept", IOS_PICKER_ACCEPT);
		const cleanup = () => input.remove();
		input.addEventListener("cancel", cleanup);
		input.addEventListener("change", () => {
			const files = Array.from(input.files ?? []);
			cleanup();
			const settings = this.ctx.settings();
			const tooLarge = files.filter((f) => f.size > settings.maxUploadMB * 1024 * 1024);
			if (tooLarge.length) new Notice(t("notice.skippedTooLarge", { count: tooLarge.length, max: settings.maxUploadMB }));
			const ok = files.filter((f) => !tooLarge.includes(f) && f.size > 0);
			if (ok.length) void this.attach(ok, editor, note);
		});
		input.click();
	}

	/** Saves the files into the vault, links them in the note, then moves them to the storage. */
	async attach(files: File[], editor: Editor, note: TFile): Promise<void> {
		const { app, migrator } = this.ctx;
		const first = files[0];
		const progress = new Notice(t("notice.uploading", { count: files.length, name: first ? nameFor(first) : "" }), 0);

		// 1. Into the vault, one file at a time (each one is read into memory while it is written).
		const added: Added[] = [];
		for (const data of files) {
			const name = nameFor(data);
			try {
				const file = await saveLocal(app, data, name, note.path);
				migrator.busy.add(file);
				const link = app.fileManager.generateMarkdownLink(file, note.path);
				added.push({ file, data, link: link.startsWith("!") ? link : `!${link}` });
			} catch (err) {
				new Notice(t("notice.saveFailed", { name, reason: messageOf(err) }), 0);
			}
		}
		if (!added.length) {
			progress.hide();
			return;
		}

		// 2. Into the note: from here on the note shows the files, whatever happens to the upload.
		try {
			await this.insert(editor, note, added.map((a) => a.link));
		} catch (err) {
			// The files are in the vault, just not linked: nothing is lost, but nothing is uploaded either.
			for (const a of added) migrator.busy.delete(a.file);
			progress.hide();
			new Notice(t("notice.linkFailed", { reason: messageOf(err) }), 0);
			this.ctx.onSettled?.();
			return;
		}

		// 3. Up to the storage, a few at a time: on phones every upload holds a lot of the file in memory.
		let done = 0;
		let uploaded = 0;
		await runLimited(added, UPLOAD_CONCURRENCY, async ({ file, link, data }) => {
			const name = file.name;
			try {
				const result = await migrator.moveAdded(file, note, link, data);
				if (result.rewritten) uploaded++;
				else new Notice(t("notice.linkChanged", { name }), 10000);
			} catch (err) {
				new Notice(t("notice.uploadFailedKept", { name, reason: messageOf(err) }), 0);
			} finally {
				migrator.busy.delete(file);
				this.ctx.onSettled?.();
			}
			done++;
			if (added.length > 1) progress.setMessage(t("notice.uploadedProgress", { done, count: added.length }));
		});
		if (!uploaded) {
			progress.hide();
			return;
		}
		progress.setMessage(t("notice.uploadedDone", { count: uploaded, name: added[0]?.file.name ?? "" }));
		window.setTimeout(() => progress.hide(), 3000);
	}

	/**
	 * Puts the embeds into the note, each on its own line and the cursor below the last one,
	 * never next to an image. Into the editor the files came from if it still edits the note,
	 * else into another editor of it, else (closed, or in Reading view) at the end of the file.
	 * The note is saved right away, so the link is on disk before the upload starts, even if
	 * the app is closed then.
	 */
	private async insert(editor: Editor, note: TFile, links: string[]): Promise<void> {
		const view = editingView(this.ctx.app, note, editor);
		const block = links.join("\n");
		if (view) {
			const target = view.editor;
			const cursor = target.getCursor("from");
			const before = target.getLine(cursor.line).slice(0, cursor.ch);
			const lead = before.trim().length > 0 ? "\n" : "";
			target.replaceSelection(`${lead}${block}\n`);
			await view.save();
			return;
		}
		await this.ctx.app.vault.process(note, (text) => `${text}${text && !text.endsWith("\n") ? "\n" : ""}${block}\n`);
	}
}

/**
 * Saves a file as a new attachment of the note at `notePath`, where Obsidian's settings put
 * attachments (a free name in that folder). Large files are written in pieces. A file that
 * cannot be written completely is removed again (it was never linked).
 */
export async function saveLocal(app: App, data: Blob, name: string, notePath: string, chunk = LOCAL_WRITE_CHUNK_BYTES): Promise<TFile> {
	const path = await app.fileManager.getAvailablePathForAttachment(name, notePath);
	if (data.size <= chunk) return app.vault.createBinary(path, await data.arrayBuffer());
	const file = await app.vault.createBinary(path, await data.slice(0, chunk).arrayBuffer());
	try {
		for (let at = chunk; at < data.size; at += chunk) await app.vault.appendBinary(file, await data.slice(at, at + chunk).arrayBuffer());
	} catch (err) {
		await app.fileManager.trashFile(file).catch(() => undefined);
		throw err;
	}
	return file;
}

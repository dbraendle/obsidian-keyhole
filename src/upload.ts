import { MarkdownView, Notice, TFile, type App, type Editor, type MarkdownFileInfo } from "obsidian";
import { sha256Hex } from "./crypto";
import { sha256HexOfBlob } from "./sha256";
import { MULTIPART_THRESHOLD_BYTES } from "./storage/multipart";
import { createEncryptor, encryptedSource, objectId } from "./e2e/format";
import { buildEncryptedKey, buildKey, markdownEmbed, safeFileName, UPLOADING_ALIAS, type KeyholeRef } from "./link";
import { blobSource } from "./storage/source";
import { extensionForMime, mimeOf } from "./mime";
import { clipboardIsRichText, nameFor, runLimited, shouldUpload, UPLOAD_CONCURRENCY } from "./upload-rules";
import type { Resolver } from "./resolver";
import type { KeyholeSettings } from "./settings";
import type { StorageBackend } from "./storage/backend";
import { messageOf } from "./render";
import { prepareImage } from "./image";
import { contentId, ContentIndex, exists, pointerId, renditionOf, type Preparation } from "./dedup";
import { unmarkIfMarked } from "./marks";
import { t } from "./i18n";

export interface UploadContext {
	app: App;
	settings: () => KeyholeSettings;
	backend: () => StorageBackend;
	resolver: Resolver;
	/** The key to encrypt new uploads with, or null if encryption is off. Rejects if it is on but this device has no key, or not the vault's key. */
	encryptionKey: () => Promise<Uint8Array<ArrayBuffer> | null>;
}

export interface StoredFile {
	ref: KeyholeRef;
	/** File name after optimization (the extension may have changed). */
	name: string;
	bytes: number;
	originalBytes: number;
}

export class Uploader {
	private readonly index: ContentIndex;

	constructor(private readonly ctx: UploadContext) {
		this.index = new ContentIndex(ctx.backend, () => ctx.settings().keyPrefix);
	}

	handlePaste(evt: ClipboardEvent, editor: Editor, info: MarkdownView | MarkdownFileInfo): void {
		if (evt.defaultPrevented || !evt.clipboardData) return;
		if (clipboardIsRichText(evt.clipboardData)) return;
		const files = this.pick(evt.clipboardData.files);
		if (!files.length || !info.file) return;
		evt.preventDefault();
		void this.upload(files, editor, info.file);
	}

	handleDrop(evt: DragEvent, editor: Editor, info: MarkdownView | MarkdownFileInfo): void {
		if (evt.defaultPrevented || !evt.dataTransfer) return;
		const files = this.pick(evt.dataTransfer.files);
		if (!files.length || !info.file) return;
		evt.preventDefault();
		void this.upload(files, editor, info.file);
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
		const cleanup = () => input.remove();
		input.addEventListener("cancel", cleanup);
		input.addEventListener("change", () => {
			const files = Array.from(input.files ?? []);
			cleanup();
			const settings = this.ctx.settings();
			const tooLarge = files.filter((f) => f.size > settings.maxUploadMB * 1024 * 1024);
			if (tooLarge.length) new Notice(t("notice.skippedTooLarge", { count: tooLarge.length, max: settings.maxUploadMB }));
			const ok = files.filter((f) => !tooLarge.includes(f) && f.size > 0);
			if (ok.length) void this.upload(ok, editor, note);
		});
		input.click();
	}

	async upload(files: File[], editor: Editor, note: TFile): Promise<void> {
		const jobs = files.map((file) => {
			const name = nameFor(file);
			const id = Math.random().toString(36).slice(2, 10);
			const placeholder = markdownEmbed(name, { alias: UPLOADING_ALIAS, key: id });
			return { file, name, placeholder };
		});
		// Each embed on its own line, and the cursor below the last one – never next to an image.
		const cursor = editor.getCursor("from");
		const before = editor.getLine(cursor.line).slice(0, cursor.ch);
		const lead = before.trim().length > 0 ? "\n" : "";
		editor.replaceSelection(`${lead}${jobs.map((j) => j.placeholder).join("\n")}\n`);

		// A few at a time: on phones every upload holds the whole file in memory.
		const progress = jobs.length > 1 ? new Notice(t("notice.uploadingMany", { count: jobs.length }), 0) : null;
		let finished = 0;
		await runLimited(jobs, UPLOAD_CONCURRENCY, async (job) => {
			await this.uploadOne(job.file, job.name, job.placeholder, note);
			finished++;
			progress?.setMessage(t("notice.uploadedProgress", { done: finished, count: jobs.length }));
		});
		if (progress) {
			progress.setMessage(t("notice.uploadedDone", { count: jobs.length }));
			window.setTimeout(() => progress.hide(), 3000);
		}
	}

	private async uploadOne(original: File, originalName: string, placeholder: string, note: TFile): Promise<void> {
		try {
			const stored = await this.store(original, originalName);
			await this.replacePlaceholder(note, placeholder, markdownEmbed(stored.name, stored.ref));
		} catch (err) {
			const data = await original.arrayBuffer().catch(() => null);
			await this.handleFailure(err, originalName, data, placeholder, note);
		}
	}

	/**
	 * Prepares the file if it is an image (size and metadata, as set), uploads it under its
	 * content-addressed key and keeps a copy in the cache. Used by paste/drop/picker
	 * and by the migration of local attachments.
	 */
	async store(original: File, originalName: string, optimize = true): Promise<StoredFile> {
		const settings = this.ctx.settings();
		// Read once: the picture is prepared with exactly the settings its content id names,
		// even if they change while it waits in the queue.
		const preparation: Preparation = {
			optimizeImages: settings.optimizeImages,
			imageMaxEdge: settings.imageMaxEdge,
			imageQuality: settings.imageQuality,
			imageMetadata: settings.imageMetadata,
		};
		let file = original;
		let name = originalName;
		// Files that are in the storage already were prepared when they went up: never touch them again.
		if (optimize) {
			const smaller = await this.optimize(original, originalName, preparation);
			if (smaller) {
				file = smaller;
				name = smaller.name;
			}
		}
		const backend = this.ctx.backend();
		const vaultKey = await this.ctx.encryptionKey();
		const safeName = safeFileName(name, extensionForMime(file.type));
		// Large files go up in parts where the storage can do that, so they never
		// have to fit into memory as a whole (phones run out of it).
		const large = file.size > MULTIPART_THRESHOLD_BYTES && backend.putLarge !== undefined;
		const hash = await hashOf(file, large);
		const date = new Date();
		// The pointer is named after the file as it was picked (plus how it was prepared), see
		// contentId. The key itself stays named after the bytes that go up: one key, one content.
		const prepared = file !== original;
		const id = await contentId(
			prepared ? await hashOf(original, original.size > MULTIPART_THRESHOLD_BYTES) : hash,
			// The output format too: a device that writes JPEG (iOS) must not link another device's
			// WebP under a .jpg name, and the other way round.
			prepared ? `${renditionOf(preparation)};type=${file.type}` : null,
		);

		const pointer = settings.dedupUploads ? await pointerId(id, vaultKey) : null;
		if (pointer) {
			const existing = await this.index.find(pointer, vaultKey);
			// Rewriting the pointer marks the file as used again, so clean-up leaves it alone for a
			// while. If that fails, the file is not protected: upload it instead of linking it.
			// Checking once more afterwards narrows the window in which another device removes it.
			// A file marked for deletion is needed again: take the mark back. If it is marked and
			// that fails (credentials that may not delete), upload instead (a new key), so nothing
			// linked from now on is still marked.
			if (
				existing &&
				(await this.index.remember(pointer, existing, vaultKey)) &&
				(await exists(backend, existing).catch(() => false)) &&
				(await unmarkIfMarked(backend, existing).then(
					() => true,
					() => false,
				))
			) {
				const ref: KeyholeRef = vaultKey ? { alias: settings.alias, key: existing, name: safeName } : { alias: settings.alias, key: existing };
				// Not primed with this device's bytes: the stored file may be another device's encoding.
				return { ref, name, bytes: file.size, originalBytes: original.size };
			}
		}

		let ref: KeyholeRef;
		let source = blobSource(file);
		let contentType: string;
		if (vaultKey) {
			// Encrypted: the key says nothing about the file; its name stays in the link.
			ref = {
				alias: settings.alias,
				key: buildEncryptedKey({ prefix: settings.keyPrefix, date, id: await objectId(vaultKey, hash) }),
				name: safeName,
			};
			source = encryptedSource(await createEncryptor(vaultKey), file);
			contentType = "application/octet-stream";
		} else {
			ref = { alias: settings.alias, key: buildKey({ prefix: settings.keyPrefix, date, hash, fileName: safeName }) };
			contentType = file.type || mimeOf(ref.key);
		}

		if (large && backend.putLarge) {
			await backend.putLarge(ref.key, source, contentType);
			await this.ctx.resolver.prime(ref, file);
		} else {
			const stored = await source.read(0, source.size);
			await backend.put(ref.key, stored, contentType);
			await this.ctx.resolver.prime(ref, file, stored);
		}
		// The same bytes may have been stored (and marked for deletion) under this key before.
		// Only an existing mark is deleted, and the upload never fails over it: it is stored and
		// linked, and showing it later takes the mark back.
		await unmarkIfMarked(backend, ref.key).catch(() => undefined);
		if (pointer) await this.index.remember(pointer, ref.key, vaultKey);
		return { ref, name, bytes: file.size, originalBytes: original.size };
	}

	/** One image at a time: decoding a 12-megapixel photo takes a lot of memory on phones. */
	private optimizing: Promise<unknown> = Promise.resolve();

	private optimize(file: File, name: string, settings: Preparation): Promise<File | null> {
		const run = this.optimizing.then(() =>
			prepareImage(file, name, {
				resize: settings.optimizeImages,
				maxEdge: settings.imageMaxEdge,
				quality: settings.imageQuality / 100,
				metadata: settings.imageMetadata,
			}).catch(() => null),
		);
		this.optimizing = run;
		return run;
	}

	private async handleFailure(
		err: unknown,
		name: string,
		data: ArrayBuffer | null,
		placeholder: string,
		note: TFile,
	): Promise<void> {
		const reason = messageOf(err);
		if (data && this.ctx.settings().fallbackToLocal) {
			try {
				const { app } = this.ctx;
				const path = await app.fileManager.getAvailablePathForAttachment(name, note.path);
				const local = await app.vault.createBinary(path, data);
				const link = app.fileManager.generateMarkdownLink(local, note.path);
				await this.replacePlaceholder(note, placeholder, link.startsWith("!") ? link : `!${link}`);
				new Notice(t("notice.uploadFailedLocal", { reason, name }), 8000);
				return;
			} catch (localErr) {
				new Notice(t("notice.uploadFailedLocalFailed", { reason, error: messageOf(localErr) }), 0);
			}
		} else {
			new Notice(t("notice.uploadFailed", { name, reason }), 8000);
		}
		await this.replacePlaceholder(note, placeholder, "");
	}

	/**
	 * Replaces the placeholder wherever the note currently is: in any open editor
	 * (keeps cursor and undo history intact), otherwise in the file on disk.
	 * If the user deleted the placeholder in the meantime, the link goes to the clipboard.
	 */
	private async replacePlaceholder(note: TFile, placeholder: string, replacement: string): Promise<void> {
		const { app } = this.ctx;
		let replaced = false;
		app.workspace.iterateAllLeaves((leaf) => {
			if (replaced || !(leaf.view instanceof MarkdownView) || leaf.view.file !== note) return;
			const editor = leaf.view.editor;
			const offset = editor.getValue().indexOf(placeholder);
			if (offset < 0) return;
			editor.replaceRange(replacement, editor.offsetToPos(offset), editor.offsetToPos(offset + placeholder.length));
			replaced = true;
		});
		if (replaced) return;
		const file = app.vault.getAbstractFileByPath(note.path);
		if (file instanceof TFile) {
			await app.vault.process(file, (text) => {
				if (!text.includes(placeholder)) return text;
				replaced = true;
				return text.replace(placeholder, () => replacement);
			});
		}
		if (!replaced && replacement) {
			await navigator.clipboard.writeText(replacement).catch(() => undefined);
			new Notice(t("notice.placeholderGone"), 8000);
		}
	}
}

/** SHA-256 of a file; large files are hashed in pieces so they never have to fit into memory. */
async function hashOf(file: Blob, large: boolean): Promise<string> {
	return large ? sha256HexOfBlob(file) : sha256Hex(await file.arrayBuffer());
}

import { Menu, Modal, Notice, Setting, TFile, type App, type TAbstractFile } from "obsidian";
import { t } from "./i18n";
import { displayName, keysLinkedIn, findLinks, formatUrl, isEncryptedKey, isUploadKey, markdownEmbed, normalizePrefix, parseUrl, typeName, type KeyholeRef } from "./link";
import { findUrls, formatBytes, rewriteUrls } from "./migrate-rules";
import { mimeOf } from "./mime";
import type { Uploader } from "./upload";
import { runLimited } from "./upload-rules";
import { kindOf } from "./mime";
import { messageOf, type Renderer } from "./render";
import type { Resolver } from "./resolver";
import type { KeyholeSettings } from "./settings";
import { TEST_KEY, type StorageBackend, type StoredObject } from "./storage/backend";
import { danglingPointers, recentlyUsedKeys } from "./dedup";
import { listMarks, mark, markState, marksIn, MIN_MARK_DAYS, NotAnUploadError, oldMarks, unmark, type Mark, type MarkKeeper } from "./marks";

export interface FilesContext {
	app: App;
	settings: () => KeyholeSettings;
	backend: () => StorageBackend;
	resolver: Resolver;
	renderer: Renderer;
	uploader: Uploader;
	/** Encryption is on and this device has the vault's key. */
	canEncrypt: () => boolean;
	/** Takes back marks of files in use; told to forget its list when marks change here. */
	keeper: MarkKeeper;
}

/** Files uploaded more recently than this are never offered for clean-up: other devices may not have synced the notes that use them yet. */
export const CLEANUP_GRACE_DAYS = 7;

/** Uploads (and reuses) after this time are within the grace period. */
export function graceCutoff(now: number): number {
	return now - CLEANUP_GRACE_DAYS * 24 * 3600 * 1000;
}

/**
 * Files that cannot hold Keyhole links as text. Everything else in the vault is read when
 * deciding what may be removed (notes, canvases, CSV, YAML, code, logs …): it is safer to
 * read a file too many than to miss a link.
 */
const BINARY_EXTENSIONS = new Set([
	"png", "jpg", "jpeg", "gif", "webp", "avif", "heic", "heif", "bmp", "tif", "tiff", "ico",
	"mp3", "m4a", "wav", "ogg", "opus", "flac", "aac", "mp4", "m4v", "mov", "webm", "mkv", "avi",
	"pdf", "zip", "gz", "tgz", "tar", "7z", "rar", "dmg", "exe", "woff", "woff2", "ttf", "otf",
	"sqlite", "db", "bin", "psd", "docx", "xlsx", "pptx", "odt", "ods", "odp", "khe",
	"m4b", "aiff", "aif", "wma", "mpg", "mpeg", "3gp", "wmv", "flv", "iso", "img", "apk", "ipa", "jar",
]);
/**
 * Whether a vault file may hold Keyhole links as text: everything except known media and
 * archive formats, whatever its size. A filter that skips a file can lose the file it links
 * (it happened with size limits), so reading too much is the price, not missing a link.
 */
function mayLink(file: { extension: string }): boolean {
	return !BINARY_EXTENSIONS.has(file.extension.toLowerCase());
}

const DAY_MS = 24 * 3600 * 1000;
/** How many marked files "Delete marked files" handles at a time. */
const DELETE_CONCURRENCY = 4;

/** Everything you can do with a single Keyhole file: open, copy, download, bring back, delete – plus note- and vault-wide actions. */
export class FileActions {
	constructor(private readonly ctx: FilesContext) {}

	/** Context menu for a Keyhole file shown in a note. */
	showMenu(evt: MouseEvent, ref: KeyholeRef, note: TFile | null): void {
		const menu = new Menu();
		menu.addItem((i) => i.setTitle(t("files.open")).setIcon("maximize-2").onClick(() => this.open(ref, note)));
		menu.addItem((i) => i.setTitle(t("files.copyLink")).setIcon("link").onClick(() => void this.copyLink(ref)));
		menu.addItem((i) =>
			i.setTitle(t("render.download")).setIcon("download").onClick(() => void this.ctx.renderer.download(ref)),
		);
		if (note) {
			menu.addSeparator();
			menu.addItem((i) =>
				i.setTitle(t("files.restore")).setIcon("hard-drive-download").onClick(() => void this.restore(note, [ref])),
			);
			menu.addItem((i) =>
				i
					.setTitle(t("files.delete"))
					.setIcon("trash-2")
					.setWarning(true)
					.onClick(() => void this.confirmDelete(ref, note)),
			);
		}
		menu.showAtMouseEvent(evt);
	}

	open(ref: KeyholeRef, note: TFile | null): void {
		new FileModal(this.ctx.app, this, this.ctx.renderer, ref, note).open();
	}

	async copyLink(ref: KeyholeRef): Promise<void> {
		await navigator.clipboard.writeText(markdownEmbed(displayName(ref), ref));
		new Notice(t("files.linkCopied"));
	}

	/**
	 * Downloads the given files (or all Keyhole files of the note) back into the
	 * vault as normal attachments and rewrites the links. The copies in the storage stay.
	 * Pass the same `saved` map for several notes and a file they share is saved once.
	 */
	async restore(note: TFile, only?: KeyholeRef[], saved = new Map<string, TFile>()): Promise<number> {
		const { app } = this.ctx;
		const text = await app.vault.cachedRead(note);
		const wanted = only ? new Set(only.map((r) => `${r.alias}/${r.key}`)) : null;
		const alias = this.ctx.settings().alias;
		const links = findLinks(text).filter(
			(l) => l.ref.alias === alias && (!wanted || wanted.has(`${l.ref.alias}/${l.ref.key}`)),
		);
		if (!links.length) return 0;

		const before = saved.size;
		for (const link of links) {
			if (saved.has(link.ref.key)) continue;
			// Through the resolver, so encrypted files come back decrypted.
			const data = await (await this.ctx.resolver.blob(link.ref)).arrayBuffer();
			const path = await app.fileManager.getAvailablePathForAttachment(displayName(link.ref), note.path);
			saved.set(link.ref.key, await app.vault.createBinary(path, data));
		}

		await app.vault.process(note, (current) => {
			// Recompute positions on the current text and replace from the end.
			const now = findLinks(current).filter((l) => saved.has(l.ref.key) && l.ref.alias === alias);
			let out = current;
			for (const l of now.reverse()) {
				const file = saved.get(l.ref.key);
				if (!file) continue;
				const alt = l.embed ? l.size || undefined : l.text && l.text !== file.name ? l.text : undefined;
				const md = app.fileManager.generateMarkdownLink(file, note.path, undefined, alt);
				const link = l.embed && !md.startsWith("!") ? `!${md}` : md;
				out = out.slice(0, l.start) + link + out.slice(l.end);
			}
			return out;
		});
		return saved.size - before;
	}

	async restoreNote(note: TFile): Promise<void> {
		const notice = new Notice(t("files.restoring"), 0);
		try {
			const count = await this.restore(note);
			notice.setMessage(count ? t("files.restored", { count }) : t("files.noneInNote"));
		} catch (err) {
			notice.setMessage(t("notice.error", { message: messageOf(err) }));
		}
		window.setTimeout(() => notice.hide(), 6000);
	}

	/** All notes that contain Keyhole links. */
	async notesWithLinks(): Promise<TFile[]> {
		const { vault } = this.ctx.app;
		const notes: TFile[] = [];
		for (const file of vault.getMarkdownFiles()) {
			if ((await vault.cachedRead(file)).includes("keyhole://")) notes.push(file);
		}
		return notes;
	}

	async restoreVault(): Promise<void> {
		const notes = await this.notesWithLinks();
		if (!notes.length) {
			new Notice(t("files.noneInVault"));
			return;
		}
		new ConfirmModal(this.ctx.app, t("files.restoreVault.title"), t("files.restoreVault.text", { count: notes.length }), t("files.restoreVault.confirm"), async () => {
			const notice = new Notice(t("files.restoring"), 0);
			let files = 0;
			const failed: string[] = [];
			for (const [i, note] of notes.entries()) {
				notice.setMessage(t("files.restoringProgress", { done: i + 1, count: notes.length }));
				try {
					files += await this.restore(note);
				} catch (err) {
					failed.push(`${note.basename} (${messageOf(err)})`);
				}
			}
			notice.setMessage(
				t("files.restoredVault", { files, notes: notes.length }) + (failed.length ? ` ${t("move.failed", { list: failed.join(", ") })}` : ""),
			);
			window.setTimeout(() => notice.hide(), failed.length ? 15000 : 8000);
		}).open();
	}

	/** Notes (other than `except`) that link to this file. */
	async usedIn(ref: KeyholeRef, except?: TFile): Promise<TFile[]> {
		// Without the fragment: the same file may be linked under another name.
		const url = formatUrl({ alias: ref.alias, key: ref.key });
		const { vault } = this.ctx.app;
		const out: TFile[] = [];
		for (const file of vault.getMarkdownFiles()) {
			if (file === except) continue;
			if ((await vault.cachedRead(file)).includes(url)) out.push(file);
		}
		return out;
	}

	private async confirmDelete(ref: KeyholeRef, note: TFile): Promise<void> {
		const others = await this.usedIn(ref, note);
		// Other notes here still use it: only this link goes, the file stays unmarked.
		const text = others.length
			? t("files.delete.others", { name: displayName(ref), count: others.length, notes: others.slice(0, 3).map((f) => f.basename).join(", ") })
			: t("files.delete.text", { name: displayName(ref) });
		new ConfirmModal(this.ctx.app, t("files.delete.title"), text, t(others.length ? "files.delete.linkOnly" : "files.delete.confirm"), async () => {
			try {
				// The link goes first: shown again with the link still in it, the file would count
				// as in use and its mark would be taken back at once.
				await this.ctx.app.vault.process(note, (current) => {
					let out = current;
					for (const l of findLinks(current).reverse()) {
						if (l.ref.key === ref.key && l.ref.alias === ref.alias) out = out.slice(0, l.start) + out.slice(l.end);
					}
					return out;
				});
				if (others.length) {
					new Notice(t("files.linkRemoved", { name: displayName(ref) }));
					return;
				}
				await this.markForDeletion(ref.key);
				new Notice(t("files.marked", { name: displayName(ref) }));
			} catch (err) {
				new Notice(t("notice.error", { message: messageOf(err) }));
			}
		}, true).open();
	}

	/**
	 * Marks a file for deletion (see marks.ts). Nothing is deleted or moved: the file stays where
	 * it is until "Delete marked files" deletes it, at least MIN_MARK_DAYS later.
	 */
	async markForDeletion(key: string, backend: StorageBackend = this.ctx.backend()): Promise<void> {
		try {
			await mark(backend, key);
			// Shown here before: that no longer speaks against the mark (see MarkKeeper).
			this.ctx.keeper.markedHere(key);
		} catch (err) {
			if (err instanceof NotAnUploadError) throw new Error(t("marks.notUpload"), { cause: err });
			throw err;
		} finally {
			this.ctx.keeper.forget();
		}
	}

	/**
	 * Deletes the files whose mark is at least `days` old (never fewer than MIN_MARK_DAYS), by
	 * the storage's clock; without one it refuses. `only` limits it to the marks the user
	 * confirmed; `backend` and `prefix` are the ones they were listed from (a settings change
	 * meanwhile must not point the deletion at another storage). A file a note in this vault
	 * links is not deleted: its mark is taken back. Each mark is read once more right before its
	 * file is deleted, so one taken back meanwhile by another device spares the file, also one
	 * written over with a kept mark by a device that may not delete (removed here). A mark in a
	 * later format than this version reads leaves its file alone (see marks.ts). Notes that
	 * sync in or change while this runs are read too, and protect their files from then on.
	 * A few files are handled at a time; `progress` hears of each one done. Failures are
	 * collected, not thrown.
	 */
	async deleteMarked(
		days: number,
		only?: Set<string>,
		backend: StorageBackend = this.ctx.backend(),
		prefix: string = normalizePrefix(this.ctx.settings().keyPrefix),
		progress?: (done: number, count: number) => void,
	): Promise<{ deleted: number; kept: number; failed: string[] }> {
		const failed: string[] = [];
		let deleted = 0;
		let kept = 0;
		const now = await storageNow(backend);
		const due = oldMarks(await listMarks(backend, prefix), now, days).filter((m) => !only || only.has(m.markKey));
		if (due.length) {
			// Watching starts before the notes are read, so no note slips through in between.
			const watch = this.watchLinks();
			try {
				const referenced = await this.referencedKeys();
				/** A note here links the file, also one that arrived a moment ago. Null: stop, a note could not be read. */
				const linked = async (key: string): Promise<boolean | null> => {
					await watch.settle();
					if (watch.error() !== null) return null;
					return referenced.has(key) || watch.keys.has(key);
				};
				let done = 0;
				let stopped = false;
				await runLimited(due, DELETE_CONCURRENCY, async (m) => {
					if (stopped) return;
					try {
						// Asked again after reading the mark: a note may have arrived meanwhile.
						let use = await linked(m.key);
						if (use === false) {
							const state = await markState(backend, m.markKey);
							if (state === "kept") {
								// Taken back by a device that may not delete: tidy up its kept mark.
								await deleteOrGone(backend, m.markKey).catch(() => undefined);
								return;
							}
							if (state === "none") return;
							if (state === "newer") {
								// Written by a later version in a format this one cannot read: its file stays.
								failed.push(`${m.key} (${t("marks.newerFormat")})`);
								return;
							}
							use = await linked(m.key);
						}
						if (use === null) {
							if (!stopped) failed.push(t("marks.stopped", { error: watch.error() ?? "" }));
							stopped = true;
							return;
						}
						if (use) {
							await unmark(backend, m.key);
							kept++;
							return;
						}
						await deleteOrGone(backend, m.key);
						await deleteOrGone(backend, m.markKey);
						deleted++;
					} catch (err) {
						failed.push(`${m.key} (${messageOf(err)})`);
					} finally {
						progress?.(++done, due.length);
					}
				});
			} finally {
				watch.stop();
			}
		}
		// Pointers whose file no longer exists, judged from a fresh listing. Only pointers older
		// than a day: a fresh one may belong to an upload the listing caught half. Removing a
		// pointer costs at worst a later upload its shortcut.
		const fresh = await listOrNothing(backend, prefix);
		const dayAgo = now - DAY_MS;
		const settled = new Set(fresh.filter((o) => o.lastModified > 0 && o.lastModified < dayAgo).map((o) => o.key));
		for (const key of danglingPointers(fresh, prefix).filter((k) => settled.has(k))) {
			try {
				await deleteOrGone(backend, key);
			} catch {
				failed.push(`${key} (${t("marks.pointerLeft")})`);
			}
		}
		this.ctx.keeper.forget();
		return { deleted, kept, failed };
	}

	/** "Delete marked files": shows what would go and asks before deleting anything. */
	async confirmDeleteMarked(): Promise<void> {
		const days = Math.max(MIN_MARK_DAYS, this.ctx.settings().deleteMarkedDays);
		// The storage and prefix this dialog lists; the deletion goes to exactly these.
		const backend = this.ctx.backend();
		const prefix = normalizePrefix(this.ctx.settings().keyPrefix);
		let due: Mark[];
		let sizes: Map<string, number>;
		try {
			const objects = await listOrNothing(backend, prefix);
			due = oldMarks(marksIn(objects, prefix), await storageNow(backend), days);
			sizes = new Map(objects.map((o) => [o.key, o.size]));
		} catch (err) {
			new Notice(t("notice.error", { message: messageOf(err) }));
			return;
		}
		if (!due.length) {
			// Nothing to delete, but pointers whose file is gone are still swept.
			await this.deleteMarked(days, new Set(), backend, prefix).catch(() => undefined);
			new Notice(t("marks.nothingOld", { days }));
			return;
		}
		// Exactly what the dialog announces: a mark that grows old enough meanwhile waits.
		const confirmed = new Set(due.map((m) => m.markKey));
		const size = formatBytes(due.reduce((sum, m) => sum + (sizes.get(m.key) ?? 0), 0));
		const names = due.map((m) => m.key.slice(prefix.length)).sort();
		new ConfirmModal(this.ctx.app, t("marks.confirm.title"), t("marks.confirm.text", { count: due.length, size, days }), t("marks.confirm"), async () => {
			// Settings changed while the dialog was open (a sync, another storage): start over.
			if (this.ctx.backend() !== backend || normalizePrefix(this.ctx.settings().keyPrefix) !== prefix) {
				new Notice(t("marks.settingsChanged"));
				return;
			}
			const notice = new Notice(t("marks.deleting"), 0);
			try {
				const result = await this.deleteMarked(days, confirmed, backend, prefix, (done, count) =>
					notice.setMessage(t("marks.deletingProgress", { done, count })),
				);
				notice.setMessage(
					t("marks.done", { deleted: result.deleted, kept: result.kept }) +
						(result.failed.length ? ` ${t("move.failed", { list: result.failed.join(", ") })}` : ""),
				);
			} catch (err) {
				notice.setMessage(t("notice.error", { message: messageOf(err) }));
			}
			window.setTimeout(() => notice.hide(), 10000);
		}, true, names).open();
	}

	/** Collects the keys all notes and canvases in this vault refer to. */
	async referencedKeys(): Promise<Set<string>> {
		const { vault } = this.ctx.app;
		const keys = new Set<string>();
		// Generous on purpose: this decides what may be removed. Any storage name counts (a link
		// written before the name was changed still means this file), and so do text formats
		// besides notes and canvases.
		const files = vault.getFiles().filter((f) => mayLink(f));
		for (const file of files) {
			for (const key of keysLinkedIn(await vault.cachedRead(file))) keys.add(key);
		}
		return keys;
	}

	/**
	 * Collects the keys of notes that arrive, change or are renamed from now on (a sync while
	 * files are deleted), read by the same rules as `referencedKeys`. `settle` waits for the
	 * notes still being read; `error` tells if one could not be read (a note deleted meanwhile
	 * does not count). Always call `stop`.
	 */
	private watchLinks(): { keys: Set<string>; settle: () => Promise<void>; error: () => string | null; stop: () => void } {
		const { vault } = this.ctx.app;
		const keys = new Set<string>();
		const reading = new Set<Promise<void>>();
		let error: string | null = null;
		const read = (file: TAbstractFile): void => {
			if (!(file instanceof TFile) || !mayLink(file)) return;
			const job: Promise<void> = vault
				.read(file)
				.then(
					(text) => {
						for (const key of keysLinkedIn(text)) keys.add(key);
					},
					(err: unknown) => {
						if (vault.getAbstractFileByPath(file.path)) error ??= messageOf(err);
					},
				)
				.finally(() => reading.delete(job));
			reading.add(job);
		};
		const refs = [vault.on("create", read), vault.on("modify", read), vault.on("rename", (file) => read(file))];
		return {
			keys,
			settle: async () => {
				while (reading.size) await Promise.all([...reading]);
			},
			error: () => error,
			stop: () => {
				for (const ref of refs) vault.offref(ref);
			},
		};
	}

	cleanup(): void {
		new CleanupModal(this.ctx.app, this, this.ctx).open();
	}

	/** How many Keyhole links in this vault use the current storage name, and in how many notes. */
	async linksUsingAlias(): Promise<{ links: number; notes: number }> {
		const { vault } = this.ctx.app;
		const alias = this.ctx.settings().alias;
		let links = 0;
		let notes = 0;
		for (const file of vault.getFiles()) {
			if (file.extension !== "md" && file.extension !== "canvas") continue;
			const text = await vault.cachedRead(file);
			if (!text.includes("keyhole://")) continue;
			const count = findUrls(text).filter((url) => parseUrl(url)?.alias === alias).length;
			if (!count) continue;
			links += count;
			notes++;
		}
		return { links, notes };
	}

	/** Notes and canvases that still link to unencrypted Keyhole files, with those links. */
	async unencryptedLinks(): Promise<{ file: TFile; urls: string[] }[]> {
		const { vault } = this.ctx.app;
		const alias = this.ctx.settings().alias;
		const out: { file: TFile; urls: string[] }[] = [];
		for (const file of vault.getFiles()) {
			if (file.extension !== "md" && file.extension !== "canvas") continue;
			const text = await vault.cachedRead(file);
			if (!text.includes("keyhole://")) continue;
			const urls = findUrls(text).filter((url) => {
				const ref = parseUrl(url);
				return ref !== null && ref.alias === alias && !isEncryptedKey(ref.key);
			});
			if (urls.length) out.push({ file, urls });
		}
		return out;
	}

	/**
	 * Encrypts the files that were uploaded before encryption was turned on: downloads
	 * each one, uploads it again encrypted (as it is, no shrinking) and rewrites the links.
	 * The old copies stay in the storage; "Clean up storage" lists them afterwards.
	 */
	async encryptExisting(): Promise<void> {
		if (!this.ctx.canEncrypt()) {
			new Notice(t("encrypt.notReady"), 8000);
			return;
		}
		const found = await this.unencryptedLinks();
		const total = new Set(found.flatMap((f) => f.urls.map((url) => parseUrl(url)?.key ?? ""))).size;
		if (!total) {
			new Notice(t("encrypt.none"));
			return;
		}
		new ConfirmModal(this.ctx.app, t("encrypt.title"), t("encrypt.text", { count: total, notes: found.length }), t("encrypt.confirm"), async () => {
			const notice = new Notice(t("encrypt.progress", { done: 0, count: total }), 0);
			// One upload per stored file, however many notes link to it.
			const done = new Map<string, KeyholeRef | null>();
			const failed: string[] = [];
			let rewritten = 0;
			for (const { file, urls } of found) {
				const map = new Map<string, string>();
				for (const url of urls) {
					const ref = parseUrl(url);
					if (!ref) continue;
					if (!done.has(ref.key)) {
						try {
							const blob = await this.ctx.resolver.blob(ref);
							const name = displayName(ref);
							const stored = await this.ctx.uploader.store(new File([blob], name, { type: mimeOf(name) }), name, false);
							done.set(ref.key, stored.ref);
						} catch (err) {
							done.set(ref.key, null);
							failed.push(`${displayName(ref)} (${messageOf(err)})`);
						}
						notice.setMessage(t("encrypt.progress", { done: done.size, count: total }));
					}
					const next = done.get(ref.key);
					if (next) map.set(url, formatUrl(next));
				}
				if (!map.size) continue;
				await this.ctx.app.vault.process(file, (text) => {
					const result = rewriteUrls(text, map);
					rewritten += result.replaced;
					return result.text;
				});
			}
			const encrypted = [...done.values()].filter(Boolean).length;
			notice.setMessage(
				t("encrypt.done", { count: encrypted, links: rewritten }) + (failed.length ? ` ${t("move.failed", { list: failed.join(", ") })}` : ""),
			);
			window.setTimeout(() => notice.hide(), 20000);
		}).open();
	}
}

/**
 * Pure: which stored objects no note refers to (and are old enough to be safe to offer).
 * Only objects whose key looks like a Keyhole upload under `prefix` qualify, so files of
 * other apps or other vaults in the same storage are never offered for deletion.
 */
export function findOrphans(
	objects: StoredObject[],
	referenced: Set<string>,
	now: number,
	includeRecent: boolean,
	prefix = "",
	recentlyUsed: Set<string> = new Set(),
): StoredObject[] {
	const cutoff = graceCutoff(now);
	return objects
		.filter((o) => o.key !== TEST_KEY && isUploadKey(o.key, prefix) && !referenced.has(o.key))
		// Linked again recently (see dedup.ts) counts as new: that note may not have synced yet.
		.filter((o) => includeRecent || (o.lastModified > 0 && o.lastModified < cutoff && !recentlyUsed.has(o.key)))
		.sort((a, b) => b.size - a.size);
}

class FileModal extends Modal {
	constructor(
		app: App,
		private readonly actions: FileActions,
		private readonly renderer: Renderer,
		private readonly ref: KeyholeRef,
		private readonly note: TFile | null,
	) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass("keyhole-file-modal");
		// iOS draws canvases of PDFs in the note through the modal; hide them while it is open.
		activeDocument.body.addClass("keyhole-modal-open");
		this.setTitle(displayName(this.ref));
		this.renderer.renderStandalone(this.contentEl.createDiv({ cls: "keyhole-file-modal-body" }), this.ref);
		const buttons = new Setting(this.contentEl);
		// PDFs and other files bring their own download button.
		const kind = kindOf(typeName(this.ref));
		if (kind === "image" || kind === "audio" || kind === "video") {
			buttons.addButton((b) => b.setButtonText(t("render.download")).onClick(() => void this.renderer.download(this.ref)));
		}
		buttons.addButton((b) => b.setButtonText(t("files.copyLink")).onClick(() => void this.actions.copyLink(this.ref)));
		if (this.note) {
			const note = this.note;
			buttons.addButton((b) =>
				b.setButtonText(t("files.restore")).onClick(async () => {
					this.close();
					try {
						const count = await this.actions.restore(note, [this.ref]);
						new Notice(count ? t("files.restored", { count }) : t("files.noneInNote"));
					} catch (err) {
						new Notice(t("notice.error", { message: messageOf(err) }));
					}
				}),
			);
		}
	}

	onClose(): void {
		activeDocument.body.removeClass("keyhole-modal-open");
		this.contentEl.empty();
	}
}

export class ConfirmModal extends Modal {
	constructor(
		app: App,
		private readonly heading: string,
		private readonly text: string,
		private readonly confirmText: string,
		private readonly onConfirm: () => void | Promise<void>,
		private readonly danger = false,
		/** Shown as a scrollable list below the text, e.g. the files about to be deleted. */
		private readonly items: string[] = [],
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle(this.heading);
		this.contentEl.createEl("p", { text: this.text });
		if (this.items.length) {
			const list = this.contentEl.createEl("ul", { cls: "keyhole-confirm-list" });
			for (const item of this.items) list.createEl("li", { text: item });
		}
		new Setting(this.contentEl)
			.addButton((b) => b.setButtonText(t("common.cancel")).onClick(() => this.close()))
			.addButton((b) => {
				b.setButtonText(this.confirmText).onClick(() => {
					this.close();
					void this.onConfirm();
				});
				if (this.danger) b.setDestructive();
				else b.setCta();
			});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

class CleanupModal extends Modal {
	private objects: StoredObject[] = [];
	/** Files marked for deletion already (they are not offered again). */
	private marked = new Set<string>();
	/** The storage the list was read from; marks go there only. */
	private listedFrom: StorageBackend | null = null;
	private referenced = new Set<string>();
	private recentlyUsed = new Set<string>();
	private includeRecent = false;
	private readonly selected = new Set<string>();

	constructor(
		app: App,
		private readonly actions: FileActions,
		private readonly ctx: FilesContext,
	) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass("keyhole-cleanup-modal");
		this.setTitle(t("cleanup.title"));
		this.contentEl.createEl("p", { text: t("cleanup.searching") });
		void this.load();
	}

	private async load(): Promise<void> {
		try {
			const prefix = normalizePrefix(this.ctx.settings().keyPrefix);
			this.listedFrom = this.ctx.backend();
			[this.objects, this.referenced] = await Promise.all([
				this.listedFrom.list(prefix),
				this.actions.referencedKeys(),
			]);
			try {
				this.recentlyUsed = await recentlyUsedKeys(this.listedFrom, this.objects, prefix, graceCutoff(Date.now()));
			} catch (err) {
				throw new Error(t("cleanup.indexUnreadable", { error: messageOf(err) }), { cause: err });
			}
			this.marked = new Set(marksIn(this.objects, prefix).map((m) => m.key));
			// Marked elsewhere but linked here: needed after all, take the marks back.
			for (const key of [...this.marked].filter((k) => this.referenced.has(k))) {
				if (await unmark(this.listedFrom, key).catch(() => false)) this.marked.delete(key);
			}
			this.render();
		} catch (err) {
			this.contentEl.empty();
			this.contentEl.createEl("p", { cls: "keyhole-status-error", text: messageOf(err) });
		}
	}

	private render(): void {
		const { contentEl } = this;
		contentEl.empty();
		const prefix = normalizePrefix(this.ctx.settings().keyPrefix);
		const orphans = findOrphans(this.objects, this.referenced, Date.now(), this.includeRecent, prefix, this.recentlyUsed).filter((o) => !this.marked.has(o.key));
		for (const key of [...this.selected]) if (!orphans.some((o) => o.key === key)) this.selected.delete(key);

		contentEl.createEl("p", {
			text: t("cleanup.summary", {
				total: this.objects.filter((o) => isUploadKey(o.key, prefix)).length,
				used: this.objects.filter((o) => this.referenced.has(o.key)).length,
				orphans: findOrphans(this.objects, this.referenced, Date.now(), true, prefix).filter((o) => !this.marked.has(o.key)).length,
			}),
		});
		contentEl.createEl("p", { cls: "setting-item-description", text: t("cleanup.explain", { days: CLEANUP_GRACE_DAYS }) });
		this.renderMarked(contentEl);

		new Setting(contentEl).setName(t("cleanup.includeRecent", { days: CLEANUP_GRACE_DAYS })).addToggle((tg) =>
			tg.setValue(this.includeRecent).onChange((v) => {
				this.includeRecent = v;
				this.render();
			}),
		);

		if (!orphans.length) {
			const recent = this.includeRecent ? 0 : findOrphans(this.objects, this.referenced, Date.now(), true, prefix, this.recentlyUsed).filter((o) => !this.marked.has(o.key)).length;
			contentEl.createEl("p", {
				text: recent ? t("cleanup.onlyRecent", { count: recent, days: CLEANUP_GRACE_DAYS }) : t("cleanup.nothing"),
			});
			return;
		}

		const list = contentEl.createDiv({ cls: "keyhole-cleanup-list" });
		for (const o of orphans) {
			const row = list.createEl("label", { cls: "keyhole-cleanup-row" });
			const box = row.createEl("input", { attr: { type: "checkbox" } });
			box.checked = this.selected.has(o.key);
			box.addEventListener("change", () => {
				if (box.checked) this.selected.add(o.key);
				else this.selected.delete(o.key);
				this.updateButton();
			});
			row.createSpan({ cls: "keyhole-cleanup-name", text: o.key });
			row.createSpan({
				cls: "keyhole-cleanup-meta",
				text: `${formatBytes(o.size)}${o.lastModified ? ` · ${new Date(o.lastModified).toLocaleDateString()}` : ""}`,
			});
		}

		const actions = new Setting(contentEl);
		actions.addButton((b) =>
			b.setButtonText(t("cleanup.selectAll")).onClick(() => {
				orphans.forEach((o) => this.selected.add(o.key));
				this.render();
			}),
		);
		actions.addButton((b) => {
			this.deleteButton = b.buttonEl;
			b.setDestructive().onClick(() => void this.deleteSelected());
		});
		this.updateButton();
	}

	private deleteButton: HTMLButtonElement | null = null;

	/** One line about the files marked for deletion, with a way to delete the old ones. */
	private renderMarked(contentEl: HTMLElement): void {
		if (!this.marked.size) return;
		const size = formatBytes(this.objects.filter((o) => this.marked.has(o.key)).reduce((sum, o) => sum + o.size, 0));
		new Setting(contentEl)
			.setName(t("marks.summary", { count: this.marked.size, size }))
			.setDesc(t("marks.summary.desc", { days: Math.max(MIN_MARK_DAYS, this.ctx.settings().deleteMarkedDays) }))
			.addButton((b) =>
				b.setButtonText(t("settings.marks.delete")).onClick(() => {
					this.close();
					void this.actions.confirmDeleteMarked();
				}),
			);
	}

	private updateButton(): void {
		if (!this.deleteButton) return;
		const bytes = this.objects.filter((o) => this.selected.has(o.key)).reduce((s, o) => s + o.size, 0);
		this.deleteButton.setText(t("cleanup.mark", { count: this.selected.size, size: formatBytes(bytes) }));
		this.deleteButton.disabled = this.selected.size === 0;
	}

	private async deleteSelected(): Promise<void> {
		const keys = [...this.selected];
		if (!keys.length) return;
		const days = Math.max(MIN_MARK_DAYS, this.ctx.settings().deleteMarkedDays);
		new ConfirmModal(this.app, t("cleanup.confirm.title"), t("cleanup.confirm.text", { count: keys.length, days }), t("cleanup.confirm"), async () => {
			// Settings changed while the dialog was open (a sync, another storage): start over.
			const backend = this.ctx.backend();
			if (backend !== this.listedFrom) {
				new Notice(t("marks.settingsChanged"));
				this.close();
				return;
			}
			const notice = new Notice(t("cleanup.marking", { count: keys.length }), 0);
			let marked = 0;
			const failed: string[] = [];
			// The dialog may have been open for a while: ask the storage and the notes again and
			// only mark what is still unused and old enough now. (A file marked by mistake is
			// harmless: it stays in place, and showing it anywhere takes the mark back.)
			const prefix = normalizePrefix(this.ctx.settings().keyPrefix);
			let still: Set<string>;
			try {
				const [objects, referenced] = await Promise.all([backend.list(prefix), this.actions.referencedKeys()]);
				const recentlyUsed = await recentlyUsedKeys(backend, objects, prefix, graceCutoff(Date.now()));
				still = new Set(findOrphans(objects, referenced, Date.now(), this.includeRecent, prefix, recentlyUsed).map((o) => o.key));
			} catch (err) {
				notice.setMessage(t("notice.error", { message: messageOf(err) }));
				window.setTimeout(() => notice.hide(), 8000);
				return;
			}
			for (const key of keys) {
				if (!still.has(key)) continue;
				try {
					await this.actions.markForDeletion(key, backend);
					marked++;
				} catch (err) {
					failed.push(`${key} (${messageOf(err)})`);
				}
			}
			notice.setMessage(t("cleanup.marked", { count: marked }) + (failed.length ? ` ${t("move.failed", { list: failed.join(", ") })}` : ""));
			window.setTimeout(() => notice.hide(), 8000);
			this.selected.clear();
			// List again: the counts and the line about marked files change.
			await this.load();
		}, true).open();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** A listing, or nothing where the folder does not exist yet (WebDAV answers 404). */
async function listOrNothing(backend: StorageBackend, prefix: string): Promise<StoredObject[]> {
	try {
		return await backend.list(prefix);
	} catch (err) {
		if ((err as { status?: number }).status === 404) return [];
		throw err;
	}
}

/**
 * The storage's clock. The age of a mark is counted by it only: a device clock that is off
 * would make a fresh mark look old. Without the storage's time this throws.
 */
async function storageNow(backend: StorageBackend): Promise<number> {
	const now = await backend.serverTime?.().catch(() => null);
	if (typeof now !== "number") throw new Error(t("marks.noClock"));
	return now;
}

/** Deletes an object; one that is gone already (404) counts as deleted. */
async function deleteOrGone(backend: StorageBackend, key: string): Promise<void> {
	try {
		await backend.delete(key);
	} catch (err) {
		if ((err as { status?: number }).status !== 404) throw err;
	}
}

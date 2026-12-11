import { Menu, Modal, Notice, Setting, TFile, type App } from "obsidian";
import { t } from "./i18n";
import { displayName, encryptedId, keysLinkedIn, findLinks, formatUrl, isEncryptedKey, isUploadKey, markdownEmbed, normalizePrefix, parseUrl, typeName, type KeyholeRef } from "./link";
import { findUrls, formatBytes, rewriteUrls } from "./migrate-rules";
import { mimeOf } from "./mime";
import type { Uploader } from "./upload";
import { kindOf } from "./mime";
import { messageOf, type Renderer } from "./render";
import type { Resolver } from "./resolver";
import type { KeyholeSettings } from "./settings";
import { sizeWithin, TEST_KEY, type StorageBackend, type StoredObject } from "./storage/backend";
import { danglingPointers, dropPointers, exists, recentlyUsedKeys, tagOf } from "./dedup";
import { sha256Hex } from "./crypto";
import { decrypt, objectId } from "./e2e/format";
import { listTrash, moveToTrash, planTrash, relocate, TooLargeToCopyError, trashEntries, trashPrefixFor, type TrashEntry, type TrashHealer } from "./trash";

export interface FilesContext {
	app: App;
	settings: () => KeyholeSettings;
	backend: () => StorageBackend;
	resolver: Resolver;
	renderer: Renderer;
	uploader: Uploader;
	/** Encryption is on and this device has the vault's key. */
	canEncrypt: () => boolean;
	/** Brings missing files back from the trash; told to forget its caches when the trash changes. */
	healer: TrashHealer;
	saveSettings: () => Promise<void>;
	/** The vault's encryption key for reading; rejects if this device has none. */
	readKey: () => Promise<Uint8Array<ArrayBuffer>>;
	/** Copying a file through this device is refused above this size (phones). */
	maxDeviceCopyBytes: () => number;
}

/** What a running removal sees of notes arriving meanwhile (see FileActions.watchingLinks). */
export interface LinkWatch {
	/** Resolves once arriving notes are read; throws if one could not be read. */
	settled: () => Promise<void>;
	/** True if no note is being read and none failed: safe to remove right now. */
	quiet: () => boolean;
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

/** Leftovers are only verified (and removed) up to this size; larger ones are kept. */
const VERIFY_MAX_BYTES = 50 * 1024 * 1024;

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
		const trash = this.ctx.settings().trashEnabled;
		const text =
			t(trash ? "files.delete.trashText" : "files.delete.text", { name: displayName(ref) }) +
			(others.length
				? ` ${t(trash ? "files.delete.othersTrash" : "files.delete.others", { count: others.length, notes: others.slice(0, 3).map((f) => f.basename).join(", ") })}`
				: "");
		new ConfirmModal(this.ctx.app, t(trash ? "files.delete.trashTitle" : "files.delete.title"), text, t(trash ? "cleanup.confirm.trash" : "files.delete.confirm"), async () => {
			try {
				const leftovers = await this.removeFromStorage(ref.key);
				if (leftovers.length) new Notice(t("files.pointerLeft", { list: leftovers.join(", ") }), 10000);
				await this.ctx.resolver.invalidate(ref);
				await this.ctx.app.vault.process(note, (current) => {
					let out = current;
					for (const l of findLinks(current).reverse()) {
						if (l.ref.key === ref.key && l.ref.alias === ref.alias) out = out.slice(0, l.start) + out.slice(l.end);
					}
					return out;
				});
				new Notice(t(trash ? "files.trashed" : "files.deleted", { name: displayName(ref) }));
			} catch (err) {
				new Notice(t("notice.error", { message: messageOf(err) }));
			}
		}, true).open();
	}

	/** Moves a file to the trash, or deletes it right away if the trash is turned off. */
	async removeFromStorage(key: string): Promise<string[]> {
		const settings = this.ctx.settings();
		const backend = this.ctx.backend();
		const leftovers: string[] = [];
		try {
			if (settings.trashEnabled) {
				// The day comes from the storage's clock if it tells it: a device with a clock far
				// behind must not file a fresh entry under a day long past.
				const now = (await backend.serverTime?.().catch(() => null)) ?? Date.now();
				// The pointer stays while the file is in the trash: a new upload of it brings it back.
				await moveToTrash(backend, key, normalizePrefix(settings.keyPrefix), now, this.ctx.maxDeviceCopyBytes());
			} else {
				await backend.delete(key);
				leftovers.push(...(await dropPointers(backend, key, [settings.keyPrefix, trashPrefixFor(key, settings.keyPrefix)])));
			}
		} catch (err) {
			// Already gone (another device removed it, or the answer to an earlier try was lost): done.
			// Servers report that differently (404, rclone 403), so ask whether it is still there.
			if (await exists(backend, key).catch(() => true)) {
				if (err instanceof TooLargeToCopyError) {
					throw new Error(t("trash.tooLarge", { size: Number.isFinite(err.bytes) ? formatBytes(err.bytes) : "?" }), { cause: err });
				}
				throw err;
			}
			// Without the trash the file is gone for good, however that happened: its pointers go.
			if (!settings.trashEnabled) leftovers.push(...(await dropPointers(backend, key, [settings.keyPrefix, trashPrefixFor(key, settings.keyPrefix)])));
		} finally {
			this.ctx.healer.forget();
		}
		return leftovers;
	}

	/**
	 * What is in this vault's trash: under the current key prefix. Files trashed under an
	 * earlier prefix stay where they are (they still come back on their own when needed);
	 * emptying never reaches into another prefix, which may belong to another vault.
	 */
	async trashContents(): Promise<TrashEntry[]> {
		return listTrash(this.ctx.backend(), normalizePrefix(this.ctx.settings().keyPrefix));
	}

	/**
	 * Deletes files from the trash for good: those older than `minDays` (0: all). Files that
	 * anything in this vault links are put back instead, and copies whose file is back in place
	 * but differs are kept (unless emptied by hand). Failures are collected, not thrown.
	 */
	async emptyTrash(minDays: number): Promise<{ removed: number; restored: number; failed: string[]; kept: string[] }> {
		const backend = this.ctx.backend();
		const failed: string[] = [];
		const kept: string[] = [];
		let restored = 0;
		let removed = 0;
		const referenced = await this.referencedKeys();
		for (const prefix of [normalizePrefix(this.ctx.settings().keyPrefix)]) {
			const objects = await this.listOrNothing(prefix);
			const entries = trashEntries(objects, prefix);
			const inTrash = new Set(entries.map((e) => e.key));
			// Sizes in place; unknown ones as NaN, so no decision rests on them.
			const inPlace = new Map(objects.filter((o) => !inTrash.has(o.key)).map((o) => [o.key, o.sizeKnown === false ? Number.NaN : o.size]));
			// The storage's clock, if it tells it: a device clock far ahead must not make fresh
			// entries look old enough to delete.
			const now = (await backend.serverTime?.().catch(() => null)) ?? Date.now();
			const plan = planTrash(entries, referenced, inPlace, now, minDays);
			kept.push(...plan.conflicts.map((e) => `${e.original} (${t("trash.conflict")})`));
			kept.push(...plan.sizeUnknown.map((e) => `${e.original} (${t("trash.sizeUnknown")})`));

			const notBack = new Set<string>();
			for (const e of plan.restore) {
				try {
					await relocate(backend, e.key, e.original, "copy", this.ctx.maxDeviceCopyBytes());
					restored++;
				} catch (err) {
					// 409: something is in place already, which is all a restore wants.
					if ((err as { status?: number }).status === 409) continue;
					notBack.add(e.original);
					failed.push(`${e.original} (${messageOf(err)})`);
				}
			}

			// A link may have arrived (sync) while the trash was listed: look once more right
			// before deleting anything for good.
			const latest = await this.referencedKeys();
			// And keep listening while deleting: a note may still arrive between two deletions.
			removed += await this.watchingLinks(latest, (watch) =>
				this.removeCopies({ prefix, entries, candidates: plan.remove, notBack, inPlace, latest, watch, failed, kept }),
			);

			// Pointers whose file no longer exists anywhere (in place or in the trash) go too,
			// judged from a fresh listing: files were put back and copies removed meanwhile.
			for (const key of danglingPointers(await this.listOrNothing(prefix), prefix, [])) {
				try {
					await backend.delete(key);
				} catch (err) {
					// 404: removed a moment ago (above, or by another device). Only other errors count.
					if ((err as { status?: number }).status !== 404) failed.push(`${key} (${t("trash.pointerLeft")})`);
				}
			}
		}
		this.ctx.healer.forget();
		return { removed, restored, failed, kept };
	}

	/**
	 * Deletes trash copies for good, one by one, re-checking each against the storage and the
	 * links (which keep arriving in `latest`), then drops the pointers of files gone for good.
	 * A copy a linked file was just put back from is left for the next run: deleting it in the
	 * same run raced with another device moving the file back under the same key.
	 */
	private async removeCopies(run: {
		prefix: string;
		entries: TrashEntry[];
		candidates: TrashEntry[];
		notBack: Set<string>;
		inPlace: Map<string, number>;
		latest: Set<string>;
		/** The vault watcher: settle arriving notes, and whether it is quiet right now. */
		watch: LinkWatch;
		failed: string[];
		kept: string[];
	}): Promise<number> {
		const backend = this.ctx.backend();
		const gone = new Set<string>();
		let removed = 0;
		for (const e of run.candidates) {
			// An older copy of a file whose newest copy did not come back stays.
			if (run.notBack.has(e.original)) continue;
			// First let arriving notes be read, then check, then delete at once: any waiting
			// between the check and the delete would let another device change what was checked.
			await run.watch.settled();
			// Whenever the decision rests on the file being in place (a leftover) or on nobody
			// linking it, ask the storage again right now: another device may have moved the
			// file into this very copy meanwhile, making it the last one.
			const checked = run.inPlace.has(e.original) || run.latest.has(e.original);
			if (checked) {
				const there = await exists(backend, e.original).catch(() => false);
				if (!there) continue;
				// The file is in place. This copy goes only if that file is provably intact
				// (its content matches its name); otherwise this copy may be the good one.
				if (!(await this.intact(e.original))) {
					run.kept.push(`${e.original} (${t("trash.conflict")})`);
					continue;
				}
			}
			// A note that arrived (or is still being read) during the checks keeps this copy.
			if (!run.watch.quiet() || (!checked && run.latest.has(e.original))) continue;
			try {
				await backend.delete(e.key);
				removed++;
				gone.add(e.key);
			} catch (err) {
				// 404: gone already (moved back by an atomic restore, or by another device).
				if ((err as { status?: number }).status === 404) gone.add(e.key);
				else run.failed.push(`${e.original} (${messageOf(err)})`);
			}
		}
		// A note that arrived unreadable after the last candidate is reported too (it throws).
		await run.watch.settled();
		// Files gone for good (no copy left in the trash, none in place): their pointers go.
		const keptCopies = new Set(run.entries.filter((e) => !gone.has(e.key)).map((e) => e.original));
		for (const original of new Set(run.entries.filter((e) => gone.has(e.key)).map((e) => e.original))) {
			if (keptCopies.has(original) || (await exists(backend, original).catch(() => true))) continue;
			for (const key of await dropPointers(backend, original, [run.prefix])) run.failed.push(`${key} (${t("trash.pointerLeft")})`);
		}
		return removed;
	}

	/**
	 * Whether the stored file at `key` is provably the file its name stands for: the hash of
	 * its bytes (plain) or the keyed hash of its decrypted content (encrypted) matches the id
	 * in the key. Larger files and encrypted files without the key on this device count as
	 * not provable, so a copy of them in the trash is kept.
	 */
	private async intact(key: string): Promise<boolean> {
		const tag = tagOf(key);
		if (!tag) return false;
		const backend = this.ctx.backend();
		if (!sizeWithin((await backend.list(key).catch(() => [])).find((o) => o.key === key), VERIFY_MAX_BYTES)) return false;
		try {
			const data = await backend.get(key);
			if (!isEncryptedKey(key)) return (await sha256Hex(data)).startsWith(tag);
			const vaultKey = await this.ctx.readKey();
			const id = encryptedId(key);
			return id !== null && (await objectId(vaultKey, await sha256Hex(await decrypt(vaultKey, data)))) === id;
		} catch {
			return false;
		}
	}

	private async listOrNothing(prefix: string): Promise<StoredObject[]> {
		try {
			return await this.ctx.backend().list(prefix);
		} catch (err) {
			if ((err as { status?: number }).status === 404) return [];
			throw err;
		}
	}

	/** "Empty trash" by hand: shows what is there and asks before deleting anything for good. */
	async confirmEmptyTrash(): Promise<void> {
		let entries: TrashEntry[];
		try {
			entries = await this.trashContents();
		} catch (err) {
			new Notice(t("notice.error", { message: messageOf(err) }));
			return;
		}
		if (!entries.length) {
			// Nothing to delete, but pointers left behind by earlier deletes are still swept.
			await this.emptyTrash(0).catch(() => undefined);
			new Notice(t("trash.nothing"));
			return;
		}
		const size = formatBytes(entries.reduce((sum, e) => sum + e.size, 0));
		new ConfirmModal(this.ctx.app, t("trash.confirm.title"), t("trash.confirm.text", { count: entries.length, size }), t("trash.confirm"), async () => {
			const notice = new Notice(t("trash.emptying"), 0);
			try {
				const result = await this.emptyTrash(0);
				const problems = [...result.kept, ...result.failed];
				notice.setMessage(
					t("trash.done", { removed: result.removed, restored: result.restored }) +
						(problems.length ? ` ${t("move.failed", { list: problems.join(", ") })}` : ""),
				);
			} catch (err) {
				notice.setMessage(t("notice.error", { message: messageOf(err) }));
			}
			window.setTimeout(() => notice.hide(), 10000);
		}, true).open();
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
	 * Keys linked by notes that change while `run` works (a sync bringing in a note during a
	 * long emptying). They join `into` as they arrive, so a file linked meanwhile is spared.
	 */
	async watchingLinks<T>(into: Set<string>, run: (watch: LinkWatch) => Promise<T>): Promise<T> {
		const { vault } = this.ctx.app;
		const pending = new Set<Promise<void>>();
		let unreadable: string | null = null;
		const read = (file: unknown) => {
			if (!(file instanceof TFile) || !mayLink(file)) return;
			const reading: Promise<void> = vault.cachedRead(file).then(
				(text) => keysLinkedIn(text).forEach((k) => into.add(k)),
				() => {
					// A note that arrived but cannot be read may link anything: stop deciding.
					unreadable = file.path;
				},
			);
			pending.add(reading);
			void reading.finally(() => pending.delete(reading));
		};
		// Callers wait for this before each decision, so a note that just arrived is read first.
		// It throws if a note could not be read: nothing more may be removed then.
		const settled = async () => {
			while (pending.size) await Promise.all([...pending]);
			if (unreadable !== null) throw new Error(t("trash.noteUnreadable", { path: unreadable }));
		};
		const refs = [vault.on("modify", read), vault.on("create", read), vault.on("rename", read)];
		try {
			// quiet(): nothing is being read and nothing failed. Checked right before a removal,
			// with no waiting in between: if a note is still being read, the file stays this run.
			return await run({ settled, quiet: () => pending.size === 0 && unreadable === null });
		} finally {
			for (const ref of refs) vault.offref(ref);
		}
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
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle(this.heading);
		this.contentEl.createEl("p", { text: this.text });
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
			[this.objects, this.referenced] = await Promise.all([
				this.ctx.backend().list(prefix),
				this.actions.referencedKeys(),
			]);
			try {
				this.recentlyUsed = await recentlyUsedKeys(this.ctx.backend(), this.objects, prefix, graceCutoff(Date.now()));
			} catch (err) {
				throw new Error(t("cleanup.indexUnreadable", { error: messageOf(err) }), { cause: err });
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
		const orphans = findOrphans(this.objects, this.referenced, Date.now(), this.includeRecent, prefix, this.recentlyUsed);
		for (const key of [...this.selected]) if (!orphans.some((o) => o.key === key)) this.selected.delete(key);

		contentEl.createEl("p", {
			text: t("cleanup.summary", {
				total: this.objects.filter((o) => isUploadKey(o.key, prefix)).length,
				used: this.objects.filter((o) => this.referenced.has(o.key)).length,
				orphans: findOrphans(this.objects, this.referenced, Date.now(), true, prefix).length,
			}),
		});
		const note = contentEl.createEl("p", { cls: "setting-item-description", text: t("cleanup.explain", { days: CLEANUP_GRACE_DAYS }) });
		if (!prefix) note.appendText(` ${t("cleanup.noPrefix")}`);
		this.renderTrash(contentEl);

		new Setting(contentEl).setName(t("cleanup.includeRecent", { days: CLEANUP_GRACE_DAYS })).addToggle((tg) =>
			tg.setValue(this.includeRecent).onChange((v) => {
				this.includeRecent = v;
				this.render();
			}),
		);

		if (!orphans.length) {
			const recent = this.includeRecent ? 0 : findOrphans(this.objects, this.referenced, Date.now(), true, prefix, this.recentlyUsed).length;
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

	/** Whether a pointer leading to `key` was rewritten within the grace period (a fresh reuse). */
	private async linkedAgainRecently(key: string, prefix: string): Promise<boolean> {
		const tag = tagOf(key);
		if (!tag) return false;
		const backend = this.ctx.backend();
		const cutoff = graceCutoff(Date.now());
		// If the pointers cannot be read, assume it was linked again: leave the file alone.
		// No index folder at all (404, WebDAV) just means nothing was ever deduplicated.
		let listed: StoredObject[];
		try {
			listed = await backend.list(`${prefix}index/`);
		} catch (err) {
			if ((err as { status?: number }).status === 404) return false;
			return true;
		}
		const pointers = listed.filter(
			(o) => o.key.endsWith(`-${tag}`) && (o.lastModified === 0 || o.lastModified >= cutoff),
		);
		return (await recentlyUsedKeys(backend, pointers, prefix, cutoff).catch(() => new Set([key]))).has(key);
	}

	/** One line about the trash, with a way to empty it. */
	private renderTrash(contentEl: HTMLElement): void {
		const prefix = normalizePrefix(this.ctx.settings().keyPrefix);
		const entries = trashEntries(this.objects, prefix);
		if (!entries.length) return;
		const size = formatBytes(entries.reduce((sum, o) => sum + o.size, 0));
		new Setting(contentEl)
			.setName(t("trash.summary", { count: entries.length, size }))
			.setDesc(t("trash.summary.desc"))
			.addButton((b) => b.setButtonText(t("settings.trash.empty")).onClick(() => {
				this.close();
				void this.actions.confirmEmptyTrash();
			}));
	}

	private updateButton(): void {
		if (!this.deleteButton) return;
		const bytes = this.objects.filter((o) => this.selected.has(o.key)).reduce((s, o) => s + o.size, 0);
		const label = this.ctx.settings().trashEnabled ? "cleanup.trash" : "cleanup.delete";
		this.deleteButton.setText(t(label, { count: this.selected.size, size: formatBytes(bytes) }));
		this.deleteButton.disabled = this.selected.size === 0;
	}

	private async deleteSelected(): Promise<void> {
		const keys = [...this.selected];
		if (!keys.length) return;
		const trash = this.ctx.settings().trashEnabled;
		const confirmText = t(trash ? "cleanup.confirm.trashText" : "cleanup.confirm.text", { count: keys.length });
		const confirmButton = t(trash ? "cleanup.confirm.trash" : "files.delete.confirm");
		new ConfirmModal(this.app, t(trash ? "cleanup.confirm.trashTitle" : "cleanup.confirm.title"), confirmText, confirmButton, async () => {
			const notice = new Notice(t(trash ? "cleanup.trashing" : "cleanup.deleting", { count: keys.length }), 0);
			let deleted = 0;
			const failed: string[] = [];
			// The dialog may have been open for a while: ask the storage and the notes again and
			// only remove what is still unused and old enough now.
			const prefix = normalizePrefix(this.ctx.settings().keyPrefix);
			let still: Set<string>;
			try {
				const [objects, referenced] = await Promise.all([this.ctx.backend().list(prefix), this.actions.referencedKeys()]);
				const recentlyUsed = await recentlyUsedKeys(this.ctx.backend(), objects, prefix, graceCutoff(Date.now()));
				still = new Set(findOrphans(objects, referenced, Date.now(), this.includeRecent, prefix, recentlyUsed).map((o) => o.key));
			} catch (err) {
				notice.setMessage(t("notice.error", { message: messageOf(err) }));
				window.setTimeout(() => notice.hide(), 8000);
				return;
			}
			// Notes arriving while files are moved still count.
			const linked = new Set<string>();
			await this.actions.watchingLinks(linked, async (watch) => {
			// Notes that arrived are read completely right before each removal (after every other
			// check, which takes time); a note that cannot be read stops the run.
			for (const key of keys) {
				if (!still.has(key) || linked.has(key)) continue;
				// First let arriving notes be read (an unreadable one stops the run) …
				try {
					await watch.settled();
				} catch (err) {
					failed.push(messageOf(err));
					break;
				}
				try {
					// … then check for a fresh re-link (another device rewrote its pointer) …
					if (!this.includeRecent && (await this.linkedAgainRecently(key, prefix))) continue;
					// … then remove at once, unless a note arrived meanwhile: no waiting in between.
					if (!watch.quiet() || linked.has(key)) continue;
					const leftovers = await this.actions.removeFromStorage(key);
					failed.push(...leftovers.map((k) => `${k} (${t("trash.pointerLeft")})`));
					await this.ctx.resolver.invalidate({ alias: this.ctx.settings().alias, key });
					deleted++;
				} catch (err) {
					failed.push(`${key} (${messageOf(err)})`);
				}
			}
			// Also report a note that arrived unreadable after the last file.
			await watch.settled().catch((err: unknown) => failed.push(messageOf(err)));
			});
			notice.setMessage(t(trash ? "cleanup.trashed" : "cleanup.done", { count: deleted }) + (failed.length ? ` ${t("move.failed", { list: failed.join(", ") })}` : ""));
			window.setTimeout(() => notice.hide(), 8000);
			this.selected.clear();
			// List again: the trash line and the counts change with what was moved.
			await this.load();
		}, true).open();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

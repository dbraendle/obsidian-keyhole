/**
 * Deleting from the storage, in two steps.
 *
 * No device can ever know for sure that a file is no longer needed: another device may not
 * have synced for weeks, a folder may be left out of sync on a phone, and scripts write notes
 * while Obsidian is closed. So removing a file (clean-up, or the menu on a file in a note)
 * never deletes it and never moves it. It only marks it: a small file
 * `{prefix}removed/{yyyy}-{mm}-{name}` next to the uploads, for the upload
 * `{prefix}{yyyy}/{mm}/{name}`. The file itself stays where it is, so every link keeps
 * working, also on devices with older versions.
 *
 * A mark is taken back as soon as anything shows that the file is still needed: a device
 * displays it, an upload stores or reuses it, or a note on the device that deletes links it.
 * "Delete marked files" deletes only files whose mark is at least N days old (never fewer than
 * MIN_MARK_DAYS). The age comes from the storage: the date it gave the mark when it was
 * written, compared with the storage's clock.
 *
 * Only Keyhole uploads are marked (their key has the shape `{prefix}{yyyy}/{mm}/{name}`).
 * A mark's name can never be an upload key: it lies in `removed/`, one level above where
 * uploads put their month folders, and starts with `<yyyy>-`, not with hex digits.
 */
import { isUploadKey, isValidKey, normalizePrefix } from "./link";
import type { StorageBackend, StoredObject } from "./storage/backend";

/** The folder (under the key prefix) that holds the marks. */
export const MARK_FOLDER = "removed/";
/** "Delete marked files" never deletes a file marked fewer than this many days ago. */
export const MIN_MARK_DAYS = 30;
const DAY_MS = 24 * 3600 * 1000;
/** How long a device trusts its list of marks before asking the storage again. */
const LISTING_TTL_MS = 10 * 60 * 1000;
/** After a failed listing (offline), how long before trying again. */
const FAILED_LISTING_TTL_MS = 60 * 1000;
const MARK_HEADER = "keyhole-removed-v1";
const NAME = "[0-9a-f]{16}-[A-Za-z0-9._-]+|[0-9a-f]{32}\\.khe";
const UPLOAD_RE = new RegExp(`^(.*?)(\\d{4})/(\\d{2})/(${NAME})$`);
const MARK_RE = new RegExp(`^removed/(\\d{4})-(\\d{2})-(${NAME})$`);

export interface Mark {
	/** The marked file. */
	key: string;
	/** Where its mark lies. */
	markKey: string;
	/** When the storage wrote the mark (ms); 0 if it did not tell. */
	markedAt: number;
}

/** The file is not a Keyhole upload (a hand-written key): Keyhole leaves it alone. */
export class NotAnUploadError extends Error {
	constructor(readonly key: string) {
		super(`Not a Keyhole upload: ${key}`);
		this.name = "NotAnUploadError";
	}
}

/** The prefix a Keyhole upload was made with (from its key), or the given one for other keys. */
export function uploadPrefixOf(key: string, fallback: string): string {
	const m = UPLOAD_RE.exec(key);
	return m ? (m[1] ?? "") : normalizePrefix(fallback);
}

/** Where the mark of an upload lies (next to it, under its own prefix); null for other keys. */
export function markKeyOf(key: string): string | null {
	const m = UPLOAD_RE.exec(key);
	if (!m || !isValidKey(key)) return null;
	const [, prefix = "", yyyy = "", mm = "", name = ""] = m;
	return `${prefix}${MARK_FOLDER}${yyyy}-${mm}-${name}`;
}

/** The mark a stored object stands for, if it is one under this (normalized) prefix. */
export function parseMark(object: StoredObject, prefix: string): Mark | null {
	if (!object.key.startsWith(prefix)) return null;
	const m = MARK_RE.exec(object.key.slice(prefix.length));
	if (!m?.[1] || !m[2] || !m[3]) return null;
	const key = `${prefix}${m[1]}/${m[2]}/${m[3]}`;
	if (!isUploadKey(key, prefix)) return null;
	return { key, markKey: object.key, markedAt: object.lastModified };
}

export function marksIn(objects: StoredObject[], prefix: string): Mark[] {
	return objects.map((o) => parseMark(o, prefix)).filter((m): m is Mark => m !== null);
}

/** The marks under this (normalized) prefix. A missing folder means none. */
export async function listMarks(backend: StorageBackend, prefix: string): Promise<Mark[]> {
	try {
		return marksIn(await backend.list(`${prefix}${MARK_FOLDER}`), prefix);
	} catch (err) {
		// WebDAV answers 404 while there is no such folder.
		if ((err as { status?: number }).status === 404) return [];
		throw err;
	}
}

/** Marks a file for deletion. Writing the mark again (marked twice) only starts its days anew. */
export async function mark(backend: StorageBackend, key: string): Promise<void> {
	const markKey = markKeyOf(key);
	if (!markKey) throw new NotAnUploadError(key);
	await backend.put(markKey, new TextEncoder().encode(`${MARK_HEADER}\n${key}\n`).buffer, "text/plain");
}

/** Takes a mark back. Resolves to false if the storage says there was none (S3 does not tell). */
export async function unmark(backend: StorageBackend, key: string): Promise<boolean> {
	const markKey = markKeyOf(key);
	if (!markKey) return false;
	try {
		await backend.delete(markKey);
		return true;
	} catch (err) {
		if ((err as { status?: number }).status === 404) return false;
		throw err;
	}
}

/** Whether the mark is still there right now (read, not listed: cheap on every backend). */
export async function stillMarked(backend: StorageBackend, mark: Mark): Promise<boolean> {
	try {
		await backend.get(mark.markKey);
		return true;
	} catch (err) {
		if ((err as { status?: number }).status === 404) return false;
		throw err;
	}
}

/**
 * The marks old enough to delete their files: at least `days` old (never fewer than
 * MIN_MARK_DAYS) by the storage's clock `now`. A mark without a date never counts.
 */
export function oldMarks(marks: Mark[], now: number, days: number): Mark[] {
	const minAge = Math.max(days, MIN_MARK_DAYS) * DAY_MS;
	return marks.filter((m) => m.markedAt > 0 && now - m.markedAt >= minAge);
}

/**
 * Takes marks back for files this device uses: whenever a file is shown, it is still needed.
 * Works from a list of marks fetched now and then (one request per prefix every few
 * minutes), so showing a file costs nothing extra unless it is marked.
 */
export class MarkKeeper {
	private readonly listings = new Map<string, { at: number; ttl: number; keys: Promise<Set<string>> }>();

	constructor(
		private readonly backend: () => StorageBackend,
		private readonly prefix: () => string,
		private readonly now: () => number = () => Date.now(),
	) {}

	/** This device uses `key`: if it is marked, take the mark back (in the background). */
	used(key: string): void {
		void this.takeBack(key).catch(() => undefined);
	}

	/** Like `used`, but resolves once done; true if a mark was taken back. */
	async takeBack(key: string): Promise<boolean> {
		if (!markKeyOf(key)) return false;
		const prefix = uploadPrefixOf(key, this.prefix());
		const marked = await this.marked(prefix);
		if (!marked.has(key)) return false;
		const removed = await unmark(this.backend(), key);
		marked.delete(key);
		return removed;
	}

	/** Forget the lists of marks (the settings changed, or this device marked files). */
	forget(): void {
		this.listings.clear();
	}

	private marked(prefix: string): Promise<Set<string>> {
		const cached = this.listings.get(prefix);
		if (cached && this.now() - cached.at < cached.ttl) return cached.keys;
		const entry = {
			at: this.now(),
			ttl: LISTING_TTL_MS,
			keys: listMarks(this.backend(), prefix).then((marks) => new Set(marks.map((m) => m.key))),
		};
		// Offline: try again a little later, not on every file shown.
		entry.keys.catch(() => {
			entry.ttl = FAILED_LISTING_TTL_MS;
		});
		this.listings.set(prefix, entry);
		return entry.keys;
	}
}

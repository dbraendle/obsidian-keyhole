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

function statusOf(err: unknown): number | undefined {
	return (err as { status?: number } | null)?.status;
}

/**
 * The marks under this (normalized) prefix. A missing folder means none. Credentials that may
 * list exactly the vault's prefix (S3 policies match the listing prefix literally) are refused
 * the folder of marks: then the whole prefix is listed and the marks picked from it.
 */
export async function listMarks(backend: StorageBackend, prefix: string): Promise<Mark[]> {
	try {
		return marksIn(await backend.list(`${prefix}${MARK_FOLDER}`), prefix);
	} catch (err) {
		// WebDAV answers 404 while there is no such folder.
		if (statusOf(err) === 404) return [];
		if (statusOf(err) !== 403) throw err;
	}
	try {
		return marksIn(await backend.list(prefix), prefix);
	} catch (err) {
		if (statusOf(err) === 404) return [];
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
		if (statusOf(err) === 404) return false;
		throw err;
	}
}

/**
 * Takes a mark back only if there is one: reads the mark first, so credentials that may not
 * delete (no s3:DeleteObject) are never asked to unless a mark is there. A refusal (403: S3
 * answers so for a missing key without s3:ListBucket) or 404 counts as no mark. Rejects only
 * if the mark exists and cannot be taken back, or the storage cannot be reached.
 */
export async function unmarkIfMarked(backend: StorageBackend, key: string): Promise<boolean> {
	const markKey = markKeyOf(key);
	if (!markKey) return false;
	try {
		await backend.get(markKey);
	} catch (err) {
		const status = statusOf(err);
		if (status === 404 || status === 403) return false;
		throw err;
	}
	return unmark(backend, key);
}

/** Whether the mark is still there right now (read, not listed: cheap on every backend). */
export async function stillMarked(backend: StorageBackend, mark: Mark): Promise<boolean> {
	try {
		await backend.get(mark.markKey);
		return true;
	} catch (err) {
		if (statusOf(err) === 404) return false;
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

/** Device-local storage for the files this device showed (Obsidian's app.loadLocalStorage). */
export interface ShownStore {
	load(): unknown;
	save(data: unknown): void;
}

/** How long a device remembers that it showed a file. */
export const SHOWN_DAYS = 60;
/** At most this many shown files are remembered (the most recently shown). */
export const SHOWN_MAX = 10000;
/** A file shown again is written down anew only after this long (keeps writes rare). */
const SHOWN_REWRITE_MS = 5 * 60 * 1000;
/**
 * A mark written up to this long after a file was last shown here still counts as written
 * before the showing: the device's clock and the storage's may differ a little. Larger than
 * SHOWN_REWRITE_MS, so a showing that was not written down anew is covered too.
 */
const SHOWN_SKEW_MS = 15 * 60 * 1000;

/**
 * Takes back marks for files this device uses: whenever a file is shown, it is still needed.
 * Works from a list of marks fetched now and then (one request per prefix every few
 * minutes), so showing a file costs nothing extra unless it is marked.
 *
 * The list may not know a fresh mark yet, and a file shown offline (from the cache) cannot
 * be unmarked at that moment. So the device also remembers which files it showed and when
 * (at least SHOWN_DAYS and longer than the deletion period, at most SHOWN_MAX). Every time it fetches the list of marks, it takes back the
 * marks of remembered files shown after the mark was written. A file shown only before it was
 * marked keeps its mark: marking it was the later decision.
 */
export class MarkKeeper {
	private readonly listings = new Map<string, { at: number; ttl: number; marks: Promise<Map<string, Mark>> }>();
	/** Files this device showed, with when (device clock), oldest first. */
	private shownAt: Map<string, number> | null = null;
	private saveQueued = false;

	constructor(
		private readonly backend: () => StorageBackend,
		private readonly prefix: () => string,
		private readonly now: () => number = () => Date.now(),
		private readonly store: ShownStore | null = null,
		/**
		 * How many days showings count. Never fewer than SHOWN_DAYS, and longer than the deletion
		 * period: a showing must not be forgotten before the mark it should take back is due.
		 */
		private readonly keepDays: () => number = () => SHOWN_DAYS,
	) {}

	private keepMs(): number {
		return Math.max(SHOWN_DAYS, this.keepDays()) * DAY_MS;
	}

	/** This device uses `key`: remember that, and if it is marked, take the mark back (in the background). */
	used(key: string): void {
		this.remember(key);
		void this.takeBack(key).catch(() => undefined);
	}

	/** Like `used` without remembering, but resolves once done; true if a mark was taken back. */
	async takeBack(key: string): Promise<boolean> {
		if (!markKeyOf(key)) return false;
		const prefix = uploadPrefixOf(key, this.prefix());
		const marked = await this.marked(prefix);
		if (!marked.has(key)) return false;
		const removed = await unmark(this.backend(), key);
		marked.delete(key);
		return removed;
	}

	/**
	 * Checks the files this device showed against the marks, once per prefix (from the cached
	 * list if it is fresh). For start-up: files shown offline last time are unmarked now.
	 */
	async sweep(fresh = false): Promise<void> {
		const prefixes = new Set([...this.shown().keys()].map((key) => uploadPrefixOf(key, "")));
		for (const prefix of prefixes) {
			// Back online, back in the foreground, or on the regular check: ask the storage now,
			// not a list from before (it may predate the mark, or be the failed offline attempt).
			if (fresh) this.listings.delete(prefix);
			await this.marked(prefix).catch(() => undefined);
		}
	}

	/** This device marked `key`: its earlier showings here no longer count against the mark. */
	markedHere(key: string): void {
		if (this.shown().delete(key)) this.queueSave();
	}

	/** Forget the lists of marks (the settings changed, or this device marked files). */
	forget(): void {
		this.listings.clear();
	}

	private remember(key: string): void {
		if (!markKeyOf(key)) return;
		const shown = this.shown();
		const now = this.now();
		const last = shown.get(key);
		if (last !== undefined && now - last < SHOWN_REWRITE_MS) return;
		// Delete first, so the map stays ordered from oldest to newest.
		shown.delete(key);
		shown.set(key, now);
		for (const oldest of shown.keys()) {
			if (shown.size <= SHOWN_MAX) break;
			shown.delete(oldest);
		}
		this.queueSave();
	}

	private shown(): Map<string, number> {
		if (this.shownAt) return this.shownAt;
		const shown = new Map<string, number>();
		let data: unknown = null;
		try {
			data = this.store?.load();
		} catch {
			// Unreadable: start with nothing remembered.
		}
		const since = this.now() - this.keepMs();
		if (Array.isArray(data)) {
			const entries = (data as unknown[])
				.filter((e): e is [string, number] => Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "number")
				.filter(([key, at]) => at >= since && markKeyOf(key) !== null)
				.sort((a, b) => a[1] - b[1])
				.slice(-SHOWN_MAX);
			for (const [key, at] of entries) shown.set(key, at);
		}
		this.shownAt = shown;
		return shown;
	}

	/** Writes the remembered files once for everything shown in the same moment. */
	private queueSave(): void {
		if (!this.store || this.saveQueued) return;
		this.saveQueued = true;
		void Promise.resolve().then(() => {
			this.saveQueued = false;
			const since = this.now() - this.keepMs();
			const entries = [...this.shown()].filter(([, at]) => at >= since);
			try {
				this.store?.save(entries);
			} catch {
				// Storage full or unavailable: remembering is a help, not a must.
			}
		});
	}

	/** Takes back the marks of remembered files under `prefix` that were shown after they were marked. */
	private async sweepWith(prefix: string, marks: Map<string, Mark>): Promise<void> {
		const due = [...this.shown()].filter(([key, at]) => {
			const m = marks.get(key);
			// A mark without a date may be younger than any showing: take it back.
			return m !== undefined && uploadPrefixOf(key, "") === prefix && (m.markedAt === 0 || at >= m.markedAt - SHOWN_SKEW_MS);
		});
		await Promise.all(
			due.map(async ([key]) => {
				try {
					await unmark(this.backend(), key);
					marks.delete(key);
				} catch {
					// Tried again with the next list.
				}
			}),
		);
	}

	private marked(prefix: string): Promise<Map<string, Mark>> {
		const cached = this.listings.get(prefix);
		if (cached && this.now() - cached.at < cached.ttl) return cached.marks;
		const entry = {
			at: this.now(),
			ttl: LISTING_TTL_MS,
			marks: Promise.resolve().then(async () => {
				const list = await listMarks(this.backend(), prefix);
				const marks = new Map(list.map((m) => [m.key, m]));
				await this.sweepWith(prefix, marks);
				return marks;
			}),
		};
		// Offline: try again a little later, not on every file shown.
		entry.marks.catch(() => {
			entry.ttl = FAILED_LISTING_TTL_MS;
		});
		this.listings.set(prefix, entry);
		return entry.marks;
	}
}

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
 * A device that may read and write but not delete (S3 credentials without s3:DeleteObject)
 * cannot remove a mark. It takes the mark back by writing it over with a "kept" mark instead:
 * the same key, a third line `kept`. A kept mark counts as no mark; "Delete marked files"
 * removes it with its own rights. Marking the file again writes over it with a plain mark.
 *
 * The first line of a mark names its format (`keyhole-removed-v1`). A mark whose first line
 * names a later one (`keyhole-removed-v2` …) may say something this version cannot read, so
 * its file is never deleted here; taking it back works as for any mark.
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
/** What the first line of a mark starts with in every version of the format. */
const MARK_HEADER_FAMILY = "keyhole-removed-v";
/** Third line of a mark that a device took back without being allowed to delete it. */
const KEPT_LINE = "kept";
/** After a failed sweep (storage not reachable yet, e.g. a VPN still connecting), try again after these delays. */
export const SWEEP_RETRY_MS = [60 * 1000, 2 * 60 * 1000, 5 * 60 * 1000];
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

/** The text of a mark: `keyhole-removed-v1`, the marked key, and `kept` for a mark taken back. */
function markText(key: string, kept: boolean): ArrayBuffer {
	return new TextEncoder().encode(`${MARK_HEADER}\n${key}\n${kept ? `${KEPT_LINE}\n` : ""}`).buffer;
}

/** Whether a mark's text says it was taken back. Anything else (also an unreadable text) is a mark. */
export function isKeptMark(data: ArrayBuffer): boolean {
	const lines = new TextDecoder().decode(data).split("\n");
	return lines[0] === MARK_HEADER && lines[2] === KEPT_LINE;
}

/**
 * Whether a mark's text was written in a later format (`keyhole-removed-v2` …). This version
 * cannot tell what such a mark says, so it never deletes a file for one. A text without any
 * such header (empty, damaged) is still a plain mark.
 */
export function isNewerMark(data: ArrayBuffer): boolean {
	const header = new TextDecoder().decode(data).split("\n")[0] ?? "";
	return header.startsWith(MARK_HEADER_FAMILY) && header !== MARK_HEADER;
}

/** Marks a file for deletion. Writing the mark again (marked twice, or over a kept mark) only starts its days anew. */
export async function mark(backend: StorageBackend, key: string): Promise<void> {
	const markKey = markKeyOf(key);
	if (!markKey) throw new NotAnUploadError(key);
	await backend.put(markKey, markText(key, false), "text/plain");
}

/** Neither deleting a mark nor writing a kept mark over it worked: the file may still be deleted elsewhere. */
export class MarkStuckError extends Error {
	constructor(
		readonly key: string,
		cause: unknown,
	) {
		super(`The mark of ${key} could not be taken back`, { cause });
		this.name = "MarkStuckError";
	}
}

/**
 * Takes a mark back: deletes it, or, where the storage refuses that (credentials that may not
 * delete), writes a kept mark over it. "none": the storage says there was no mark (S3 does not
 * tell). Rejects with MarkStuckError if the storage refused both, and with the storage's error
 * if it could not be reached (no answer at all: try again later).
 */
export async function takeBackMark(backend: StorageBackend, key: string): Promise<"removed" | "kept" | "none"> {
	const markKey = markKeyOf(key);
	if (!markKey) return "none";
	try {
		await backend.delete(markKey);
		return "removed";
	} catch (err) {
		const status = statusOf(err);
		if (status === 404) return "none";
		if (status === undefined) throw err;
	}
	// Refused (403, 405 …). Taken back like this before: nothing to write. A mark in a later
	// format is written over like a plain one: a kept mark says "no mark" in every version.
	const state = await markState(backend, markKey).catch(() => "marked" as const);
	if (state === "kept" || state === "none") return state;
	try {
		await backend.put(markKey, markText(key, true), "text/plain");
		return "kept";
	} catch (err) {
		throw new MarkStuckError(key, err);
	}
}

/** Takes a mark back (see takeBackMark). Resolves to false if the storage says there was none (S3 does not tell). */
export async function unmark(backend: StorageBackend, key: string): Promise<boolean> {
	return (await takeBackMark(backend, key)) !== "none";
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
	let data: ArrayBuffer;
	try {
		data = await backend.getFresh(markKey);
	} catch (err) {
		const status = statusOf(err);
		if (status === 404 || status === 403) return false;
		throw err;
	}
	// Taken back already by a device that may not delete: nothing to do.
	if (isKeptMark(data)) return false;
	return unmark(backend, key);
}

/**
 * What lies at a mark's key right now (read, not listed: cheap on every backend): a mark, a
 * mark taken back ("kept"), a mark in a later format ("newer": not for this version to act
 * on), or nothing.
 */
export async function markState(backend: StorageBackend, markKey: string): Promise<"marked" | "kept" | "newer" | "none"> {
	try {
		// A mark is deleted and written over by other devices: what decides about deleting a file
		// for good must be the mark as it is now, never a copy this device read earlier.
		const data = await backend.getFresh(markKey);
		if (isKeptMark(data)) return "kept";
		return isNewerMark(data) ? "newer" : "marked";
	} catch (err) {
		if (statusOf(err) === 404) return "none";
		throw err;
	}
}

/** Whether the mark is still there right now, and not taken back. */
export async function stillMarked(backend: StorageBackend, mark: Mark): Promise<boolean> {
	return (await markState(backend, mark.markKey)) === "marked";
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
 *
 * A device that may not delete writes kept marks instead (see takeBackMark). Those are still
 * listed, so it remembers which ones it wrote and reads them before acting again, instead of
 * writing them anew with every list. If it can neither delete nor write a mark, it says so
 * once per file (`onStuck`).
 */
export class MarkKeeper {
	private readonly listings = new Map<string, { at: number; ttl: number; complete: boolean; marks: Promise<Map<string, Mark>> }>();
	/** Files this device showed, with when (device clock), oldest first. */
	private shownAt: Map<string, number> | null = null;
	private saveQueued = false;
	/** Files whose mark this device wrote over with a kept mark (it may not delete). */
	private readonly keptHere = new Set<string>();
	/** Files this device could not take the mark back for, already told about. */
	private readonly stuckTold = new Set<string>();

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
		/** A mark could be neither deleted nor written over: called once per file. */
		private readonly onStuck: (key: string) => void = () => undefined,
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
		return this.release(key, marked);
	}

	/**
	 * Checks the files this device showed against the marks, once per prefix (from the cached
	 * list if it is fresh). For start-up: files shown offline last time are unmarked now.
	 * Resolves to false if a list could not be fetched or a mark could not be taken back for
	 * now (worth trying again soon); never rejects.
	 */
	async sweep(fresh = false): Promise<boolean> {
		const prefixes = new Set([...this.shown().keys()].map((key) => uploadPrefixOf(key, "")));
		let ok = true;
		for (const prefix of prefixes) {
			// Back online, back in the foreground, or on the regular check: ask the storage now,
			// not a list from before (it may predate the mark, or be the failed offline attempt).
			if (fresh) this.listings.delete(prefix);
			try {
				await this.marked(prefix);
				if (this.listings.get(prefix)?.complete === false) ok = false;
			} catch {
				ok = false;
			}
		}
		return ok;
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

	/**
	 * Takes back the mark of `key` (listed in `marks`); true if one was taken back. A kept mark
	 * this device wrote is read first and left alone while it is still kept. Rejects if the mark
	 * could not be taken back (MarkStuckError: told once).
	 */
	private async release(key: string, marks: Map<string, Mark>): Promise<boolean> {
		const backend = this.backend();
		const markKey = markKeyOf(key);
		if (!markKey) return false;
		if (this.keptHere.has(key)) {
			const state = await markState(backend, markKey);
			if (state === "kept" || state === "none") {
				marks.delete(key);
				if (state === "none") this.keptHere.delete(key);
				return false;
			}
			// Marked again since (in this format or a later one): take it back again.
			this.keptHere.delete(key);
		}
		try {
			const result = await takeBackMark(backend, key);
			marks.delete(key);
			if (result === "kept") this.keptHere.add(key);
			return result !== "none";
		} catch (err) {
			if (err instanceof MarkStuckError && !this.stuckTold.has(key)) {
				this.stuckTold.add(key);
				this.onStuck(key);
			}
			throw err;
		}
	}

	/**
	 * Takes back the marks of remembered files under `prefix` that were shown after they were
	 * marked. False if one could not be taken back for now (not reachable: worth trying again
	 * soon); a mark the storage refuses to take back (told once) does not count.
	 */
	private async sweepWith(prefix: string, marks: Map<string, Mark>): Promise<boolean> {
		const due = [...this.shown()].filter(([key, at]) => {
			const m = marks.get(key);
			// A mark without a date may be younger than any showing: take it back.
			return m !== undefined && uploadPrefixOf(key, "") === prefix && (m.markedAt === 0 || at >= m.markedAt - SHOWN_SKEW_MS);
		});
		const results = await Promise.all(
			due.map(async ([key]) => {
				try {
					await this.release(key, marks);
					return true;
				} catch (err) {
					// Tried again with the next list.
					return err instanceof MarkStuckError;
				}
			}),
		);
		return results.every(Boolean);
	}

	private marked(prefix: string): Promise<Map<string, Mark>> {
		const cached = this.listings.get(prefix);
		if (cached && this.now() - cached.at < cached.ttl) return cached.marks;
		const entry = {
			at: this.now(),
			ttl: LISTING_TTL_MS,
			complete: true,
			marks: Promise.resolve().then(async () => {
				const list = await listMarks(this.backend(), prefix);
				const marks = new Map(list.map((m) => [m.key, m]));
				entry.complete = await this.sweepWith(prefix, marks);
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

/** Timers, so tests can drive them (Obsidian: the window's). */
export interface Timers {
	set(callback: () => void, ms: number): number;
	clear(id: number): void;
}

const windowTimers: Timers = {
	set: (callback, ms) => window.setTimeout(callback, ms),
	clear: (id) => window.clearTimeout(id),
};

/**
 * Runs the MarkKeeper's sweeps, and when one fails (the network is back but the storage is not
 * reachable yet, e.g. a VPN still connecting), tries again after SWEEP_RETRY_MS (1, 2 and
 * 5 minutes); after that the regular check takes over. A sweep that succeeds stops the retries.
 * Never runs two sweeps at once: a request while one runs is left to that one's outcome.
 */
export class SweepRunner {
	private timer: number | null = null;
	private running = false;
	private stopped = false;

	constructor(
		private readonly sweep: (fresh: boolean) => Promise<boolean>,
		private readonly timers: Timers = windowTimers,
		private readonly delays: readonly number[] = SWEEP_RETRY_MS,
	) {}

	/** Sweeps now (start-up, back online, in the foreground, the regular check); retries start anew on failure. */
	run(fresh = true): Promise<void> {
		return this.attempt(fresh, 0);
	}

	/** Whether a retry is waiting (for tests and diagnostics). */
	get retrying(): boolean {
		return this.timer !== null;
	}

	/** Cancels a waiting retry and runs nothing more (the plugin unloads). */
	stop(): void {
		this.stopped = true;
		this.cancel();
	}

	private cancel(): void {
		if (this.timer !== null) this.timers.clear(this.timer);
		this.timer = null;
	}

	private async attempt(fresh: boolean, retry: number): Promise<void> {
		if (this.stopped || this.running) return;
		this.cancel();
		this.running = true;
		let ok: boolean;
		try {
			ok = await this.sweep(fresh);
		} catch {
			ok = false;
		} finally {
			this.running = false;
		}
		if (ok || this.stopped) return;
		const delay = this.delays[retry];
		if (delay === undefined) return;
		this.timer = this.timers.set(() => {
			this.timer = null;
			void this.attempt(true, retry + 1);
		}, delay);
	}
}

/**
 * The trash: Keyhole never deletes a file right away.
 *
 * No device can ever know for sure that a file is no longer needed: another device may
 * not have synced for months, and scripts may write notes past Obsidian. So deleting
 * moves the file to `{prefix}trash/{yyyy-mm-dd}/{yyyy}-{mm}-{copy id}-{name}`, and a device that needs a
 * file that is missing brings it back from there on its own.
 *
 * Only emptying the trash deletes for good, and only by age: entries at least N days old
 * (N >= MIN_TRASH_DAYS). That is the whole promise. A device that has not been used for
 * longer than that may find a file gone; no check across devices can rule that out without
 * a coordinator, and every check we tried added races of its own.
 *
 * The day is part of the trash key because WebDAV keeps the old modification time when
 * it moves a file: the age in the trash must not depend on the storage's dates.
 *
 * The trash lives next to the file: under the prefix the file's own key was uploaded with,
 * so changing the key prefix in the settings does not hide files trashed before.
 *
 * Bringing a file back copies it where the storage can only copy (S3, copying through the
 * device) and leaves the trash copy: a delete that arrives late could otherwise remove the
 * copy another device has just put into the trash again. Emptying removes such leftovers by age.
 */
import { exists } from "./dedup";
import { isUploadKey, isValidKey, normalizePrefix } from "./link";
import { mimeOf } from "./mime";
import { sizeWithin, type StorageBackend, type StoredObject } from "./storage/backend";

// {prefix}trash/<day>/<yyyy>-<mm>-<copy id>-<upload name> for the upload {prefix}<yyyy>/<mm>/<upload name>.
// Flat on purpose: one folder per day, so WebDAV lists the trash with one request per day, not
// per file. The copy id is unique, so a trash key is never reused. And no upload can ever look
// like a trash entry, whatever its key prefix (any version, even one containing "trash/<day>/"):
// an upload's last segment starts with 16 or 32 hex digits, a trash entry's with "<yyyy>-".
const NAME = "[0-9a-f]{16}-[A-Za-z0-9._-]+|[0-9a-f]{32}\\.khe";
const TRASH_RE = new RegExp(`^trash/(\\d{4}-\\d{2}-\\d{2})/(\\d{4})-(\\d{2})-([0-9a-z]{9}-[0-9a-z]{8})-(${NAME})$`);
const UPLOAD_RE = new RegExp(`^(.*?)(\\d{4})/(\\d{2})/(${NAME})$`);
const DAY_MS = 24 * 3600 * 1000;
/** How long "not in the trash" and a trash listing are remembered by the self-healing. */
const MISS_TTL_MS = 5 * 60 * 1000;
const LISTING_TTL_MS = 60 * 1000;
/** Emptying never removes anything younger than this, whatever the setting says. */
export const MIN_TRASH_DAYS = 30;

export interface TrashEntry extends StoredObject {
	/** The key the file had before it was moved to the trash. */
	original: string;
	/** When it was moved there (UTC midnight, ms). */
	trashedAt: number;
	/** The copy's unique id; it starts with the time of the move, so later ids sort later. */
	copyId: string;
}

/** True if `a` went to the trash after `b`. */
export function newerThan(a: TrashEntry, b: TrashEntry): boolean {
	return a.trashedAt !== b.trashedAt ? a.trashedAt > b.trashedAt : a.copyId > b.copyId;
}

/** A new copy id: the time in base 36 (sortable), then 8 random characters. */
export function newCopyId(now = Date.now()): string {
	const random = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => (b % 36).toString(36)).join("");
	return `${now.toString(36).padStart(9, "0")}-${random}`;
}

function isoDay(time: number): string {
	return new Date(time).toISOString().slice(0, 10);
}

/** The prefix a Keyhole upload was made with (from its key), or the given one for other keys. */
export function trashPrefixFor(key: string, fallback: string): string {
	const m = UPLOAD_RE.exec(key);
	return m ? (m[1] ?? "") : normalizePrefix(fallback);
}

/** Where a Keyhole upload goes in today's trash; null for keys Keyhole did not upload. */
export function trashKey(key: string, now: number, copyId = newCopyId(now)): string | null {
	const m = UPLOAD_RE.exec(key);
	if (!m || !isValidKey(key)) return null;
	const [, prefix = "", yyyy = "", mm = "", name = ""] = m;
	return `${prefix}trash/${isoDay(now)}/${yyyy}-${mm}-${copyId}-${name}`;
}

/** The file is not a Keyhole upload (a hand-written key): Keyhole leaves it alone. */
export class NotAnUploadError extends Error {
	constructor(readonly key: string) {
		super(`Not a Keyhole upload: ${key}`);
		this.name = "NotAnUploadError";
	}
}

/** Copying a file this large through the device is refused (phones run out of memory). */
export class TooLargeToCopyError extends Error {
	constructor(readonly bytes: number) {
		super(`File too large to copy through this device (${bytes} bytes)`);
		this.name = "TooLargeToCopyError";
	}
}

/** The trash entry for a stored object, or null if it is not in this vault's trash. */
export function parseTrashKey(object: StoredObject, prefix: string): TrashEntry | null {
	if (!object.key.startsWith(prefix)) return null;
	const m = TRASH_RE.exec(object.key.slice(prefix.length));
	if (!m?.[1] || !m[2] || !m[3] || !m[4] || !m[5]) return null;
	const original = `${prefix}${m[2]}/${m[3]}/${m[5]}`;
	if (!isUploadKey(original, prefix)) return null;
	const trashedAt = Date.parse(`${m[1]}T00:00:00Z`);
	if (Number.isNaN(trashedAt)) return null;
	return { ...object, original, trashedAt, copyId: m[4] };
}

export function trashEntries(objects: StoredObject[], prefix: string): TrashEntry[] {
	return objects.map((o) => parseTrashKey(o, prefix)).filter((e): e is TrashEntry => e !== null);
}

/**
 * Moves ("move") or copies ("copy") an object, preferring what the storage can do itself.
 * The source is only removed once the target is in place. An occupied target is never
 * replaced: the backends report it as a conflict (409) unless it holds the same file.
 */
export async function relocate(
	backend: StorageBackend,
	from: string,
	to: string,
	mode: "move" | "copy",
	maxDeviceCopyBytes = Number.POSITIVE_INFINITY,
): Promise<void> {
	let copied = false;
	let copyTried = false;
	if (mode === "copy" && backend.copy) {
		copyTried = true;
		if (await backend.copy(from, to)) return;
	}
	// An atomic move is fine for both: there is no moment with two copies or none.
	if (backend.move && (await backend.move(from, to))) return;
	if (backend.copy && !copyTried) copied = await backend.copy(from, to);
	if (!copied) {
		// A plain PUT would replace whatever is at the target: check first.
		if (await exists(backend, to)) throw Object.assign(new Error("Another file is already at the target"), { status: 409 });
		if (Number.isFinite(maxDeviceCopyBytes)) {
			// Unknown size counts as too large: the download would have to fit into memory.
			const listed = (await backend.list(from)).find((o) => o.key === from);
			if (!sizeWithin(listed, maxDeviceCopyBytes)) throw new TooLargeToCopyError(listed?.sizeKnown === false ? Number.POSITIVE_INFINITY : (listed?.size ?? Number.POSITIVE_INFINITY));
		}
		await backend.put(to, await backend.get(from), mimeOf(from));
	}
	if (mode === "move") await backend.delete(from);
}

/**
 * Moves a file into today's trash folder, under a copy id of its own: nothing else is ever
 * at that key, and no later move reuses it. (A conflict is practically impossible; one is
 * retried once with another id.)
 */
export async function moveToTrash(backend: StorageBackend, key: string, now = Date.now(), maxDeviceCopyBytes = Number.POSITIVE_INFINITY): Promise<void> {
	for (let attempt = 1; ; attempt++) {
		const target = trashKey(key, now);
		if (!target) throw new NotAnUploadError(key);
		try {
			await relocate(backend, key, target, "move", maxDeviceCopyBytes);
			return;
		} catch (err) {
			if ((err as { status?: number }).status !== 409 || attempt >= 2) throw err;
		}
	}
}

export async function listTrash(backend: StorageBackend, prefix: string): Promise<TrashEntry[]> {
	try {
		return trashEntries(await backend.list(`${prefix}trash/`), prefix);
	} catch (err) {
		// WebDAV answers 404 while there is no trash folder.
		if ((err as { status?: number }).status === 404) return [];
		throw err;
	}
}

/**
 * Brings missing files back from the trash. Listings are shared and remembered for a minute,
 * and "not in the trash" for a few minutes, so a note with many broken links (or media that
 * fail for other reasons) does not list the whole trash again and again.
 */
export class TrashHealer {
	private readonly listings = new Map<string, { at: number; entries: Promise<TrashEntry[]> }>();
	private readonly misses = new Map<string, number>();
	private readonly running = new Map<string, Promise<boolean>>();

	constructor(
		private readonly backend: () => StorageBackend,
		private readonly prefix: () => string,
		private readonly now: () => number = () => Date.now(),
		private readonly maxDeviceCopyBytes: () => number = () => Number.POSITIVE_INFINITY,
	) {}

	/**
	 * Makes sure `key` is in place: true if it is (already, or brought back from the trash),
	 * false if it is in neither place. Two requests for the same key share one restore.
	 */
	restore(key: string): Promise<boolean> {
		const running = this.running.get(key);
		if (running) return running;
		const run = this.restoreOnce(key).finally(() => this.running.delete(key));
		this.running.set(key, run);
		return run;
	}

	private async restoreOnce(key: string): Promise<boolean> {
		const missedAt = this.misses.get(key);
		if (missedAt !== undefined && this.now() - missedAt < MISS_TTL_MS) return false;
		// Another device (or a request a moment ago) may have brought it back already; and a
		// media element that fails for another reason must not copy anything.
		if (await exists(this.backend(), key)) return true;
		const prefixes = [...new Set([trashPrefixFor(key, this.prefix()), normalizePrefix(this.prefix())])];
		let found: TrashEntry | undefined;
		for (const prefix of prefixes) {
			for (const e of await this.entries(prefix)) {
				if (e.original === key && (!found || newerThan(e, found))) found = e;
			}
		}
		if (!found) {
			this.misses.set(key, this.now());
			return false;
		}
		try {
			await relocate(this.backend(), found.key, key, "copy", this.maxDeviceCopyBytes());
		} catch (err) {
			// Someone may have brought it back in the meantime (409: it is in place; 404 or 403:
			// our trash copy was moved by another restore). Whatever the error: is it there now?
			if (!(await exists(this.backend(), key).catch(() => false))) throw err;
		}
		this.forget();
		return true;
	}

	/** Drops what is remembered, e.g. after something was moved to the trash or the settings changed. */
	forget(): void {
		this.listings.clear();
		this.misses.clear();
	}

	private entries(prefix: string): Promise<TrashEntry[]> {
		const cached = this.listings.get(prefix);
		if (cached && this.now() - cached.at < LISTING_TTL_MS) return cached.entries;
		const entries = listTrash(this.backend(), prefix);
		this.listings.set(prefix, { at: this.now(), entries });
		entries.catch(() => this.listings.delete(prefix));
		return entries;
	}
}

/**
 * The trash entries emptying deletes: at least `days` old (never fewer than MIN_TRASH_DAYS).
 * Age alone decides; links are not part of this decision (see FileActions.emptyTrash).
 */
export function oldTrashEntries(entries: TrashEntry[], now: number, days: number, prefix: string): TrashEntry[] {
	const minAge = Math.max(days, MIN_TRASH_DAYS) * DAY_MS;
	// Only copies of files Keyhole uploaded under this very prefix (parseTrashKey ensures it).
	entries = entries.filter((e) => isUploadKey(e.original, prefix));
	// Counted from the end of the day in the key (the time of day is not recorded), or from the
	// storage's date if that is later: a device with a wrong clock (a day long past) must not
	// make a fresh entry look old. WebDAV keeps old dates on MOVE, so its date never makes an
	// entry look younger than its day either.
	return entries.filter((e) => now - Math.max(e.trashedAt + DAY_MS, e.lastModified) >= minAge);
}

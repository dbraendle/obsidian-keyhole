/**
 * The trash: Keyhole never deletes a file right away.
 *
 * No device can ever know for sure that a file is no longer needed: another device may
 * not have synced for months, and scripts may write notes past Obsidian. So deleting
 * moves the file to `{prefix}trash/{yyyy-mm-dd}/{copy id}/{key}`, and a device that needs a
 * file that is missing brings it back from there on its own. Only emptying the trash deletes
 * for good, and even then files that a note in this vault still links go back instead.
 * Emptying is not offered in 0.12 (see docs/CONCEPT.md §8): the user deletes old trash
 * folders by hand.
 *
 * The day is part of the trash key because WebDAV keeps the old modification time when
 * it moves a file: the age in the trash must not depend on the storage's dates.
 *
 * The trash lives next to the file: under the prefix the file's own key was uploaded with,
 * so changing the key prefix in the settings does not hide files trashed before.
 *
 * Bringing a file back copies it where the storage can only copy (S3, copying through the
 * device) and leaves the trash copy: a delete that arrives late could otherwise remove the
 * copy another device has just put into the trash again. Emptying would remove such leftovers.
 */
import { exists } from "./dedup";
import { isValidKey, normalizePrefix } from "./link";
import { mimeOf } from "./mime";
import { sizeWithin, type StorageBackend, type StoredObject } from "./storage/backend";

// trash/<day>/<copy id>/<original key>. The copy id is unique, so a trash key is never reused:
// deleting a key can only ever remove the one copy that was checked.
const TRASH_RE = /^trash\/(\d{4}-\d{2}-\d{2})\/([0-9a-z]{9}-[0-9a-z]{8})\/(.+)$/;
/** Entries from the last this many days (today included) are never deleted for good. */
export const KEEP_RECENT_DAYS = 2;
const DAY_MS = 24 * 3600 * 1000;
/** How long "not in the trash" and a trash listing are remembered by the self-healing. */
const MISS_TTL_MS = 5 * 60 * 1000;
const LISTING_TTL_MS = 60 * 1000;
const UPLOAD_TAIL_RE = /^(.*?)\d{4}\/\d{2}\/(?:[0-9a-f]{16}-[A-Za-z0-9._-]+|[0-9a-f]{32}\.khe)$/;
/** Automatic emptying never removes anything younger than this, whatever the setting says. */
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
	const m = UPLOAD_TAIL_RE.exec(key);
	return m ? (m[1] ?? "") : normalizePrefix(fallback);
}

export function trashKey(key: string, prefix: string, now: number, copyId = newCopyId(now)): string {
	return `${trashPrefixFor(key, prefix)}trash/${isoDay(now)}/${copyId}/${key}`;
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
	if (!m?.[1] || !m[2] || !m[3] || !isValidKey(m[3])) return null;
	const trashedAt = Date.parse(`${m[1]}T00:00:00Z`);
	if (Number.isNaN(trashedAt)) return null;
	return { ...object, original: m[3], trashedAt, copyId: m[2] };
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
export async function moveToTrash(
	backend: StorageBackend,
	key: string,
	prefix: string,
	now = Date.now(),
	maxDeviceCopyBytes = Number.POSITIVE_INFINITY,
): Promise<void> {
	for (let attempt = 1; ; attempt++) {
		try {
			await relocate(backend, key, trashKey(key, prefix, now), "move", maxDeviceCopyBytes);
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

export interface TrashPlan {
	/** A note in this vault still links it and it is missing: bring it back. */
	restore: TrashEntry[];
	/** Delete for good: old enough and not linked, or a leftover of a file that is back in place. */
	remove: TrashEntry[];
	/** The file is in place but differs from this copy (size): kept automatically; emptying by hand removes it. */
	conflicts: TrashEntry[];
	/** Would have gone, but its size is unknown or reported as 0: kept, with that reason shown. */
	sizeUnknown: TrashEntry[];
}

/**
 * What emptying the trash does. `minDays` 0 means everything (emptying by hand); the
 * automatic run passes its setting, never less than MIN_TRASH_DAYS. `inPlace` maps the keys
 * that exist outside the trash to their sizes.
 */
export function planTrash(entries: TrashEntry[], referenced: Set<string>, inPlace: Map<string, number>, now: number, minDays: number): TrashPlan {
	const plan: TrashPlan = { restore: [], remove: [], conflicts: [], sizeUnknown: [] };
	// Counted from the end of the day in the key (the time of day is not recorded), or from the
	// storage's date if that is later: a device with a wrong clock (a day long past) must not
	// make a fresh entry look old. WebDAV keeps old dates on MOVE, so its date never makes an
	// entry look younger than its day either.
	const age = (e: TrashEntry) => now - Math.max(e.trashedAt + DAY_MS, e.lastModified);
	// Never anything from today or yesterday (by the storage's clock), not even by hand: other
	// devices move files into today's folder, so a key that is being deleted can never be the
	// one another device is moving a file into right now. Two days cover midnight.
	// And never a copy whose size is unknown or reported as 0: there is nothing to go by.
	const sizeKnown = (e: TrashEntry) => e.sizeKnown !== false && e.size > 0;
	const oldEnough = (e: TrashEntry) => age(e) >= Math.max(minDays, KEEP_RECENT_DAYS - 1) * DAY_MS;
	const old = (e: TrashEntry) => {
		if (!oldEnough(e)) return false;
		if (sizeKnown(e)) return true;
		if (!plan.sizeUnknown.includes(e)) plan.sizeUnknown.push(e);
		return false;
	};
	const newest = new Map<string, TrashEntry>();
	for (const e of entries) {
		const seen = newest.get(e.original);
		if (!seen || newerThan(e, seen)) newest.set(e.original, e);
	}
	for (const e of entries) {
		const size = inPlace.get(e.original);
		if (size !== undefined) {
			// The file is back in place. A copy of the same size is a leftover (one key, one content)
			// and ages out like anything else. A different one (or one whose size in place is
			// unknown, NaN) is kept, except emptied by hand when it is old enough: the rules for
			// fresh entries and unknown sizes hold here too.
			if (!Number.isFinite(size) || e.size !== size) (minDays === 0 && Number.isFinite(size) && old(e) ? plan.remove : plan.conflicts).push(e);
			else if (old(e)) plan.remove.push(e);
		} else if (referenced.has(e.original) && newest.get(e.original) === e) {
			plan.restore.push(e);
		} else if (old(e) && !referenced.has(e.original)) {
			plan.remove.push(e);
		} else if (referenced.has(e.original) && old(e) && e.size === newest.get(e.original)?.size) {
			// An older copy of a linked file that goes back: the same file, it ages out
			// (but only once the newest copy is really back, see FileActions.emptyTrash).
			plan.remove.push(e);
		}
	}
	return plan;
}

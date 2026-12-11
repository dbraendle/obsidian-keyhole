/**
 * The trash: Keyhole never deletes a file right away.
 *
 * No device can ever know for sure that a file is no longer needed: another device may
 * not have synced for months, and scripts may write notes past Obsidian. So deleting
 * moves the file to `{prefix}trash/{yyyy-mm-dd}/{key}`, and a device that needs a file
 * that is missing brings it back from there on its own. Only emptying the trash deletes
 * for good, and even then files that a note in this vault still links go back instead.
 *
 * The day is part of the trash key because WebDAV keeps the old modification time when
 * it moves a file: the age in the trash must not depend on the storage's dates.
 *
 * The trash lives next to the file: under the prefix the file's own key was uploaded with,
 * so changing the key prefix in the settings does not hide files trashed before.
 *
 * Bringing a file back copies it where the storage can only copy (S3, copying through the
 * device) and leaves the trash copy: a delete that arrives late could otherwise remove the
 * copy another device has just put into the trash again. Emptying removes such leftovers.
 */
import { isValidKey, normalizePrefix } from "./link";
import { mimeOf } from "./mime";
import type { StorageBackend, StoredObject } from "./storage/backend";

const TRASH_RE = /^trash\/(\d{4}-\d{2}-\d{2})\/(.+)$/;
const DAY_MS = 24 * 3600 * 1000;
/** Leftover copies of files that are back in place are only removed after this long (clock skew, same-day races). */
const LEFTOVER_DAYS = 2;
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
}

function isoDay(time: number): string {
	return new Date(time).toISOString().slice(0, 10);
}

/** The prefix a Keyhole upload was made with (from its key), or the given one for other keys. */
export function trashPrefixFor(key: string, fallback: string): string {
	const m = UPLOAD_TAIL_RE.exec(key);
	return m ? (m[1] ?? "") : normalizePrefix(fallback);
}

export function trashKey(key: string, prefix: string, now: number): string {
	return `${trashPrefixFor(key, prefix)}trash/${isoDay(now)}/${key}`;
}

/** The trash entry for a stored object, or null if it is not in this vault's trash. */
export function parseTrashKey(object: StoredObject, prefix: string): TrashEntry | null {
	if (!object.key.startsWith(prefix)) return null;
	const m = TRASH_RE.exec(object.key.slice(prefix.length));
	if (!m?.[1] || !m[2] || !isValidKey(m[2])) return null;
	const trashedAt = Date.parse(`${m[1]}T00:00:00Z`);
	if (Number.isNaN(trashedAt)) return null;
	return { ...object, original: m[2], trashedAt };
}

export function trashEntries(objects: StoredObject[], prefix: string): TrashEntry[] {
	return objects.map((o) => parseTrashKey(o, prefix)).filter((e): e is TrashEntry => e !== null);
}

/**
 * Moves ("move") or copies ("copy") an object, preferring what the storage can do itself.
 * The source is only removed once the target is in place. An occupied target is never
 * replaced: the backends report it as a conflict (409) unless it holds the same file.
 */
export async function relocate(backend: StorageBackend, from: string, to: string, mode: "move" | "copy"): Promise<void> {
	if (mode === "copy" && backend.copy && (await backend.copy(from, to))) return;
	// An atomic move is fine for both: there is no moment with two copies or none.
	if (backend.move && (await backend.move(from, to))) return;
	if (!(backend.copy && (await backend.copy(from, to)))) await backend.put(to, await backend.get(from), mimeOf(from));
	if (mode === "move") await backend.delete(from);
}

export async function moveToTrash(backend: StorageBackend, key: string, prefix: string, now = Date.now()): Promise<void> {
	await relocate(backend, key, trashKey(key, prefix, now), "move");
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

	constructor(
		private readonly backend: () => StorageBackend,
		private readonly prefix: () => string,
		private readonly now: () => number = () => Date.now(),
	) {}

	/** Brings the newest trash copy of `key` back. Resolves to false if there is none. */
	async restore(key: string): Promise<boolean> {
		const missedAt = this.misses.get(key);
		if (missedAt !== undefined && this.now() - missedAt < MISS_TTL_MS) return false;
		const prefixes = [...new Set([trashPrefixFor(key, this.prefix()), normalizePrefix(this.prefix())])];
		let found: TrashEntry | undefined;
		for (const prefix of prefixes) {
			for (const e of await this.entries(prefix)) {
				if (e.original === key && (!found || e.trashedAt > found.trashedAt)) found = e;
			}
		}
		if (!found) {
			this.misses.set(key, this.now());
			return false;
		}
		await relocate(this.backend(), found.key, key, "copy");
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
	/** The file is in place but differs from this copy (size): keep both, tell the user. */
	conflicts: TrashEntry[];
}

/**
 * What emptying the trash does. `minDays` 0 means everything (emptying by hand); the
 * automatic run passes its setting, never less than MIN_TRASH_DAYS. `inPlace` maps the keys
 * that exist outside the trash to their sizes.
 */
export function planTrash(entries: TrashEntry[], referenced: Set<string>, inPlace: Map<string, number>, now: number, minDays: number): TrashPlan {
	const plan: TrashPlan = { restore: [], remove: [], conflicts: [] };
	const age = (e: TrashEntry) => now - e.trashedAt;
	const newest = new Map<string, TrashEntry>();
	for (const e of entries) {
		const seen = newest.get(e.original);
		if (!seen || e.trashedAt > seen.trashedAt) newest.set(e.original, e);
	}
	for (const e of entries) {
		const size = inPlace.get(e.original);
		if (size !== undefined) {
			// The file is back in place. The same file here is a leftover; anything else is kept.
			if (e.size !== size) plan.conflicts.push(e);
			else if (age(e) >= LEFTOVER_DAYS * DAY_MS) plan.remove.push(e);
		} else if (referenced.has(e.original) && newest.get(e.original) === e) {
			plan.restore.push(e);
		} else if (age(e) >= minDays * DAY_MS && !referenced.has(e.original)) {
			plan.remove.push(e);
		} else if (referenced.has(e.original) && age(e) >= Math.max(minDays, LEFTOVER_DAYS) * DAY_MS && e.size === newest.get(e.original)?.size) {
			// An older copy of a linked file that goes back: the same file, it ages out.
			plan.remove.push(e);
		}
	}
	return plan;
}

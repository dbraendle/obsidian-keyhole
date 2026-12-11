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
 */
import { isValidKey, normalizePrefix } from "./link";
import { mimeOf } from "./mime";
import type { StorageBackend, StoredObject } from "./storage/backend";

const TRASH_RE = /^trash\/(\d{4}-\d{2}-\d{2})\/(.+)$/;
const DAY_MS = 24 * 3600 * 1000;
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

export function trashKey(key: string, prefix: string, now: number): string {
	return `${normalizePrefix(prefix)}trash/${isoDay(now)}/${key}`;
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

/** Moves an object; the source is only removed once the copy is in place. */
export async function moveObject(backend: StorageBackend, from: string, to: string): Promise<void> {
	if (backend.move) return backend.move(from, to);
	await backend.put(to, await backend.get(from), mimeOf(from));
	await backend.delete(from);
}

export async function moveToTrash(backend: StorageBackend, key: string, prefix: string, now = Date.now()): Promise<void> {
	await moveObject(backend, key, trashKey(key, prefix, now));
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
 * Brings a missing file back from the trash. Returns false if it is not there.
 * If it was trashed more than once, the most recent copy comes back; the others stay.
 */
export async function restoreFromTrash(backend: StorageBackend, key: string, prefix: string): Promise<boolean> {
	const found = (await listTrash(backend, normalizePrefix(prefix)))
		.filter((e) => e.original === key)
		.sort((a, b) => b.trashedAt - a.trashedAt)[0];
	if (!found) return false;
	await moveObject(backend, found.key, key);
	return true;
}

export interface TrashPlan {
	/** Old enough and not linked by any note here: delete for good. */
	remove: TrashEntry[];
	/** A note in this vault still links it: put it back instead. */
	restore: TrashEntry[];
}

/**
 * What emptying the trash does. `minDays` 0 means everything (emptying by hand);
 * the automatic run passes its setting, never less than MIN_TRASH_DAYS.
 */
export function planTrash(entries: TrashEntry[], referenced: Set<string>, now: number, minDays: number): TrashPlan {
	const newest = new Map<string, TrashEntry>();
	for (const e of entries) {
		const seen = newest.get(e.original);
		if (!seen || e.trashedAt > seen.trashedAt) newest.set(e.original, e);
	}
	const restore = [...newest.values()].filter((e) => referenced.has(e.original));
	// Older copies of a file that goes back are the same file (keys are content-addressed),
	// so they age out like anything else.
	const remove = entries.filter((e) => !restore.includes(e) && now - e.trashedAt >= minDays * DAY_MS);
	return { restore, remove };
}

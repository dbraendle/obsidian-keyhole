/**
 * Which vault a place in the storage belongs to (pure, testable without Obsidian).
 *
 * The folder in storage is optional: a vault with a bucket (or account) of its own can use the
 * top level. To keep two vaults from sharing a place, the vault file (vault-key.ts) names the
 * vault that uses it, by the random vault id from the synced settings (keychain.ts). The first
 * device of a vault that uses a place writes its id there; every device compares it:
 *
 * - The file names this vault (its id, or an id this device used before for it): go on. If it
 *   also names the vault's encryption key and the settings here name none (they did not sync),
 *   the fingerprint is taken over too: the vault uses encryption, so this device must not
 *   upload unencrypted (it needs the key first).
 * - No file, or one without an id (vaults from before 0.12): go on, and write the id.
 * - The file cannot be read: go on (as for the key fingerprint), never write over it.
 * - Another id: it may be this vault, set up on a device whose plugin settings did not sync.
 *   The user is asked: "Connect" takes the id over into the settings; otherwise Keyhole uploads,
 *   marks and deletes nothing there for this vault (reading links goes on).
 *
 * A vault at the top level owns the whole bucket: a vault in a folder also checks the file at
 * the top level, and refuses a bucket whose top level belongs to another vault. Choosing the top
 * level is refused while other vaults keep files in folders of the same bucket
 * (otherVaultFolders, asked when the folder is set, not on every start).
 */
import { normalizePrefix } from "./link";
import type { StorageBackend } from "./storage/backend";
import { readVaultFile, updateVaultFile, type VaultFile } from "./vault-key";

/** At most this many top-level folders are looked into for a vault file (otherVaultFolders). */
export const MAX_FOLDERS = 50;
const PARALLEL = 4;

export type LocationJudgement =
	/**
	 * This vault's place. `claim`: its file does not name a vault yet, so this vault's id may be
	 * written. `fingerprint`: the encryption key its file names, if it names one.
	 */
	| { verdict: "ours"; claim: boolean; fingerprint?: string }
	/** The file in this vault's folder (`folder`) or at the top level of the bucket (`root`) names another vault. */
	| { verdict: "other"; where: "folder" | "root"; vaultId: string }
	/** The file in this vault's folder could not be read. */
	| { verdict: "unknown"; error: unknown };

/**
 * Who uses the place `prefix` points to. `isOurs` accepts this vault's id and the ids this
 * device used before for it. Reads one file, two for a vault in a folder.
 */
export async function judgeLocation(backend: StorageBackend, prefix: string, isOurs: (vaultId: string) => boolean): Promise<LocationJudgement> {
	const normalized = normalizePrefix(prefix);
	const own = await readVaultFile(backend, normalized);
	if (own.state === "unknown") return { verdict: "unknown", error: own.error };
	const ownId = own.state === "found" ? own.file.vaultId : undefined;
	if (ownId && !isOurs(ownId)) return { verdict: "other", where: "folder", vaultId: ownId };
	if (normalized) {
		// A file at the top level that cannot be read, or names no vault, does not stand in the way.
		const root = await readVaultFile(backend, "");
		const rootId = root.state === "found" ? root.file.vaultId : undefined;
		if (rootId && !isOurs(rootId)) return { verdict: "other", where: "root", vaultId: rootId };
	}
	const fingerprint = own.state === "found" ? own.file.e2eFingerprint : undefined;
	return fingerprint ? { verdict: "ours", claim: !ownId, fingerprint } : { verdict: "ours", claim: !ownId };
}

/**
 * Writes this vault's id into the file at `prefix` where it names none yet. Never over another
 * id, never into a file that names another key than `fingerprint` (the settings'; "" if none).
 */
export async function claimLocation(
	backend: StorageBackend,
	prefix: string,
	vaultId: string,
	fingerprint: string,
	isOurs: (vaultId: string) => boolean,
): Promise<"written" | "unchanged" | "conflict" | "unknown"> {
	return updateVaultFile(backend, normalizePrefix(prefix), { vaultId }, isOurs, fingerprint);
}

/** Whether a vault file found elsewhere belongs to this vault. A file without an id: if it names this vault's key. */
function isOurFile(file: VaultFile, isOurs: (vaultId: string) => boolean, fingerprint: string): boolean {
	return file.vaultId ? isOurs(file.vaultId) : Boolean(fingerprint && file.e2eFingerprint === fingerprint);
}

/** Folders at the top level that are never another vault's: this vault's own pointers, marks and month folders. */
function mayHoldVault(folder: string): boolean {
	return folder !== "index/" && folder !== "removed/" && !/^\d{4}\/$/.test(folder);
}

/**
 * The top-level folders of the bucket that hold another vault's file, for refusing the top level
 * as this vault's place. Cheap and bounded: one folder listing (a single request, see
 * StorageBackend.listFolders), then one read per folder for at most MAX_FOLDERS folders. Only
 * the first level is looked into. Null if the storage cannot list folders or could not be asked:
 * then nothing is refused.
 */
export async function otherVaultFolders(
	backend: StorageBackend,
	isOurs: (vaultId: string) => boolean,
	fingerprint: string,
	max = MAX_FOLDERS,
): Promise<string[] | null> {
	if (!backend.listFolders) return null;
	let folders: string[];
	try {
		folders = await backend.listFolders("");
	} catch {
		return null;
	}
	const candidates = folders.filter(mayHoldVault).slice(0, max);
	const found: string[] = [];
	for (let i = 0; i < candidates.length; i += PARALLEL) {
		const batch = candidates.slice(i, i + PARALLEL);
		const reads = await Promise.all(batch.map((folder) => readVaultFile(backend, folder)));
		reads.forEach((read, j) => {
			if (read.state === "found" && !isOurFile(read.file, isOurs, fingerprint)) found.push(batch[j] ?? "");
		});
	}
	return found.filter(Boolean);
}

/**
 * The backend with writes held back by `gate`: every put and delete waits for it and fails if it
 * rejects. Reading (get, getFresh, list, stream URLs) is never held back.
 */
export function guardWrites(backend: StorageBackend, gate: () => Promise<void>): StorageBackend {
	const guarded: StorageBackend = {
		fingerprint: backend.fingerprint,
		put: async (key, data, contentType) => {
			await gate();
			await backend.put(key, data, contentType);
		},
		get: (key) => backend.get(key),
		getFresh: (key) => backend.getFresh(key),
		streamUrl: (key, ttlSeconds) => backend.streamUrl(key, ttlSeconds),
		test: () => backend.test(),
		list: (prefix) => backend.list(prefix),
		delete: async (key) => {
			await gate();
			await backend.delete(key);
		},
	};
	// Optional abilities stay optional: callers check whether they are there.
	if (backend.putLarge) {
		guarded.putLarge = async (key, data, contentType) => {
			await gate();
			await backend.putLarge?.(key, data, contentType);
		};
	}
	if (backend.serverTime) guarded.serverTime = () => backend.serverTime?.() ?? Promise.resolve(null);
	if (backend.listFolders) guarded.listFolders = (prefix) => backend.listFolders?.(prefix) ?? Promise.resolve([]);
	return guarded;
}

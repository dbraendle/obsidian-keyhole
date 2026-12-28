/**
 * The vault file: what the storage knows about the vault whose folder it is.
 *
 *   {prefix}keyhole-vault.json   {"format":"keyhole-vault-v1","vaultId":"<16 hex>","e2eFingerprint":"<16 hex>"}
 *
 * Both fields are optional: a reader accepts a file with either, both or neither of them, and
 * with fields it does not know, which it keeps when it rewrites the file.
 *
 * - `vaultId` names the vault that uses this folder: the random id from the (synced) settings
 *   (see keychain.ts and vault-identity.ts). It tells "the same vault, set up on another device"
 *   from "another vault in the same storage".
 * - `e2eFingerprint` names the vault's encryption key. The key lives in each device's keychain and
 *   its fingerprint in the settings. When the settings do not reach a device, that device believes
 *   the vault is unencrypted and would create a second key: files encrypted with it cannot be read
 *   anywhere else, and are lost with it. So the storage names the vault's key too.
 *
 * Neither value is secret (the fingerprint only tells keys apart, see keyFingerprint). The name can
 * never be an upload key (those start with a four-digit year folder), a pointer (`index/`) or a
 * mark (`removed/`), so clean-up and deleting never touch it.
 *
 * Keyhole only ever adds a field that is missing (updateVaultFile): it never writes over another
 * fingerprint or another vault's id, and never writes at all while the file cannot be read.
 */
import { decrypt, DecryptError, keyFingerprint } from "./e2e/format";
import { isEncryptedKey, isUploadKey, normalizePrefix } from "./link";
import type { StorageBackend, StoredObject } from "./storage/backend";

export const VAULT_FILE = "keyhole-vault.json";
const FORMAT = "keyhole-vault-v1";
/** A vault id and a key fingerprint are both 16 lowercase hex digits. */
const ID_RE = /^[0-9a-f]{16}$/;
/** For a vault without a recorded key: at most this many of its encrypted files are tried with a key. */
const TRIES = 3;

/** Where the file lies under this vault's key prefix. */
export function vaultFileKey(prefix: string): string {
	return `${normalizePrefix(prefix)}${VAULT_FILE}`;
}

/** What a vault file names. A missing field is not known (yet). */
export interface VaultFile {
	vaultId?: string;
	e2eFingerprint?: string;
	/**
	 * Fields this version does not know (a later version may add some to the same format). They
	 * mean nothing here, but are written back as they were whenever the file is rewritten.
	 */
	extra?: Record<string, unknown>;
}

export function encodeVaultFile(file: VaultFile): string {
	return `${JSON.stringify({ format: FORMAT, vaultId: file.vaultId, e2eFingerprint: file.e2eFingerprint, ...file.extra })}\n`;
}

/**
 * What the text names, or null if it is not such a file. A field that is there but malformed
 * makes the whole file unreadable: it may come from a newer version, so it is left alone.
 */
export function parseVaultFile(text: string): VaultFile | null {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof data !== "object" || data === null) return null;
	const { format, vaultId, e2eFingerprint, ...rest } = data as { format?: unknown; vaultId?: unknown; e2eFingerprint?: unknown } & Record<string, unknown>;
	if (format !== FORMAT) return null;
	const file: VaultFile = {};
	if (Object.keys(rest).length) file.extra = rest;
	if (vaultId !== undefined) {
		if (typeof vaultId !== "string" || !ID_RE.test(vaultId)) return null;
		file.vaultId = vaultId;
	}
	if (e2eFingerprint !== undefined) {
		if (typeof e2eFingerprint !== "string" || !ID_RE.test(e2eFingerprint)) return null;
		file.e2eFingerprint = e2eFingerprint;
	}
	return file;
}

export type VaultFileRead = { state: "found"; file: VaultFile } | { state: "missing" } | { state: "unknown"; error: unknown };

function statusOf(err: unknown): number | undefined {
	return (err as { status?: number } | null)?.status;
}

/**
 * Reads the file. 404 means there is none; so does 403, which S3 answers for a missing object
 * to credentials without s3:ListBucket (credentials that may not read the vault's prefix at all
 * cannot read its files either). Anything else (offline, a server error, a file that is not
 * ours) is "unknown": the caller decides how careful to be, and never writes over it.
 */
export async function readVaultFile(backend: StorageBackend, prefix: string): Promise<VaultFileRead> {
	let data: ArrayBuffer;
	try {
		// The file changes (a device adds the vault's id, later the key's fingerprint): never a cached copy.
		data = await backend.getFresh(vaultFileKey(prefix));
	} catch (err) {
		const status = statusOf(err);
		if (status === 404 || status === 403) return { state: "missing" };
		return { state: "unknown", error: err };
	}
	const file = parseVaultFile(new TextDecoder().decode(data));
	return file ? { state: "found", file } : { state: "unknown", error: new Error(`Unreadable ${vaultFileKey(prefix)}`) };
}

/** Writes the file as given. Only where there is none; everywhere else updateVaultFile. */
export async function writeVaultFile(backend: StorageBackend, prefix: string, file: VaultFile): Promise<void> {
	await backend.put(vaultFileKey(prefix), new TextEncoder().encode(encodeVaultFile(file)).buffer, "application/json");
}

/**
 * Adds to the file what it does not name yet (creating it if there is none). Nothing is written
 * ("conflict") if it names another fingerprint than `add.e2eFingerprint` or `requireFingerprint`,
 * or, while `add.vaultId` is given, an id that `isOurs` does not accept. Nothing is written over a
 * file that cannot be read ("unknown"). Rejects if writing fails.
 */
export async function updateVaultFile(
	backend: StorageBackend,
	prefix: string,
	add: VaultFile,
	isOurs: (vaultId: string) => boolean,
	requireFingerprint = "",
): Promise<"written" | "unchanged" | "conflict" | "unknown"> {
	const read = await readVaultFile(backend, prefix);
	if (read.state === "unknown") return "unknown";
	const file = read.state === "found" ? read.file : {};
	const fingerprint = file.e2eFingerprint;
	if (fingerprint && ((add.e2eFingerprint && fingerprint !== add.e2eFingerprint) || (requireFingerprint && fingerprint !== requireFingerprint))) {
		return "conflict";
	}
	if (add.vaultId && file.vaultId && !isOurs(file.vaultId)) return "conflict";
	// Whatever else the file holds stays in it (see VaultFile.extra).
	const next: VaultFile = { ...file, vaultId: file.vaultId ?? add.vaultId, e2eFingerprint: fingerprint ?? add.e2eFingerprint };
	if (read.state === "found" && next.vaultId === file.vaultId && next.e2eFingerprint === fingerprint) return "unchanged";
	await writeVaultFile(backend, prefix, next);
	return "written";
}

/** The encrypted Keyhole uploads under this prefix, or null if the storage could not be asked. */
async function encryptedUploads(backend: StorageBackend, prefix: string): Promise<StoredObject[] | null> {
	const normalized = normalizePrefix(prefix);
	try {
		return (await backend.list(normalized)).filter((o) => isEncryptedKey(o.key) && isUploadKey(o.key, normalized));
	} catch (err) {
		// WebDAV answers 404 for a folder that does not exist (yet).
		return statusOf(err) === 404 ? [] : null;
	}
}

/**
 * Whether `key` opens the vault's encrypted files: the smallest few are tried. "no" only if every
 * one tried failed to decrypt; a file that could not be fetched makes it "unknown".
 */
export async function keyOpensFiles(backend: StorageBackend, files: StoredObject[], key: Uint8Array<ArrayBuffer>): Promise<"yes" | "no" | "unknown"> {
	const tried = [...files].sort((a, b) => a.size - b.size).slice(0, TRIES);
	let unsure = tried.length === 0;
	for (const file of tried) {
		try {
			await decrypt(key, await backend.get(file.key));
			return "yes";
		} catch (err) {
			if (!(err instanceof DecryptError && err.reason === "wrong-key-or-damaged")) unsure = true;
		}
	}
	return unsure ? "unknown" : "no";
}

/**
 * What the storage says about a key for this vault (`key` null: about creating a new one).
 * - "fits": the file names this key (`recorded`), or no file names a key and the key opens the
 *   vault's encrypted files (the caller records it).
 * - "free": nothing names a key yet, and there are no encrypted files: any key may become the
 *   vault's key (the caller records it).
 * - "other": the file names another key (`fingerprint`), or no file names a key but there are
 *   encrypted files that this key does not open, or that exist while no key was given
 *   (`fingerprint` null).
 * - "unknown": the storage could not be asked.
 */
export type KeyJudgement =
	| { verdict: "fits"; recorded: boolean }
	| { verdict: "free" }
	| { verdict: "other"; fingerprint: string | null }
	| { verdict: "unknown"; error: unknown };

export async function judgeKey(backend: StorageBackend, prefix: string, key: Uint8Array<ArrayBuffer> | null): Promise<KeyJudgement> {
	const file = await readVaultFile(backend, prefix);
	if (file.state === "unknown") return { verdict: "unknown", error: file.error };
	const fingerprint = file.state === "found" ? file.file.e2eFingerprint : undefined;
	if (fingerprint) {
		return key && (await keyFingerprint(key)) === fingerprint ? { verdict: "fits", recorded: true } : { verdict: "other", fingerprint };
	}
	// No file, or one that names only the vault: the encrypted files decide.
	const files = await encryptedUploads(backend, prefix);
	if (files === null) return { verdict: "unknown", error: new Error("Cannot list the storage") };
	if (!files.length) return { verdict: "free" };
	if (!key) return { verdict: "other", fingerprint: null };
	const opens = await keyOpensFiles(backend, files, key);
	if (opens === "yes") return { verdict: "fits", recorded: false };
	if (opens === "no") return { verdict: "other", fingerprint: null };
	return { verdict: "unknown", error: new Error("Cannot read the vault's encrypted files") };
}

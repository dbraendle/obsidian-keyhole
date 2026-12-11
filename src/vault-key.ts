/**
 * The vault's encryption key, as the storage knows it.
 *
 * The key lives in each device's keychain and its fingerprint in the (synced) settings. When
 * the settings do not reach a device, that device believes the vault is unencrypted and would
 * create a second key: files encrypted with it cannot be read anywhere else, and are lost with
 * it. So the storage names the vault's key too, next to the uploads:
 *
 *   {prefix}keyhole-vault.json   {"format":"keyhole-vault-v1","e2eFingerprint":"<16 hex>"}
 *
 * The fingerprint is not secret (it only tells keys apart, see keyFingerprint). The name can
 * never be an upload key (those start with a four-digit year folder), a pointer (`index/`) or
 * a mark (`removed/`), so clean-up and deleting never touch it.
 *
 * Keyhole writes the file when encryption is set up, and on a device whose key fits where it is
 * still missing (vaults set up before it existed, or a new key prefix). It never overwrites it
 * with another fingerprint.
 */
import { decrypt, DecryptError, keyFingerprint } from "./e2e/format";
import { isEncryptedKey, isUploadKey, normalizePrefix } from "./link";
import type { StorageBackend, StoredObject } from "./storage/backend";

export const VAULT_FILE = "keyhole-vault.json";
const FORMAT = "keyhole-vault-v1";
const FINGERPRINT_RE = /^[0-9a-f]{16}$/;
/** For a vault without the file: at most this many of its encrypted files are tried with a key. */
const TRIES = 3;

/** Where the file lies under this vault's key prefix. */
export function vaultFileKey(prefix: string): string {
	return `${normalizePrefix(prefix)}${VAULT_FILE}`;
}

export function encodeVaultFile(fingerprint: string): string {
	return `${JSON.stringify({ format: FORMAT, e2eFingerprint: fingerprint })}\n`;
}

/** The fingerprint the file names, or null if the text is not such a file. */
export function parseVaultFile(text: string): string | null {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof data !== "object" || data === null) return null;
	const { format, e2eFingerprint } = data as { format?: unknown; e2eFingerprint?: unknown };
	return format === FORMAT && typeof e2eFingerprint === "string" && FINGERPRINT_RE.test(e2eFingerprint) ? e2eFingerprint : null;
}

export type VaultFileRead = { state: "found"; fingerprint: string } | { state: "missing" } | { state: "unknown"; error: unknown };

function statusOf(err: unknown): number | undefined {
	return (err as { status?: number } | null)?.status;
}

/**
 * Reads the file. 404 means there is none; so does 403, which S3 answers for a missing object
 * to credentials without s3:ListBucket (credentials that may not read the vault's prefix at all
 * cannot read its files either). Anything else (offline, a server error, a file that is not
 * ours) is "unknown": the caller decides how careful to be.
 */
export async function readVaultFile(backend: StorageBackend, prefix: string): Promise<VaultFileRead> {
	let data: ArrayBuffer;
	try {
		data = await backend.get(vaultFileKey(prefix));
	} catch (err) {
		const status = statusOf(err);
		if (status === 404 || status === 403) return { state: "missing" };
		return { state: "unknown", error: err };
	}
	const fingerprint = parseVaultFile(new TextDecoder().decode(data));
	return fingerprint ? { state: "found", fingerprint } : { state: "unknown", error: new Error(`Unreadable ${vaultFileKey(prefix)}`) };
}

export async function writeVaultFile(backend: StorageBackend, prefix: string, fingerprint: string): Promise<void> {
	await backend.put(vaultFileKey(prefix), new TextEncoder().encode(encodeVaultFile(fingerprint)).buffer, "application/json");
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
 * - "fits": the file names this key (`recorded`), or there is no file and the key opens the
 *   vault's encrypted files (the caller records it).
 * - "free": nothing names a key yet, and there are no encrypted files: any key may become the
 *   vault's key (the caller records it).
 * - "other": the file names another key (`fingerprint`), or there is no file but encrypted files
 *   that this key does not open, or that exist while no key was given (`fingerprint` null).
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
	if (file.state === "found") {
		return key && (await keyFingerprint(key)) === file.fingerprint ? { verdict: "fits", recorded: true } : { verdict: "other", fingerprint: file.fingerprint };
	}
	const files = await encryptedUploads(backend, prefix);
	if (files === null) return { verdict: "unknown", error: new Error("Cannot list the storage") };
	if (!files.length) return { verdict: "free" };
	if (!key) return { verdict: "other", fingerprint: null };
	const opens = await keyOpensFiles(backend, files, key);
	if (opens === "yes") return { verdict: "fits", recorded: false };
	if (opens === "no") return { verdict: "other", fingerprint: null };
	return { verdict: "unknown", error: new Error("Cannot read the vault's encrypted files") };
}

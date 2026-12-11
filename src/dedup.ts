/**
 * Storing each file only once, across months, names and devices.
 *
 * Files keep their readable place (`{prefix}{yyyy}/{mm}/{hash16}-{name}`). Next to them,
 * a small pointer per content (`{prefix}index/{id}`) holds the key the content was stored
 * under. Before an upload Keyhole asks for the pointer: if it leads to a file that still
 * exists, the new link points there and nothing goes up.
 *
 * A pointer is only a shortcut. If it is missing, unreadable or leads nowhere, the file is
 * simply uploaded again and the pointer rewritten, so nothing here can lose a file.
 */
import { sha256Hex } from "./crypto";
import { indexId, indexMac } from "./e2e/format";
import { isEncryptedKey, isUploadKey, isValidKey, normalizePrefix } from "./link";
import type { KeyholeSettings } from "./settings";
import type { StorageBackend, StoredObject } from "./storage/backend";
import { runLimited } from "./upload-rules";

const INDEX_FOLDER = "index/";
const POINTER_HEADER = "keyhole-index-v1";
const POINTER_ID_RE = /^index\/(?:[0-9a-f]{64}|[0-9a-f]{32})$/;

/**
 * Describes how a picture was prepared before upload. Two devices with the same settings
 * produce the same description, even if their image encoders produce different bytes.
 */
export type Preparation = Pick<KeyholeSettings, "optimizeImages" | "imageMaxEdge" | "imageQuality" | "imageMetadata">;

export function renditionOf(settings: Preparation): string {
	const resize = settings.optimizeImages ? `resize=${settings.imageMaxEdge}@${settings.imageQuality}` : "resize=off";
	return `${resize};metadata=${settings.imageMetadata}`;
}

/**
 * Content id (64 hex), derived from the file as it was picked, not from the bytes that go
 * up: re-encoding a picture gives different bytes on different devices, so hashing those
 * would store the same picture several times. A picture that was changed before upload
 * also folds in how (see renditionOf): the same original prepared differently is a
 * different file and must never be linked in its place (for example a copy that kept its
 * location instead of one that had it removed).
 */
export async function contentId(originalSha256Hex: string, rendition: string | null): Promise<string> {
	if (rendition === null) return originalSha256Hex;
	return sha256Hex(`keyhole-rendition-v1\n${originalSha256Hex}\n${rendition}`);
}

/** The pointer's name: the content id, or for encrypted files a keyed hash of it. */
export async function pointerId(content: string, vaultKey: Uint8Array<ArrayBuffer> | null): Promise<string> {
	return vaultKey ? indexId(vaultKey, content) : content;
}

export function pointerKey(prefix: string, id: string): string {
	return `${normalizePrefix(prefix)}${INDEX_FOLDER}${id}`;
}

/** True for pointers under this (normalized) prefix. */
export function isPointerKey(key: string, prefix: string): boolean {
	return key.startsWith(prefix) && POINTER_ID_RE.test(key.slice(prefix.length));
}

export function encodePointer(target: string, mac = ""): string {
	return `${POINTER_HEADER}\n${target}\n${mac}\n`;
}

export function parsePointer(text: string): { target: string; mac: string } | null {
	const [header, target = "", mac = ""] = text.split("\n");
	if (header !== POINTER_HEADER || !isValidKey(target)) return null;
	return { target, mac };
}

/** Whether an object with exactly this key exists. Throws if the storage cannot be asked. */
export async function exists(backend: StorageBackend, key: string): Promise<boolean> {
	try {
		return (await backend.list(key)).some((o) => o.key === key);
	} catch (err) {
		// WebDAV answers 404 for a folder that does not exist (yet).
		if ((err as { status?: number }).status === 404) return false;
		throw err;
	}
}

export class ContentIndex {
	constructor(
		private readonly backend: () => StorageBackend,
		private readonly prefix: () => string,
		/** Brings a missing file back (from the trash). Resolves to false if it cannot. */
		private readonly recover: (key: string) => Promise<boolean> = () => Promise.resolve(false),
	) {}

	/** Key of a stored file with this content, or null. Never throws: a failed look-up means "upload it". */
	async find(id: string, vaultKey: Uint8Array<ArrayBuffer> | null): Promise<string | null> {
		try {
			const backend = this.backend();
			const pointer = parsePointer(new TextDecoder().decode(await backend.get(pointerKey(this.prefix(), id))));
			// Only ever lead to a Keyhole upload of this vault, never to a pointer, the trash or other files.
			if (!pointer || !isUploadKey(pointer.target, normalizePrefix(this.prefix()))) return null;
			// Plain and encrypted pointers have different names, but never trust that alone.
			if (isEncryptedKey(pointer.target) !== Boolean(vaultKey)) return null;
			if (vaultKey && pointer.mac !== (await indexMac(vaultKey, id, pointer.target))) return null;
			if (await exists(backend, pointer.target)) return pointer.target;
			// The file is in the trash: bring it back rather than uploading it again.
			return (await this.recover(pointer.target)) ? pointer.target : null;
		} catch {
			return null;
		}
	}

	/**
	 * Writes (or rewrites) the pointer. Rewriting it on every reuse also marks the file as
	 * recently used, which clean-up respects (see recentlyUsedKeys). Never throws; resolves
	 * to false if the pointer could not be written.
	 */
	async remember(id: string, target: string, vaultKey: Uint8Array<ArrayBuffer> | null): Promise<boolean> {
		try {
			const mac = vaultKey ? await indexMac(vaultKey, id, target) : "";
			const body = new TextEncoder().encode(encodePointer(target, mac));
			await this.backend().put(pointerKey(this.prefix(), id), body.buffer, "text/plain");
			return true;
		} catch {
			return false;
		}
	}
}

const PLAIN_TAIL_RE = /^(.*?)\d{4}\/\d{2}\/([0-9a-f]{16})-[A-Za-z0-9._-]+$/;

/**
 * Removes the plain pointers that lead to `key`, once the file is deleted for good.
 * A plain pointer carries the content's hash and the file's name; it must not outlive the
 * file (for example after "Encrypt existing files" and clean-up). Plain keys carry the first
 * 16 hex of the content id, which is the start of the pointer's name, so only a few pointers
 * are read. Encrypted pointers have keyed names and reveal nothing; they are left alone and
 * correct themselves on the next look-up. Best effort: never throws.
 */
export async function dropPointers(backend: StorageBackend, key: string, prefixes: string[]): Promise<void> {
	const m = PLAIN_TAIL_RE.exec(key);
	if (!m?.[2]) return;
	for (const prefix of new Set([m[1] ?? "", ...prefixes.map(normalizePrefix)])) {
		try {
			for (const o of await backend.list(`${prefix}${INDEX_FOLDER}${m[2]}`)) {
				if (!isPointerKey(o.key, prefix)) continue;
				const pointer = parsePointer(new TextDecoder().decode(await backend.get(o.key)));
				if (pointer?.target === key) await backend.delete(o.key);
			}
		} catch {
			// The pointer stays; it is ignored once its file is gone.
		}
	}
}

/**
 * Keys of files that were linked again recently (their pointer was rewritten after
 * `cutoff`). Clean-up treats them like new uploads: a note that uses one may not have
 * reached this device yet. Only recent pointers are read, so this stays cheap.
 * Pointers with an unknown date count as recent. A recent pointer that cannot be read makes
 * this throw: clean-up must not offer a file it cannot tell is protected.
 */
export async function recentlyUsedKeys(backend: StorageBackend, objects: StoredObject[], prefix: string, cutoff: number): Promise<Set<string>> {
	const recent = objects.filter((o) => isPointerKey(o.key, prefix) && (o.lastModified === 0 || o.lastModified >= cutoff));
	const out = new Set<string>();
	await runLimited(recent, 4, async (o) => {
		const pointer = parsePointer(new TextDecoder().decode(await backend.get(o.key)));
		if (pointer) out.add(pointer.target);
	});
	return out;
}

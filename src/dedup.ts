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
// index/<content id or keyed id>-<tag of the target>
const POINTER_RE = /^index\/((?:[0-9a-f]{64}|[0-9a-f]{32}))-([0-9a-f]{16})$/;
// The first 16 hex of an upload key's last segment: the bytes' hash, or an encrypted object's id.
const TAG_RE = /(?:^|\/)([0-9a-f]{16})(?:-[A-Za-z0-9._-]+|[0-9a-f]{16}\.khe)$/;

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

/** The tag of an upload key (see TAG_RE), or null for keys Keyhole did not upload. */
export function tagOf(key: string): string | null {
	return TAG_RE.exec(key)?.[1] ?? null;
}

/**
 * Where the pointer for content `id` leading to `target` lives. The name ends in the target's
 * tag, so clean-up can tell from a listing alone which pointers lead nowhere anymore.
 */
export function pointerKey(prefix: string, id: string, target: string): string {
	return `${normalizePrefix(prefix)}${INDEX_FOLDER}${id}-${tagOf(target) ?? "0".repeat(16)}`;
}

/** The id and target tag of a pointer under this (normalized) prefix, or null. */
export function parsePointerKey(key: string, prefix: string): { id: string; tag: string } | null {
	if (!key.startsWith(prefix)) return null;
	const m = POINTER_RE.exec(key.slice(prefix.length));
	return m?.[1] && m[2] ? { id: m[1], tag: m[2] } : null;
}

/** True for pointers under this (normalized) prefix. */
export function isPointerKey(key: string, prefix: string): boolean {
	return parsePointerKey(key, prefix) !== null;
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
			const prefix = normalizePrefix(this.prefix());
			const candidates = (await listOrNothing(backend, `${prefix}${INDEX_FOLDER}${id}-`))
				.filter((o) => parsePointerKey(o.key, prefix)?.id === id)
				.sort((a, b) => b.lastModified - a.lastModified);
			for (const o of candidates) {
				const target = await this.verified(backend, o.key, id, vaultKey);
				if (!target) continue;
				if (await exists(backend, target)) return target;
				// The file is in the trash: bring it back rather than uploading it again.
				if (await this.recover(target)) return target;
			}
			return null;
		} catch {
			return null;
		}
	}

	/** The target of a pointer if it may be followed, else null. */
	private async verified(backend: StorageBackend, key: string, id: string, vaultKey: Uint8Array<ArrayBuffer> | null): Promise<string | null> {
		const pointer = parsePointer(new TextDecoder().decode(await backend.get(key)));
		const prefix = normalizePrefix(this.prefix());
		// Only ever lead to a Keyhole upload of this vault, never to a pointer, the trash or other files.
		if (!pointer || !isUploadKey(pointer.target, prefix)) return null;
		// The name must match the target, or clean-up could not tell when it leads nowhere.
		if (parsePointerKey(key, prefix)?.tag !== tagOf(pointer.target)) return null;
		// Plain and encrypted pointers have different names, but never trust that alone.
		if (isEncryptedKey(pointer.target) !== Boolean(vaultKey)) return null;
		if (vaultKey && pointer.mac !== (await indexMac(vaultKey, id, pointer.target))) return null;
		return pointer.target;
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
			await this.backend().put(pointerKey(this.prefix(), id, target), body.buffer, "text/plain");
			return true;
		} catch {
			return false;
		}
	}
}

async function listOrNothing(backend: StorageBackend, prefix: string): Promise<StoredObject[]> {
	try {
		return await backend.list(prefix);
	} catch (err) {
		// WebDAV answers 404 for a folder that does not exist (yet).
		if ((err as { status?: number }).status === 404) return [];
		throw err;
	}
}

/**
 * Removes the pointers that lead to `key`, once the file is deleted for good. A plain pointer
 * carries the content's hash and the file's name; it must not outlive the file (for example
 * after "Encrypt existing files" and clean-up). Resolves to the pointers it could not remove.
 */
export async function dropPointers(backend: StorageBackend, key: string, prefixes: string[]): Promise<string[]> {
	const tag = tagOf(key);
	if (!tag) return [];
	const failed: string[] = [];
	for (const prefix of new Set(prefixes.map(normalizePrefix))) {
		let objects: StoredObject[];
		try {
			objects = await listOrNothing(backend, `${prefix}${INDEX_FOLDER}`);
		} catch {
			failed.push(`${prefix}${INDEX_FOLDER}`);
			continue;
		}
		for (const o of objects) {
			if (parsePointerKey(o.key, prefix)?.tag !== tag) continue;
			try {
				const pointer = parsePointer(new TextDecoder().decode(await backend.get(o.key)));
				if (!pointer || pointer.target === key) await backend.delete(o.key);
			} catch (err) {
				// 404: it is gone already. Only other errors leave a pointer behind.
				if ((err as { status?: number }).status !== 404) failed.push(o.key);
			}
		}
	}
	return failed;
}

/**
 * Pointers in a listing whose target cannot exist: no object in the listing (in place or in
 * the trash) carries their tag. Needs no reads, so emptying the trash can sweep them every
 * time, also those left behind by older versions or by deletes outside Keyhole.
 */
export function danglingPointers(objects: StoredObject[], prefix: string, trashOriginals: string[]): string[] {
	const tags = new Set<string>();
	for (const key of [...objects.map((o) => o.key), ...trashOriginals]) {
		if (isPointerKey(key, prefix)) continue;
		const tag = tagOf(key);
		if (tag) tags.add(tag);
	}
	return objects.map((o) => o.key).filter((key) => {
		const parsed = parsePointerKey(key, prefix);
		return parsed !== null && !tags.has(parsed.tag);
	});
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
		// A recent pointer that cannot be read as one leaves its file unknown: fail, don't guess.
		if (!pointer) throw new Error(`Unreadable pointer ${o.key}`);
		out.add(pointer.target);
	});
	return out;
}

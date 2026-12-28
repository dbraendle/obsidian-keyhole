import { sha256Hex } from "./crypto";
import { sha256HexOfBlob } from "./sha256";
import { MULTIPART_THRESHOLD_BYTES } from "./storage/multipart";
import { createEncryptor, encryptedSource, objectId } from "./e2e/format";
import { buildEncryptedKey, buildKey, safeFileName, type KeyholeRef } from "./link";
import { blobSource } from "./storage/source";
import { extensionForMime, mimeOf } from "./mime";
import type { Resolver } from "./resolver";
import type { KeyholeSettings } from "./settings";
import type { StorageBackend, StoredObject } from "./storage/backend";
import { prepareImage } from "./image";
import { contentId, ContentIndex, exists, pointerId, renditionOf, statOf, type Preparation } from "./dedup";
import { isIsoMedia, mediaDataSha256 } from "./media-id";

/** Names the content id of a video by its media data only (see media-id.ts). */
const VIDEO_MEDIA_RENDITION = "video-media-data-v1";
import { unmarkIfMarked } from "./marks";
import { t } from "./i18n";

export interface UploadContext {
	settings: () => KeyholeSettings;
	backend: () => StorageBackend;
	resolver: Resolver;
	/** The key to encrypt new uploads with, or null if encryption is off. Rejects if it is on but this device has no key, or not the vault's key. */
	encryptionKey: () => Promise<Uint8Array<ArrayBuffer> | null>;
}

export interface StoredFile {
	ref: KeyholeRef;
	/** File name after optimization (the extension may have changed). */
	name: string;
	bytes: number;
	originalBytes: number;
}

/** How long to wait between checks that a finished upload is listed (storages that list a moment late). */
const CONFIRM_DELAYS_MS = [0, 500, 1500];

/**
 * Uploads files to the storage. Paste, drop and the picker do not call this directly: they save
 * the file in the vault first and move it from there (see attach.ts and migrate.ts).
 */
export class Uploader {
	private readonly index: ContentIndex;

	constructor(private readonly ctx: UploadContext) {
		this.index = new ContentIndex(ctx.backend, () => ctx.settings().keyPrefix);
	}

	/**
	 * Prepares the file if it is an image (size and metadata, as set), uploads it under its
	 * content-addressed key and keeps a copy in the cache. Resolves only once the storage
	 * lists the file (or, when an existing file is linked instead, once it is known to exist).
	 * Used by the migration of local attachments (which paste, drop and the picker go
	 * through too) and by re-uploads.
	 */
	async store(original: File, originalName: string, optimize = true): Promise<StoredFile> {
		const settings = this.ctx.settings();
		// Read once: the picture is prepared with exactly the settings its content id names,
		// even if they change while it waits in the queue.
		const preparation: Preparation = {
			optimizeImages: settings.optimizeImages,
			imageMaxEdge: settings.imageMaxEdge,
			imageQuality: settings.imageQuality,
			imageMetadata: settings.imageMetadata,
		};
		let file = original;
		let name = originalName;
		// Files that are in the storage already were prepared when they went up: never touch them again.
		if (optimize) {
			const smaller = await this.optimize(original, originalName, preparation);
			if (smaller) {
				file = smaller;
				name = smaller.name;
			}
		}
		const backend = this.ctx.backend();
		const vaultKey = await this.ctx.encryptionKey();
		const safeName = safeFileName(name, extensionForMime(file.type));
		// Large files go up in parts where the storage can do that, so they never
		// have to fit into memory as a whole (phones run out of it).
		const large = file.size > MULTIPART_THRESHOLD_BYTES && backend.putLarge !== undefined;
		const hash = await hashOf(file, large);
		const date = new Date();
		// The pointer is named after the file as it was picked (plus how it was prepared), see
		// contentId. The key itself stays named after the bytes that go up: one key, one content.
		const prepared = file !== original;
		// Videos: phones hand out the same video with new container timestamps each time it is
		// picked, so the pointer is named after the media data only (see media-id.ts). Only when
		// deduplication is on: it costs a second pass over the file.
		const media = settings.dedupUploads && !prepared && isIsoMedia(name, file.type) ? await mediaDataSha256(file).catch(() => null) : null;
		const id = media
			? await contentId(media, VIDEO_MEDIA_RENDITION)
			: await contentId(
					prepared ? await hashOf(original, original.size > MULTIPART_THRESHOLD_BYTES) : hash,
					// The output format too: a device that writes JPEG (iOS) must not link another device's
					// WebP under a .jpg name, and the other way round.
					prepared ? `${renditionOf(preparation)};type=${file.type}` : null,
				);

		const pointer = settings.dedupUploads ? await pointerId(id, vaultKey) : null;
		if (pointer) {
			const existing = await this.index.find(pointer, vaultKey);
			// Rewriting the pointer marks the file as used again, so clean-up leaves it alone for a
			// while. If that fails, the file is not protected: upload it instead of linking it.
			// Checking once more afterwards narrows the window in which another device removes it.
			// A file marked for deletion is needed again: take the mark back. If it is marked and
			// that fails (credentials that may not delete), upload instead (a new key), so nothing
			// linked from now on is still marked.
			if (
				existing &&
				(await this.index.remember(pointer, existing, vaultKey)) &&
				(await exists(backend, existing).catch(() => false)) &&
				(await unmarkIfMarked(backend, existing).then(
					() => true,
					() => false,
				))
			) {
				const ref: KeyholeRef = vaultKey ? { alias: settings.alias, key: existing, name: safeName } : { alias: settings.alias, key: existing };
				// Not primed with this device's bytes: the stored file may be another device's encoding.
				return { ref, name, bytes: file.size, originalBytes: original.size };
			}
		}

		let ref: KeyholeRef;
		let source = blobSource(file);
		let contentType: string;
		if (vaultKey) {
			// Encrypted: the key says nothing about the file; its name stays in the link.
			ref = {
				alias: settings.alias,
				key: buildEncryptedKey({ prefix: settings.keyPrefix, date, id: await objectId(vaultKey, hash) }),
				name: safeName,
			};
			source = encryptedSource(await createEncryptor(vaultKey), file);
			contentType = "application/octet-stream";
		} else {
			ref = { alias: settings.alias, key: buildKey({ prefix: settings.keyPrefix, date, hash, fileName: safeName }) };
			contentType = file.type || mimeOf(ref.key);
		}

		if (large && backend.putLarge) {
			await backend.putLarge(ref.key, source, contentType);
			await this.ctx.resolver.prime(ref, file);
		} else {
			const stored = await source.read(0, source.size);
			await backend.put(ref.key, stored, contentType);
			await this.ctx.resolver.prime(ref, file, stored);
		}
		// Nothing counts as stored (no link is rewritten, no local copy removed) until the storage shows it.
		await confirmStored(backend, ref.key, source.size);
		// The same bytes may have been stored (and marked for deletion) under this key before.
		// Only an existing mark is deleted, and the upload never fails over it: it is stored and
		// linked, and showing it later takes the mark back.
		await unmarkIfMarked(backend, ref.key).catch(() => undefined);
		if (pointer) await this.index.remember(pointer, ref.key, vaultKey);
		return { ref, name, bytes: file.size, originalBytes: original.size };
	}

	/** One image at a time: decoding a 12-megapixel photo takes a lot of memory on phones. */
	private optimizing: Promise<unknown> = Promise.resolve();

	/**
	 * The prepared picture, or null to upload the original. If preparing fails and the user
	 * chose to remove metadata, this rejects instead: the original would carry exactly what
	 * should not go up (the caller keeps the local attachment). Only a failed shrink with
	 * metadata kept falls back to the original.
	 */
	private optimize(file: File, name: string, settings: Preparation): Promise<File | null> {
		const run = this.optimizing.then(() =>
			prepareImage(file, name, {
				resize: settings.optimizeImages,
				maxEdge: settings.imageMaxEdge,
				quality: settings.imageQuality / 100,
				metadata: settings.imageMetadata,
			}),
		);
		this.optimizing = run.catch(() => undefined);
		return run.catch((err: unknown) => {
			if (settings.imageMetadata === "keep") return null;
			throw new Error(t("upload.metadataFailed", { message: err instanceof Error ? err.message : String(err) }));
		});
	}
}

/**
 * What a storage answers when it cannot be asked for a listing at all: credentials without the
 * right to list (403: S3 without s3:ListBucket, or allowed to list the vault's folder only), a
 * server that does not know the request (405, 501: WebDAV without PROPFIND, e.g. plain nginx).
 */
const CANNOT_LIST = new Set([403, 405, 501]);

/**
 * Confirms that an upload arrived: the storage lists the object, with the size that went up
 * where it reports one (0 means it does not). Some storages list a new object a moment late,
 * so it asks a few times before it gives up. Throws if the object is not there.
 *
 * A storage that cannot list (see CANNOT_LIST) has nothing more to say than its answer to the
 * upload itself, which it accepted: that stands, as it did before 0.12. A storage that cannot
 * be reached, or fails otherwise, confirms nothing.
 */
export async function confirmStored(backend: StorageBackend, key: string, size: number, delays: number[] = CONFIRM_DELAYS_MS): Promise<void> {
	for (const delay of delays) {
		if (delay) await new Promise((resolve) => window.setTimeout(resolve, delay));
		let found: StoredObject | null;
		try {
			found = await statOf(backend, key);
		} catch (err) {
			if (CANNOT_LIST.has((err as { status?: number } | null)?.status ?? 0)) return;
			throw err;
		}
		if (!found) continue;
		if (found.size > 0 && found.size !== size) throw new Error(t("upload.sizeMismatch", { expected: size, actual: found.size }));
		return;
	}
	throw new Error(t("upload.notConfirmed"));
}

/** SHA-256 of a file; large files are hashed in pieces so they never have to fit into memory. */
async function hashOf(file: Blob, large: boolean): Promise<string> {
	return large ? sha256HexOfBlob(file) : sha256Hex(await file.arrayBuffer());
}

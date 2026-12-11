import { encodeKeyPath, http, serverDate, StorageError, TEST_KEY, type StorageBackend, type StoredObject } from "./backend";
import { parseDavList, parseKeyholeList } from "./listing";
import { signKey } from "./keyhole-sign";
import { isLocalHost } from "./s3";
import { t } from "../i18n";

/** How many folders a WebDAV listing asks for at once. */
const LIST_PARALLEL = 4;

export interface HttpStoreConfig {
	/** Base URL; object keys are appended to it. */
	baseUrl: string;
	auth: "bearer" | "basic";
	username: string;
	/** Bearer token or Basic password. */
	secret: string;
	/** Keyhole server: supports signed URLs for streaming and creates folders itself. */
	keyholeServer: boolean;
}

/**
 * Plain HTTP PUT/GET storage: WebDAV servers (Nextcloud, Synology, rclone serve
 * webdav, Caddy, nginx) and the Keyhole reference server.
 */
export class HttpBackend implements StorageBackend {
	readonly fingerprint: string;
	private readonly base: string;
	private readonly authHeader: string;
	private readonly knownFolders = new Set<string>();

	constructor(private readonly config: HttpStoreConfig) {
		let url: URL;
		try {
			url = new URL(config.baseUrl.trim());
		} catch {
			throw new StorageError(t("storage.httpInvalidUrl"));
		}
		if (url.protocol !== "https:" && !isLocalHost(url.hostname)) {
			throw new StorageError(t("storage.httpHttps"));
		}
		if (url.username || url.password) throw new StorageError(t("storage.httpCredentialsInUrl"));
		if (!config.secret) throw new StorageError(t("storage.httpNoCredentials"));
		this.base = url.toString().replace(/\/?$/, "/");
		this.authHeader =
			config.auth === "basic"
				? `Basic ${base64(`${config.username}:${config.secret}`)}`
				: `Bearer ${config.secret}`;
		this.fingerprint = `http:${url.host}${url.pathname}`;
	}

	private url(key: string): string {
		return this.base + encodeKeyPath(key);
	}

	async put(key: string, data: ArrayBuffer, contentType: string): Promise<void> {
		const request = {
			url: this.url(key),
			method: "PUT",
			contentType,
			headers: { Authorization: this.authHeader },
			body: data,
		};
		try {
			await http(request, t("storage.uploadFailed"));
		} catch (err) {
			// The parent collection does not exist yet: WebDAV says 409, Nextcloud 404 when more
			// than one level is missing (the first upload, a new year).
			if (!(err instanceof StorageError) || (err.status !== 409 && err.status !== 404) || this.config.keyholeServer) throw err;
			await this.createFolders(key);
			await http(request, t("storage.uploadFailed"));
		}
	}

	private async createFolders(key: string): Promise<void> {
		const segments = key.split("/").slice(0, -1);
		let path = "";
		for (const segment of segments) {
			path += `${segment}/`;
			if (this.knownFolders.has(path)) continue;
			try {
				await http(
					{ url: this.base + encodeKeyPath(path), method: "MKCOL", headers: { Authorization: this.authHeader } },
					t("storage.mkcolFailed"),
				);
			} catch (err) {
				// 405 Method Not Allowed: the collection already exists.
				if (!(err instanceof StorageError) || err.status !== 405) throw err;
			}
			this.knownFolders.add(path);
		}
	}

	async get(key: string): Promise<ArrayBuffer> {
		const res = await http(
			// no-cache: the server marks files as immutable, but a file can move to the trash; a
			// copy from the HTTP cache would hide that, and self-healing would never run.
			{ url: this.url(key), method: "GET", headers: { Authorization: this.authHeader, "Cache-Control": "no-cache" } },
			t("storage.downloadFailed"),
		);
		return res.arrayBuffer;
	}

	async streamUrl(key: string, ttlSeconds: number): Promise<string | null> {
		if (!this.config.keyholeServer || this.config.auth !== "bearer") return null;
		const expires = Math.floor(Date.now() / 1000) + Math.max(60, Math.floor(ttlSeconds));
		const sig = await signKey(this.config.secret, "GET", key, expires);
		return `${this.url(key)}?ke=${expires}&ks=${sig}`;
	}

	async list(prefix: string): Promise<StoredObject[]> {
		if (this.config.keyholeServer) {
			const url = `${this.base}?list=1${prefix ? `&prefix=${encodeURIComponent(prefix)}` : ""}`;
			const res = await http({ url, method: "GET", headers: { Authorization: this.authHeader } }, t("storage.listFailed"));
			return parseKeyholeList(res.json);
		}
		// WebDAV: walk the collections with Depth 1 (Depth: infinity is often disabled).
		const basePath = decodeURIComponent(new URL(this.base).pathname);
		const out: StoredObject[] = [];
		const queue = [prefix.replace(/[^/]*$/, "")];
		// A few folders at a time: a trash with many day folders must not take one round trip each.
		const walk = async (): Promise<void> => {
			for (let folder = queue.shift(); folder !== undefined; folder = queue.shift()) await this.listFolder(folder, prefix, basePath, queue, out);
		};
		// Workers stop when the queue is empty for a moment; others may still add folders to it.
		while (queue.length) await Promise.all(Array.from({ length: Math.min(LIST_PARALLEL, queue.length) }, () => walk()));
		return out;
	}

	/** One PROPFIND (Depth 1): files under `prefix` go to `out`, subfolders that may hold some to `queue`. */
	private async listFolder(folder: string, prefix: string, basePath: string, queue: string[], out: StoredObject[]): Promise<void> {
		const res = await http(
			{
				url: this.base + encodeKeyPath(folder),
				method: "PROPFIND",
				headers: { Authorization: this.authHeader, Depth: "1", "Content-Type": "application/xml" },
				body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>',
			},
			t("storage.listFailed"),
		);
		for (const entry of parseDavList(res.text)) {
			if (!entry.path.startsWith(basePath)) continue;
			const key = entry.path.slice(basePath.length).replace(/\/$/, "");
			if (!key || key === folder.replace(/\/$/, "")) continue;
			// Only folders that can hold keys under the prefix ("index/ab" skips index/cd…).
			if (entry.collection) {
				if (`${key}/`.startsWith(prefix) || prefix.startsWith(`${key}/`)) queue.push(`${key}/`);
			} else if (key.startsWith(prefix)) out.push({ key, size: entry.size, sizeKnown: entry.sizeKnown, lastModified: entry.lastModified });
		}
	}

	async move(from: string, to: string): Promise<boolean> {
		if (this.config.keyholeServer) return this.moveOnKeyholeServer(from, to);
		return this.davTransfer("MOVE", from, to);
	}

	async copy(from: string, to: string): Promise<boolean> {
		if (this.config.keyholeServer) return false;
		return this.davTransfer("COPY", from, to);
	}

	/**
	 * WebDAV MOVE/COPY with Overwrite "F": never replace a file. An occupied target is a
	 * conflict (409) and changes nothing; WebDAV cannot tell whether it holds the same bytes.
	 * Only "the server does not do this" (405/501, or 502 from a proxy that mangles
	 * Destination) falls back to copying through the device.
	 */
	private async davTransfer(method: "MOVE" | "COPY", from: string, to: string): Promise<boolean> {
		// Servers disagree on how they report a missing target folder (409, rclone: 403),
		// so the folders are created first.
		await this.createFolders(to);
		try {
			await http(
				{ url: this.url(from), method, headers: { Authorization: this.authHeader, Destination: this.url(to), Overwrite: "F" } },
				t("storage.moveFailed"),
			);
			return true;
		} catch (err) {
			const status = err instanceof StorageError ? err.status : undefined;
			if (status === 412) throw new StorageError(t("storage.moveConflict"), 409);
			if (status === 405 || status === 501 || status === 502) return false;
			throw err;
		}
	}

	/** Set once the Keyhole server answered that it does not know MOVE (before 0.8). */
	private serverCannotMove = false;

	/**
	 * Keyhole server 0.8+ moves on its own disk, so a large video never passes through the
	 * phone, and settles an occupied target itself (204: same bytes, 409: something else).
	 * Older servers (405) or a proxy that refuses the method: false, so the file is copied
	 * through this device instead.
	 */
	private async moveOnKeyholeServer(from: string, to: string): Promise<boolean> {
		if (this.serverCannotMove) return false;
		try {
			await http(
				{ url: this.url(from), method: "MOVE", headers: { Authorization: this.authHeader, "X-Keyhole-Destination": encodeKeyPath(to) } },
				t("storage.moveFailed"),
			);
			return true;
		} catch (err) {
			const status = err instanceof StorageError ? err.status : undefined;
			if (status === 409) throw new StorageError(t("storage.moveConflict"), 409);
			// Only "this server does not know MOVE" copies through the device; a network error,
			// 401 or 5xx must not make a phone download a whole video. 405: a server before 0.8
			// (remembered); 501: this one file sits across file systems (not remembered).
			if (status === 405) this.serverCannotMove = true;
			if (status === 405 || status === 501) return false;
			throw err;
		}
	}

	/**
	 * The storage's clock from the Date header of a cheap request: on the Keyhole server a
	 * HEAD of a key that does not exist (answers 404 at once, takes no lock, lists nothing),
	 * on WebDAV a PROPFIND of the base folder without its children.
	 */
	async serverTime(): Promise<number | null> {
		return this.config.keyholeServer
			? serverDate({ url: this.url("keyhole-time-probe"), method: "HEAD", headers: { Authorization: this.authHeader } })
			: serverDate({ url: this.base, method: "PROPFIND", headers: { Authorization: this.authHeader, Depth: "0" } });
	}

	async delete(key: string): Promise<void> {
		await http(
			{ url: this.url(key), method: "DELETE", headers: { Authorization: this.authHeader } },
			t("storage.deleteFailed"),
		);
	}

	async test(): Promise<void> {
		const body = new TextEncoder().encode(`Keyhole connection test ${new Date().toISOString()}\n`);
		await this.put(TEST_KEY, body.buffer, "text/plain");
		const back = await this.get(TEST_KEY);
		if (back.byteLength !== body.byteLength) throw new StorageError(t("storage.readBackMismatch"));
	}
}

function base64(text: string): string {
	let binary = "";
	for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
	return btoa(binary);
}

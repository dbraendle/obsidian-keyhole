import { sha256Hex } from "../crypto";
import { dateHeader, encodeKeyPath, http, StorageError, TEST_KEY, type StorageBackend, type StoredObject } from "./backend";
import { parseS3List } from "./listing";
import { multipartUpload } from "./multipart";
import { copyObject } from "./s3-copy";
import type { ByteSource } from "./source";
import { presignUrl, signHeaders, type Credentials } from "./sigv4";
import { t } from "../i18n";

export interface S3Config {
	endpoint: string;
	region: string;
	bucket: string;
	pathStyle: boolean;
	accessKeyId: string;
	secretAccessKey: string;
}

export class S3Backend implements StorageBackend {
	readonly fingerprint: string;
	private readonly creds: Credentials;
	private readonly base: URL;

	constructor(private readonly config: S3Config) {
		let endpoint: URL;
		try {
			endpoint = new URL(config.endpoint.trim());
		} catch {
			throw new StorageError(t("storage.s3InvalidEndpoint"));
		}
		if (endpoint.protocol !== "https:" && !isLocalHost(endpoint.hostname)) {
			throw new StorageError(t("storage.s3Https"));
		}
		if (!config.bucket.trim()) throw new StorageError(t("storage.s3NoBucket"));
		if (!config.accessKeyId || !config.secretAccessKey) throw new StorageError(t("storage.s3NoCredentials"));
		this.base = endpoint;
		this.creds = {
			accessKeyId: config.accessKeyId.trim(),
			secretAccessKey: config.secretAccessKey,
			region: config.region.trim() || "auto",
		};
		this.fingerprint = `s3:${endpoint.host}/${config.bucket.trim()}`;
	}

	objectUrl(key: string): URL {
		const bucket = this.config.bucket.trim();
		const basePath = this.base.pathname.replace(/\/+$/, "");
		if (this.config.pathStyle) {
			return new URL(`${this.base.protocol}//${this.base.host}${basePath}/${bucket}/${encodeKeyPath(key)}`);
		}
		return new URL(`${this.base.protocol}//${bucket}.${this.base.host}${basePath}/${encodeKeyPath(key)}`);
	}

	async put(key: string, data: ArrayBuffer, contentType: string): Promise<void> {
		const url = this.objectUrl(key);
		const headers = await signHeaders(this.creds, {
			method: "PUT",
			url,
			headers: { "content-type": contentType },
			payloadHash: await sha256Hex(data),
		});
		await http({ url: url.toString(), method: "PUT", headers, body: data }, t("storage.uploadFailed"));
	}

	async putLarge(key: string, data: ByteSource, contentType: string): Promise<void> {
		const what = t("storage.uploadFailed");
		try {
			await multipartUpload((request) => http(request, what), this.creds, this.objectUrl(key), data, contentType);
		} catch (err) {
			if (err instanceof StorageError) throw err;
			throw new StorageError(`${what}: ${err instanceof Error ? err.message : t("error.unknown")}`);
		}
	}

	async get(key: string): Promise<ArrayBuffer> {
		const url = this.objectUrl(key);
		const headers = await signHeaders(this.creds, {
			method: "GET",
			url,
			headers: {},
			payloadHash: await sha256Hex(""),
		});
		// no-cache (not signed, so any storage accepts it): a copy from the HTTP cache would hide
		// that a file went to the trash, and self-healing would never run.
		const res = await http({ url: url.toString(), method: "GET", headers: { ...headers, "cache-control": "no-cache" } }, t("storage.downloadFailed"));
		return res.arrayBuffer;
	}

	async streamUrl(key: string, ttlSeconds: number): Promise<string> {
		return presignUrl(this.creds, "GET", this.objectUrl(key), ttlSeconds);
	}

	private bucketUrl(): URL {
		const bucket = this.config.bucket.trim();
		const basePath = this.base.pathname.replace(/\/+$/, "");
		return this.config.pathStyle
			? new URL(`${this.base.protocol}//${this.base.host}${basePath}/${bucket}`)
			: new URL(`${this.base.protocol}//${bucket}.${this.base.host}${basePath}/`);
	}

	async list(prefix: string): Promise<StoredObject[]> {
		const out: StoredObject[] = [];
		let token: string | null = null;
		do {
			const url = this.bucketUrl();
			url.searchParams.set("list-type", "2");
			if (prefix) url.searchParams.set("prefix", prefix);
			if (token) url.searchParams.set("continuation-token", token);
			const headers = await signHeaders(this.creds, {
				method: "GET",
				url,
				headers: {},
				payloadHash: await sha256Hex(""),
			});
			const res = await http({ url: url.toString(), method: "GET", headers }, t("storage.listFailed"));
			const page = parseS3List(res.text);
			out.push(...page.objects);
			token = page.next;
		} while (token);
		return out;
	}

	/** Copies on the storage, never over an existing object (409 if something is there). */
	async copy(from: string, to: string): Promise<boolean> {
		const what = t("storage.moveFailed");
		const conflict = () => new StorageError(t("storage.moveConflict"), 409);
		// Checked first for storages that ignore the condition below.
		if ((await this.list(to)).some((o) => o.key === to)) throw conflict();
		const send = (request: Parameters<typeof http>[0]) => http(request, what);
		try {
			await copyObject(send, this.creds, this.config.bucket.trim(), from, this.objectUrl(to), true);
		} catch (err) {
			const status = err instanceof StorageError ? err.status : undefined;
			if (status === 412) throw conflict();
			// A storage that rejects the condition (501, or 400 from some S3 clones) is not retried
			// without it: that could replace a target created in the meantime. Copy through the
			// device instead, which checks the target first.
			if (status === 501 || status === 400) return false;
			if (err instanceof StorageError) throw err;
			throw new StorageError(`${what}: ${err instanceof Error ? err.message : t("error.unknown")}`);
		}
		return true;
	}

	async serverTime(): Promise<number | null> {
		const url = this.bucketUrl();
		url.searchParams.set("list-type", "2");
		url.searchParams.set("max-keys", "1");
		url.searchParams.set("prefix", "keyhole-time-");
		const headers = await signHeaders(this.creds, { method: "GET", url, headers: {}, payloadHash: await sha256Hex("") });
		return dateHeader((await http({ url: url.toString(), method: "GET", headers }, t("storage.listFailed"))).headers);
	}

	async delete(key: string): Promise<void> {
		const url = this.objectUrl(key);
		const headers = await signHeaders(this.creds, {
			method: "DELETE",
			url,
			headers: {},
			payloadHash: await sha256Hex(""),
		});
		await http({ url: url.toString(), method: "DELETE", headers }, t("storage.deleteFailed"));
	}

	async test(): Promise<void> {
		const body = new TextEncoder().encode(`Keyhole connection test ${new Date().toISOString()}\n`);
		await this.put(TEST_KEY, body.buffer, "text/plain");
		const back = await this.get(TEST_KEY);
		if (back.byteLength !== body.byteLength) throw new StorageError(t("storage.readBackMismatch"));
	}
}

export function isLocalHost(hostname: string): boolean {
	return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

import { requestUrl, type RequestUrlParam, type RequestUrlResponse } from "obsidian";
import { t } from "../i18n";
import type { ByteSource } from "./source";

export interface StorageBackend {
	/** Stable, non-secret identity of the storage location (used to namespace the cache). */
	readonly fingerprint: string;
	put(key: string, data: ArrayBuffer, contentType: string): Promise<void>;
	/**
	 * Uploads a file without holding all of it in memory (in parts). Only backends that
	 * can do this have it; large files go through put() everywhere else.
	 */
	putLarge?(key: string, data: ByteSource, contentType: string): Promise<void>;
	/** Reads an upload. Uploads never change (one key, one content), so the answer may come from a cache. */
	get(key: string): Promise<ArrayBuffer>;
	/**
	 * Reads an object that can change in the storage (the vault file, marks, pointers) and never
	 * takes a cached answer for it. Web requests go through the app's HTTP cache, and a storage
	 * may declare its files unchanging (the Keyhole server does, for a year; others are kept for a
	 * while by their date alone), so `get` can return what the object held earlier, or an object
	 * that is gone. Whatever decides about encrypting, deleting or linking is read with this.
	 */
	getFresh(key: string): Promise<ArrayBuffer>;
	/**
	 * A short-lived URL a media element can load directly (for streaming audio and
	 * video without downloading the whole file first). Null if the backend cannot do it.
	 */
	streamUrl(key: string, ttlSeconds: number): Promise<string | null>;
	/** Checks that uploading and downloading works. Throws with a readable message otherwise. */
	test(): Promise<void>;
	/** All stored objects whose key starts with prefix. */
	list(prefix: string): Promise<StoredObject[]>;
	/**
	 * The folders directly below `prefix` (each ending in "/"), from a single request: a cheap
	 * look at the top level of a bucket, not a full listing. It may be incomplete (S3 answers at
	 * most 1000). Only backends that can do this have it.
	 */
	listFolders?(prefix: string): Promise<string[]>;
	delete(key: string): Promise<void>;
	/** The storage's clock (from a response's Date header), or null if it does not tell. */
	serverTime?(): Promise<number | null>;
}

export interface StoredObject {
	key: string;
	size: number;
	/** Milliseconds since the epoch; 0 if unknown. */
	lastModified: number;
}

export class StorageError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
		this.name = "StorageError";
	}
}

/**
 * The storage's clock: the Date header of any answer to `params`, whatever its status. An error
 * (403 where the credentials may only list under the vault's prefix, 404) carries the time just
 * as well. Null only without an answer or without a usable header.
 */
export async function serverDate(params: RequestUrlParam): Promise<number | null> {
	try {
		return dateHeader((await requestUrl({ ...params, throw: false })).headers);
	} catch {
		return null;
	}
}

export function dateHeader(headers: Record<string, string>): number | null {
	for (const [name, value] of Object.entries(headers)) {
		if (name.toLowerCase() !== "date") continue;
		const time = Date.parse(value);
		return Number.isNaN(time) ? null : time;
	}
	return null;
}

/** Encodes each path segment of a key for use in a URL. */
export function encodeKeyPath(key: string): string {
	return key.split("/").map(encodeURIComponent).join("/");
}

/**
 * requestUrl bypasses CORS on desktop and mobile. Errors never echo request
 * headers or URLs with signatures, so credentials cannot leak into notices or logs.
 */
export async function http(params: RequestUrlParam, what: string): Promise<RequestUrlResponse> {
	let res: RequestUrlResponse;
	try {
		res = await requestUrl({ ...params, throw: false });
	} catch (err) {
		throw new StorageError(t("storage.networkError", { what, error: err instanceof Error ? err.message : t("error.unknown") }));
	}
	if (res.status >= 400) {
		const reason = s3Reason(res);
		throw new StorageError(`${what}: ${describeStatus(res.status)}${reason ? ` ${reason}` : ""}`, res.status);
	}
	return res;
}

/**
 * S3 error codes that tell a user what to fix. Only these known codes are shown, never the
 * storage's own text (it may echo request details).
 */
const S3_REASONS = {
	SignatureDoesNotMatch: "storage.s3.signature",
	InvalidAccessKeyId: "storage.s3.accessKeyId",
	RequestTimeTooSkewed: "storage.s3.clock",
	NoSuchBucket: "storage.s3.bucket",
	AccessDenied: "storage.s3.denied",
} as const;

/** The reason an S3 storage gave for an error, as a hint for the user, or "". */
function s3Reason(res: RequestUrlResponse): string {
	let text: string;
	try {
		text = res.text;
	} catch {
		return "";
	}
	const code = /<Code>([A-Za-z]+)<\/Code>/.exec(text)?.[1] ?? "";
	return code in S3_REASONS ? `(${code}: ${t(S3_REASONS[code as keyof typeof S3_REASONS])})` : "";
}

export function describeStatus(status: number): string {
	switch (status) {
		case 401:
			return t("storage.status401");
		case 403:
			return t("storage.status403");
		case 404:
			return t("storage.status404");
		case 409:
			return t("storage.status409");
		case 413:
			return t("storage.status413");
		default:
			return t("storage.statusOther", { status });
	}
}

export const TEST_KEY = "keyhole-connection-test.txt";

/**
 * Request headers that make the app's HTTP cache fetch the object anew instead of answering from
 * a stored copy (and store the new one). `no-cache` does that; `no-store` does not.
 */
export const FRESH_HEADERS: Readonly<Record<string, string>> = { "Cache-Control": "no-cache", Pragma: "no-cache" };

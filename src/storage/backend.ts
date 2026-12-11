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
	get(key: string): Promise<ArrayBuffer>;
	/**
	 * A short-lived URL a media element can load directly (for streaming audio and
	 * video without downloading the whole file first). Null if the backend cannot do it.
	 */
	streamUrl(key: string, ttlSeconds: number): Promise<string | null>;
	/** Checks that uploading and downloading works. Throws with a readable message otherwise. */
	test(): Promise<void>;
	/** All stored objects whose key starts with prefix. */
	list(prefix: string): Promise<StoredObject[]>;
	delete(key: string): Promise<void>;
	/**
	 * Moves an object on the storage itself, atomically and never over another file.
	 * Resolves to true when done (also when the same file was at the target already; the
	 * source is then gone), false when this storage cannot do it (copy instead).
	 * Throws a StorageError with status 409 when something else is at the target.
	 */
	move?(from: string, to: string): Promise<boolean>;
	/**
	 * Copies an object on the storage itself, without downloading it. Resolves to false
	 * when this storage cannot. Throws a StorageError with status 409 when something else
	 * is at the target.
	 */
	copy?(from: string, to: string): Promise<boolean>;
	/** The storage's clock (from a response's Date header), or null if it does not tell. */
	serverTime?(): Promise<number | null>;
}

export interface StoredObject {
	key: string;
	/** Bytes; 0 if the storage did not tell (then `sizeKnown` is false). */
	size: number;
	/** False if the storage gave no (valid) size: limits must treat the file as too large. */
	sizeKnown?: boolean;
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

/** True if the object's size is known and at most `limit`. */
export function sizeWithin(object: StoredObject | undefined, limit: number): boolean {
	return object !== undefined && object.sizeKnown !== false && object.size <= limit;
}

/** The time in a response's Date header, or null. */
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
		throw new StorageError(`${what}: ${describeStatus(res.status)}`, res.status);
	}
	return res;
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

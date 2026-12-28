import type { StorageBackend, StoredObject } from "../src/storage/backend";

/** In-memory storage for tests. Missing objects fail with status 404, like the real backends. */
export class MemoryBackend implements StorageBackend {
	readonly fingerprint = "memory";
	readonly objects = new Map<string, { data: ArrayBuffer; lastModified: number }>();
	now = 1_000_000;
	/** Every call fails (offline). */
	fail = false;
	/** Set to give the backend a clock (the real backends read the storage's Date header). */
	serverTime?: () => Promise<number | null>;
	/**
	 * Refuses single calls: return an HTTP status (e.g. 403 for credentials without
	 * s3:DeleteObject) or "offline" (no answer at all); undefined lets the call through.
	 */
	refuse?: (op: "get" | "put" | "list" | "delete", key: string) => number | "offline" | undefined;
	/** Every call made, as "op key". */
	readonly calls: string[] = [];
	/**
	 * Imitates the app's HTTP cache in front of the storage: with `caching` on, `get` answers a
	 * key from the copy this device read before (also after the object changed or went away), and
	 * only `getFresh` asks the storage and renews that copy. Change the storage "from another
	 * device" with `changeElsewhere` / `deleteElsewhere`; this device's own `put` and `delete`
	 * drop its copy, as a browser cache does.
	 */
	caching = false;
	private readonly cached = new Map<string, ArrayBuffer>();

	private check(op?: "get" | "put" | "list" | "delete", key = ""): void {
		if (op) this.calls.push(`${op} ${key}`);
		if (this.fail) throw new Error("offline");
		const refused = op ? this.refuse?.(op, key) : undefined;
		if (refused === "offline") throw new Error("offline");
		if (refused !== undefined) throw Object.assign(new Error(`refused (${refused})`), { status: refused });
	}
	async put(key: string, data: ArrayBuffer): Promise<void> {
		this.check("put", key);
		this.cached.delete(key);
		this.objects.set(key, { data: data.slice(0), lastModified: this.now });
	}
	async get(key: string): Promise<ArrayBuffer> {
		this.check("get", key);
		const copy = this.caching ? this.cached.get(key) : undefined;
		return copy ?? this.read(key);
	}
	async getFresh(key: string): Promise<ArrayBuffer> {
		this.check("get", key);
		return this.read(key);
	}
	/** Asks the storage itself, and renews (or drops) this device's cached copy. */
	private read(key: string): ArrayBuffer {
		const o = this.objects.get(key);
		if (!o) {
			this.cached.delete(key);
			throw Object.assign(new Error("not found"), { status: 404 });
		}
		if (this.caching) this.cached.set(key, o.data);
		return o.data;
	}
	/** Another device writes the object: this device's cached copy stays as it was. */
	changeElsewhere(key: string, data: ArrayBuffer, lastModified = this.objects.get(key)?.lastModified ?? this.now): void {
		this.objects.set(key, { data: data.slice(0), lastModified });
	}
	/** Another device deletes the object: this device's cached copy stays. */
	deleteElsewhere(key: string): void {
		this.objects.delete(key);
	}
	async streamUrl(): Promise<string | null> {
		return null;
	}
	async test(): Promise<void> {}
	async list(prefix: string): Promise<StoredObject[]> {
		this.check("list", prefix);
		return [...this.objects]
			.filter(([key]) => key.startsWith(prefix))
			.map(([key, o]) => ({ key, size: o.data.byteLength, lastModified: o.lastModified }));
	}
	async listFolders(prefix: string): Promise<string[]> {
		this.check("list", `${prefix}*/`);
		const folders = new Set<string>();
		for (const key of this.objects.keys()) {
			const slash = key.indexOf("/", prefix.length);
			if (key.startsWith(prefix) && slash > prefix.length) folders.add(key.slice(0, slash + 1));
		}
		return [...folders];
	}
	async delete(key: string): Promise<void> {
		this.check("delete", key);
		this.cached.delete(key);
		this.objects.delete(key);
	}
	text(key: string): string | undefined {
		const o = this.objects.get(key);
		return o ? new TextDecoder().decode(o.data) : undefined;
	}
}

export function bytes(text: string): ArrayBuffer {
	return new TextEncoder().encode(text).buffer;
}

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

	private check(op?: "get" | "put" | "list" | "delete", key = ""): void {
		if (op) this.calls.push(`${op} ${key}`);
		if (this.fail) throw new Error("offline");
		const refused = op ? this.refuse?.(op, key) : undefined;
		if (refused === "offline") throw new Error("offline");
		if (refused !== undefined) throw Object.assign(new Error(`refused (${refused})`), { status: refused });
	}
	async put(key: string, data: ArrayBuffer): Promise<void> {
		this.check("put", key);
		this.objects.set(key, { data: data.slice(0), lastModified: this.now });
	}
	async get(key: string): Promise<ArrayBuffer> {
		this.check("get", key);
		const o = this.objects.get(key);
		if (!o) throw Object.assign(new Error("not found"), { status: 404 });
		return o.data;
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

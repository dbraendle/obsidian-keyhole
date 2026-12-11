import type { StorageBackend, StoredObject } from "../src/storage/backend";

/** In-memory storage for tests. Missing objects fail with status 404, like the real backends. */
export class MemoryBackend implements StorageBackend {
	readonly fingerprint = "memory";
	readonly objects = new Map<string, { data: ArrayBuffer; lastModified: number }>();
	now = 1_000_000;
	/** Every call fails (offline). */
	fail = false;
	/** Set to give the backend its own move or copy (like WebDAV, the Keyhole server, S3). */
	move?: (from: string, to: string) => Promise<boolean>;
	copy?: (from: string, to: string) => Promise<boolean>;
	/** Set to give the backend a clock (the real backends read the storage's Date header). */
	serverTime?: () => Promise<number | null>;

	private check(): void {
		if (this.fail) throw new Error("offline");
	}
	async put(key: string, data: ArrayBuffer): Promise<void> {
		this.check();
		this.objects.set(key, { data: data.slice(0), lastModified: this.now });
	}
	async get(key: string): Promise<ArrayBuffer> {
		this.check();
		const o = this.objects.get(key);
		if (!o) throw Object.assign(new Error("not found"), { status: 404 });
		return o.data;
	}
	async streamUrl(): Promise<string | null> {
		return null;
	}
	async test(): Promise<void> {}
	async list(prefix: string): Promise<StoredObject[]> {
		this.check();
		return [...this.objects]
			.filter(([key]) => key.startsWith(prefix))
			.map(([key, o]) => ({ key, size: o.data.byteLength, lastModified: o.lastModified }));
	}
	async delete(key: string): Promise<void> {
		this.check();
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

/** A fixed copy id for trash entries a test puts in place itself (format: 9 + 8 base-36 characters). */
export const SEED_ID = "000000001-seed0001";

/** Where `key` (an upload key, with its own prefix) lies in the trash of `day` under copy id `id`. */
export function trashed(day: string, key: string, id = SEED_ID): string {
	const m = /^(.*?)(\d{4})\/(\d{2})\/([^/]+)$/.exec(key);
	if (!m) throw new Error(`not an upload key: ${key}`);
	return `${m[1]}trash/${day}/${m[2]}-${m[3]}-${id}-${m[4]}`;
}

/** The trash key a moved file ended up at (its copy id is random), or undefined. */
export function trashKeyOf(backend: MemoryBackend, original: string): string | undefined {
	const m = /^(.*?)(\d{4})\/(\d{2})\/([^/]+)$/.exec(original);
	if (!m) return undefined;
	const esc = (x = "") => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const re = new RegExp(`^${esc(m[1])}trash/\\d{4}-\\d{2}-\\d{2}/${m[2]}-${m[3]}-[0-9a-z]{9}-[0-9a-z]{8}-${esc(m[4])}$`);
	return [...backend.objects.keys()].find((k) => re.test(k));
}

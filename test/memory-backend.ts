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

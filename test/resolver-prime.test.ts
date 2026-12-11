import { describe, expect, it } from "vitest";
import type { FileCache } from "../src/cache";
import { Resolver } from "../src/resolver";
import type { StorageBackend } from "../src/storage/backend";

/** Offline cache in memory; counts deletes. */
function fakeCache() {
	const entries = new Map<string, Blob>();
	const cache = {
		deletes: 0,
		has: async (id: string) => entries.has(id),
		get: async (id: string) => entries.get(id) ?? null,
		put: async (id: string, blob: Blob) => void entries.set(id, new Blob([await blob.arrayBuffer()], { type: blob.type })),
		delete: async (id: string) => {
			cache.deletes++;
			entries.delete(id);
		},
		clear: async () => entries.clear(),
	};
	return cache;
}

function setup() {
	let downloads = 0;
	const backend = {
		fingerprint: "test",
		get: async () => {
			downloads++;
			return new TextEncoder().encode("downloaded").buffer;
		},
		streamUrl: async () => "https://storage.example/stream",
	} as unknown as StorageBackend;
	const cache = fakeCache();
	const resolver = new Resolver(
		() => backend,
		cache as unknown as FileCache,
		() => ({ cacheEnabled: false, cacheMaxBytes: 1e9, cacheMaxFileBytes: 25e6, streamLargeMedia: true }),
		async () => {
			throw new Error("no key");
		},
	);
	return { resolver, cache, downloads: () => downloads };
}

const VIDEO = { alias: "main", key: "2026/12/0123456789abcdef-clip.mp4" };
const PHOTO = { alias: "main", key: "2026/12/0123456789abcdef-photo.jpg" };
const picked = (text: string, type: string) => new Blob([text], { type });

describe("priming after an upload (black video on iPhone)", () => {
	it("never keeps a video as a reference to the picked file: playback streams instead", async () => {
		const { resolver } = setup();
		await resolver.prime(VIDEO, picked("video bytes", "video/mp4"));
		expect(await resolver.mediaUrl(VIDEO)).toBe("https://storage.example/stream");
	});

	it("keeps a video from bytes already in memory (an unencrypted upload read as a whole)", async () => {
		const { resolver } = setup();
		await resolver.prime(VIDEO, picked("video bytes", "video/mp4"), new TextEncoder().encode("video bytes").buffer);
		expect(await resolver.mediaUrl(VIDEO)).toMatch(/^blob:/);
	});

	it("still serves a picked picture right away", async () => {
		const { resolver, downloads } = setup();
		await resolver.prime(PHOTO, picked("photo", "image/jpeg"));
		expect(await resolver.blobUrl(PHOTO)).toMatch(/^blob:/);
		expect(downloads()).toBe(0);
	});

	it("forgetting the in-memory copy keeps the offline copy", async () => {
		const { resolver, cache } = setup();
		await resolver.prime(VIDEO, picked("video bytes", "video/mp4"), new TextEncoder().encode("video bytes").buffer);
		resolver.forgetInMemory(VIDEO);
		expect(cache.deletes).toBe(0);
	});
});

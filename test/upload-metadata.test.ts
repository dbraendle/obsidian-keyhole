import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type KeyholeSettings } from "../src/settings";
import { Uploader } from "../src/upload";
import { bytes, MemoryBackend } from "./memory-backend";

// Preparing a picture fails (a decoder error, out of memory on a phone).
vi.mock("../src/image", () => ({
	prepareImage: () => Promise.reject(new Error("decode failed")),
}));

function setup(settings: Partial<KeyholeSettings>) {
	const backend = new MemoryBackend();
	const s: KeyholeSettings = { ...DEFAULT_SETTINGS, keyPrefix: "", ...settings };
	const uploader = new Uploader({
		settings: () => s,
		backend: () => backend,
		resolver: { prime: async () => undefined } as never,
		encryptionKey: async () => null,
	});
	return { backend, uploader };
}

const photo = () => new File([bytes("\xff\xd8\xff a photo with GPS")], "photo.jpg", { type: "image/jpeg" });

describe("a picture that cannot be prepared", () => {
	it("is not uploaded as the original when its location is to be removed", async () => {
		const { backend, uploader } = setup({ imageMetadata: "no-location" });
		await expect(uploader.store(photo(), "photo.jpg")).rejects.toThrow(/decode failed/);
		expect((await backend.list("")).length).toBe(0);
	});

	it("is not uploaded as the original when all metadata is to be removed", async () => {
		const { backend, uploader } = setup({ imageMetadata: "strip" });
		await expect(uploader.store(photo(), "photo.jpg")).rejects.toThrow(/decode failed/);
		expect((await backend.list("")).length).toBe(0);
	});

	it("goes up as it is when metadata is kept (only the shrinking failed)", async () => {
		const { backend, uploader } = setup({ imageMetadata: "keep" });
		const stored = await uploader.store(photo(), "photo.jpg");
		expect(stored.name).toBe("photo.jpg");
		expect((await backend.list("")).length).toBe(1);
	});

	it("does not block the next picture", async () => {
		const { uploader } = setup({ imageMetadata: "no-location" });
		await expect(uploader.store(photo(), "photo.jpg")).rejects.toThrow();
		await expect(uploader.store(photo(), "photo.jpg")).rejects.toThrow(/decode failed/);
	});
});

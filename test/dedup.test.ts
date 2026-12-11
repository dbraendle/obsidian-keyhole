import { describe, expect, it } from "vitest";
import {
	ContentIndex,
	contentId,
	danglingPointers,
	dropPointers,
	encodePointer,
	exists,
	isPointerKey,
	parsePointer,
	pointerId,
	pointerKey,
	recentlyUsedKeys,
	renditionOf,
	tagOf,
} from "../src/dedup";
import { generateVaultKey } from "../src/e2e/format";
import { MemoryBackend } from "./memory-backend";

const ORIGINAL = "ab".repeat(32);
const settings = { optimizeImages: true, imageMaxEdge: 2560, imageQuality: 85, imageMetadata: "strip" as const };

describe("content ids", () => {
	it("use the file's own hash when it went up unchanged", async () => {
		expect(await contentId(ORIGINAL, null)).toBe(ORIGINAL);
	});

	it("give the same prepared picture the same id, and different preparations different ids", async () => {
		const id = await contentId(ORIGINAL, renditionOf(settings));
		expect(id).toMatch(/^[0-9a-f]{64}$/);
		expect(id).not.toBe(ORIGINAL);
		expect(await contentId(ORIGINAL, renditionOf({ ...settings }))).toBe(id);
		expect(await contentId(ORIGINAL, renditionOf({ ...settings, imageMetadata: "keep" }))).not.toBe(id);
		expect(await contentId(ORIGINAL, renditionOf({ ...settings, imageQuality: 80 }))).not.toBe(id);
		expect(await contentId(ORIGINAL, renditionOf({ ...settings, optimizeImages: false }))).not.toBe(id);
	});

	it("ignore size and quality when pictures are not shrunk", () => {
		const off = { ...settings, optimizeImages: false };
		expect(renditionOf({ ...off, imageMaxEdge: 1000, imageQuality: 50 })).toBe(renditionOf(off));
	});
});

describe("pointers", () => {
	it("are named after the content, keyed when encrypted", async () => {
		const key = generateVaultKey();
		expect(await pointerId(ORIGINAL, null)).toBe(ORIGINAL);
		const keyed = await pointerId(ORIGINAL, key);
		expect(keyed).toMatch(/^[0-9a-f]{32}$/);
		expect(await pointerId(ORIGINAL, generateVaultKey())).not.toBe(keyed);
		expect(pointerKey("/vault//", ORIGINAL, "vault/2026/11/0123456789abcdef-photo.jpg")).toBe(`vault/index/${ORIGINAL}-0123456789abcdef`);
		expect(tagOf("vault/2026/11/0123456789abcdef0123456789abcdef.khe")).toBe("0123456789abcdef");
		expect(tagOf("notes/readme.txt")).toBeNull();
	});

	it("are told apart from uploads and other files", () => {
		const tag = "a".repeat(16);
		expect(isPointerKey(`index/${ORIGINAL}-${tag}`, "")).toBe(true);
		expect(isPointerKey(`vault/index/${"0".repeat(32)}-${tag}`, "vault/")).toBe(true);
		expect(isPointerKey(`index/${ORIGINAL}`, "")).toBe(false);
		expect(isPointerKey(`other/index/${ORIGINAL}-${tag}`, "")).toBe(false);
		expect(isPointerKey(`index/${"0".repeat(40)}-${tag}`, "")).toBe(false);
		expect(isPointerKey("2026/11/0123456789abcdef-photo.jpg", "")).toBe(false);
	});

	it("round-trip and reject anything else", () => {
		expect(parsePointer(encodePointer("2026/11/0123456789abcdef-photo.jpg"))).toEqual({ target: "2026/11/0123456789abcdef-photo.jpg", mac: "" });
		expect(parsePointer("keyhole-index-v2\n2026/11/a.jpg\n\n")).toBeNull();
		expect(parsePointer("keyhole-index-v1\n../etc/passwd\n\n")).toBeNull();
		expect(parsePointer("")).toBeNull();
	});
});

describe("exists", () => {
	it("needs the exact key and treats a missing folder as missing", async () => {
		const backend = new MemoryBackend();
		await backend.put("2026/11/0123456789abcdef-photo.jpg", new ArrayBuffer(1));
		expect(await exists(backend, "2026/11/0123456789abcdef-photo.jpg")).toBe(true);
		expect(await exists(backend, "2026/11/0123456789abcdef-photo")).toBe(false);
		backend.list = async () => {
			throw Object.assign(new Error("not found"), { status: 404 });
		};
		expect(await exists(backend, "2027/01/x.jpg")).toBe(false);
	});
});

describe("ContentIndex", () => {
	const target = "2026/11/abababababababab-photo.jpg";

	it("finds a stored file and forgets pointers that lead nowhere", async () => {
		const backend = new MemoryBackend();
		const index = new ContentIndex(() => backend, () => "");
		expect(await index.find(ORIGINAL, null)).toBeNull();
		await backend.put(target, new ArrayBuffer(3));
		await index.remember(ORIGINAL, target, null);
		expect(await index.find(ORIGINAL, null)).toBe(target);
		// The file was deleted (clean-up, by hand): upload again rather than link nothing.
		await backend.delete(target);
		expect(await index.find(ORIGINAL, null)).toBeNull();
	});

	it("never throws when the storage fails, and says whether the pointer was written", async () => {
		const backend = new MemoryBackend();
		const index = new ContentIndex(() => backend, () => "");
		await expect(index.remember(ORIGINAL, target, null)).resolves.toBe(true);
		backend.fail = true;
		await expect(index.remember(ORIGINAL, target, null)).resolves.toBe(false);
		await expect(index.find(ORIGINAL, null)).resolves.toBeNull();
	});

	it("only leads to uploads of this vault", async () => {
		const backend = new MemoryBackend();
		const index = new ContentIndex(() => backend, () => "vault/");
		for (const other of ["keyhole-connection-test.txt", `vault/index/${ORIGINAL}`, "other/2026/11/abababababababab-photo.jpg"]) {
			await backend.put(other, new ArrayBuffer(1));
			await backend.put(pointerKey("vault/", ORIGINAL, other), new TextEncoder().encode(encodePointer(other)).buffer);
			expect(await index.find(ORIGINAL, null), other).toBeNull();
		}
	});

	it("only follows encrypted pointers that carry a valid MAC", async () => {
		const key = generateVaultKey();
		const backend = new MemoryBackend();
		const index = new ContentIndex(() => backend, () => "vault/");
		const id = await pointerId(ORIGINAL, key);
		const mine = "vault/2026/11/0123456789abcdef0123456789abcdef.khe";
		const other = "vault/2026/11/fedcba9876543210fedcba9876543210.khe";
		await backend.put(mine, new ArrayBuffer(3));
		await backend.put(other, new ArrayBuffer(3));
		await index.remember(id, mine, key);
		expect(await index.find(id, key)).toBe(mine);
		// The storage points the pointer at another of the vault's files: refused.
		const forged = new TextEncoder().encode(
			new TextDecoder().decode(await backend.get(pointerKey("vault/", id, mine))).replace(mine, other),
		);
		await backend.put(pointerKey("vault/", id, mine), forged.buffer);
		expect(await index.find(id, key)).toBeNull();
		// Another vault key cannot use the pointer either.
		await index.remember(id, mine, key);
		expect(await index.find(id, generateVaultKey())).toBeNull();
	});

	it("does not mix plain and encrypted files", async () => {
		const backend = new MemoryBackend();
		const index = new ContentIndex(() => backend, () => "");
		const encrypted = "2026/11/0123456789abcdef0123456789abcdef.khe";
		await backend.put(encrypted, new ArrayBuffer(3));
		await index.remember(ORIGINAL, encrypted, null);
		expect(await index.find(ORIGINAL, null)).toBeNull();
	});
});

describe("recentlyUsedKeys", () => {
	it("returns the files whose pointer was rewritten after the cutoff", async () => {
		const backend = new MemoryBackend();
		const index = new ContentIndex(() => backend, () => "");
		backend.now = 100;
		await index.remember("1".repeat(64), "2026/01/1111111111111111-old.jpg", null);
		backend.now = 500;
		await index.remember("2".repeat(64), "2026/02/2222222222222222-reused.jpg", null);
		await backend.put("2026/02/2222222222222222-reused.jpg", new ArrayBuffer(1));
		const used = await recentlyUsedKeys(backend, await backend.list(""), "", 300);
		expect([...used]).toEqual(["2026/02/2222222222222222-reused.jpg"]);
	});

	it("fails instead of silently protecting less when a recent pointer cannot be read", async () => {
		const backend = new MemoryBackend();
		const index = new ContentIndex(() => backend, () => "");
		await index.remember("2".repeat(64), "2026/02/2222222222222222-reused.jpg", null);
		const objects = await backend.list("");
		backend.fail = true;
		await expect(recentlyUsedKeys(backend, objects, "", 0)).rejects.toThrow();
	});
});

describe("together with the trash", () => {
	const target = "2026/11/abababababababab-photo.jpg";

	it("brings a file back from the trash instead of uploading it again", async () => {
		const backend = new MemoryBackend();
		const recovered: string[] = [];
		const index = new ContentIndex(() => backend, () => "", async (key) => {
			recovered.push(key);
			await backend.put(key, new ArrayBuffer(3));
			return true;
		});
		await index.remember(ORIGINAL, target, null);
		expect(await index.find(ORIGINAL, null)).toBe(target);
		expect(recovered).toEqual([target]);
	});

	it("drops the plain pointers of a removed file, and only those", async () => {
		const backend = new MemoryBackend();
		const index = new ContentIndex(() => backend, () => "vault/");
		const key = `vault/${target}`;
		const sameStart = `${ORIGINAL.slice(0, 16)}${"0".repeat(48)}`;
		await index.remember(ORIGINAL, key, null);
		await index.remember(sameStart, "vault/2026/12/abababababababab-other.jpg", null);
		await dropPointers(backend, key, ["vault/"]);
		expect(backend.objects.has(pointerKey("vault/", ORIGINAL, key))).toBe(false);
		expect(backend.objects.has(pointerKey("vault/", sameStart, "vault/2026/12/abababababababab-other.jpg"))).toBe(true);
		await expect(dropPointers(backend, "notes/readme.txt", ["vault/"])).resolves.toEqual([]);
	});

	it("finds pointers that lead nowhere from a listing alone", async () => {
		const backend = new MemoryBackend();
		const index = new ContentIndex(() => backend, () => "");
		await backend.put(target, new ArrayBuffer(1));
		await backend.put(`trash/2026-12-11/2026/10/cdcdcdcdcdcdcdcd-old.jpg`, new ArrayBuffer(1));
		await index.remember(ORIGINAL, target, null);
		await index.remember("1".repeat(64), "2026/10/cdcdcdcdcdcdcdcd-old.jpg", null);
		await index.remember("2".repeat(64), "2026/09/efefefefefefefef-gone.jpg", null);
		expect(danglingPointers(await backend.list(""), "", [])).toEqual([pointerKey("", "2".repeat(64), "2026/09/efefefefefefefef-gone.jpg")]);
	});

	it("refuses a pointer whose name does not match its target", async () => {
		const backend = new MemoryBackend();
		const index = new ContentIndex(() => backend, () => "");
		await backend.put(target, new ArrayBuffer(1));
		await backend.put(`index/${ORIGINAL}-${"f".repeat(16)}`, new TextEncoder().encode(encodePointer(target)).buffer);
		expect(await index.find(ORIGINAL, null)).toBeNull();
	});
});

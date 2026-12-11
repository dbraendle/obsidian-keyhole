import { describe, expect, it } from "vitest";
import { encrypt, generateVaultKey, keyFingerprint } from "../src/e2e/format";
import { danglingPointers, parsePointerKey } from "../src/dedup";
import { findOrphans } from "../src/files";
import { isUploadKey } from "../src/link";
import { markKeyOf, parseMark } from "../src/marks";
import { encodeVaultFile, judgeKey, parseVaultFile, readVaultFile, VAULT_FILE, vaultFileKey, writeVaultFile } from "../src/vault-key";
import { bytes, MemoryBackend } from "./memory-backend";

async function encryptedObject(backend: MemoryBackend, key: string, vaultKey: Uint8Array<ArrayBuffer>, text = "hello"): Promise<void> {
	await backend.put(key, await (await encrypt(vaultKey, new Blob([text]))).arrayBuffer());
}

describe("vault file", () => {
	it("lies under the vault's prefix", () => {
		expect(vaultFileKey("notes")).toBe("notes/keyhole-vault.json");
		expect(vaultFileKey("")).toBe(VAULT_FILE);
	});

	it("round-trips the fingerprint and rejects anything else", () => {
		expect(parseVaultFile(encodeVaultFile("0123456789abcdef"))).toBe("0123456789abcdef");
		expect(parseVaultFile("")).toBeNull();
		expect(parseVaultFile("null")).toBeNull();
		expect(parseVaultFile('{"format":"keyhole-vault-v2","e2eFingerprint":"0123456789abcdef"}')).toBeNull();
		expect(parseVaultFile('{"format":"keyhole-vault-v1","e2eFingerprint":"short"}')).toBeNull();
		expect(parseVaultFile('{"format":"keyhole-vault-v1"}')).toBeNull();
	});

	it("is never taken for an upload, a pointer or a mark, also without a prefix", () => {
		for (const prefix of ["", "notes/"]) {
			const key = vaultFileKey(prefix);
			expect(isUploadKey(key, prefix)).toBe(false);
			expect(parsePointerKey(key, prefix)).toBeNull();
			expect(markKeyOf(key)).toBeNull();
			expect(parseMark({ key, size: 60, lastModified: 1 }, prefix)).toBeNull();
			const objects = [{ key, size: 60, lastModified: 1 }];
			expect(findOrphans(objects, new Set(), 10 ** 13, true, prefix)).toEqual([]);
			expect(danglingPointers(objects, prefix)).toEqual([]);
		}
	});

	it("reads as missing on 404 and 403, unknown when offline or not ours", async () => {
		const backend = new MemoryBackend();
		expect(await readVaultFile(backend, "v/")).toEqual({ state: "missing" });

		const denied = new MemoryBackend();
		denied.get = () => Promise.reject(Object.assign(new Error("denied"), { status: 403 }));
		expect(await readVaultFile(denied, "v/")).toEqual({ state: "missing" });

		backend.fail = true;
		expect((await readVaultFile(backend, "v/")).state).toBe("unknown");
		backend.fail = false;

		await backend.put("v/keyhole-vault.json", bytes("not json"));
		expect((await readVaultFile(backend, "v/")).state).toBe("unknown");

		await writeVaultFile(backend, "v/", "0123456789abcdef");
		expect(await readVaultFile(backend, "v/")).toEqual({ state: "found", fingerprint: "0123456789abcdef" });
	});
});

describe("judging a key by the storage", () => {
	it("leaves an empty vault free, also with plain uploads and another vault's encrypted files", async () => {
		const backend = new MemoryBackend();
		expect(await judgeKey(backend, "v/", null)).toEqual({ verdict: "free" });
		await backend.put("v/2026/11/0123456789abcdef-photo.jpg", bytes("x"));
		await encryptedObject(backend, "other/2026/11/0123456789abcdef0123456789abcdef.khe", generateVaultKey());
		expect(await judgeKey(backend, "v/", null)).toEqual({ verdict: "free" });
		expect(await judgeKey(backend, "v/", generateVaultKey())).toEqual({ verdict: "free" });
	});

	it("treats a vault folder that does not exist yet (WebDAV 404) as free", async () => {
		const backend = new MemoryBackend();
		backend.list = () => Promise.reject(Object.assign(new Error("not found"), { status: 404 }));
		expect(await judgeKey(backend, "v/", null)).toEqual({ verdict: "free" });
	});

	it("follows the fingerprint the storage names", async () => {
		const backend = new MemoryBackend();
		const key = generateVaultKey();
		const fingerprint = await keyFingerprint(key);
		await writeVaultFile(backend, "v/", fingerprint);
		expect(await judgeKey(backend, "v/", key)).toEqual({ verdict: "fits", recorded: true });
		expect(await judgeKey(backend, "v/", generateVaultKey())).toEqual({ verdict: "other", fingerprint });
		// A new key is never free while the storage names one.
		expect(await judgeKey(backend, "v/", null)).toEqual({ verdict: "other", fingerprint });
	});

	it("without the file, asks the vault's encrypted files", async () => {
		const backend = new MemoryBackend();
		const key = generateVaultKey();
		await encryptedObject(backend, "v/2026/11/0123456789abcdef0123456789abcdef.khe", key);
		expect(await judgeKey(backend, "v/", key)).toEqual({ verdict: "fits", recorded: false });
		expect(await judgeKey(backend, "v/", generateVaultKey())).toEqual({ verdict: "other", fingerprint: null });
		expect(await judgeKey(backend, "v/", null)).toEqual({ verdict: "other", fingerprint: null });
	});

	it("a key that opens one of the files fits, even if another file is someone else's", async () => {
		const backend = new MemoryBackend();
		const key = generateVaultKey();
		await encryptedObject(backend, "2026/11/0123456789abcdef0123456789abcdef.khe", generateVaultKey(), "a");
		await encryptedObject(backend, "2026/11/fedcba9876543210fedcba9876543210.khe", key, "a longer text");
		expect(await judgeKey(backend, "", key)).toEqual({ verdict: "fits", recorded: false });
	});

	it("is unknown when the storage cannot be asked, never free", async () => {
		const backend = new MemoryBackend();
		backend.fail = true;
		expect((await judgeKey(backend, "v/", null)).verdict).toBe("unknown");
		expect((await judgeKey(backend, "v/", generateVaultKey())).verdict).toBe("unknown");

		// The file is missing and the listing fails.
		const noList = new MemoryBackend();
		noList.list = () => Promise.reject(Object.assign(new Error("denied"), { status: 403 }));
		expect((await judgeKey(noList, "v/", null)).verdict).toBe("unknown");

		// An encrypted file cannot be fetched: no verdict about the key.
		const flaky = new MemoryBackend();
		await encryptedObject(flaky, "v/2026/11/0123456789abcdef0123456789abcdef.khe", generateVaultKey());
		const get = flaky.get.bind(flaky);
		flaky.get = (key) => (key.endsWith(".khe") ? Promise.reject(new Error("offline")) : get(key));
		expect((await judgeKey(flaky, "v/", generateVaultKey())).verdict).toBe("unknown");
	});
});

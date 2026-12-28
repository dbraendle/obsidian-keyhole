import { describe, expect, it } from "vitest";
import { encrypt, generateVaultKey, keyFingerprint } from "../src/e2e/format";
import { danglingPointers, parsePointerKey } from "../src/dedup";
import { findOrphans } from "../src/files";
import { isUploadKey } from "../src/link";
import { markKeyOf, parseMark } from "../src/marks";
import { encodeVaultFile, judgeKey, parseVaultFile, readVaultFile, updateVaultFile, VAULT_FILE, vaultFileKey, writeVaultFile } from "../src/vault-key";
import { bytes, MemoryBackend } from "./memory-backend";

async function encryptedObject(backend: MemoryBackend, key: string, vaultKey: Uint8Array<ArrayBuffer>, text = "hello"): Promise<void> {
	await backend.put(key, await (await encrypt(vaultKey, new Blob([text]))).arrayBuffer());
}

describe("vault file", () => {
	it("lies under the vault's prefix", () => {
		expect(vaultFileKey("notes")).toBe("notes/keyhole-vault.json");
		expect(vaultFileKey("")).toBe(VAULT_FILE);
	});

	it("round-trips the vault id and the fingerprint, each optional, and rejects anything else", () => {
		const both = { vaultId: "fedcba9876543210", e2eFingerprint: "0123456789abcdef" };
		expect(encodeVaultFile(both)).toBe('{"format":"keyhole-vault-v1","vaultId":"fedcba9876543210","e2eFingerprint":"0123456789abcdef"}\n');
		expect(parseVaultFile(encodeVaultFile(both))).toEqual(both);
		expect(parseVaultFile(encodeVaultFile({ e2eFingerprint: "0123456789abcdef" }))).toEqual({ e2eFingerprint: "0123456789abcdef" });
		expect(parseVaultFile(encodeVaultFile({ vaultId: "fedcba9876543210" }))).toEqual({ vaultId: "fedcba9876543210" });
		// Files written by 0.12.0-beta.10 (fingerprint only) and a file naming nothing yet.
		expect(parseVaultFile('{"format":"keyhole-vault-v1","e2eFingerprint":"0123456789abcdef"}\n')).toEqual({ e2eFingerprint: "0123456789abcdef" });
		expect(parseVaultFile('{"format":"keyhole-vault-v1"}')).toEqual({});
		// Fields this version does not know mean nothing here, but are kept for writing back.
		const later = parseVaultFile('{"format":"keyhole-vault-v1","vaultId":"fedcba9876543210","later":1}');
		expect(later).toEqual({ vaultId: "fedcba9876543210", extra: { later: 1 } });
		expect(encodeVaultFile(later ?? {})).toBe('{"format":"keyhole-vault-v1","vaultId":"fedcba9876543210","later":1}\n');
		expect(parseVaultFile("")).toBeNull();
		expect(parseVaultFile("null")).toBeNull();
		expect(parseVaultFile('{"format":"keyhole-vault-v2","e2eFingerprint":"0123456789abcdef"}')).toBeNull();
		expect(parseVaultFile('{"format":"keyhole-vault-v1","e2eFingerprint":"short"}')).toBeNull();
		expect(parseVaultFile('{"format":"keyhole-vault-v1","vaultId":"../evil"}')).toBeNull();
		expect(parseVaultFile('{"format":"keyhole-vault-v1","vaultId":7}')).toBeNull();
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

		await writeVaultFile(backend, "v/", { e2eFingerprint: "0123456789abcdef" });
		expect(await readVaultFile(backend, "v/")).toEqual({ state: "found", file: { e2eFingerprint: "0123456789abcdef" } });
	});
});

describe("updating the vault file", () => {
	const A = "aaaaaaaaaaaaaaaa";
	const B = "bbbbbbbbbbbbbbbb";
	const FP = "0123456789abcdef";
	const OTHER_FP = "fedcba9876543210";
	const isA = (id: string) => id === A;

	it("creates it where there is none, and adds only what is missing", async () => {
		const backend = new MemoryBackend();
		expect(await updateVaultFile(backend, "v/", { vaultId: A }, isA)).toBe("written");
		expect(await readVaultFile(backend, "v/")).toEqual({ state: "found", file: { vaultId: A } });
		expect(await updateVaultFile(backend, "v/", { vaultId: A, e2eFingerprint: FP }, isA)).toBe("written");
		expect(await readVaultFile(backend, "v/")).toEqual({ state: "found", file: { vaultId: A, e2eFingerprint: FP } });
		expect(await updateVaultFile(backend, "v/", { vaultId: A, e2eFingerprint: FP }, isA)).toBe("unchanged");
	});

	it("keeps a fingerprint when the vault id is added, and the id when the fingerprint is", async () => {
		const backend = new MemoryBackend();
		await writeVaultFile(backend, "v/", { e2eFingerprint: FP });
		expect(await updateVaultFile(backend, "v/", { vaultId: A }, isA)).toBe("written");
		expect(await readVaultFile(backend, "v/")).toEqual({ state: "found", file: { vaultId: A, e2eFingerprint: FP } });
	});

	it("keeps the fields a later version added when it adds what is missing", async () => {
		const backend = new MemoryBackend();
		await backend.put(vaultFileKey("v/"), bytes(`{"format":"keyhole-vault-v1","vaultId":"${A}","layout":{"kind":"flat"},"since":"0.13"}\n`));
		expect(await updateVaultFile(backend, "v/", { vaultId: A, e2eFingerprint: FP }, isA)).toBe("written");
		expect(backend.text(vaultFileKey("v/"))).toBe(`{"format":"keyhole-vault-v1","vaultId":"${A}","e2eFingerprint":"${FP}","layout":{"kind":"flat"},"since":"0.13"}\n`);
		// Nothing left to add: the file is not rewritten.
		expect(await updateVaultFile(backend, "v/", { vaultId: A, e2eFingerprint: FP }, isA)).toBe("unchanged");
	});

	it("never writes over another key or another vault's id", async () => {
		const backend = new MemoryBackend();
		await writeVaultFile(backend, "v/", { vaultId: B, e2eFingerprint: FP });
		const before = backend.text("v/keyhole-vault.json");
		expect(await updateVaultFile(backend, "v/", { vaultId: A }, isA)).toBe("conflict");
		expect(await updateVaultFile(backend, "v/", { e2eFingerprint: OTHER_FP }, isA)).toBe("conflict");
		expect(await updateVaultFile(backend, "w/", { vaultId: A }, isA, OTHER_FP)).toBe("written");
		await writeVaultFile(backend, "x/", { e2eFingerprint: FP });
		expect(await updateVaultFile(backend, "x/", { vaultId: A }, isA, OTHER_FP)).toBe("conflict");
		expect(backend.text("v/keyhole-vault.json")).toBe(before);
		expect(backend.text("x/keyhole-vault.json")).toBe(encodeVaultFile({ e2eFingerprint: FP }));
	});

	it("accepts an earlier id of this vault and keeps it", async () => {
		const backend = new MemoryBackend();
		await writeVaultFile(backend, "v/", { vaultId: B });
		expect(await updateVaultFile(backend, "v/", { vaultId: A, e2eFingerprint: FP }, (id) => id === A || id === B)).toBe("written");
		expect(await readVaultFile(backend, "v/")).toEqual({ state: "found", file: { vaultId: B, e2eFingerprint: FP } });
	});

	it("writes nothing over a file it cannot read", async () => {
		const backend = new MemoryBackend();
		await backend.put("v/keyhole-vault.json", bytes('{"format":"keyhole-vault-v1","vaultId":"NOT-AN-ID"}'));
		expect(await updateVaultFile(backend, "v/", { vaultId: A }, isA)).toBe("unknown");
		expect(backend.text("v/keyhole-vault.json")).toBe('{"format":"keyhole-vault-v1","vaultId":"NOT-AN-ID"}');
		backend.refuse = (op) => (op === "get" ? 500 : undefined);
		expect(await updateVaultFile(backend, "w/", { vaultId: A }, isA)).toBe("unknown");
		expect(backend.objects.has("w/keyhole-vault.json")).toBe(false);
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
		await writeVaultFile(backend, "v/", { vaultId: "aaaaaaaaaaaaaaaa", e2eFingerprint: fingerprint });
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
		// A file that names only the vault does not name a key either.
		await writeVaultFile(backend, "v/", { vaultId: "aaaaaaaaaaaaaaaa" });
		expect(await judgeKey(backend, "v/", key)).toEqual({ verdict: "fits", recorded: false });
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

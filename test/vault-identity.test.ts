import { describe, expect, it } from "vitest";
import { exportVaultKey, generateVaultKey, keyFingerprint } from "../src/e2e/format";
import { initLanguage, t } from "../src/i18n";
import { scopedId } from "../src/keychain";
import KeyholePlugin, { type SameVaultAnswer } from "../src/main";
import { E2E_KEY_ID, S3_SECRET_ID } from "../src/secrets";
import { DEFAULT_SETTINGS, type KeyholeSettings } from "../src/settings";
import { parseS3Folders } from "../src/storage/listing";
import { guardWrites, judgeLocation, otherVaultFolders } from "../src/vault-identity";
import { readVaultFile, writeVaultFile, type VaultFile } from "../src/vault-key";
import { bytes, MemoryBackend } from "./memory-backend";

initLanguage();

/** Two vaults, and a third id for a device whose settings did not sync. */
const A = "aaaaaaaaaaaaaaaa";
const B = "bbbbbbbbbbbbbbbb";
const M = "cccccccccccccccc";
const UPLOAD = "2026/12/0123456789abcdef-photo.jpg";
const ENDPOINT = "https://s3.example.com";

/**
 * A plugin with an in-memory keychain, device storage and storage; what the vault check touches.
 * `answer` is what the user says when asked "is it this vault?".
 */
function device(
	backend: MemoryBackend,
	settings: Partial<KeyholeSettings> = {},
	shared: { secrets?: Map<string, string>; local?: Map<string, unknown> } = {},
) {
	const secrets = shared.secrets ?? new Map<string, string>();
	const local = shared.local ?? new Map<string, unknown>();
	const app = {
		secretStorage: {
			getSecret: (id: string) => secrets.get(id) ?? null,
			setSecret: (id: string, value: string) => void secrets.set(id, value),
		},
		loadLocalStorage: (key: string) => local.get(key) ?? null,
		saveLocalStorage: (key: string, value: unknown) => void local.set(key, value),
		workspace: { iterateAllLeaves: () => undefined },
	};
	const plugin = new KeyholePlugin(app as never, {} as never);
	Object.assign(plugin, {
		app,
		resolver: { reset: () => undefined },
		renderer: { setAlias: () => undefined, retryFailed: () => undefined },
	});
	plugin.settings = { ...DEFAULT_SETTINGS, vaultId: A, keyPrefix: "v/", ...settings };
	plugin.saveData = () => Promise.resolve();
	plugin.rawBackend = () => backend;
	const asked: string[] = [];
	const state = { answer: "decline" as SameVaultAnswer };
	plugin.askSameVault = (where) => {
		asked.push(where);
		return Promise.resolve(state.answer);
	};
	// As on start: this device's earlier vault ids (see keychain.ts).
	(plugin as unknown as { rememberVaultId(): void }).rememberVaultId();
	const upload = (key = `${plugin.settings.keyPrefix}${UPLOAD}`) => plugin.getBackend().put(key, bytes("x"), "image/jpeg");
	return { plugin, secrets, local, asked, state, upload };
}

async function vaultFile(backend: MemoryBackend, prefix: string): Promise<VaultFile | null> {
	const read = await readVaultFile(backend, prefix);
	return read.state === "found" ? read.file : null;
}

describe("the vault file names the vault", () => {
	it("new vault: the first use writes its id, and uploads go ahead", async () => {
		const backend = new MemoryBackend();
		const { upload, asked } = device(backend);
		await upload();
		expect(await vaultFile(backend, "v/")).toEqual({ vaultId: A });
		// A vault in a folder only reads the top level, it never writes there.
		expect(backend.objects.has("keyhole-vault.json")).toBe(false);
		expect(backend.objects.has(`v/${UPLOAD}`)).toBe(true);
		expect(asked).toEqual([]);
	});

	it("checks once per session, and again after the settings change", async () => {
		const backend = new MemoryBackend();
		const { plugin, upload } = device(backend);
		await upload();
		await upload();
		const reads = () => backend.calls.filter((c) => c.endsWith("keyhole-vault.json") && c.startsWith("get")).length;
		const first = reads();
		await upload();
		expect(reads()).toBe(first);
		plugin.onSettingsChanged();
		await upload();
		expect(reads()).toBeGreaterThan(first);
	});

	it("same vault on another device: goes on silently and writes nothing", async () => {
		const backend = new MemoryBackend();
		await writeVaultFile(backend, "v/", { vaultId: A });
		backend.calls.length = 0;
		const { upload, asked } = device(backend);
		await upload();
		expect(asked).toEqual([]);
		expect(backend.calls.filter((c) => c === "put v/keyhole-vault.json")).toEqual([]);
	});

	it("an id this device used before for the vault counts as this vault's", async () => {
		const backend = new MemoryBackend();
		await writeVaultFile(backend, "v/", { vaultId: A });
		const { upload, asked } = device(backend, { vaultId: M }, { local: new Map([["keyhole-vault-ids", [A]]]) });
		await upload();
		expect(asked).toEqual([]);
		expect(await vaultFile(backend, "v/")).toEqual({ vaultId: A });
	});

	it("new device whose settings did not sync: Connect takes the storage's id over, and the keychain keeps working", async () => {
		const backend = new MemoryBackend();
		await writeVaultFile(backend, "v/", { vaultId: A });
		const key = generateVaultKey();
		const fingerprint = await keyFingerprint(key);
		const s3 = { storageType: "s3" as const, s3Endpoint: ENDPOINT, s3Bucket: "bucket", s3AccessKeyId: "AKID" };
		const d = device(backend, { vaultId: M, e2eEnabled: true, e2eFingerprint: fingerprint, ...s3 });
		// Saved on this device under its own vault id, before it learned the vault's.
		d.plugin.saveSecret(S3_SECRET_ID, "the-secret", ENDPOINT);
		d.secrets.set(scopedId(E2E_KEY_ID, M), exportVaultKey(key));
		await d.plugin.refreshKeyState();
		d.state.answer = "connect";

		await d.upload();
		expect(d.asked).toEqual(["folder"]);
		expect(d.plugin.settings.vaultId).toBe(A);
		expect(await vaultFile(backend, "v/")).toEqual({ vaultId: A });
		// The secret and the key are carried over to the entries of the vault's id.
		expect(d.plugin.storedSecret(S3_SECRET_ID, ENDPOINT)).toBe("the-secret");
		expect(d.secrets.get(scopedId(S3_SECRET_ID, A))).toBe("the-secret");
		expect(d.secrets.get(scopedId(E2E_KEY_ID, A))).toBe(exportVaultKey(key));
		expect(d.plugin.keyMatches).toBe(true);
		expect(d.local.get("keyhole-vault-ids")).toEqual([A, M]);

		// Not asked again: not in this session, not after a restart, not if sync brings the old id back.
		d.plugin.onSettingsChanged();
		expect(await d.plugin.checkLocation()).toBe("ok");
		const restarted = device(backend, { vaultId: A, ...s3 }, { secrets: d.secrets, local: d.local });
		await restarted.upload();
		const synced = device(backend, { vaultId: M, ...s3 }, { secrets: d.secrets, local: d.local });
		await synced.upload();
		expect([...d.asked, ...restarted.asked, ...synced.asked]).toEqual(["folder"]);
	});

	it("unreadable file: uploads go ahead, the file is never written over", async () => {
		const backend = new MemoryBackend();
		const garbage = '{"format":"keyhole-vault-v1","vaultId":"from-a-newer-version"}';
		await backend.put("v/keyhole-vault.json", bytes(garbage));
		const { upload, asked } = device(backend);
		await upload();
		expect(backend.text("v/keyhole-vault.json")).toBe(garbage);

		const offline = new MemoryBackend();
		offline.refuse = (op, key) => (op === "get" && key.endsWith("keyhole-vault.json") ? 500 : undefined);
		await device(offline).upload();
		expect(offline.objects.has("v/keyhole-vault.json")).toBe(false);
		expect(offline.objects.has(`v/${UPLOAD}`)).toBe(true);
		expect(asked).toEqual([]);
	});

	it("treats 403 for a missing file as missing (credentials limited to the vault's prefix)", async () => {
		const backend = new MemoryBackend();
		backend.refuse = (op, key) => (op === "get" && !backend.objects.has(key) ? 403 : undefined);
		await device(backend).upload();
		expect(await vaultFile(backend, "v/")).toEqual({ vaultId: A });
	});
});

describe("another vault's place", () => {
	it("own folder taken: refused after 'choose another folder'; another folder works", async () => {
		const backend = new MemoryBackend();
		await writeVaultFile(backend, "v/", { vaultId: B });
		const { plugin, upload, asked } = device(backend);
		await expect(upload()).rejects.toThrow(t("vault.blocked.folder"));
		expect(asked).toEqual(["folder"]);
		expect(await vaultFile(backend, "v/")).toEqual({ vaultId: B });
		expect(backend.objects.has(`v/${UPLOAD}`)).toBe(false);

		plugin.settings.keyPrefix = "w/";
		plugin.onSettingsChanged();
		await upload();
		expect(await vaultFile(backend, "w/")).toEqual({ vaultId: A });
	});

	it("root taken by another vault: refused after 'not this vault'; reading goes on, nothing is written", async () => {
		const backend = new MemoryBackend();
		await writeVaultFile(backend, "", { vaultId: B });
		await backend.put(UPLOAD, bytes("theirs"));
		const before = new Map(backend.objects);
		const { plugin, upload, asked } = device(backend, { keyPrefix: "" });
		await expect(upload()).rejects.toThrow(t("vault.blocked.bucket"));
		await expect(plugin.getBackend().delete(UPLOAD)).rejects.toThrow(t("vault.blocked.bucket"));
		expect(new TextDecoder().decode(await plugin.getBackend().get(UPLOAD))).toBe("theirs");
		expect(await plugin.getBackend().list("")).toHaveLength(2);
		expect(backend.objects).toEqual(before);
		// Asked once per session; a connection test asks again.
		expect(asked).toEqual(["folder"]);
		expect(await plugin.checkLocation(true)).toBe("bucket");
		expect(asked).toEqual(["folder", "folder"]);
	});

	it("a folder in a bucket whose top level belongs to another vault: refused, use your own bucket", async () => {
		const backend = new MemoryBackend();
		await writeVaultFile(backend, "", { vaultId: B });
		const { upload, asked, plugin } = device(backend);
		await expect(upload()).rejects.toThrow(t("vault.blocked.bucket"));
		expect(asked).toEqual(["root"]);
		// Nothing is claimed below another vault's top level.
		expect(backend.objects.has("v/keyhole-vault.json")).toBe(false);
		expect(await plugin.locationProblem()).toBe(t("vault.blocked.bucket"));
	});

	it("also when the folder named this vault before the other vault took the top level", async () => {
		const backend = new MemoryBackend();
		await writeVaultFile(backend, "v/", { vaultId: A });
		await writeVaultFile(backend, "", { vaultId: B });
		const { upload, asked } = device(backend);
		await expect(upload()).rejects.toThrow(t("vault.blocked.bucket"));
		expect(asked).toEqual(["root"]);
	});

	it("never takes another vault's key over into these settings", async () => {
		const backend = new MemoryBackend();
		const theirs = await keyFingerprint(generateVaultKey());
		await writeVaultFile(backend, "", { vaultId: B, e2eFingerprint: theirs });
		const { plugin } = device(backend, { keyPrefix: "" });
		expect(await plugin.storageAllowsNewKey()).toBe("other-vault");
		expect(await plugin.setUpEncryption(generateVaultKey())).toBe("other-vault");
		expect(plugin.settings.e2eFingerprint).toBe("");
		expect(plugin.settings.e2eEnabled).toBe(false);
	});
});

describe("a device whose settings did not sync, in a vault that uses encryption", () => {
	const keyForUploads = (plugin: KeyholePlugin) => (plugin as unknown as { keyForUploads(): Promise<Uint8Array | null> }).keyForUploads();

	it("takes the key's fingerprint over from the vault file: nothing goes up unencrypted", async () => {
		const backend = new MemoryBackend();
		const fingerprint = await keyFingerprint(generateVaultKey());
		await writeVaultFile(backend, "v/", { vaultId: A, e2eFingerprint: fingerprint });
		// The same vault (its id arrived, or was typed in), but the settings know nothing of encryption.
		const { plugin } = device(backend);
		expect(plugin.settings.e2eEnabled).toBe(false);
		expect(await plugin.checkLocation()).toBe("ok");
		expect(plugin.settings.e2eFingerprint).toBe(fingerprint);
		expect(plugin.settings.e2eEnabled).toBe(true);
		// No key on this device yet: the upload is refused instead of going up in the clear.
		await expect(keyForUploads(plugin)).rejects.toThrow(t("e2e.noKeyUpload"));
	});

	it("also after \"Connect\": the id first, then the fingerprint", async () => {
		const backend = new MemoryBackend();
		const fingerprint = await keyFingerprint(generateVaultKey());
		await writeVaultFile(backend, "v/", { vaultId: A, e2eFingerprint: fingerprint });
		const { plugin, state, asked } = device(backend, { vaultId: M });
		state.answer = "connect";
		expect(await plugin.checkLocation()).toBe("ok");
		expect(asked).toEqual(["folder"]);
		expect(plugin.settings.vaultId).toBe(A);
		expect(plugin.settings.e2eFingerprint).toBe(fingerprint);
		expect(plugin.settings.e2eEnabled).toBe(true);
		await expect(keyForUploads(plugin)).rejects.toThrow(t("e2e.noKeyUpload"));
	});

	it("when the storage could not be asked on start: the first upload asks it before it decides whether to encrypt", async () => {
		const backend = new MemoryBackend();
		const fingerprint = await keyFingerprint(generateVaultKey());
		await writeVaultFile(backend, "v/", { vaultId: A, e2eFingerprint: fingerprint });
		const { plugin } = device(backend);
		// Start without a connection: the check learns nothing and holds nothing back.
		backend.fail = true;
		expect(await plugin.checkLocation()).toBe("ok");
		expect(plugin.settings.e2eEnabled).toBe(false);
		// Back online, a file is added: no "unencrypted" answer before the storage was asked.
		backend.fail = false;
		await expect(keyForUploads(plugin)).rejects.toThrow(t("e2e.noKeyUpload"));
		expect(plugin.settings.e2eFingerprint).toBe(fingerprint);
	});

	it("a write prepared before the vault's encryption was known does not go up as it is", async () => {
		const backend = new MemoryBackend();
		const fingerprint = await keyFingerprint(generateVaultKey());
		await writeVaultFile(backend, "v/", { vaultId: A, e2eFingerprint: fingerprint });
		const { plugin, upload } = device(backend);
		// The storage cannot be asked while the upload decides (unencrypted, as far as it knows) …
		backend.fail = true;
		expect(await keyForUploads(plugin)).toBeNull();
		// … and answers a moment later, when the bytes are about to go up.
		backend.fail = false;
		await expect(upload()).rejects.toThrow(t("e2e.learned"));
		expect([...backend.objects.keys()]).toEqual(["v/keyhole-vault.json"]);
		// The next attempt knows: refused for the missing key, still nothing in the storage.
		await expect(keyForUploads(plugin)).rejects.toThrow(t("e2e.noKeyUpload"));
		expect([...backend.objects.keys()]).toEqual(["v/keyhole-vault.json"]);
	});

	it("encrypts right away where the device has the vault's key already (kept by an earlier version)", async () => {
		const backend = new MemoryBackend();
		const key = generateVaultKey();
		const fingerprint = await keyFingerprint(key);
		await writeVaultFile(backend, "v/", { vaultId: A, e2eFingerprint: fingerprint });
		const secrets = new Map([[E2E_KEY_ID, exportVaultKey(key)]]);
		const { plugin } = device(backend, {}, { secrets });
		expect(await plugin.checkLocation()).toBe("ok");
		expect(plugin.keyMatches).toBe(true);
		expect(secrets.get(scopedId(E2E_KEY_ID, A))).toBe(exportVaultKey(key));
		expect(await keyForUploads(plugin)).toEqual(key);
	});

	it("sees encryption that was turned on elsewhere after this device first read the vault file (never a cached copy)", async () => {
		const backend = new MemoryBackend();
		// The app's HTTP cache in front of the storage: a plain read would keep answering with the first copy.
		backend.caching = true;
		await writeVaultFile(backend, "v/", { vaultId: A });
		const { plugin } = device(backend);
		expect(await plugin.checkLocation()).toBe("ok");
		expect(plugin.settings.e2eEnabled).toBe(false);
		// Another device turns encryption on: the file now names the key's fingerprint.
		const fingerprint = await keyFingerprint(generateVaultKey());
		backend.changeElsewhere("v/keyhole-vault.json", bytes(`{"format":"keyhole-vault-v1","vaultId":"${A}","e2eFingerprint":"${fingerprint}"}\n`));
		// Next session on this device (or after a settings change): the check reads the file as it is now.
		expect(await plugin.checkLocation(true)).toBe("ok");
		expect(plugin.settings.e2eFingerprint).toBe(fingerprint);
		expect(plugin.settings.e2eEnabled).toBe(true);
		await expect(keyForUploads(plugin)).rejects.toThrow(t("e2e.noKeyUpload"));
	});

	it("leaves a device alone that knows the key and has encryption switched off on purpose", async () => {
		const backend = new MemoryBackend();
		const fingerprint = await keyFingerprint(generateVaultKey());
		await writeVaultFile(backend, "v/", { vaultId: A, e2eFingerprint: fingerprint });
		const { plugin } = device(backend, { e2eFingerprint: fingerprint, e2eEnabled: false });
		expect(await plugin.checkLocation()).toBe("ok");
		expect(plugin.settings.e2eEnabled).toBe(false);
		expect(await keyForUploads(plugin)).toBeNull();
	});

	it("takes nothing over while the storage cannot be asked, or from a file it cannot read", async () => {
		const backend = new MemoryBackend();
		await backend.put("v/keyhole-vault.json", bytes("not a vault file"));
		const { plugin } = device(backend);
		expect(await plugin.checkLocation()).toBe("ok");
		backend.fail = true;
		expect(await plugin.checkLocation(true)).toBe("ok");
		expect(plugin.settings.e2eFingerprint).toBe("");
		expect(plugin.settings.e2eEnabled).toBe(false);
	});
});

describe("vaults at the top level from earlier versions", () => {
	it("the first 0.12 device writes the file silently", async () => {
		const backend = new MemoryBackend();
		await backend.put(UPLOAD, bytes("x"));
		const { plugin, asked } = device(backend, { keyPrefix: "" });
		expect(await plugin.checkLocation()).toBe("ok");
		expect(await vaultFile(backend, "")).toEqual({ vaultId: A });
		expect(asked).toEqual([]);
	});

	it("a file of 0.12.0-beta.10 (fingerprint only) gets the id, the fingerprint stays", async () => {
		const backend = new MemoryBackend();
		const fingerprint = await keyFingerprint(generateVaultKey());
		await writeVaultFile(backend, "", { e2eFingerprint: fingerprint });
		const { plugin } = device(backend, { keyPrefix: "", e2eFingerprint: fingerprint });
		expect(await plugin.checkLocation()).toBe("ok");
		expect(await vaultFile(backend, "")).toEqual({ vaultId: A, e2eFingerprint: fingerprint });
		// Not into a file that names another key than these settings do.
		const other = new MemoryBackend();
		await writeVaultFile(other, "", { e2eFingerprint: fingerprint });
		const second = device(other, { keyPrefix: "", e2eFingerprint: await keyFingerprint(generateVaultKey()) });
		expect(await second.plugin.checkLocation()).toBe("ok");
		expect(await vaultFile(other, "")).toEqual({ e2eFingerprint: fingerprint });
	});

	it("two vaults already sharing the top level: the second is asked; 'not this vault' refuses it", async () => {
		const backend = new MemoryBackend();
		await backend.put(UPLOAD, bytes("x"));
		await device(backend, { keyPrefix: "" }).plugin.checkLocation();
		const second = device(backend, { keyPrefix: "", vaultId: B });
		expect(await second.plugin.checkLocation()).toBe("bucket");
		expect(second.asked).toEqual(["folder"]);
		await expect(second.upload()).rejects.toThrow(t("vault.blocked.bucket"));
		expect(await vaultFile(backend, "")).toEqual({ vaultId: A });
	});
});

describe("choosing the top level", () => {
	it("is refused while other vaults keep files in folders of the bucket, before anything is written", async () => {
		const backend = new MemoryBackend();
		await writeVaultFile(backend, "x/", { vaultId: B });
		await writeVaultFile(backend, "y/", { vaultId: A });
		await backend.put("z/2026/12/0123456789abcdef-a.jpg", bytes("x"));
		const { plugin } = device(backend, { keyPrefix: "" });
		expect(await plugin.otherVaultFolders()).toEqual(["x/"]);
		expect(await plugin.locationProblem()).toBe(t("prefix.rootTaken", { folders: "x/" }));
		expect(backend.objects.has("keyhole-vault.json")).toBe(false);
	});

	it("is fine when only this vault's own folders are there, and then claims the top level", async () => {
		const backend = new MemoryBackend();
		await writeVaultFile(backend, "y/", { vaultId: A });
		await backend.put(UPLOAD, bytes("x"));
		await backend.put("index/ab/pointer", bytes("x"));
		const { plugin } = device(backend, { keyPrefix: "" });
		expect(await plugin.locationProblem()).toBeNull();
		expect(await vaultFile(backend, "")).toEqual({ vaultId: A });
	});

	it("is not refused where a vault lives at the top level already: the vault check asks instead", async () => {
		const backend = new MemoryBackend();
		await writeVaultFile(backend, "", { vaultId: A });
		await writeVaultFile(backend, "x/", { vaultId: B });
		// A new device of vault A whose settings did not sync, set up at the top level.
		const d = device(backend, { keyPrefix: "", vaultId: M });
		expect(await d.plugin.rootRefusal()).toBeNull();
		d.state.answer = "connect";
		expect(await d.plugin.locationProblem()).toBeNull();
		expect(d.asked).toEqual(["folder"]);
		expect(d.plugin.settings.vaultId).toBe(A);
	});

	it("is not refused when the folders cannot be listed", async () => {
		const backend = new MemoryBackend();
		await writeVaultFile(backend, "x/", { vaultId: B });
		backend.refuse = (op, key) => (op === "list" && key === "*/" ? 403 : undefined);
		const { plugin } = device(backend, { keyPrefix: "" });
		expect(await plugin.otherVaultFolders()).toBeNull();
		expect(await plugin.locationProblem()).toBeNull();
	});

	it("looks into a bounded number of folders", async () => {
		const backend = new MemoryBackend();
		for (let i = 0; i < 10; i++) await writeVaultFile(backend, `f${i}/`, { vaultId: B });
		backend.calls.length = 0;
		expect(await otherVaultFolders(backend, (id) => id === A, "", 3)).toHaveLength(3);
		expect(backend.calls.filter((c) => c.startsWith("get"))).toHaveLength(3);
		expect(backend.calls.filter((c) => c.startsWith("list"))).toHaveLength(1);
	});
});

describe("encryption and the vault file", () => {
	it("records the key's fingerprint next to the vault id", async () => {
		const backend = new MemoryBackend();
		const { plugin } = device(backend);
		const key = generateVaultKey();
		expect(await plugin.setUpEncryption(key)).toBe("ok");
		expect(await vaultFile(backend, "v/")).toEqual({ vaultId: A, e2eFingerprint: await keyFingerprint(key) });
	});

	it("keeps the vault id when the fingerprint is added later", async () => {
		const backend = new MemoryBackend();
		await writeVaultFile(backend, "v/", { vaultId: A });
		const { plugin } = device(backend);
		const key = generateVaultKey();
		expect(await plugin.setUpEncryption(key)).toBe("ok");
		expect(await vaultFile(backend, "v/")).toEqual({ vaultId: A, e2eFingerprint: await keyFingerprint(key) });
	});
});

describe("judging a place", () => {
	const isA = (id: string) => id === A;

	it("tells ours, unclaimed, other and unknown", async () => {
		const backend = new MemoryBackend();
		expect(await judgeLocation(backend, "v/", isA)).toEqual({ verdict: "ours", claim: true });
		await writeVaultFile(backend, "v/", { e2eFingerprint: "0123456789abcdef" });
		expect(await judgeLocation(backend, "v/", isA)).toEqual({ verdict: "ours", claim: true, fingerprint: "0123456789abcdef" });
		await writeVaultFile(backend, "v/", { vaultId: A });
		expect(await judgeLocation(backend, "v/", isA)).toEqual({ verdict: "ours", claim: false });
		await writeVaultFile(backend, "", { vaultId: B });
		expect(await judgeLocation(backend, "v/", isA)).toEqual({ verdict: "other", where: "root", vaultId: B });
		expect(await judgeLocation(backend, "", isA)).toEqual({ verdict: "other", where: "folder", vaultId: B });
		backend.fail = true;
		expect((await judgeLocation(backend, "v/", isA)).verdict).toBe("unknown");
	});

	it("is not stopped by a top-level file it cannot read", async () => {
		const backend = new MemoryBackend();
		await backend.put("keyhole-vault.json", bytes("garbage"));
		expect(await judgeLocation(backend, "v/", (id) => id === A)).toEqual({ verdict: "ours", claim: true });
	});
});

describe("held-back writes", () => {
	it("hold back put, putLarge and delete, never reading; optional abilities stay optional", async () => {
		const backend = new MemoryBackend();
		await backend.put("a", bytes("x"));
		let open = false;
		const guarded = guardWrites(backend, () => (open ? Promise.resolve() : Promise.reject(new Error("held back"))));
		await expect(guarded.put("b", bytes("x"), "text/plain")).rejects.toThrow("held back");
		await expect(guarded.delete("a")).rejects.toThrow("held back");
		expect(await guarded.list("")).toHaveLength(1);
		expect("putLarge" in guarded).toBe(false);
		expect("serverTime" in guarded).toBe(false);
		expect("listFolders" in guarded).toBe(true);
		open = true;
		await guarded.put("b", bytes("x"), "text/plain");
		expect(backend.objects.has("b")).toBe(true);
	});
});

describe("S3 folder listing", () => {
	it("reads the common prefixes", () => {
		const xml =
			"<ListBucketResult><Contents><Key>keyhole-vault.json</Key></Contents><CommonPrefixes><Prefix>notes/</Prefix></CommonPrefixes><CommonPrefixes><Prefix>a&amp;b/</Prefix></CommonPrefixes></ListBucketResult>";
		expect(parseS3Folders(xml)).toEqual(["notes/", "a&b/"]);
		expect(parseS3Folders("<ListBucketResult></ListBucketResult>")).toEqual([]);
	});
});

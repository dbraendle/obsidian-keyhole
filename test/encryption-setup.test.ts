import { describe, expect, it } from "vitest";
import { encrypt, exportVaultKey, generateVaultKey, keyFingerprint } from "../src/e2e/format";
import { initLanguage, t } from "../src/i18n";
import KeyholePlugin from "../src/main";
import { DEFAULT_SETTINGS, type KeyholeSettings } from "../src/settings";
import { readVaultFile, writeVaultFile } from "../src/vault-key";
import { MemoryBackend } from "./memory-backend";

initLanguage();

const PREFIX = "v/";

/** A plugin with an in-memory keychain and storage; only what the encryption set-up touches. */
function device(backend: MemoryBackend, settings: Partial<KeyholeSettings> = {}) {
	const secrets = new Map<string, string>();
	const app = {
		secretStorage: {
			getSecret: (id: string) => secrets.get(id) ?? null,
			setSecret: (id: string, value: string) => void secrets.set(id, value),
		},
		loadLocalStorage: () => null,
		saveLocalStorage: () => undefined,
		workspace: { iterateAllLeaves: () => undefined },
	};
	const plugin = new KeyholePlugin(app as never, {} as never);
	Object.assign(plugin, {
		app,
		resolver: { reset: () => undefined },
		renderer: { setAlias: () => undefined, retryFailed: () => undefined },
	});
	plugin.settings = { ...DEFAULT_SETTINGS, vaultId: "0123456789abcdef", keyPrefix: PREFIX, ...settings };
	plugin.saveData = () => Promise.resolve();
	plugin.getBackend = () => backend;
	const keyForUploads = () => (plugin as unknown as { keyForUploads(): Promise<Uint8Array | null> }).keyForUploads();
	return { plugin, secrets, keyForUploads };
}

async function storedFingerprint(backend: MemoryBackend): Promise<string | null> {
	const read = await readVaultFile(backend, PREFIX);
	return read.state === "found" ? (read.file.e2eFingerprint ?? null) : null;
}

describe("setting up encryption", () => {
	it("records the new key's fingerprint in the storage", async () => {
		const backend = new MemoryBackend();
		const { plugin } = device(backend);
		expect(await plugin.storageAllowsNewKey()).toBe("free");
		const key = generateVaultKey();
		expect(await plugin.setUpEncryption(key)).toBe("ok");
		expect(await storedFingerprint(backend)).toBe(await keyFingerprint(key));
		expect(plugin.settings.e2eFingerprint).toBe(await keyFingerprint(key));
		expect(plugin.settings.e2eEnabled).toBe(true);
		expect(plugin.keyMatches).toBe(true);
	});

	it("creates no second key on a device whose settings did not arrive, and takes the fingerprint over", async () => {
		const backend = new MemoryBackend();
		const first = generateVaultKey();
		await device(backend).plugin.setUpEncryption(first);

		const { plugin, secrets } = device(backend);
		expect(await plugin.storageAllowsNewKey()).toBe("taken");
		expect(plugin.settings.e2eFingerprint).toBe(await keyFingerprint(first));
		expect(plugin.settings.e2eEnabled).toBe(true);
		expect(plugin.keyMatches).toBe(false);
		expect(secrets.size).toBe(0);

		// A key of its own is refused; the vault's key is accepted.
		expect(await plugin.addVaultKey(exportVaultKey(generateVaultKey()))).toBe("other-key");
		expect(await plugin.addVaultKey(exportVaultKey(first))).toBe("ok");
		expect(plugin.keyMatches).toBe(true);
		expect(await storedFingerprint(backend)).toBe(await keyFingerprint(first));
	});

	it("never makes a key the vault's key while the storage names another", async () => {
		const backend = new MemoryBackend();
		const first = generateVaultKey();
		await device(backend).plugin.setUpEncryption(first);
		const { plugin } = device(backend);
		expect(await plugin.setUpEncryption(generateVaultKey())).toBe("other-key");
		expect(plugin.settings.e2eFingerprint).toBe(await keyFingerprint(first));
		expect(plugin.keyMatches).toBe(false);
		expect(await storedFingerprint(backend)).toBe(await keyFingerprint(first));
	});

	it("in a vault encrypted before the file existed, only accepts the key that opens its files", async () => {
		const backend = new MemoryBackend();
		const first = generateVaultKey();
		await backend.put("v/2026/11/0123456789abcdef0123456789abcdef.khe", await (await encrypt(first, new Blob(["x"]))).arrayBuffer());

		const { plugin } = device(backend);
		expect(await plugin.storageAllowsNewKey()).toBe("taken");
		expect(plugin.settings.e2eFingerprint).toBe("");
		expect(await plugin.addVaultKey(exportVaultKey(generateVaultKey()))).toBe("other-key");
		expect(plugin.settings.e2eFingerprint).toBe("");
		expect(await plugin.addVaultKey(exportVaultKey(first))).toBe("ok");
		expect(await storedFingerprint(backend)).toBe(await keyFingerprint(first));
	});

	it("changes nothing when the storage cannot be asked", async () => {
		const backend = new MemoryBackend();
		backend.fail = true;
		const { plugin, secrets } = device(backend);
		expect(await plugin.storageAllowsNewKey()).toBe("unchecked");
		expect(await plugin.addVaultKey(exportVaultKey(generateVaultKey()))).toBe("unchecked");
		expect(await plugin.setUpEncryption(generateVaultKey())).toBe("unchecked");
		expect(secrets.size).toBe(0);
		expect(plugin.settings.e2eFingerprint).toBe("");
		expect(plugin.settings.e2eEnabled).toBe(false);
	});

	it("changes nothing when the fingerprint cannot be written", async () => {
		const backend = new MemoryBackend();
		backend.put = () => Promise.reject(new Error("read-only"));
		const { plugin, secrets } = device(backend);
		expect(await plugin.setUpEncryption(generateVaultKey())).toBe("unchecked");
		expect(secrets.size).toBe(0);
		expect(plugin.settings.e2eFingerprint).toBe("");
	});
});

describe("encrypted uploads", () => {
	async function encryptedDevice(backend: MemoryBackend, key: Uint8Array<ArrayBuffer>) {
		const d = device(backend);
		d.secrets.set(d.plugin.keychainId("keyhole-e2e-key"), exportVaultKey(key));
		d.plugin.settings.e2eEnabled = true;
		d.plugin.settings.e2eFingerprint = await keyFingerprint(key);
		await d.plugin.refreshKeyState();
		return d;
	}

	it("refuses a device key the storage does not name", async () => {
		const backend = new MemoryBackend();
		await writeVaultFile(backend, PREFIX, { e2eFingerprint: await keyFingerprint(generateVaultKey()) });
		// Created on a device whose settings never had the vault's fingerprint.
		const { keyForUploads } = await encryptedDevice(backend, generateVaultKey());
		await expect(keyForUploads()).rejects.toThrow(t("e2e.storageOtherKey"));
	});

	it("uses the key the storage names, asking once per session", async () => {
		const backend = new MemoryBackend();
		const key = generateVaultKey();
		await writeVaultFile(backend, PREFIX, { e2eFingerprint: await keyFingerprint(key) });
		const { plugin, keyForUploads } = await encryptedDevice(backend, key);
		let reads = 0;
		const get = backend.getFresh.bind(backend);
		backend.getFresh = (k) => {
			reads++;
			return get(k);
		};
		expect(await keyForUploads()).toEqual(key);
		expect(await keyForUploads()).toEqual(key);
		expect(reads).toBe(1);
		plugin.onSettingsChanged();
		expect(await keyForUploads()).toEqual(key);
		expect(reads).toBe(2);
	});

	it("records the key where the storage names none yet (vaults set up before)", async () => {
		const backend = new MemoryBackend();
		const key = generateVaultKey();
		const { keyForUploads } = await encryptedDevice(backend, key);
		expect(await keyForUploads()).toEqual(key);
		expect(await storedFingerprint(backend)).toBe(await keyFingerprint(key));
	});

	it("goes on with the settings' check when the storage cannot be asked, and asks again later", async () => {
		const backend = new MemoryBackend();
		const key = generateVaultKey();
		const { keyForUploads } = await encryptedDevice(backend, key);
		backend.fail = true;
		expect(await keyForUploads()).toEqual(key);
		backend.fail = false;
		expect(await keyForUploads()).toEqual(key);
		expect(await storedFingerprint(backend)).toBe(await keyFingerprint(key));
	});

	it("uploads unencrypted without asking when encryption is off", async () => {
		const backend = new MemoryBackend();
		backend.fail = true;
		const { keyForUploads } = device(backend);
		expect(await keyForUploads()).toBeNull();
	});
});

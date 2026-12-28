import { describe, expect, it } from "vitest";
import {
	chooseVaultId,
	isVaultId,
	migrateStorageSecret,
	migrateVaultKey,
	newVaultId,
	rememberVaultId,
	scopedId,
	type Keychain,
} from "../src/keychain";
import { E2E_KEY_ID, HTTP_SECRET_ID, S3_SECRET_ID } from "../src/secrets";
import { setupOffer, shouldOfferDedup, type DedupOfferState, type SetupState } from "../src/setup-rules";

/** A keychain as on a phone: one for all vaults. Ids are checked like Obsidian does. */
class MemoryKeychain implements Keychain {
	readonly entries = new Map<string, string>();
	getSecret(id: string): string | null {
		return this.entries.get(id) ?? null;
	}
	setSecret(id: string, secret: string): void {
		if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`invalid id ${id}`);
		this.entries.set(id, secret);
	}
}

const A = "0123456789abcdef";
const B = "fedcba9876543210";

describe("vault id", () => {
	it("is a valid keychain id part and random", () => {
		const id = newVaultId();
		expect(isVaultId(id)).toBe(true);
		expect(newVaultId()).not.toBe(id);
		expect(isVaultId("Not-An-Id")).toBe(false);
		expect(isVaultId(undefined)).toBe(false);
	});

	it("keeps a stored id, keeps the current one when settings without it arrive, else creates one", () => {
		expect(chooseVaultId(A, B)).toEqual({ id: A, save: false });
		expect(chooseVaultId(undefined, B)).toEqual({ id: B, save: true });
		expect(chooseVaultId("../evil", B)).toEqual({ id: B, save: true });
		const fresh = chooseVaultId(undefined, "");
		expect(fresh.save).toBe(true);
		expect(isVaultId(fresh.id)).toBe(true);
	});

	it("names entries per vault, and binding ids follow", () => {
		expect(scopedId(S3_SECRET_ID, A)).toBe("keyhole-s3-secret-0123456789abcdef");
		expect(scopedId(S3_SECRET_ID, A)).not.toBe(scopedId(S3_SECRET_ID, B));
	});

	it("remembers the ids this device used, newest first", () => {
		expect(rememberVaultId(null, A)).toEqual({ previous: [], next: [A] });
		expect(rememberVaultId([A], A)).toEqual({ previous: [], next: [A] });
		expect(rememberVaultId([A, "junk", 3], B)).toEqual({ previous: [A], next: [B, A] });
		expect(rememberVaultId(["1111111111111111", "2222222222222222"], A, 2).next).toEqual([A, "1111111111111111"]);
	});
});

describe("storage secret migration", () => {
	const url = "https://files.example.com/bucket/";
	const origin = "https://files.example.com";

	it("leaves an existing per-vault entry alone", () => {
		const k = new MemoryKeychain();
		k.setSecret(scopedId(S3_SECRET_ID, A), "mine");
		k.setSecret(S3_SECRET_ID, "old");
		k.setSecret(`${S3_SECRET_ID}-host`, origin);
		expect(migrateStorageSecret(k, S3_SECRET_ID, A, url)).toBe("present");
		expect(k.getSecret(scopedId(S3_SECRET_ID, A))).toBe("mine");
	});

	it("copies the old fixed entry once if it was saved for this host, and keeps the old one", () => {
		const k = new MemoryKeychain();
		k.setSecret(HTTP_SECRET_ID, "token");
		k.setSecret(`${HTTP_SECRET_ID}-host`, origin);
		expect(migrateStorageSecret(k, HTTP_SECRET_ID, A, url)).toBe("migrated");
		expect(k.getSecret(scopedId(HTTP_SECRET_ID, A))).toBe("token");
		expect(k.getSecret(`${scopedId(HTTP_SECRET_ID, A)}-host`)).toBe(origin);
		expect(k.getSecret(HTTP_SECRET_ID)).toBe("token");
		expect(migrateStorageSecret(k, HTTP_SECRET_ID, A, url)).toBe("present");
	});

	it("does not take an old entry saved for another host (another vault on the phone)", () => {
		const k = new MemoryKeychain();
		k.setSecret(S3_SECRET_ID, "other vault");
		k.setSecret(`${S3_SECRET_ID}-host`, "https://other.example.net");
		expect(migrateStorageSecret(k, S3_SECRET_ID, A, url)).toBe("missing");
		expect(k.getSecret(scopedId(S3_SECRET_ID, A))).toBeNull();
	});

	it("binds an old entry without a host (before 0.4.6) to the configured host, as before", () => {
		const k = new MemoryKeychain();
		k.setSecret(S3_SECRET_ID, "very old");
		expect(migrateStorageSecret(k, S3_SECRET_ID, A, url)).toBe("migrated");
		expect(k.getSecret(`${scopedId(S3_SECRET_ID, A)}-host`)).toBe(origin);
	});

	it("waits while no storage address is set", () => {
		const k = new MemoryKeychain();
		k.setSecret(S3_SECRET_ID, "old");
		expect(migrateStorageSecret(k, S3_SECRET_ID, A, "")).toBe("missing");
		expect(k.entries.size).toBe(1);
	});

	it("prefers an entry under an id this device used before for the vault", () => {
		const k = new MemoryKeychain();
		k.setSecret(scopedId(S3_SECRET_ID, B), "saved under the earlier id");
		k.setSecret(`${scopedId(S3_SECRET_ID, B)}-host`, origin);
		k.setSecret(S3_SECRET_ID, "fixed");
		k.setSecret(`${S3_SECRET_ID}-host`, origin);
		expect(migrateStorageSecret(k, S3_SECRET_ID, A, url, [B])).toBe("migrated");
		expect(k.getSecret(scopedId(S3_SECRET_ID, A))).toBe("saved under the earlier id");
	});

	it("keeps two vaults on one phone apart", () => {
		const k = new MemoryKeychain();
		k.setSecret(scopedId(S3_SECRET_ID, A), "vault a");
		k.setSecret(scopedId(S3_SECRET_ID, B), "vault b");
		expect(k.getSecret(scopedId(S3_SECRET_ID, A))).toBe("vault a");
		expect(k.getSecret(scopedId(S3_SECRET_ID, B))).toBe("vault b");
	});
});

describe("encryption key migration", () => {
	const fingerprintOf = (text: string) => Promise.resolve(text === "key-of-a" ? "fp-a" : text === "key-of-b" ? "fp-b" : null);

	it("copies the old entry if it is the vault's key", async () => {
		const k = new MemoryKeychain();
		k.setSecret(E2E_KEY_ID, "key-of-a");
		expect(await migrateVaultKey(k, A, "fp-a", fingerprintOf)).toBe("migrated");
		expect(k.getSecret(scopedId(E2E_KEY_ID, A))).toBe("key-of-a");
		expect(k.getSecret(E2E_KEY_ID)).toBe("key-of-a");
	});

	it("does not copy another vault's key or guess without a fingerprint", async () => {
		const k = new MemoryKeychain();
		k.setSecret(E2E_KEY_ID, "key-of-a");
		expect(await migrateVaultKey(k, B, "fp-b", fingerprintOf)).toBe("missing");
		expect(await migrateVaultKey(k, B, "", fingerprintOf)).toBe("missing");
		expect(k.getSecret(scopedId(E2E_KEY_ID, B))).toBeNull();
	});

	it("never replaces a key that is there", async () => {
		const k = new MemoryKeychain();
		k.setSecret(scopedId(E2E_KEY_ID, A), "key-of-b");
		k.setSecret(E2E_KEY_ID, "key-of-a");
		expect(await migrateVaultKey(k, A, "fp-a", fingerprintOf)).toBe("present");
		expect(k.getSecret(scopedId(E2E_KEY_ID, A))).toBe("key-of-b");
	});
});

describe("set-up guide on its own", () => {
	const base: SetupState = {
		storageConfigured: true,
		setupDone: true,
		seenHere: false,
		secretMissing: true,
		keyMissing: false,
		usedHere: false,
		legacySecret: false,
	};

	it("offers the full guide once for a vault without storage", () => {
		expect(setupOffer({ ...base, storageConfigured: false, setupDone: false })).toBe("full");
		expect(setupOffer({ ...base, storageConfigured: false, setupDone: true })).toBe("none");
		expect(setupOffer({ ...base, storageConfigured: false, setupDone: false, usedHere: true })).toBe("none");
	});

	it("offers the short guide on a truly new device only", () => {
		expect(setupOffer(base)).toBe("device");
		expect(setupOffer({ ...base, secretMissing: false, keyMissing: true })).toBe("device");
	});

	it("never opens on a device that was set up before: a notice instead", () => {
		expect(setupOffer({ ...base, usedHere: true })).toBe("hint-secret");
		expect(setupOffer({ ...base, legacySecret: true })).toBe("hint-secret");
		expect(setupOffer({ ...base, secretMissing: false, keyMissing: true, usedHere: true })).toBe("hint-key");
	});

	it("does nothing when all is there or the guide was shown here", () => {
		expect(setupOffer({ ...base, secretMissing: false })).toBe("none");
		expect(setupOffer({ ...base, seenHere: true })).toBe("none");
	});
});

describe("asking to store each file only once", () => {
	const base: DedupOfferState = { storageUsable: true, keyMissing: false, dedupOn: false, offered: false, otherDialog: false };

	it("asks a vault that has it off and was not asked before", () => {
		expect(shouldOfferDedup(base)).toBe(true);
	});

	it("asks once per vault, and never a vault that has it on", () => {
		expect(shouldOfferDedup({ ...base, offered: true })).toBe(false);
		expect(shouldOfferDedup({ ...base, dedupOn: true })).toBe(false);
	});

	it("waits for the next start while this device cannot use the storage or another dialog is open", () => {
		expect(shouldOfferDedup({ ...base, storageUsable: false })).toBe(false);
		expect(shouldOfferDedup({ ...base, otherDialog: true })).toBe(false);
		// A device that lacks the vault's encryption key uploads nothing yet, and is told that instead.
		expect(shouldOfferDedup({ ...base, keyMissing: true })).toBe(false);
	});
});

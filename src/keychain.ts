import { bindingId, E2E_KEY_ID, originOf } from "./secrets";

/**
 * Per-vault keychain entries (pure, testable without Obsidian).
 *
 * Obsidian's keychain is scoped to the vault on desktop but shared by all vaults on
 * phones and tablets. With one fixed id per secret, two vaults with different storages
 * on one phone overwrote each other's secrets. So every entry carries a vault id: a
 * random id created once and kept in the vault's (synced) settings. It is the same on
 * every device of a vault and differs between vaults, and it survives renaming or
 * moving the vault (a name or path would not).
 *
 * The settings now pick part of the id, which they did not before. That gives nothing
 * away: a storage secret is still only sent to the host it was saved for, and the
 * encryption key never leaves the device.
 */

/** The part of the keychain that is used here. */
export interface Keychain {
	getSecret(id: string): string | null;
	setSecret(id: string, secret: string): void;
}

/** 16 hex digits: keychain ids may only hold lowercase letters, digits and dashes. */
const VAULT_ID_RE = /^[0-9a-f]{16}$/;

export function isVaultId(value: unknown): value is string {
	return typeof value === "string" && VAULT_ID_RE.test(value);
}

export function newVaultId(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(8));
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The vault id to use after loading the settings: the stored one if it is valid,
 * otherwise the one in use so far (settings from a device that did not know it yet
 * must not change it), otherwise a new one. `save`: the settings need writing back.
 */
export function chooseVaultId(stored: unknown, current: string): { id: string; save: boolean } {
	if (isVaultId(stored)) return { id: stored, save: false };
	if (isVaultId(current)) return { id: current, save: true };
	return { id: newVaultId(), save: true };
}

/** The keychain id of one of the entries in secrets.ts for one vault. */
export function scopedId(baseId: string, vaultId: string): string {
	return `${baseId}-${vaultId}`;
}

/**
 * Vault ids this device used before for this vault, newest first, without the current
 * one. They are kept on the device (they matter only for its keychain), so a secret
 * saved under an id that sync replaced later is still found.
 */
export function rememberVaultId(known: unknown, current: string, max = 5): { previous: string[]; next: string[] } {
	const list = Array.isArray(known) ? known.filter(isVaultId) : [];
	const previous = list.filter((id) => id !== current);
	return { previous, next: [current, ...previous].slice(0, max) };
}

export type MigrationResult = "present" | "migrated" | "missing";

/** Where an older copy of an entry may be: under earlier vault ids, then under the fixed id of 0.11 and before. */
function sources(baseId: string, previousVaultIds: readonly string[]): string[] {
	return [...previousVaultIds.map((id) => scopedId(baseId, id)), baseId];
}

/**
 * Makes sure this vault's storage secret is in its own entry. If it is missing, an
 * older entry is copied over, but only if it was saved for the host the settings point
 * to now (on a phone, the old entry may belong to another vault). An old entry without
 * a host (saved before 0.4.6) is taken for the configured host, as before.
 * Old entries are never removed: other vaults on the phone may still read them.
 */
export function migrateStorageSecret(
	keychain: Keychain,
	baseId: string,
	vaultId: string,
	address: string,
	previousVaultIds: readonly string[] = [],
): MigrationResult {
	const id = scopedId(baseId, vaultId);
	if (keychain.getSecret(id)) return "present";
	const origin = originOf(address);
	if (!origin) return "missing";
	for (const source of sources(baseId, previousVaultIds)) {
		const value = keychain.getSecret(source);
		if (!value) continue;
		const bound = keychain.getSecret(bindingId(source));
		if (bound && bound !== origin) continue;
		keychain.setSecret(id, value);
		keychain.setSecret(bindingId(id), origin);
		return "migrated";
	}
	return "missing";
}

/**
 * The same for the encryption key: an older entry is copied over only if it is the
 * key this vault was set up with (its fingerprint is in the settings).
 */
export async function migrateVaultKey(
	keychain: Keychain,
	vaultId: string,
	fingerprint: string,
	fingerprintOf: (text: string) => Promise<string | null>,
	previousVaultIds: readonly string[] = [],
): Promise<MigrationResult> {
	const id = scopedId(E2E_KEY_ID, vaultId);
	if (keychain.getSecret(id)) return "present";
	if (!fingerprint) return "missing";
	for (const source of sources(E2E_KEY_ID, previousVaultIds)) {
		const text = keychain.getSecret(source);
		if (text && (await fingerprintOf(text)) === fingerprint) {
			keychain.setSecret(id, text);
			return "migrated";
		}
	}
	return "missing";
}

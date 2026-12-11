/**
 * The vault's folder in the storage (setting `keyPrefix`). It must never be empty: two vaults
 * in one storage without a folder see each other's uploads, and clean-up in one of them can
 * mark (and later delete) files the other still uses. Pure, testable without Obsidian.
 *
 * Vaults set up before it was required may have none. Keyhole warns about it but never changes
 * it on its own: a new folder only applies to new uploads (links keep their keys), while
 * clean-up and the file overview only see the folder that is set.
 */
import { normalizePrefix } from "./link";

const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Why a typed folder cannot be used, or null if it can. */
export function prefixProblem(value: string): "empty" | "invalid" | null {
	const segments = value
		.split("/")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	if (!segments.length) return "empty";
	return segments.every((s) => SEGMENT_RE.test(s) && !s.includes("..")) ? null : "invalid";
}

/** True if the setting gives the vault no folder of its own. */
export function lacksPrefix(keyPrefix: string): boolean {
	return normalizePrefix(keyPrefix) === "";
}

/** A folder made from the vault's name, offered (never applied silently) when one is asked for. */
export function suggestedPrefix(vaultName: string): string {
	const cleaned = vaultName
		.replace(/ß/g, "ss")
		.normalize("NFKD")
		.replace(/[̀-ͯ]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^[-._]+|[-._]+$/g, "")
		.slice(0, 64)
		.replace(/[-._]+$/, "");
	return normalizePrefix(cleaned || "vault");
}

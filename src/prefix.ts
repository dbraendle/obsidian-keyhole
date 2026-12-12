/**
 * The vault's folder in the storage (setting `keyPrefix`). Optional: empty means the top level,
 * which suits a bucket (or account) used by this vault only. Several vaults in one bucket need a
 * folder each; the vault file keeps them apart (vault-identity.ts). Pure, testable without Obsidian.
 *
 * A new folder only applies to new uploads (links keep their keys), while clean-up and the file
 * overview only see the folder that is set. Keyhole never changes the folder on its own.
 */
import { normalizePrefix } from "./link";

const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Why a typed folder cannot be used, or null if it can. Empty is fine: the top level. */
export function prefixProblem(value: string): "invalid" | null {
	const segments = value
		.split("/")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	return segments.every((s) => SEGMENT_RE.test(s) && !s.includes("..")) ? null : "invalid";
}

/** A folder made from the vault's name, offered as a suggestion (never filled in on its own). */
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

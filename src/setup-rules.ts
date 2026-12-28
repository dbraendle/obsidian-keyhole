/** When the set-up guide opens on its own (pure, testable without Obsidian). */

export interface SetupState {
	/** The storage address and account are in the (synced) settings. */
	storageConfigured: boolean;
	/** The guide was offered for this vault already (synced). */
	setupDone: boolean;
	/** The guide was shown on this device already. */
	seenHere: boolean;
	/** This device cannot use the storage: no secret for this vault, or one for another host. */
	secretMissing: boolean;
	/** The vault uses encryption and this device lacks its key. */
	keyMissing: boolean;
	/** This device worked with this vault's storage before, or holds a secret or key of this vault. */
	usedHere: boolean;
	/** The keychain holds an entry of an older version (on a phone, maybe of another vault). */
	legacySecret: boolean;
}

/**
 * "full": the whole guide. "device": the short one for a device that only lacks what
 * never syncs. "hint-secret" / "hint-key": a one-time notice instead, on a device that
 * was set up before: the guide never opens on its own there. "none": nothing to do.
 */
export type SetupOffer = "none" | "full" | "device" | "hint-secret" | "hint-key";

export function setupOffer(s: SetupState): SetupOffer {
	if (!s.storageConfigured) return s.setupDone || s.seenHere || s.usedHere ? "none" : "full";
	if ((!s.secretMissing && !s.keyMissing) || s.seenHere) return "none";
	if (s.usedHere || s.legacySecret) return s.secretMissing ? "hint-secret" : "hint-key";
	return "device";
}

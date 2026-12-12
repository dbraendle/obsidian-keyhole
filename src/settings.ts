import type { MetadataMode } from "./metadata";

export type StorageType = "s3" | "webdav" | "keyhole";

export type UploadScope = "all" | "media" | "images";

/**
 * Everything here is stored in the plugin's data.json, which may be synced or
 * committed to Git along with the vault. It therefore holds no secrets: secret
 * fields only hold the *name* of an entry in Obsidian's device-local keychain
 * (app.secretStorage).
 */
export interface KeyholeSettings {
	/**
	 * Random id of this vault, created once; it names the vault's keychain entries
	 * (see keychain.ts). Not a secret.
	 */
	vaultId: string;
	storageType: StorageType;
	alias: string;
	keyPrefix: string;
	/** Link a file that is in the storage already instead of uploading it again (see src/dedup.ts). */
	dedupUploads: boolean;

	s3Endpoint: string;
	s3Region: string;
	s3Bucket: string;
	s3PathStyle: boolean;
	s3AccessKeyId: string;
	s3SecretKeyRef: string;

	httpUrl: string;
	httpAuth: "bearer" | "basic";
	httpUsername: string;
	httpSecretRef: string;

	/** Until 0.10: one choice of all / media / images. Only read to carry an old choice over. */
	uploadScope?: UploadScope;
	/** Which kinds of files Keyhole takes; everything else is left to Obsidian. */
	uploadImages: boolean;
	uploadAudio: boolean;
	uploadVideo: boolean;
	uploadPdf: boolean;
	/** Everything that is not a picture, audio, video or PDF. */
	uploadOther: boolean;
	maxUploadMB: number;
	/** iOS: Keyhole's picker asks for original videos (full size, recognized again) instead of letting iOS convert them (smaller). */
	iosOriginalVideos: boolean;
	optimizeImages: boolean;
	imageMaxEdge: number;
	imageQuality: number;
	/** What happens to the metadata of uploaded pictures, whether they are shrunk or not. */
	imageMetadata: MetadataMode;
	toolbarPrompted: boolean;
	/** The set-up guide was offered for this vault (or was never needed). */
	setupDone: boolean;
	/** Keyhole took the paper clip out of the mobile toolbar (the user chose "instead of"), so it puts it back when it goes. */
	toolbarReplacesAttach: boolean;
	trashMovedAttachments: boolean;
	suggestMove: boolean;
	limitEditHeight: boolean;
	editMaxHeightPercent: number;

	/** "Delete marked files" deletes files marked at least this many days ago; never fewer than MIN_MARK_DAYS. */
	deleteMarkedDays: number;

	/** Encrypt new uploads. Reading encrypted files only needs the key on the device. */
	e2eEnabled: boolean;
	/** Non-secret fingerprint of the vault's encryption key; empty until encryption was set up. */
	e2eFingerprint: string;

	cacheEnabled: boolean;
	cacheMaxMB: number;
	cacheMaxFileMB: number;
	streamLargeMedia: boolean;
}

/** The per-kind switches that match a choice made with the old single setting. */
export function kindsForScope(scope: UploadScope): Pick<KeyholeSettings, "uploadImages" | "uploadAudio" | "uploadVideo" | "uploadPdf" | "uploadOther"> {
	const media = scope !== "images";
	return { uploadImages: true, uploadAudio: media, uploadVideo: media, uploadPdf: media, uploadOther: scope === "all" };
}

export const DEFAULT_SETTINGS: KeyholeSettings = {
	vaultId: "",
	storageType: "s3",
	alias: "main",
	keyPrefix: "",
	// Off in 0.12: Keyhole 0.11 and older do not know the pointers, and their clean-up deletes
	// for good, so a file linked again this way could be offered there. Turn on once every
	// device runs 0.12 or later.
	dedupUploads: false,

	s3Endpoint: "",
	s3Region: "auto",
	s3Bucket: "",
	s3PathStyle: true,
	s3AccessKeyId: "",
	s3SecretKeyRef: "",

	httpUrl: "",
	httpAuth: "bearer",
	httpUsername: "",
	httpSecretRef: "",

	uploadImages: true,
	uploadAudio: true,
	uploadVideo: true,
	uploadPdf: true,
	uploadOther: true,
	maxUploadMB: 100,
	iosOriginalVideos: false,
	optimizeImages: true,
	imageMaxEdge: 2560,
	imageQuality: 85,
	imageMetadata: "strip",
	toolbarPrompted: false,
	setupDone: false,
	toolbarReplacesAttach: false,
	trashMovedAttachments: true,
	suggestMove: true,
	limitEditHeight: true,
	editMaxHeightPercent: 50,

	deleteMarkedDays: 30,

	e2eEnabled: false,
	e2eFingerprint: "",

	cacheEnabled: true,
	cacheMaxMB: 500,
	cacheMaxFileMB: 25,
	streamLargeMedia: true,
};

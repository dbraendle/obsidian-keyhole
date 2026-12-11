import { MarkdownView, Modal, Notice, Platform, Plugin, Setting, TFile, type App } from "obsidian";
import { OverviewModal } from "./overview";
import { SetupModal, type SetupMode } from "./setup";
import { applyToolbarMode, ATTACH_COMMAND_ID, isPlacedAfterAttach, restoreAttach, toolbarMode, UPLOAD_COMMAND_ID, type ToolbarMode } from "./toolbar";
import { FileCache } from "./cache";
import { displayName, normalizePrefix, parseUrl, type KeyholeRef } from "./link";
import { Renderer, messageOf } from "./render";
import { Resolver } from "./resolver";
import { DEFAULT_SETTINGS, kindsForScope, type KeyholeSettings } from "./settings";
import { KeyholeSettingTab } from "./settings-tab";
import { StorageError, type StorageBackend } from "./storage/backend";
import { S3Backend } from "./storage/s3";
import { HttpBackend } from "./storage/webdav";
import { Uploader } from "./upload";
import { Attacher } from "./attach";
import { Migrator } from "./migrate";
import { FileActions } from "./files";
import { LocalAttachmentHint } from "./hint";
import { initLanguage, t } from "./i18n";
import { bindingId, checkBinding, E2E_KEY_ID, hostOf, HTTP_SECRET_ID, originOf, S3_SECRET_ID, type StorageSecretId } from "./secrets";
import { chooseVaultId, migrateStorageSecret, migrateVaultKey, rememberVaultId, scopedId } from "./keychain";
import { setupOffer } from "./setup-rules";
import { exportVaultKey, importVaultKey, keyFingerprint } from "./e2e/format";
import { confirmMoveAll } from "./move-all";
import { MarkKeeper, MIN_MARK_DAYS, SweepRunner } from "./marks";
import { cursorTargetFor, menuTargetFor } from "./embed-target";
import { placeCursorAfterEmbed } from "./editor-cursor";
import { judgeKey, writeVaultFile, type KeyJudgement } from "./vault-key";
import { lacksPrefix } from "./prefix";

const MB = 1024 * 1024;
const LINK_RE = /keyhole:\/\/[a-z0-9-]+\/[^\s)\]"'<>]+/gi;

/** Device-local: the set-up guide was shown on this device. */
const SETUP_SEEN_KEY = "keyhole-setup-seen";
/** Device-local: the hint about a missing secret or key was shown (one per reason). */
const SETUP_HINT_KEY = "keyhole-setup-hint";
/** Device-local: the files this device showed recently, for taking marks back (see marks.ts). */
const SHOWN_KEY = "keyhole-shown";
/** Writing the shown files waits this long, so a note full of pictures writes once. */
const SHOWN_SAVE_DELAY_MS = 2000;
/** Showings are remembered this many days beyond the deletion period. */
const SHOWN_EXTRA_DAYS = 30;
/** How often a running Obsidian checks remembered showings against the marks. */
const SWEEP_INTERVAL_MS = 30 * 60 * 1000;
/** Device-local: this device worked with the vault (a secret or key saved here, a connection test passed, or the secret worked on start). */
const DEVICE_USED_KEY = "keyhole-device-used";
/** Device-local: the vault ids this device used for its keychain entries (see keychain.ts). */
const VAULT_IDS_KEY = "keyhole-vault-ids";
/** Device-local: the warning about a vault without a folder in storage was shown. */
const PREFIX_WARNED_KEY = "keyhole-prefix-warned";

/** Making a key the vault's key: "unchecked" if the storage could not be asked (then nothing changed). */
export type KeySetupResult = "ok" | "other-key" | "unchecked";

export default class KeyholePlugin extends Plugin {
	settings: KeyholeSettings = { ...DEFAULT_SETTINGS };
	private shownPending: { data: unknown } | null = null;
	private shownTimer = 0;
	/** Takes back marks for deletion of files this device shows (see marks.ts). */
	readonly keeper = new MarkKeeper(
		() => this.getBackend(),
		() => this.settings.keyPrefix,
		() => Date.now(),
		{
			load: () => this.app.loadLocalStorage(SHOWN_KEY) as unknown,
			save: (data) => {
				this.shownPending = { data };
				if (!this.shownTimer) this.shownTimer = window.setTimeout(() => this.saveShown(), SHOWN_SAVE_DELAY_MS);
			},
		},
		// Showings count well beyond the deletion period, so none is forgotten before its mark is due.
		() => Math.max(MIN_MARK_DAYS, this.settings.deleteMarkedDays) + SHOWN_EXTRA_DAYS,
		(key) => new Notice(t("marks.stuck", { name: displayName({ alias: this.settings.alias, key }) }), 15000),
	);
	/** Runs the keeper's sweeps, and retries soon when the storage cannot be reached yet. */
	private readonly sweeps = new SweepRunner((fresh) => this.keeper.sweep(fresh));
	private backend: StorageBackend | null = null;
	private cache!: FileCache;
	private resolver!: Resolver;
	private renderer!: Renderer;
	private lastErrorNotice = 0;
	files!: FileActions;
	/** Opens the overview of local and uploaded files. */
	openOverview: () => void = () => undefined;
	/** Moves every local attachment of the vault to the storage, after asking (see move-all.ts). */
	moveAllToStorage: () => void = () => undefined;
	/** Opens the set-up guide. */
	openSetup: (mode: SetupMode) => void = () => undefined;
	private hint: LocalAttachmentHint | null = null;

	async onload(): Promise<void> {
		initLanguage();
		await this.loadSettings();
		this.rememberVaultId();
		await this.refreshKeyState();
		if (this.secretUsable()) this.markDeviceUsed();

		this.cache = new FileCache(`keyhole-cache/${this.app.vault.getName()}`);
		this.resolver = new Resolver(
			() => this.getBackend(),
			this.cache,
			() => ({
				cacheEnabled: this.settings.cacheEnabled,
				cacheMaxBytes: this.settings.cacheMaxMB * MB,
				cacheMaxFileBytes: this.settings.cacheMaxFileMB * MB,
				streamLargeMedia: this.settings.streamLargeMedia,
			}),
			() => this.keyForReading(),
			(key) => this.keeper.used(key),
		);
		this.renderer = new Renderer(this.resolver, (message) => this.reportError(message));
		this.renderer.setAlias(this.settings.alias);

		const uploader = new Uploader({
			settings: () => this.settings,
			backend: () => this.getBackend(),
			resolver: this.resolver,
			encryptionKey: () => this.keyForUploads(),
		});

		const migrator = new Migrator({ app: this.app, settings: () => this.settings, uploader });

		this.files = new FileActions({
			app: this.app,
			settings: () => this.settings,
			backend: () => this.getBackend(),
			resolver: this.resolver,
			renderer: this.renderer,
			uploader,
			canEncrypt: () => this.settings.e2eEnabled && this.keyMatches,
			keeper: this.keeper,
		});
		this.openOverview = () =>
			new OverviewModal({
				app: this.app,
				settings: () => this.settings,
				backend: () => this.getBackend(),
				migrator,
				files: this.files,
			}).open();
		this.addCommand({ id: "overview", name: t("command.overview"), icon: "list", callback: () => this.openOverview() });
		this.moveAllToStorage = () => confirmMoveAll(this.app, migrator);
		this.addCommand({ id: "move-all-attachments", name: t("command.moveAll"), icon: "upload-cloud", callback: () => this.moveAllToStorage() });
		this.openSetup = (mode) => new SetupModal(this.app, this, migrator, mode).open();
		this.addCommand({ id: "setup", name: t("command.setup"), icon: "wand", callback: () => this.openSetup("full") });
		const hint = new LocalAttachmentHint(this.app, migrator, () => this.settings);
		this.hint = hint;
		this.registerEvent(this.app.workspace.on("file-open", () => hint.update()));
		this.registerEvent(this.app.workspace.on("layout-change", () => hint.update()));
		this.registerEvent(
			this.app.metadataCache.on("changed", (file) => {
				if (file === this.app.workspace.getActiveFile()) hint.update();
			}),
		);
		const attacher = new Attacher({ app: this.app, settings: () => this.settings, migrator, onSettled: () => hint.update() });

		this.addCommand({
			id: "restore-note",
			name: t("command.restoreNote"),
			icon: "hard-drive-download",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file || file.extension !== "md") return false;
				if (!checking) void this.files.restoreNote(file);
				return true;
			},
		});
		this.addCommand({
			id: "restore-vault",
			name: t("command.restoreVault"),
			icon: "hard-drive-download",
			callback: () => void this.files.restoreVault(),
		});
		this.addCommand({
			id: "encrypt-existing",
			name: t("command.encryptExisting"),
			icon: "lock",
			callback: () => void this.files.encryptExisting(),
		});
		this.addCommand({
			id: "cleanup",
			name: t("command.cleanup"),
			icon: "brush-cleaning",
			callback: () => this.files.cleanup(),
		});

		this.addSettingTab(new KeyholeSettingTab(this.app, this));

		this.addCommand({
			id: "move-note-attachments",
			name: t("command.moveNote"),
			icon: "cloud-upload",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file || file.extension !== "md") return false;
				if (!checking) void migrator.moveNote(file);
				return true;
			},
		});

		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file) => {
				if (!(file instanceof TFile) || file.extension !== "md" || !migrator.hasLocalAttachments(file)) return;
				menu.addItem((item) =>
					item
						.setTitle(t("menu.moveNote"))
						.setIcon("cloud-upload")
						// Next to "Rename" and "Move file to…", not at the very bottom.
						.setSection("action")
						.onClick(() => void migrator.moveNote(file)),
				);
			}),
		);

		this.registerEvent(this.app.workspace.on("editor-paste", (evt, editor, info) => attacher.handlePaste(evt, editor, info)));
		this.registerEvent(this.app.workspace.on("editor-drop", (evt, editor, info) => attacher.handleDrop(evt, editor, info)));

		// Reading view renders sections before they are attached; resolve them early.
		this.registerMarkdownPostProcessor((el) => {
			this.renderer.processTree(el);
			this.hint?.scheduleUpdate();
		});

		this.app.workspace.onLayoutReady(() => {
			// Every window that shows notes: the main one and pop-outs. Not "the active window":
			// when Keyhole is switched on, that is the settings window, which shows no notes.
			const windows = new Set<Window>([this.app.workspace.containerEl.win]);
			this.app.workspace.iterateAllLeaves((leaf) => windows.add(leaf.view.containerEl.win));
			for (const win of windows) this.watchWindow(win);
			hint.update();
			this.registerEvent(this.app.workspace.on("window-open", (_win, win) => this.watchWindow(win)));
			this.reapplyToolbar();
			if (!this.offerSetup()) {
				if (Platform.isMobile) this.offerMobileToolbar();
				this.warnNoPrefix();
			}
			// Records the vault's key in the storage where it is missing, and says so if the storage names another one.
			void this.verifyStorageKey();
			// Files shown offline last time: take their marks back now (one listing, reused when showing).
			void this.sweeps.run(false);
			// And again whenever the device is back online or back in the foreground (a file shown
			// offline would otherwise wait for the next listing), and regularly while Obsidian runs.
			// A sweep that fails (the storage not reachable yet, e.g. a VPN still connecting) is
			// tried again after 1, 2 and 5 minutes.
			this.registerDomEvent(window, "online", () => void this.sweeps.run());
			const doc = activeDocument;
			this.registerDomEvent(doc, "visibilitychange", () => {
				if (doc.visibilityState === "visible") void this.sweeps.run();
			});
			this.registerInterval(window.setInterval(() => void this.sweeps.run(), SWEEP_INTERVAL_MS));
		});

		this.addCommand({
			id: "upload-files",
			name: t("command.upload"),
			icon: "upload-cloud",
			editorCheckCallback: (checking, editor, ctx) => {
				if (!ctx.file) return false;
				if (!checking) attacher.pickAndUpload(editor, ctx.file);
				return true;
			},
		});

		// One tap to pick several files at once, also on phones (add the command to the mobile toolbar too).
		this.addRibbonIcon("upload-cloud", t("menu.upload"), () => {
			const view = this.app.workspace.getActiveViewOfType(MarkdownView);
			if (!view?.file) {
				new Notice(t("notice.openNoteFirst"));
				return;
			}
			attacher.pickAndUpload(view.editor, view.file);
		});

		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu, editor, info) => {
				const note = info.file;
				if (!note) return;
				menu.addItem((item) =>
					item
						.setTitle(t("menu.upload"))
						.setIcon("upload-cloud")
						.onClick(() => attacher.pickAndUpload(editor, note)),
				);
			}),
		);

		this.addCommand({
			id: "make-note-offline",
			name: t("command.makeOffline"),
			icon: "download-cloud",
			checkCallback: (checking) => {
				const view = this.app.workspace.getActiveViewOfType(MarkdownView);
				if (!view?.file) return false;
				if (!checking) void this.makeOffline(view.getViewData());
				return true;
			},
		});

		this.addCommand({
			id: "clear-cache",
			name: t("command.clearCache"),
			icon: "trash",
			callback: () => void this.clearCache(),
		});
	}

	private readonly watched = new WeakSet<Window>();

	private watchWindow(win: Window): void {
		if (this.watched.has(win)) return;
		this.watched.add(win);
		this.renderer.observe(win.document);
		this.applyDisplaySettings(win.document);
		this.attachWindow(win);
	}

	/**
	 * Per window: a context menu for Keyhole files, the cursor on a click into an embed, and opening keyhole:// links
	 * (Obsidian hands external links to window.open, which cannot load our scheme).
	 */
	private attachWindow(win: Window): void {
		this.registerDomEvent(
			win.document,
			"contextmenu",
			(evt) => {
				const node = evt.target as Node | null;
				const target = node?.instanceOf(Element) ? menuTargetFor(node) : null;
				const ref = parseUrl(target?.getAttribute("data-keyhole-src"));
				if (!ref || ref.alias !== this.settings.alias) return;
				evt.preventDefault();
				evt.stopImmediatePropagation();
				this.files.showMenu(evt, ref, this.app.workspace.getActiveFile());
			},
			{ capture: true },
		);

		// A click on a Keyhole embed in Live Preview places the cursor, as it does anywhere else in a note.
		this.registerDomEvent(win.document, "click", (evt) => {
			if (evt.button !== 0 || evt.defaultPrevented) return;
			const node = evt.target as Node | null;
			const embed = node?.nodeType === Node.ELEMENT_NODE ? cursorTargetFor(node as Element) : null;
			if (embed) placeCursorAfterEmbed(embed);
		});

		const original = win.open.bind(win);
		let active = true;
		const patched = (url?: string | URL, target?: string, features?: string): WindowProxy | null => {
			const ref = active ? parseUrl(typeof url === "string" ? url : url?.toString()) : null;
			if (ref) {
				this.files.open(ref, this.app.workspace.getActiveFile());
				return null;
			}
			return original(url, target, features);
		};
		win.open = patched;
		this.register(() => {
			// Another plugin may have wrapped window.open after us: then leave the chain
			// alone and only stop acting, instead of cutting its wrapper out.
			active = false;
			if (win.open === patched) win.open = original;
		});
	}

	private saveShown(): void {
		window.clearTimeout(this.shownTimer);
		this.shownTimer = 0;
		if (!this.shownPending) return;
		this.app.saveLocalStorage(SHOWN_KEY, this.shownPending.data);
		this.shownPending = null;
	}

	onunload(): void {
		this.sweeps.stop();
		this.saveShown();
		this.restoreToolbar();
		this.hint?.clear();
		this.app.workspace.iterateAllLeaves((leaf) => leaf.view.containerEl.doc.body.removeClass("keyhole-limit-edit-height"));
		this.renderer?.disconnect();
		this.resolver?.reset();
		this.cache?.close();
	}

	async loadSettings(): Promise<void> {
		const data = ((await this.loadData()) ?? {}) as Partial<KeyholeSettings>;
		const vault = chooseVaultId(data.vaultId, this.settings.vaultId);
		this.settings = { ...DEFAULT_SETTINGS, ...data, vaultId: vault.id };
		// Until 0.10 there was one choice of all / media / images instead of a switch per kind.
		if (data.uploadImages === undefined && data.uploadScope) Object.assign(this.settings, kindsForScope(data.uploadScope));
		// Before the metadata choice existed, pictures kept their metadata exactly when shrinking was off.
		if (data.imageMetadata === undefined && data.optimizeImages === false) this.settings.imageMetadata = "keep";
		// A new vault id has to reach the other devices, so their keychain entries get the same name.
		if (vault.save) await this.saveData(this.settings);
	}

	/** Called by the settings tab after every change. */
	onSettingsChanged(): void {
		this.backend = null;
		this.storageKeyCheck = null;
		this.keeper.forget();
		this.resolver.reset();
		this.renderer.setAlias(this.settings.alias);
		this.renderer.retryFailed();
		this.app.workspace.iterateAllLeaves((leaf) => this.applyDisplaySettings(leaf.view.containerEl.doc));
	}

	/** Display options are CSS: a body class plus a custom property per window. */
	private applyDisplaySettings(doc: Document): void {
		const percent = Math.min(100, Math.max(10, Number(this.settings.editMaxHeightPercent) || 50));
		doc.body.toggleClass("keyhole-limit-edit-height", this.settings.limitEditHeight);
		doc.body.setCssProps({ "--keyhole-edit-max-height": `${percent}vh` });
	}

	getBackend(): StorageBackend {
		this.backend ??= this.createBackend();
		return this.backend;
	}

	/** Builds a backend from the settings and this device's keychain. */
	createBackend(): StorageBackend {
		const s = this.settings;
		if (s.storageType === "s3") {
			return new S3Backend({
				endpoint: s.s3Endpoint,
				region: s.s3Region,
				bucket: s.s3Bucket,
				pathStyle: s.s3PathStyle,
				accessKeyId: s.s3AccessKeyId,
				secretAccessKey: this.secret(S3_SECRET_ID, s.s3Endpoint, t("storage.secretS3")),
			});
		}
		return new HttpBackend({
			baseUrl: s.httpUrl,
			auth: s.storageType === "keyhole" ? "bearer" : s.httpAuth,
			username: s.httpUsername,
			secret: this.secret(HTTP_SECRET_ID, s.httpUrl, t("storage.secretHttp")),
			keyholeServer: s.storageType === "keyhole",
		});
	}

	/**
	 * Reads a secret from the keychain, but only for the host it was saved for:
	 * the storage address is a (possibly synced) setting, the secret is not.
	 */
	private secret(baseId: StorageSecretId, url: string, what: string): string {
		const value = this.storedSecret(baseId, url);
		if (!value) throw new StorageError(t("storage.noSecret", { what }));
		const bound = this.app.secretStorage.getSecret(bindingId(this.keychainId(baseId)));
		if (checkBinding(bound, url) !== "ok") {
			throw new StorageError(
				bound
					? t("storage.secretOtherHost", { what, host: hostOf(bound) })
					: t("storage.secretUnbound", { what }),
			);
		}
		return value;
	}

	/** This vault's keychain id for one of the entries in secrets.ts. */
	keychainId(baseId: string): string {
		return scopedId(baseId, this.settings.vaultId);
	}

	/** Vault ids this device used before for this vault (see keychain.ts). */
	private previousVaultIds: string[] = [];

	private rememberVaultId(): void {
		const known: unknown = this.app.loadLocalStorage(VAULT_IDS_KEY);
		const { previous, next } = rememberVaultId(known, this.settings.vaultId);
		this.previousVaultIds = previous;
		if (JSON.stringify(known) !== JSON.stringify(next)) this.app.saveLocalStorage(VAULT_IDS_KEY, next);
	}

	/**
	 * This vault's storage secret on this device, or null. An entry of an older
	 * version is carried over first if it was saved for the host `url` points to.
	 */
	storedSecret(baseId: StorageSecretId, url: string): string | null {
		migrateStorageSecret(this.app.secretStorage, baseId, this.settings.vaultId, url, this.previousVaultIds);
		return this.app.secretStorage.getSecret(this.keychainId(baseId));
	}

	/** For the settings: is the secret saved here, and for the host the settings point to? */
	secretState(baseId: StorageSecretId, url: string): "saved" | "other-host" | "missing" {
		if (!this.storedSecret(baseId, url)) return "missing";
		const bound = this.app.secretStorage.getSecret(bindingId(this.keychainId(baseId)));
		return checkBinding(bound, url) === "ok" ? "saved" : "other-host";
	}

	/**
	 * Saves a storage secret typed on this device in this vault's keychain entry,
	 * bound to the host it is for. Returns the keychain id (kept in the settings).
	 */
	saveSecret(baseId: StorageSecretId, value: string, url: string): string {
		const id = this.keychainId(baseId);
		this.app.secretStorage.setSecret(id, value);
		const origin = originOf(url);
		if (origin) this.app.secretStorage.setSecret(bindingId(id), origin);
		this.markDeviceUsed();
		return id;
	}

	/** Remembers on this device that it worked with this vault's storage: the guide never opens on its own here again. */
	markDeviceUsed(): void {
		if (this.app.loadLocalStorage(DEVICE_USED_KEY) !== "1") this.app.saveLocalStorage(DEVICE_USED_KEY, "1");
	}

	/**
	 * The encryption key in this device's keychain, or null if there is none. This
	 * vault's own entry first; otherwise the entry of an older version, which may hold
	 * the key (if it did not match the vault's fingerprint, it was not carried over).
	 */
	vaultKey(): Uint8Array<ArrayBuffer> | null {
		const storage = this.app.secretStorage;
		const text = storage.getSecret(this.keychainId(E2E_KEY_ID)) ?? storage.getSecret(E2E_KEY_ID);
		return text ? importVaultKey(text) : null;
	}

	/** Keeps `key` as this vault's encryption key on this device. */
	private storeVaultKey(key: Uint8Array<ArrayBuffer>): void {
		this.app.secretStorage.setSecret(this.keychainId(E2E_KEY_ID), exportVaultKey(key));
		this.markDeviceUsed();
	}

	/**
	 * Is the key on this device the one this vault was set up with? Settings sync and
	 * keychains do not, so the two can disagree; the settings tab reads this.
	 */
	keyMatches = false;

	async refreshKeyState(): Promise<void> {
		// A key kept by an older version (or under an earlier vault id) moves to this vault's entry if it fits.
		await migrateVaultKey(
			this.app.secretStorage,
			this.settings.vaultId,
			this.settings.e2eFingerprint,
			async (text) => {
				const key = importVaultKey(text);
				return key ? keyFingerprint(key) : null;
			},
			this.previousVaultIds,
		);
		const key = this.vaultKey();
		this.keyMatches = key !== null && this.settings.e2eFingerprint !== "" && (await keyFingerprint(key)) === this.settings.e2eFingerprint;
	}

	/** For reading, any key on the device is tried: a file tells by itself whether the key fits. */
	private keyForReading(): Promise<Uint8Array<ArrayBuffer>> {
		const key = this.vaultKey();
		return key ? Promise.resolve(key) : Promise.reject(new StorageError(t("e2e.noKey")));
	}

	/**
	 * For writing, only the vault's own key will do. Encrypting with any other key would
	 * produce files the other devices cannot read.
	 */
	private async keyForUploads(): Promise<Uint8Array<ArrayBuffer> | null> {
		if (!this.settings.e2eEnabled) return null;
		const key = this.vaultKey();
		if (!key) throw new StorageError(t("e2e.noKey"));
		if ((await keyFingerprint(key)) !== this.settings.e2eFingerprint) throw new StorageError(t("e2e.keyMismatch"));
		// The settings may come from a device that created a key of its own: the storage has the last word.
		// If it cannot be asked (offline), the check above stands; the upload needs the storage anyway.
		const verdict = await this.checkStorageKey(key).catch(() => "ok" as const);
		if (verdict === "other") throw new StorageError(t("e2e.storageOtherKey"));
		return key;
	}

	/** This device's key checked against the storage, once per session (forgotten when the settings change). */
	private storageKeyCheck: Promise<"ok" | "other"> | null = null;

	/**
	 * Does the storage agree that `key` (this device's, matching the settings) is the vault's key?
	 * Where nothing in the storage names a key yet, it is recorded there. Rejects (and is asked
	 * again next time) if the storage cannot be asked.
	 */
	private checkStorageKey(key: Uint8Array<ArrayBuffer>): Promise<"ok" | "other"> {
		if (this.storageKeyCheck) return this.storageKeyCheck;
		const check = (async (): Promise<"ok" | "other"> => {
			const backend = this.getBackend();
			const prefix = normalizePrefix(this.settings.keyPrefix);
			const judged = await judgeKey(backend, prefix, key);
			if (judged.verdict === "unknown") throw judged.error;
			if (judged.verdict === "other") return "other";
			if (judged.verdict === "free" || !judged.recorded) {
				// Best effort: the next session tries again.
				await writeVaultFile(backend, prefix, await keyFingerprint(key)).catch(() => undefined);
			}
			return "ok";
		})();
		this.storageKeyCheck = check;
		check.catch(() => {
			if (this.storageKeyCheck === check) this.storageKeyCheck = null;
		});
		return check;
	}

	/** On start: the same check as before an upload, so a conflict shows before anything is uploaded. */
	private async verifyStorageKey(): Promise<void> {
		const key = this.vaultKey();
		if (!key || !this.keyMatches || !this.secretUsable()) return;
		const verdict = await this.checkStorageKey(key).catch(() => null);
		if (verdict === "other") new Notice(`Keyhole: ${t("e2e.storageOtherKey")}`, 20000);
	}

	/** What the storage says about `key` for this vault; "unknown" also when the storage is not usable here. */
	private async judgeStorageKey(key: Uint8Array<ArrayBuffer> | null): Promise<KeyJudgement> {
		try {
			return await judgeKey(this.getBackend(), normalizePrefix(this.settings.keyPrefix), key);
		} catch (err) {
			return { verdict: "unknown", error: err };
		}
	}

	/**
	 * Before a new key is created on this device: "free" if the storage names no key and holds no
	 * encrypted files. "taken" if this vault already uses encryption (set up on another device whose
	 * settings did not arrive here): then no key may be created, and a fingerprint the storage names
	 * is taken over into the settings, so they ask for the existing key. "unchecked" if the storage
	 * could not be asked: no key is created blindly either.
	 */
	async storageAllowsNewKey(): Promise<"free" | "taken" | "unchecked"> {
		const judged = await this.judgeStorageKey(null);
		if (judged.verdict === "free") return "free";
		if (judged.verdict === "unknown") return "unchecked";
		if (judged.verdict === "other" && judged.fingerprint) await this.adoptFingerprint(judged.fingerprint);
		return "taken";
	}

	/** The storage names the vault's key and the settings here do not: take it over (encryption is on for this vault). */
	private async adoptFingerprint(fingerprint: string): Promise<void> {
		if (this.settings.e2eFingerprint === fingerprint) return;
		this.settings.e2eFingerprint = fingerprint;
		this.settings.e2eEnabled = true;
		await this.saveData(this.settings);
		await this.refreshKeyState();
		this.onSettingsChanged();
	}

	/** The key as text, to show it again. Null if this device does not have it. */
	vaultKeyText(): string | null {
		const key = this.vaultKey();
		return key ? exportVaultKey(key) : null;
	}

	/**
	 * Makes `key` the key of this vault: records its fingerprint in the storage, keeps it on this
	 * device and remembers the fingerprint in the settings. Used for a new key and for a key brought
	 * from another device before the settings arrived here. Only if the storage agrees: if it names
	 * another key (taken over into the settings) or its encrypted files do not open with this one,
	 * "other-key"; if it cannot be asked or the fingerprint cannot be written there, "unchecked".
	 * Either way nothing is kept on the device.
	 */
	async setUpEncryption(key: Uint8Array<ArrayBuffer>): Promise<KeySetupResult> {
		const judged = await this.judgeStorageKey(key);
		if (judged.verdict === "unknown") return "unchecked";
		if (judged.verdict === "other") {
			if (judged.fingerprint) await this.adoptFingerprint(judged.fingerprint);
			return "other-key";
		}
		if (judged.verdict === "free" || !judged.recorded) {
			try {
				await writeVaultFile(this.getBackend(), normalizePrefix(this.settings.keyPrefix), await keyFingerprint(key));
			} catch {
				return "unchecked";
			}
		}
		this.storeVaultKey(key);
		this.settings.e2eFingerprint = await keyFingerprint(key);
		this.settings.e2eEnabled = true;
		await this.saveData(this.settings);
		await this.refreshKeyState();
		this.onSettingsChanged();
		return "ok";
	}

	/**
	 * A key pasted on this device. If the vault has a key already, only that one is
	 * accepted; if the vault has none yet (as far as this device knows), the pasted
	 * key becomes the vault's key.
	 */
	async addVaultKey(text: string): Promise<KeySetupResult | "invalid"> {
		const key = importVaultKey(text);
		if (!key) return "invalid";
		// The storage decides whether this key may become the vault's key (see setUpEncryption).
		if (!this.settings.e2eFingerprint) return this.setUpEncryption(key);
		if ((await keyFingerprint(key)) !== this.settings.e2eFingerprint) return "other-key";
		this.storeVaultKey(key);
		await this.refreshKeyState();
		this.onSettingsChanged();
		return "ok";
	}

	/** Settings changed on disk, e.g. another device's settings arrived through sync. */
	async onExternalSettingsChange(): Promise<void> {
		await this.loadSettings();
		this.rememberVaultId();
		await this.refreshKeyState();
		this.onSettingsChanged();
	}

	async clearCache(): Promise<void> {
		try {
			await this.cache.clear();
			this.resolver.reset();
			this.renderer.rerenderAll();
			new Notice(t("notice.cacheCleared"));
		} catch (err) {
			new Notice(t("notice.cacheClearFailed", { error: messageOf(err) }));
		}
	}

	private async makeOffline(text: string): Promise<void> {
		const refs = new Map<string, KeyholeRef>();
		for (const match of text.matchAll(LINK_RE)) {
			const ref = parseUrl(match[0]);
			if (ref && ref.alias === this.settings.alias) refs.set(ref.key, ref);
		}
		if (!refs.size) {
			new Notice(t("notice.noKeyholeAttachments"));
			return;
		}
		const notice = new Notice(t("notice.downloading", { count: refs.size }), 0);
		let cached = 0;
		let skipped = 0;
		let failed = 0;
		for (const ref of refs.values()) {
			try {
				const result = await this.resolver.makeOffline(ref);
				if (result === "too-large") skipped++;
				else cached++;
			} catch {
				failed++;
			}
		}
		notice.setMessage(
			t("notice.offlineResult", { cached }) +
				(skipped ? t("notice.offlineTooLarge", { count: skipped }) : "") +
				(failed ? t("notice.offlineFailed", { count: failed }) : "") +
				".",
		);
		window.setTimeout(() => notice.hide(), 6000);
	}

	/** Null if this Obsidian version does not have the (non-public) core settings accessors. */
	private coreConfig(): { get(key: string): unknown; set(key: string, value: unknown): void } | null {
		// Not part of the public API: Vault#getConfig/setConfig hold the core settings.
		const vault = this.app.vault as unknown as {
			getConfig?: (key: string) => unknown;
			setConfig?: (key: string, value: unknown) => void;
		};
		if (typeof vault.getConfig !== "function" || typeof vault.setConfig !== "function") return null;
		return { get: (key) => vault.getConfig?.(key), set: (key, value) => vault.setConfig?.(key, value) };
	}

	private toolbarCommands(config: { get(key: string): unknown }): string[] {
		const value = config.get("mobileToolbarCommands");
		return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
	}

	/** Where the upload button is in the mobile toolbar. Null if this Obsidian version does not let plugins look. */
	mobileToolbarMode(): ToolbarMode | null {
		const config = this.coreConfig();
		return config ? toolbarMode(this.toolbarCommands(config), this.settings.toolbarReplacesAttach) : null;
	}

	/** Takes the upload button out of the mobile toolbar, puts it after the paper clip, or puts it in the paper clip's place. */
	async setMobileToolbar(mode: ToolbarMode): Promise<void> {
		const config = this.coreConfig();
		if (!config) {
			new Notice(t("notice.toolbarUnavailable"));
			return;
		}
		const next = applyToolbarMode(this.toolbarCommands(config), mode, this.settings.toolbarReplacesAttach);
		config.set("mobileToolbarCommands", next.commands);
		this.settings.toolbarReplacesAttach = next.removedAttach;
		await this.saveData(this.settings);
		new Notice(t(mode === "off" ? "notice.toolbarRemoved" : mode === "replace" ? "notice.toolbarReplaced" : "notice.toolbarAdded"));
	}

	/**
	 * "Instead of the paper clip" survives a reload or an update of the plugin: unloading
	 * puts the paper clip back (so it is there if the plugin never returns), loading takes
	 * it out again. If the user removed the upload button in the meantime, the paper clip stays.
	 */
	private reapplyToolbar(): void {
		const config = this.coreConfig();
		if (!config || !this.settings.toolbarReplacesAttach) return;
		const commands = this.toolbarCommands(config);
		if (!commands.includes(UPLOAD_COMMAND_ID)) {
			config.set("mobileToolbarCommands", restoreAttach(commands));
			this.settings.toolbarReplacesAttach = false;
			void this.saveData(this.settings);
		} else if (commands.includes(ATTACH_COMMAND_ID)) {
			config.set("mobileToolbarCommands", commands.filter((c) => c !== ATTACH_COMMAND_ID));
		}
	}

	private restoreToolbar(): void {
		const config = this.coreConfig();
		if (!config || !this.settings?.toolbarReplacesAttach) return;
		config.set("mobileToolbarCommands", restoreAttach(this.toolbarCommands(config)));
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		this.onSettingsChanged();
	}

	/** The storage address and account are filled in (they sync with the vault). */
	storageConfigured(): boolean {
		const s = this.settings;
		return s.storageType === "s3" ? Boolean(s.s3Endpoint && s.s3Bucket && s.s3AccessKeyId) : Boolean(s.httpUrl);
	}

	/** This device has the secret for the configured storage. */
	secretUsable(): boolean {
		if (!this.storageConfigured()) return false;
		try {
			this.createBackend();
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Offers the set-up guide once: the full one for a vault that has no storage yet,
	 * the short one on a truly new device that lacks the secret or the encryption key of
	 * a vault set up elsewhere. A device that was set up before (it worked with the
	 * storage, or holds a Keyhole secret or key) never gets the guide on its own; it is
	 * told once what is missing instead (see setup-rules.ts). Returns true if a guide opened.
	 */
	private offerSetup(): boolean {
		const storage = this.app.secretStorage;
		const configured = this.storageConfigured();
		const secretMissing = configured && !this.secretUsable();
		const ids = [S3_SECRET_ID, HTTP_SECRET_ID, E2E_KEY_ID];
		const offer = setupOffer({
			storageConfigured: configured,
			setupDone: this.settings.setupDone,
			seenHere: this.app.loadLocalStorage(SETUP_SEEN_KEY) === "1",
			secretMissing,
			keyMissing: configured && this.settings.e2eFingerprint !== "" && !this.keyMatches,
			usedHere: this.app.loadLocalStorage(DEVICE_USED_KEY) === "1" || ids.some((id) => storage.getSecret(this.keychainId(id))),
			legacySecret: ids.some((id) => storage.getSecret(id)),
		});
		if (offer === "none") {
			if (configured && !this.settings.setupDone) {
				this.settings.setupDone = true;
				void this.saveData(this.settings);
			}
			return false;
		}
		if (offer === "hint-secret" || offer === "hint-key") {
			const reason = offer === "hint-secret" ? "secret" : "key";
			const hinted = `${SETUP_HINT_KEY}-${reason}`;
			if (this.app.loadLocalStorage(hinted) !== "1") {
				this.app.saveLocalStorage(hinted, "1");
				new Notice(t(reason === "secret" ? "setup.hint.secret" : "setup.hint.key"), 15000);
			}
			return false;
		}
		const mode: SetupMode = offer;
		this.app.saveLocalStorage(SETUP_SEEN_KEY, "1");
		this.settings.setupDone = true;
		// The guide asks about the toolbar itself.
		if (Platform.isMobile) this.settings.toolbarPrompted = true;
		void this.saveData(this.settings);
		this.openSetup(mode);
		return true;
	}

	/** Asks once (per vault, synced) whether to place the upload button in the mobile toolbar. */
	private offerMobileToolbar(): void {
		const config = this.coreConfig();
		if (!config || this.settings.toolbarPrompted || isPlacedAfterAttach(this.toolbarCommands(config))) return;
		new ToolbarPromptModal(this.app, (mode) => void this.setMobileToolbar(mode)).open();
		this.settings.toolbarPrompted = true;
		void this.saveData(this.settings);
	}

	/**
	 * Once per device: a vault set up before the folder in storage was required may have none.
	 * Nothing is changed on its own: a new folder only applies to new uploads.
	 */
	private warnNoPrefix(): void {
		if (!this.storageConfigured() || !lacksPrefix(this.settings.keyPrefix)) return;
		if (this.app.loadLocalStorage(PREFIX_WARNED_KEY) === "1") return;
		this.app.saveLocalStorage(PREFIX_WARNED_KEY, "1");
		new Notice(t("notice.noPrefix"), 20000);
	}

	/** Rendering errors can come in bursts (one per embed); show at most one notice every few seconds. */
	private reportError(message: string): void {
		const now = Date.now();
		if (now - this.lastErrorNotice < 5000) return;
		this.lastErrorNotice = now;
		new Notice(t("notice.error", { message }));
	}
}

/** Asked once on a phone or tablet: where the upload button goes. Nothing changes without a choice. */
class ToolbarPromptModal extends Modal {
	constructor(
		app: App,
		private readonly onChoose: (mode: ToolbarMode) => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle(t("toolbar.title"));
		this.contentEl.createEl("p", { text: t("toolbar.text") });
		const choose = (mode: ToolbarMode) => () => {
			this.onChoose(mode);
			this.close();
		};
		new Setting(this.contentEl)
			.setName(t("settings.toolbar.beside"))
			.setDesc(t("toolbar.beside.desc"))
			.addButton((b) => b.setButtonText(t("toolbar.choose")).setCta().onClick(choose("beside")));
		new Setting(this.contentEl)
			.setName(t("settings.toolbar.replace"))
			.setDesc(t("toolbar.replace.desc"))
			.addButton((b) => b.setButtonText(t("toolbar.choose")).onClick(choose("replace")));
		new Setting(this.contentEl).addButton((b) => b.setButtonText(t("toolbar.notNow")).onClick(() => this.close()));
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

import { Modal, Notice, PluginSettingTab, Setting, type App, type SettingDefinitionItem } from "obsidian";
import { exportVaultKey, generateVaultKey, importVaultKey } from "./e2e/format";
import { t, type TextKey } from "./i18n";
import { normalizePrefix } from "./link";
import { MIN_MARK_DAYS } from "./marks";
import type KeyholePlugin from "./main";
import type { KeySetupResult } from "./main";
import { prefixProblem, suggestedPrefix } from "./prefix";
import type { ToolbarMode } from "./toolbar";
import { fieldValue, HTTP_SECRET_ID, looksLikeVaultKey, S3_SECRET_ID, type StorageSecretId } from "./secrets";

export class KeyholeSettingTab extends PluginSettingTab {
	constructor(
		app: App,
		private readonly plugin: KeyholePlugin,
	) {
		super(app, plugin);
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		await super.setControlValue(key, value);
		this.plugin.onSettingsChanged();
		this.refreshDomState();
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		const s = this.plugin.settings;
		const isS3 = () => s.storageType === "s3";
		const isHttp = () => s.storageType !== "s3";

		return [
			{
				type: "group",
				heading: t("settings.storage"),
				items: [
					{
						name: t("settings.setup"),
						desc: t("settings.setup.desc"),
						action: () => this.plugin.openSetup("full"),
					},
					{
						name: t("settings.storageType"),
						desc: t("settings.storageType.desc"),
						control: {
							type: "dropdown",
							key: "storageType",
							options: {
								s3: t("settings.storageType.s3"),
								keyhole: t("settings.storageType.keyhole"),
								webdav: t("settings.storageType.webdav"),
							},
						},
					},
					{
						name: t("settings.endpoint"),
						desc: t("settings.endpoint.desc"),
						visible: isS3,
						control: { type: "text", key: "s3Endpoint", placeholder: "https://" },
					},
					{
						name: t("settings.region"),
						desc: t("settings.region.desc"),
						visible: isS3,
						control: { type: "text", key: "s3Region", placeholder: "auto" },
					},
					{
						name: t("settings.bucket"),
						desc: t("settings.bucket.desc"),
						visible: isS3,
						control: { type: "text", key: "s3Bucket" },
					},
					{
						name: t("settings.pathStyle"),
						desc: t("settings.pathStyle.desc"),
						visible: isS3,
						control: { type: "toggle", key: "s3PathStyle" },
					},
					{
						name: t("settings.accessKeyId"),
						visible: isS3,
						control: { type: "text", key: "s3AccessKeyId" },
					},
					{
						name: t("settings.secretAccessKey"),
						visible: isS3,
						render: (setting) => this.renderSecret(setting, "s3SecretKeyRef", S3_SECRET_ID),
					},
					{
						name: t("settings.serverUrl"),
						desc: t("settings.serverUrl.desc"),
						visible: isHttp,
						control: { type: "text", key: "httpUrl", placeholder: "https://" },
					},
					{
						name: t("settings.auth"),
						visible: () => s.storageType === "webdav",
						control: {
							type: "dropdown",
							key: "httpAuth",
							options: { bearer: t("settings.auth.bearer"), basic: t("settings.auth.basic") },
						},
					},
					{
						name: t("settings.username"),
						visible: () => s.storageType === "webdav" && s.httpAuth === "basic",
						control: { type: "text", key: "httpUsername" },
					},
					{
						name: t("settings.tokenOrPassword"),
						visible: isHttp,
						render: (setting) => this.renderSecret(setting, "httpSecretRef", HTTP_SECRET_ID),
					},
					{
						name: t("settings.test"),
						desc: t("settings.test.desc"),
						action: () => void this.testConnection(),
					},
				],
			},
			{
				type: "group",
				heading: t("settings.uploads"),
				items: [
					{
						name: t("settings.kind.images"),
						desc: t("settings.kind.images.desc"),
						control: { type: "toggle", key: "uploadImages" },
					},
					{
						name: t("settings.kind.audio"),
						control: { type: "toggle", key: "uploadAudio" },
					},
					{
						name: t("settings.kind.video"),
						control: { type: "toggle", key: "uploadVideo" },
					},
					{
						name: t("settings.kind.pdf"),
						control: { type: "toggle", key: "uploadPdf" },
					},
					{
						name: t("settings.kind.other"),
						desc: t("settings.kind.other.desc"),
						control: { type: "toggle", key: "uploadOther" },
					},
					{
						name: t("settings.optimize"),
						desc: t("settings.optimize.desc"),
						control: { type: "toggle", key: "optimizeImages" },
					},
					{
						name: t("settings.maxEdge"),
						visible: () => s.optimizeImages,
						control: { type: "number", key: "imageMaxEdge", min: 640, max: 8192 },
					},
					{
						name: t("settings.quality"),
						visible: () => s.optimizeImages,
						control: { type: "number", key: "imageQuality", min: 50, max: 100 },
					},
					{
						name: t("settings.metadata"),
						desc: t("settings.metadata.desc"),
						control: {
							type: "dropdown",
							key: "imageMetadata",
							options: {
								keep: t("settings.metadata.keep"),
								"no-location": t("settings.metadata.noLocation"),
								strip: t("settings.metadata.strip"),
							},
						},
					},
					{
						name: t("settings.toolbar"),
						render: (setting) => this.renderToolbar(setting),
					},
					{
						name: t("settings.iosOriginalVideos"),
						desc: t("settings.iosOriginalVideos.desc"),
						control: { type: "toggle", key: "iosOriginalVideos" },
					},
					{
						name: t("settings.maxUpload"),
						desc: t("settings.maxUpload.desc"),
						control: { type: "number", key: "maxUploadMB", min: 1, max: 2048 },
					},
					{
						name: t("settings.trashMoved"),
						desc: t("settings.trashMoved.desc"),
						control: { type: "toggle", key: "trashMovedAttachments" },
					},
					{
						name: t("settings.suggestMove"),
						desc: t("settings.suggestMove.desc"),
						control: { type: "toggle", key: "suggestMove" },
					},
					{
						name: t("settings.prefix"),
						render: (setting) => this.renderPrefix(setting),
					},
					{
						name: t("settings.dedup"),
						desc: t("settings.dedup.desc"),
						control: { type: "toggle", key: "dedupUploads" },
					},
					{
						name: t("settings.alias"),
						render: (setting) => this.renderAlias(setting),
					},
				],
			},
			{
				type: "group",
				heading: t("settings.e2e"),
				items: [
					{
						name: t("settings.e2e.setup"),
						desc: t("settings.e2e.setup.desc"),
						visible: () => !s.e2eFingerprint,
						action: () => void turnOnEncryption(this.app, this.plugin, () => this.refreshDomState()),
					},
					{
						// Encryption may be set up on another device whose settings have not arrived here yet.
						name: t("settings.e2e.existing"),
						visible: () => !s.e2eFingerprint,
						render: (setting) => this.renderKeyEntry(setting, t("settings.e2e.existing.desc")),
					},
					{
						name: t("settings.e2e.enabled"),
						desc: t("settings.e2e.enabled.desc"),
						visible: () => Boolean(s.e2eFingerprint) && this.plugin.keyMatches,
						control: { type: "toggle", key: "e2eEnabled" },
					},
					{
						name: t("settings.e2e.show"),
						desc: t("settings.e2e.show.desc"),
						visible: () => Boolean(s.e2eFingerprint) && this.plugin.keyMatches,
						action: () => {
							const text = this.plugin.vaultKeyText();
							if (text) new EncryptionKeyModal(this.app, text).open();
						},
					},
					{
						name: t("settings.e2e.existingFiles"),
						desc: t("settings.e2e.existingFiles.desc"),
						visible: () => Boolean(s.e2eFingerprint) && this.plugin.keyMatches && s.e2eEnabled,
						action: () => void this.plugin.files.encryptExisting(),
					},
					{
						name: t("settings.e2e.enter"),
						visible: () => Boolean(s.e2eFingerprint) && !this.plugin.keyMatches,
						render: (setting) => this.renderKeyEntry(setting, t("settings.e2e.enter.desc")),
					},
				],
			},
			{
				type: "group",
				heading: t("settings.display"),
				items: [
					{
						name: t("settings.limitHeight"),
						desc: t("settings.limitHeight.desc"),
						control: { type: "toggle", key: "limitEditHeight" },
					},
					{
						name: t("settings.maxHeight"),
						visible: () => s.limitEditHeight,
						control: { type: "number", key: "editMaxHeightPercent", min: 10, max: 100 },
					},
				],
			},
			{
				type: "group",
				heading: t("settings.cache"),
				items: [
					{
						name: t("settings.cacheEnabled"),
						desc: t("settings.cacheEnabled.desc"),
						control: { type: "toggle", key: "cacheEnabled" },
					},
					{
						name: t("settings.cacheSize"),
						desc: t("settings.cacheSize.desc"),
						visible: () => s.cacheEnabled,
						control: { type: "number", key: "cacheMaxMB", min: 10, max: 20000 },
					},
					{
						name: t("settings.cacheMaxFile"),
						visible: () => s.cacheEnabled,
						control: { type: "number", key: "cacheMaxFileMB", min: 1, max: 2048 },
					},
					{
						name: t("settings.stream"),
						desc: t("settings.stream.desc"),
						control: { type: "toggle", key: "streamLargeMedia" },
					},
					{
						// Only this device's copies: it belongs with the cache, not with the vault-wide tools.
						name: t("settings.clearCache"),
						desc: t("settings.clearCache.desc"),
						action: () => void this.plugin.clearCache(),
					},
				],
			},
			{
				// Actions on the whole vault and its storage.
				type: "group",
				heading: t("settings.tools"),
				items: [
					{
						name: t("settings.overview"),
						desc: t("settings.overview.desc"),
						action: () => this.plugin.openOverview(),
					},
					{
						name: t("settings.cleanup"),
						desc: t("settings.cleanup.desc"),
						action: () => this.plugin.files.cleanup(),
					},
					{
						name: t("settings.marks.days"),
						desc: t("settings.marks.days.desc", { min: MIN_MARK_DAYS }),
						control: { type: "number", key: "deleteMarkedDays", min: MIN_MARK_DAYS, max: 3650 },
					},
					{
						name: t("settings.marks.delete"),
						desc: t("settings.marks.delete.desc"),
						action: () => void this.plugin.files.confirmDeleteMarked(),
					},
					{
						name: t("settings.moveAll"),
						desc: t("settings.moveAll.desc"),
						action: () => this.plugin.moveAllToStorage(),
					},
					{
						name: t("settings.restoreVault"),
						desc: t("settings.restoreVault.desc"),
						action: () => void this.plugin.files.restoreVault(),
					},
				],
			},
		];
	}

	/**
	 * A plain "paste and save" field. The value goes straight into this device's
	 * keychain (app.secretStorage) under an id Keyhole picks itself, so people never
	 * have to invent a keychain id or go through the generic keychain dialog.
	 * Only the id is stored in data.json.
	 */
	/** The mobile toolbar is a core setting: the choice shows what is in it right now. */
	private renderToolbar(setting: Setting): void {
		const mode = this.plugin.mobileToolbarMode();
		setting.setDesc(t(mode === null ? "settings.toolbar.unavailable" : "settings.toolbar.desc"));
		if (mode === null) return;
		setting.addDropdown((dropdown) =>
			dropdown
				.addOptions({ off: t("settings.toolbar.off"), beside: t("settings.toolbar.beside"), replace: t("settings.toolbar.replace") })
				.setValue(mode)
				.onChange((value) => void this.plugin.setMobileToolbar(value as ToolbarMode)),
		);
	}

	/**
	 * The folder in storage, optional (empty: the top level). An unusable value is never saved (the
	 * previous one stays). Emptying it is refused while other vaults keep files in folders of the
	 * same bucket (one folder listing when leaving the field, see otherVaultFolders).
	 */
	private renderPrefix(setting: Setting): void {
		const settings = this.plugin.settings;
		setting.setDesc(t("settings.prefix.desc"));
		setting.addText((text) => {
			text.setPlaceholder(suggestedPrefix(this.app.vault.getName())).setValue(settings.keyPrefix);
			text.onChange((value) => {
				// A folder is saved as typed once usable; an empty or unusable value is decided when leaving the field.
				const prefix = normalizePrefix(value);
				if (prefixProblem(value) || !prefix || prefix === settings.keyPrefix) return;
				void this.setControlValue("keyPrefix", prefix);
			});
			text.inputEl.addEventListener("blur", () => {
				const value = text.getValue();
				if (prefixProblem(value)) {
					if (value.trim() === settings.keyPrefix.trim()) return;
					new Notice(t("notice.prefixRejected", { reason: t("prefix.invalid") }), 10000);
					text.setValue(settings.keyPrefix);
					return;
				}
				if (normalizePrefix(value) || !settings.keyPrefix) return;
				void this.plugin.rootRefusal().then(async (reason) => {
					if (reason) {
						new Notice(t("notice.prefixRejected", { reason }), 15000);
						text.setValue(settings.keyPrefix);
						return;
					}
					await this.setControlValue("keyPrefix", "");
				});
			});
		});
	}

	/** The storage name is part of every link: show it, and change it only through a warning. */
	private renderAlias(setting: Setting): void {
		const describe = () => setting.setDesc(t("settings.alias.desc", { alias: this.plugin.settings.alias }));
		describe();
		setting.addButton((button) =>
			button.setButtonText(t("settings.alias.change")).onClick(() => {
				new StorageNameModal(this.app, this.plugin, async (alias) => {
					await this.setControlValue("alias", alias);
					describe();
				}).open();
			}),
		);
	}

	private renderSecret(setting: Setting, refKey: "s3SecretKeyRef" | "httpSecretRef", baseId: StorageSecretId): void {
		const settings = this.plugin.settings;
		const address = () => (refKey === "s3SecretKeyRef" ? settings.s3Endpoint : settings.httpUrl);
		const stored = () => this.plugin.secretState(baseId, address()) !== "missing";
		// A secret saved for another host is not used: say so, instead of "saved".
		const describe = () => {
			const state = this.plugin.secretState(baseId, address());
			setting.setDesc(
				t(state === "saved" ? "settings.secret.saved" : state === "other-host" ? "settings.secret.otherHost" : "settings.secret.missing"),
			);
		};
		describe();
		// Read from the field when the button is pressed: on phones, pasting or autofill does not
		// always fire a change event, so a value kept from onChange can still be empty.
		let field: HTMLInputElement | null = null;
		setting.addText((text) => {
			text.inputEl.type = "password";
			text.inputEl.autocomplete = "off";
			text.setPlaceholder(stored() ? "••••••••" : t("settings.secret.placeholder"));
			field = text.inputEl;
		});
		setting.addButton((button) =>
			button
				.setButtonText(t("settings.secret.save"))
				.setCta()
				.onClick(async () => {
					const value = fieldValue(field);
					if (!value) {
						new Notice(t("notice.pasteFirst"));
						return;
					}
					if (looksLikeVaultKey(value)) {
						new Notice(t("notice.secretIsVaultKey"), 10000);
						return;
					}
					const id = this.plugin.saveSecret(baseId, value, address());
					await this.setControlValue(refKey, id);
					if (field) {
						field.value = "";
						field.placeholder = "••••••••";
					}
					describe();
					new Notice(t("notice.secretSaved"));
				}),
		);
	}

	/** On a device that does not have the vault's encryption key yet: paste it once. */
	private renderKeyEntry(setting: Setting, description: string): void {
		setting.setDesc(description);
		let field: HTMLInputElement | null = null;
		setting.addText((text) => {
			text.inputEl.type = "password";
			text.inputEl.autocomplete = "off";
			text.setPlaceholder("keyhole-key-v1:…");
			field = text.inputEl;
		});
		setting.addButton((button) =>
			button
				.setButtonText(t("settings.secret.save"))
				.setCta()
				.onClick(async () => {
					const result = await this.plugin.addVaultKey(fieldValue(field));
					new Notice(t(keyEntryMessage(result)), result === "ok" ? 4000 : 10000);
					// Also after "other-key": the settings may have taken over the fingerprint the storage names.
					this.refreshDomState();
				}),
		);
	}

	private async testConnection(): Promise<void> {
		const notice = new Notice(t("notice.testing"), 0);
		try {
			const backend = this.plugin.createBackend();
			await backend.test();
			this.plugin.markDeviceUsed();
			// The connection works; may this vault use the place its settings point to?
			const problem = await this.plugin.locationProblem();
			notice.setMessage(problem ? `Keyhole: ${problem}` : t("notice.testOk"));
		} catch (err) {
			notice.setMessage(t("notice.testFailed", { message: err instanceof Error ? err.message : t("error.unknown") }));
		} finally {
			window.setTimeout(() => notice.hide(), 6000);
		}
	}
}

/** What to tell after a key was pasted (settings and set-up guide). */
export function keyEntryMessage(result: KeySetupResult | "invalid"): TextKey {
	switch (result) {
		case "ok":
			return "notice.e2eKeyAdded";
		case "invalid":
			return "notice.e2eKeyInvalid";
		case "other-key":
			return "notice.e2eKeyOther";
		case "unchecked":
			return "notice.e2eUnchecked";
		case "other-vault":
			return "notice.e2eOtherVault";
	}
}

/** What to tell after trying to make a key the vault's key (new or adopted). */
function setupMessage(result: KeySetupResult | "taken", ok: TextKey): TextKey {
	if (result === "ok") return ok;
	if (result === "other-key" || result === "taken") return "notice.e2eTaken";
	return result === "other-vault" ? "notice.e2eOtherVault" : "notice.e2eUnchecked";
}

/**
 * "End-to-end encryption" in the settings and the set-up guide. A key this device has already is
 * used (never replaced: files may depend on it). A new key is only created if the storage says
 * this vault has none yet; if it already uses encryption (set up on a device whose settings did
 * not arrive here), the existing key has to be entered instead. `done` runs when something may
 * have changed.
 */
export async function turnOnEncryption(app: App, plugin: KeyholePlugin, done: () => void): Promise<void> {
	const existing = plugin.vaultKey();
	if (existing) {
		const result = await plugin.setUpEncryption(existing);
		new Notice(t(setupMessage(result, "notice.e2eAdopted")), 15000);
		done();
		return;
	}
	const state = await plugin.storageAllowsNewKey();
	if (state !== "free") {
		new Notice(t(setupMessage(state, "notice.e2eOn")), 15000);
		done();
		return;
	}
	new EncryptionSetupModal(app, async (key) => {
		const result = await plugin.setUpEncryption(key);
		new Notice(t(setupMessage(result, "notice.e2eOn")), result === "ok" ? 4000 : 15000);
		done();
	}).open();
}

/**
 * First set-up of encryption. A lost key means lost files, so the key must be
 * saved before anything is encrypted with it: the button stays off until the key
 * was pasted back (from wherever it was saved) and the consequence was acknowledged.
 */
export class EncryptionSetupModal extends Modal {
	private readonly key = generateVaultKey();

	constructor(
		app: App,
		private readonly onConfirm: (key: Uint8Array<ArrayBuffer>) => Promise<void>,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		const text = exportVaultKey(this.key);
		this.setTitle(t("e2e.setup.title"));
		contentEl.createEl("p", { text: t("e2e.setup.intro") });
		const list = contentEl.createEl("ul");
		for (const key of ["e2e.setup.point.lost", "e2e.setup.point.devices", "e2e.setup.point.stream", "e2e.setup.point.existing"] as const) {
			list.createEl("li", { text: t(key) });
		}

		contentEl.createEl("p", { cls: "keyhole-key-step", text: t("e2e.setup.step1") });
		renderKey(contentEl, text);

		contentEl.createEl("p", { cls: "keyhole-key-step", text: t("e2e.setup.step2") });
		let pasted = "";
		let acknowledged = false;
		let confirm: HTMLButtonElement | null = null;
		const update = () => {
			const key = importVaultKey(pasted);
			const matches = key !== null && exportVaultKey(key) === text;
			if (confirm) confirm.disabled = !(matches && acknowledged);
			status.setText(pasted && !matches ? t("e2e.setup.mismatch") : "");
		};
		new Setting(contentEl).setName(t("e2e.setup.paste")).addText((input) => {
			input.inputEl.autocomplete = "off";
			input.inputEl.addClass("keyhole-key-input");
			input.setPlaceholder("keyhole-key-v1:…").onChange((v) => {
				pasted = v;
				update();
			});
		});
		const status = contentEl.createEl("p", { cls: "keyhole-status-error" });
		new Setting(contentEl).setName(t("e2e.setup.ack")).addToggle((toggle) =>
			toggle.onChange((v) => {
				acknowledged = v;
				update();
			}),
		);
		new Setting(contentEl)
			.addButton((b) => b.setButtonText(t("common.cancel")).onClick(() => this.close()))
			.addButton((b) => {
				confirm = b.buttonEl;
				b.setButtonText(t("e2e.setup.confirm"))
					.setCta()
					.onClick(async () => {
						await this.onConfirm(this.key);
						this.close();
					});
			});
		update();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** Changing the storage name breaks every existing link, so it takes a warning and a deliberate step. */
class StorageNameModal extends Modal {
	constructor(
		app: App,
		private readonly plugin: KeyholePlugin,
		private readonly onConfirm: (alias: string) => Promise<void>,
	) {
		super(app);
	}

	onOpen(): void {
		const current = this.plugin.settings.alias;
		this.setTitle(t("settings.alias.modal.title"));
		this.contentEl.createEl("p", { text: t("settings.alias.modal.text", { alias: current }) });
		const usage = this.contentEl.createEl("p", { text: t("settings.alias.modal.counting") });
		void this.plugin.files.linksUsingAlias().then(({ links, notes }) => {
			usage.setText(
				links
					? t("settings.alias.modal.used", { alias: current, links, notes })
					: t("settings.alias.modal.unused", { alias: current }),
			);
			usage.toggleClass("keyhole-warning", links > 0);
		});

		let value = current;
		let confirm: HTMLButtonElement | null = null;
		const hint = createEl("p", { cls: "keyhole-field-hint" });
		const update = () => {
			const valid = /^[a-z0-9][a-z0-9-]{0,31}$/.test(value);
			hint.setText(valid ? "" : t("settings.alias.invalid"));
			if (confirm) confirm.disabled = !valid || value === current;
		};
		new Setting(this.contentEl).setName(t("settings.alias.modal.new")).addText((input) => {
			input.setValue(current).onChange((v) => {
				value = v.trim();
				update();
			});
		});
		this.contentEl.appendChild(hint);
		new Setting(this.contentEl)
			.addButton((b) => b.setButtonText(t("common.cancel")).setCta().onClick(() => this.close()))
			.addButton((b) => {
				confirm = b.buttonEl;
				b.setButtonText(t("settings.alias.modal.confirm"))
					.setDestructive()
					.onClick(async () => {
						this.close();
						await this.onConfirm(value);
						new Notice(t("settings.alias.changed", { alias: value }));
					});
			});
		update();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** Shows the key again, e.g. to copy it to another device. */
class EncryptionKeyModal extends Modal {
	constructor(
		app: App,
		private readonly text: string,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle(t("settings.e2e.show"));
		this.contentEl.createEl("p", { text: t("e2e.show.text") });
		renderKey(this.contentEl, this.text);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

function renderKey(parent: HTMLElement, text: string): void {
	const box = parent.createDiv({ cls: "keyhole-key-box" });
	box.createEl("code", { cls: "keyhole-key-text", text });
	const copy = box.createEl("button", { text: t("e2e.copy") });
	copy.addEventListener("click", () => {
		void navigator.clipboard.writeText(text).then(() => new Notice(t("e2e.copied")));
	});
}

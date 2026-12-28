import { beforeAll, describe, expect, it, vi } from "vitest";
import { initLanguage } from "../src/i18n";
import KeyholePlugin from "../src/main";
import { DEFAULT_SETTINGS, type KeyholeSettings } from "../src/settings";

initLanguage();

beforeAll(() => {
	// Notices hide themselves with window.setTimeout.
	vi.stubGlobal("window", globalThis);
});

/**
 * A plugin on a device that can use the vault's storage, as far as the question about
 * "Store each file only once" touches it. `answer` is what the user says; `start` is what
 * happens when the layout is ready, with or without another dialog on that start.
 */
function device(settings: Partial<KeyholeSettings> = {}) {
	const app = { workspace: { iterateAllLeaves: () => undefined } };
	const plugin = new KeyholePlugin(app as never, {} as never);
	Object.assign(plugin, {
		app,
		resolver: { reset: () => undefined },
		renderer: { setAlias: () => undefined, retryFailed: () => undefined },
	});
	plugin.settings = { ...DEFAULT_SETTINGS, vaultId: "aaaaaaaaaaaaaaaa", ...settings };
	let saved = 0;
	plugin.saveData = () => {
		saved++;
		return Promise.resolve();
	};
	const state = { answer: false, usable: true, asked: 0 };
	plugin.secretUsable = () => state.usable;
	plugin.askDedup = () => {
		state.asked++;
		return Promise.resolve(state.answer);
	};
	const start = (otherDialog = false) => (plugin as unknown as { offerDedup(other: boolean): Promise<void> }).offerDedup(otherDialog);
	return { plugin, state, start, saved: () => saved };
}

describe("the question about storing each file only once", () => {
	it("is asked once; \"Turn on\" turns it on and saves that", async () => {
		const d = device();
		d.state.answer = true;
		await d.start();
		expect(d.state.asked).toBe(1);
		expect(d.plugin.settings.dedupUploads).toBe(true);
		expect(d.plugin.settings.dedupOffered).toBe(true);
		expect(d.saved()).toBeGreaterThan(0);
		await d.start();
		expect(d.state.asked).toBe(1);
	});

	it("\"Not now\" (or closing the dialog) changes nothing and is not asked again", async () => {
		const d = device();
		await d.start();
		expect(d.state.asked).toBe(1);
		expect(d.plugin.settings.dedupUploads).toBe(false);
		expect(d.plugin.settings.dedupOffered).toBe(true);
		await d.start();
		expect(d.state.asked).toBe(1);
	});

	it("waits for the next start when another dialog is open or this device cannot use the storage", async () => {
		const d = device();
		await d.start(true);
		d.state.usable = false;
		await d.start();
		expect(d.state.asked).toBe(0);
		expect(d.plugin.settings.dedupOffered).toBe(false);
		d.state.usable = true;
		await d.start();
		expect(d.state.asked).toBe(1);
	});

	it("waits while the vault's encryption key is missing on this device (it is told about the key instead)", async () => {
		const d = device({ e2eEnabled: true, e2eFingerprint: "0123456789abcdef" });
		await d.start();
		expect(d.state.asked).toBe(0);
		expect(d.plugin.settings.dedupOffered).toBe(false);
		d.plugin.keyMatches = true;
		await d.start();
		expect(d.state.asked).toBe(1);
	});

	it("never asks a vault that has it on already, also after it is turned off", async () => {
		const d = device({ dedupUploads: true });
		await d.start();
		expect(d.state.asked).toBe(0);
		expect(d.plugin.settings.dedupOffered).toBe(true);
		d.plugin.settings.dedupUploads = false;
		await d.start();
		expect(d.state.asked).toBe(0);
	});
});

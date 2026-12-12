/**
 * A minimal stand-in for the "obsidian" module, so modules that import it can be tested
 * under Node (vitest.config.ts aliases "obsidian" to this file). Only what the code under
 * test touches at runtime; UI classes are inert.
 */
export class Notice {
	constructor(public message = "") {}
	setMessage(message: string): this {
		this.message = message;
		return this;
	}
	hide(): void {}
}
export class Modal {
	contentEl = { empty() {}, createEl() {}, createDiv() {} };
	constructor(public app: unknown) {}
	open(): void {}
	close(): void {}
	setTitle(): this {
		return this;
	}
}
export class Menu {}
export class Setting {}
export class Plugin {}
export class PluginSettingTab {}
export class MarkdownView {}
export class TFile {
	constructor(public path = "", public extension = "md") {}
}
export const Platform = { isMobile: false, isDesktop: true, isIosApp: false };
export function setIcon(): void {}
export function getLanguage(): string {
	return "en";
}
export function getLinkpath(link: string): string {
	return link;
}
export async function loadPdfJs(): Promise<unknown> {
	return {};
}
export async function requestUrl(): Promise<never> {
	throw new Error("no network in tests");
}

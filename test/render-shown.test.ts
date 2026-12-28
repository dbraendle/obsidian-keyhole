import { beforeAll, describe, expect, it, vi } from "vitest";
import { Renderer } from "../src/render";

/** As much of an element as the renderer touches when it replaces an embed. */
function el(attrs: Record<string, string | null> = {}): Record<string, unknown> {
	return {
		dataset: {},
		nextElementSibling: null,
		parentElement: null,
		getAttribute: (name: string) => attrs[name] ?? null,
		setAttribute: (name: string, value: string) => void (attrs[name] = value),
		setAttr: (name: string, value: string) => void (attrs[name] = value),
		addClass: () => undefined,
		removeClass: () => undefined,
		hasClass: () => false,
		hide: () => undefined,
		show: () => undefined,
		empty: () => undefined,
		setText: () => undefined,
		setCssProps: () => undefined,
		addEventListener: () => undefined,
		insertAdjacentElement: () => undefined,
		instanceOf: () => false,
		createSpan: () => el(),
		createDiv: () => el(),
		createEl: () => el(),
		remove: () => undefined,
	};
}

beforeAll(() => {
	vi.stubGlobal("createDiv", () => el());
	vi.stubGlobal("window", globalThis);
});

/** Renders one embed and returns the keys the resolver heard of, however it heard. */
function keysShown(src: string, alt: string): string[] {
	const keys: string[] = [];
	const note = (ref: { key: string }) => void keys.push(ref.key);
	const resolver = {
		blobUrl: async (ref: { key: string }) => (note(ref), "blob:x"),
		blob: async (ref: { key: string }) => (note(ref), new Blob(["x"])),
		mediaUrl: async (ref: { key: string }) => (note(ref), "blob:x"),
		shown: note,
		forgetInMemory: () => undefined,
		invalidate: async () => undefined,
	};
	const renderer = new Renderer(resolver as never, () => undefined);
	renderer.setAlias("main");
	renderer.processImage(el({ src, alt }) as never);
	return keys;
}

describe("showing a file in a note tells the resolver, so a mark for deletion is taken back", () => {
	it("for pictures, video, audio and PDFs, which are loaded", () => {
		for (const name of ["photo.jpg", "clip.mp4", "talk.mp3", "doc.pdf"]) {
			const key = `2026/11/0123456789abcdef-${name}`;
			expect(keysShown(`keyhole://main/${key}`, name)).toContain(key);
		}
	});

	it("for file cards too, which load nothing until the download is pressed", () => {
		for (const name of ["report.docx", "archive.zip", "table.xlsx", "notes.txt"]) {
			const key = `2026/11/0123456789abcdef-${name}`;
			expect(keysShown(`keyhole://main/${key}`, name)).toEqual([key]);
		}
		// An encrypted file of another kind: its name travels in the link's fragment.
		const encrypted = "2026/11/0123456789abcdef0123456789abcdef.khe";
		expect(keysShown(`keyhole://main/${encrypted}#notes.txt`, "notes.txt")).toEqual([encrypted]);
	});

	it("not for a link to another storage name, which this vault does not show", () => {
		expect(keysShown("keyhole://other/2026/11/0123456789abcdef-report.docx", "report.docx")).toEqual([]);
	});
});

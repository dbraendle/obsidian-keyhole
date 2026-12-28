import { describe, expect, it } from "vitest";
import { cursorTargetFor, menuTargetFor } from "../src/embed-target";

/**
 * A tiny stand-in for DOM elements (tests run without a DOM). It understands the
 * selectors the module uses: tag and class compounds, descendant combinators, lists.
 */
class El {
	parent: El | null = null;
	readonly children: El[] = [];
	readonly tag: string;
	readonly classes: string[];

	constructor(spec: string, ...children: El[]) {
		const [tag = "", ...classes] = spec.split(".");
		this.tag = tag.toUpperCase();
		this.classes = classes;
		for (const child of children) {
			child.parent = this;
			this.children.push(child);
		}
	}

	private matchesCompound(compound: string): boolean {
		const [tag, ...classes] = compound.split(".");
		return (!tag || tag.toUpperCase() === this.tag) && classes.every((c) => this.classes.includes(c));
	}

	private matchesComplex(selector: string): boolean {
		const parts = selector.trim().split(/\s+/);
		if (!this.matchesCompound(parts.pop() ?? "")) return false;
		let node = this.parent;
		while (parts.length && node) {
			if (node.matchesCompound(parts[parts.length - 1] ?? "")) parts.pop();
			node = node.parent;
		}
		return parts.length === 0;
	}

	matches(selector: string): boolean {
		return selector.split(",").some((s) => this.matchesComplex(s));
	}

	closest(selector: string): El | null {
		return this.matches(selector) ? this : (this.parent?.closest(selector) ?? null);
	}

	querySelector(selector: string): El | null {
		for (const child of this.children) {
			if (child.matches(selector)) return child;
			const found = child.querySelector(selector);
			if (found) return found;
		}
		return null;
	}

	contains(other: El): boolean {
		return other === this || (other.parent !== null && this.contains(other.parent));
	}

	find(spec: string): El {
		const found = this.querySelector(spec);
		if (!found) throw new Error(`no ${spec}`);
		return found;
	}
}

const asEl = (el: El) => el as unknown as Element;

/** Obsidian's Live Preview image widget with Keyhole's container after the hidden <img>. */
function livePreview(...embedChildren: El[]): El {
	return new El(
		"div.markdown-source-view.is-live-preview",
		new El(
			"div.cm-editor",
			new El(
				"div.cm-content",
				new El(
					"div.cm-line",
					new El(
						"div.image-embed",
						new El("div.image-wrapper", new El("img.keyhole-target"), new El("div.keyhole-embed.keyhole-file", ...embedChildren), new El("div.image-resize-corner")),
						new El("div.embed-actions", new El("div.embed-action")),
					),
				),
			),
		),
	);
}

describe("context menu target", () => {
	it("is the Keyhole image or container itself", () => {
		const root = livePreview(new El("span.keyhole-file-name"));
		expect(menuTargetFor(asEl(root.find("span.keyhole-file-name")))).toBe(root.find(".keyhole-embed"));
		expect(menuTargetFor(asEl(root.find("img")))).toBe(root.find("img"));
	});

	it("covers Obsidian's controls laid over a Keyhole embed in Live Preview", () => {
		const root = livePreview();
		const img = root.find("img.keyhole-target");
		expect(menuTargetFor(asEl(root.find(".image-resize-corner")))).toBe(img);
		expect(menuTargetFor(asEl(root.find(".embed-action")))).toBe(img);
	});

	it("leaves other images and text alone", () => {
		const vaultImage = new El("span.internal-embed.image-embed", new El("img"));
		expect(menuTargetFor(asEl(vaultImage.find("img")))).toBeNull();
		const text = new El("div.cm-line", new El("span.cm-text"));
		expect(menuTargetFor(asEl(text.find("span")))).toBeNull();
	});
});

describe("click to place the cursor", () => {
	it("applies to a Keyhole container in Live Preview", () => {
		const root = livePreview(new El("span.keyhole-file-name"), new El("button"));
		const embed = root.find(".keyhole-embed");
		expect(cursorTargetFor(asEl(embed))).toBe(embed);
		expect(cursorTargetFor(asEl(root.find("span.keyhole-file-name")))).toBe(embed);
	});

	it("leaves buttons, media controls and PDF pages to themselves", () => {
		const root = livePreview(
			new El("button"),
			new El("a", new El("span.label")),
			new El("audio"),
			new El("video"),
			new El("div.keyhole-pdf-pages", new El("canvas.keyhole-pdf-page")),
		);
		for (const spec of ["button", "span.label", "audio", "video", "canvas"]) expect(cursorTargetFor(asEl(root.find(spec)))).toBeNull();
	});

	it("does nothing in Reading view, the file viewer, or on Obsidian's own image", () => {
		const reading = new El("div.markdown-preview-view", new El("p", new El("div.keyhole-embed.keyhole-file", new El("span.keyhole-file-name"))));
		expect(cursorTargetFor(asEl(reading.find("span")))).toBeNull();
		const viewer = new El("div.keyhole-viewer", new El("div.keyhole-embed.keyhole-standalone", new El("span.keyhole-file-name")));
		expect(cursorTargetFor(asEl(viewer.find("span")))).toBeNull();
		// Obsidian moves the cursor itself when its <img> is clicked.
		expect(cursorTargetFor(asEl(livePreview().find("img")))).toBeNull();
	});

	it("only counts interactive elements inside the embed", () => {
		const root = new El("a", livePreview(new El("span.keyhole-file-name")));
		expect(cursorTargetFor(asEl(root.find("span.keyhole-file-name")))).toBe(root.find(".keyhole-embed"));
	});
});

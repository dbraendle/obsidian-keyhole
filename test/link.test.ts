import { describe, expect, it } from "vitest";
import {
	buildFlatKey,
	buildKey,
	displayName,
	formatUrl,
	isFlatKey,
	isValidKey,
	markdownEmbed,
	normalizePrefix,
	parseUrl,
	safeFileName,
} from "../src/link";

describe("link format", () => {
	it("round-trips", () => {
		const ref = { alias: "main", key: "2026/11/0123456789abcdef-photo.jpg" };
		expect(parseUrl(formatUrl(ref))).toEqual(ref);
	});

	it("rejects unsafe or foreign URLs", () => {
		for (const url of [
			"https://example.com/a.png",
			"keyhole://main",
			"keyhole://main/",
			"keyhole://main/../etc/passwd",
			"keyhole://main/a/%2E%2E/b",
			"keyhole://Main Store/a.png",
			"keyhole://main/.hidden",
			"keyhole://main/a//b.png",
			"keyhole://main/%E0%A4%A",
			null,
		]) {
			expect(parseUrl(url), String(url)).toBeNull();
		}
	});

	it("ignores query and fragment", () => {
		expect(parseUrl("keyhole://main/a.png#x")).toEqual({ alias: "main", key: "a.png" });
	});

	it("builds content-addressed keys", () => {
		const key = buildKey({
			prefix: "/vault//",
			date: new Date("2026-11-20T12:00:00Z"),
			hash: "0123456789abcdef0123456789abcdef",
			fileName: "photo.jpg",
		});
		expect(key).toBe("vault/2026/11/0123456789abcdef-photo.jpg");
		expect(isValidKey(key)).toBe(true);
		expect(displayName({ alias: "main", key })).toBe("photo.jpg");
	});

	it("builds flat keys that carry the name in the fragment", () => {
		const id = "0123456789abcdef".repeat(4);
		const key = buildFlatKey({ prefix: "/vault//", id, ext: "jpg" });
		expect(key).toBe(`vault/${id}.jpg`);
		expect(isValidKey(key)).toBe(true);
		expect(isFlatKey(key)).toBe(true);
		const ref = { alias: "main", key, name: "photo.jpg" };
		expect(formatUrl(ref)).toBe(`keyhole://main/vault/${id}.jpg#photo.jpg`);
		expect(parseUrl(formatUrl(ref))).toEqual(ref);
		expect(displayName(ref)).toBe("photo.jpg");
		// Without a fragment the link still works; the key is the only name there is.
		expect(parseUrl(`keyhole://main/${key}`)).toEqual({ alias: "main", key });
		expect(buildFlatKey({ prefix: "", id, ext: "" })).toBe(id);
	});

	it("only reads a name from the fragment of keys without one", () => {
		expect(isFlatKey("2026/11/0123456789abcdef-photo.jpg")).toBe(false);
		expect(isFlatKey(`${"0".repeat(63)}.jpg`)).toBe(false);
		expect(parseUrl("keyhole://main/2026/11/0123456789abcdef-photo.jpg#other.jpg")).toEqual({
			alias: "main",
			key: "2026/11/0123456789abcdef-photo.jpg",
		});
		expect(parseUrl(`keyhole://main/${"a".repeat(64)}.jpg#../evil`)).toEqual({ alias: "main", key: `${"a".repeat(64)}.jpg` });
	});

	it("makes file names safe", () => {
		expect(safeFileName("Über Größe (final).PDF", "bin")).toBe("Uber-Grosse-final.pdf");
		expect(safeFileName("../../etc/passwd", "bin")).toBe("passwd.bin");
		expect(safeFileName("....", "png")).toBe("file.png");
		expect(isValidKey(`2026/11/x-${safeFileName("  .bashrc ", "txt")}`)).toBe(true);
	});

	it("normalizes prefixes", () => {
		expect(normalizePrefix("")).toBe("");
		expect(normalizePrefix("a/../b")).toBe("a/b/");
	});

	it("escapes alt text", () => {
		expect(markdownEmbed("a [b] | c", { alias: "main", key: "k.png" })).toBe("![a b c](keyhole://main/k.png)");
	});
});

describe("findLinks", () => {
	it("finds embeds and plain links with sizes", async () => {
		const { findLinks } = await import("../src/link");
		const text = "A ![photo.webp|300](keyhole://main/2026/11/0123456789abcdef-photo.webp) and [Rechnung.pdf](keyhole://main/x/r.pdf) [web](https://x.y)";
		const found = findLinks(text);
		expect(found.map((f) => [f.embed, f.text, f.size, f.ref.key])).toEqual([
			[true, "photo.webp", "300", "2026/11/0123456789abcdef-photo.webp"],
			[false, "Rechnung.pdf", "", "x/r.pdf"],
		]);
		expect(text.slice(found[1]!.start, found[1]!.end)).toBe("[Rechnung.pdf](keyhole://main/x/r.pdf)");
	});
});

describe("encrypted files", () => {
	const key = "my-vault/2026/11/0123456789abcdef0123456789abcdef.khe";

	it("carry their name in the fragment", () => {
		const ref = { alias: "main", key, name: "photo.jpg" };
		expect(formatUrl(ref)).toBe(`keyhole://main/${key}#photo.jpg`);
		expect(parseUrl(formatUrl(ref))).toEqual(ref);
		expect(displayName(ref)).toBe("photo.jpg");
	});

	it("keep names that start with an underscore", () => {
		for (const name of ["_DSC1234.JPG", "__init__.py", "a.b-c_d.tar.gz"]) {
			expect(parseUrl(`keyhole://main/${key}#${name}`)).toEqual({ alias: "main", key, name });
		}
	});

	it("ignore unsafe or missing names", () => {
		expect(parseUrl(`keyhole://main/${key}`)).toEqual({ alias: "main", key });
		expect(parseUrl(`keyhole://main/${key}#../../etc/passwd`)).toEqual({ alias: "main", key });
		expect(parseUrl(`keyhole://main/${key}#a%20b.jpg`)).toEqual({ alias: "main", key });
		expect(parseUrl(`keyhole://main/${key}#%E0%A4%A`)).toEqual({ alias: "main", key });
	});

	it("are found in notes with their name", async () => {
		const { findLinks } = await import("../src/link");
		const links = findLinks(`a ![photo.jpg|300](keyhole://main/${key}#photo.jpg) b`);
		expect(links).toHaveLength(1);
		expect(links[0]?.ref).toEqual({ alias: "main", key, name: "photo.jpg" });
		expect(links[0]?.size).toBe("300");
	});
});

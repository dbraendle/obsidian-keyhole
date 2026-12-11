import { describe, expect, it } from "vitest";
import { isUploadKey } from "../src/link";
import { listMarks, mark, markKeyOf, MarkKeeper, MIN_MARK_DAYS, oldMarks, parseMark, stillMarked, unmark, uploadPrefixOf, type Mark } from "../src/marks";
import { bytes, MemoryBackend } from "./memory-backend";

const KEY = "2026/11/0123456789abcdef-photo.jpg";
const ENCRYPTED = "vault/2026/11/0123456789abcdef0123456789abcdef.khe";
const DAY = 24 * 3600 * 1000;
const NOW = Date.parse("2026-12-11T15:00:00Z");

describe("mark keys", () => {
	it("lie next to the upload, under its own prefix, in one flat folder", () => {
		expect(markKeyOf(KEY)).toBe("removed/2026-11-0123456789abcdef-photo.jpg");
		expect(markKeyOf(ENCRYPTED)).toBe("vault/removed/2026-11-0123456789abcdef0123456789abcdef.khe");
		expect(uploadPrefixOf(ENCRYPTED, "other/")).toBe("vault/");
		// Only Keyhole uploads are marked.
		expect(markKeyOf("notes/readme.txt")).toBeNull();
		expect(markKeyOf("2026/11/photo.jpg")).toBeNull();
	});

	it("parse back to the marked file, with the storage's date of the mark", () => {
		const m = parseMark({ key: "vault/removed/2026-11-0123456789abcdef0123456789abcdef.khe", size: 1, lastModified: 42 }, "vault/");
		expect(m).toEqual({ key: ENCRYPTED, markKey: "vault/removed/2026-11-0123456789abcdef0123456789abcdef.khe", markedAt: 42 });
		expect(parseMark({ key: "removed/2026-11-0123456789abcdef-photo.jpg", size: 1, lastModified: 0 }, "vault/")).toBeNull();
		expect(parseMark({ key: "removed/readme.txt", size: 1, lastModified: 0 }, "")).toBeNull();
	});

	it("never mix with uploads, whatever the key prefix (also one a 0.11 vault chose)", () => {
		const markKey = markKeyOf(KEY) ?? "";
		// A mark is no upload under any prefix: clean-up never offers it.
		for (const prefix of ["", "removed/", "removed/2026-11-"]) expect(isUploadKey(markKey, prefix)).toBe(false);
		// And no upload is a mark: not under a prefix ending in "removed/", nor one shaped like a mark.
		expect(parseMark({ key: `removed/${KEY}`, size: 1, lastModified: 0 }, "")).toBeNull();
		expect(parseMark({ key: `team/removed/2026-11-x/${KEY}`, size: 1, lastModified: 0 }, "team/")).toBeNull();
	});
});

describe("marking", () => {
	it("writes a mark and leaves the file where it is; unmarking removes only the mark", async () => {
		const backend = new MemoryBackend();
		await backend.put(KEY, bytes("photo"));
		await mark(backend, KEY);
		expect(backend.text(KEY)).toBe("photo");
		const [m] = await listMarks(backend, "");
		expect(m?.key).toBe(KEY);
		expect(await stillMarked(backend, m as Mark)).toBe(true);
		expect(await unmark(backend, KEY)).toBe(true);
		// Unmarking twice is harmless (S3 answers a DELETE of a missing key with success too).
		await expect(unmark(backend, KEY)).resolves.toBeTypeOf("boolean");
		expect(await stillMarked(backend, m as Mark)).toBe(false);
		expect(backend.text(KEY)).toBe("photo");
	});

	it("refuses files Keyhole did not upload", async () => {
		await expect(mark(new MemoryBackend(), "notes/readme.txt")).rejects.toThrow();
	});

	it("treats a missing folder of marks as none", async () => {
		const backend = new MemoryBackend();
		backend.list = async () => {
			throw Object.assign(new Error("not found"), { status: 404 });
		};
		expect(await listMarks(backend, "")).toEqual([]);
	});

	it("counts as old only after the set days, never fewer than MIN_MARK_DAYS, and never without a date", () => {
		const at = (days: number): Mark => ({ key: KEY, markKey: "m", markedAt: NOW - days * DAY });
		expect(MIN_MARK_DAYS).toBe(30);
		expect(oldMarks([at(31)], NOW, 0)).toHaveLength(1);
		expect(oldMarks([at(29)], NOW, 0)).toHaveLength(0);
		expect(oldMarks([at(31)], NOW, 60)).toHaveLength(0);
		expect(oldMarks([{ key: KEY, markKey: "m", markedAt: 0 }], NOW, 30)).toHaveLength(0);
	});
});

describe("taking marks back when a file is shown", () => {
	it("unmarks a shown file, from a list of marks fetched once in a while", async () => {
		const backend = new MemoryBackend();
		await backend.put(KEY, bytes("photo"));
		await mark(backend, KEY);
		let lists = 0;
		const list = backend.list.bind(backend);
		backend.list = async (prefix) => {
			lists++;
			return list(prefix);
		};
		const keeper = new MarkKeeper(() => backend, () => "");
		expect(await keeper.takeBack("2026/11/fedcba9876543210-other.jpg")).toBe(false);
		expect(await keeper.takeBack(KEY)).toBe(true);
		expect(await listMarks(backend, "")).toEqual([]);
		expect(await keeper.takeBack(KEY)).toBe(false);
		expect(lists).toBe(2); // one for the keeper (cached), one for the check above
		keeper.forget();
		await keeper.takeBack(KEY);
		expect(lists).toBe(3);
	});

	it("never throws while offline", async () => {
		const backend = new MemoryBackend();
		backend.fail = true;
		const keeper = new MarkKeeper(() => backend, () => "");
		expect(() => keeper.used(KEY)).not.toThrow();
		await expect(keeper.takeBack(KEY)).rejects.toThrow();
	});
});

import { describe, expect, it } from "vitest";
import { copyObject, copySource } from "../src/storage/s3-copy";
import type { SendRequest } from "../src/storage/multipart";
import { listTrash, moveToTrash, parseTrashKey, MIN_TRASH_DAYS, oldTrashEntries, relocate, TooLargeToCopyError, trashEntries, trashKey, trashPrefixFor, TrashHealer, type TrashEntry } from "../src/trash";
import { bytes, MemoryBackend, SEED_ID, trashKeyOf, trashed } from "./memory-backend";

const NOW = Date.parse("2026-12-11T15:00:00Z");
const KEY = "2026/11/0123456789abcdef-photo.jpg";

describe("trash keys", () => {
	it("carry the day and the original key, next to the file's own prefix", () => {
		expect(trashKey(KEY, NOW, SEED_ID)).toBe(trashed(`2026-12-11`, `${KEY}`, SEED_ID));
		expect(trashKey(`vault/${KEY}`, NOW, SEED_ID)).toBe(trashed(`2026-12-11`, `vault/${KEY}`, SEED_ID));
		// Every move gets a copy id of its own, so a trash key is never reused.
		expect(trashKey(KEY, NOW)).not.toBe(trashKey(KEY, NOW));
		expect(trashKey(KEY, NOW)).toMatch(/^trash\/2026-12-11\/2026-11-[0-9a-z]{9}-[0-9a-z]{8}-0123456789abcdef-photo\.jpg$/);
		// Keyhole only trashes its own uploads.
		expect(trashKey("notes/readme.txt", NOW)).toBeNull();
		// The prefix setting changed since the upload: the trash stays next to the file.
		expect(trashKey(`old/${KEY}`, NOW, SEED_ID)).toBe(trashed(`2026-12-11`, `old/${KEY}`, SEED_ID));
		expect(trashPrefixFor("vault/2026/11/0123456789abcdef0123456789abcdef.khe", "")).toBe("vault/");
		expect(trashPrefixFor("notes/readme.txt", "vault")).toBe("vault/");
		const entry = parseTrashKey({ key: trashed(`2026-12-11`, `vault/${KEY}`, SEED_ID), size: 3, lastModified: 0 }, "vault/");
		expect(entry?.original).toBe(`vault/${KEY}`);
		expect(entry?.trashedAt).toBe(Date.parse("2026-12-11T00:00:00Z"));
	});

	it("ignore anything that is not this vault's trash", () => {
		const parse = (key: string, prefix = "") => parseTrashKey({ key, size: 1, lastModified: 0 }, prefix);
		expect(parse(KEY)).toBeNull();
		expect(parse(trashed("2026-12-11", KEY), "vault/")).toBeNull();
		expect(parse(`other/${trashed("2026-12-11", KEY)}`)).toBeNull();
		expect(parse(`trash/2026-12-11/${KEY}`)).toBeNull(); // no copy id
		expect(parse(`trash/2026-12-11/${KEY}/${SEED_ID}`)).toBeNull(); // an earlier, unreleased layout
		expect(parse("trash/yesterday/a.jpg")).toBeNull();
		expect(parse(`trash/2026-13-45/2026-11-${SEED_ID}-0123456789abcdef-photo.jpg`)).toBeNull();
		// No upload looks like a trash entry, whatever its prefix (a 0.11 vault could choose any):
		expect(parse(`trash/2026-12-11/${SEED_ID}/${KEY}`)).toBeNull();
		expect(parse(`team/trash/2026-12-11/2026-11-${SEED_ID}-x/${KEY}`, "team/")).toBeNull();
	});
});

describe("relocating", () => {
	it("moves through the device and keeps the source until the copy is there", async () => {
		const backend = new MemoryBackend();
		await backend.put(KEY, bytes("photo"));
		await relocate(backend, KEY, "trash/2026-12-11/x.jpg", "move");
		expect(backend.text("trash/2026-12-11/x.jpg")).toBe("photo");
		expect(backend.objects.has(KEY)).toBe(false);

		const failing = new MemoryBackend();
		await failing.put(KEY, bytes("photo"));
		failing.put = async () => {
			throw new Error("disk full");
		};
		await expect(relocate(failing, KEY, "elsewhere.jpg", "move")).rejects.toThrow("disk full");
		expect(failing.text(KEY)).toBe("photo");
	});

	it("copies without removing the source in copy mode", async () => {
		const backend = new MemoryBackend();
		await backend.put("trash/2026-12-11/a.jpg", bytes("photo"));
		await relocate(backend, "trash/2026-12-11/a.jpg", "a.jpg", "copy");
		expect(backend.text("a.jpg")).toBe("photo");
		expect(backend.text("trash/2026-12-11/a.jpg")).toBe("photo");
	});

	it("uses the storage's own move, and falls back when it cannot", async () => {
		const backend = new MemoryBackend();
		const calls: string[] = [];
		backend.move = async (from, to) => {
			calls.push(`${from} -> ${to}`);
			return true;
		};
		await moveToTrash(backend, KEY, NOW);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatch(new RegExp(`^${KEY} -> trash/2026-12-11/2026-11-[0-9a-z]{9}-[0-9a-z]{8}-0123456789abcdef-photo\\.jpg$`));

		const old = new MemoryBackend();
		await old.put(KEY, bytes("photo"));
		old.move = async () => false; // a server before MOVE
		await moveToTrash(old, KEY, NOW);
		expect(old.text(trashKeyOf(old, KEY) ?? "")).toBe("photo");
		expect(old.objects.has(KEY)).toBe(false);
	});

	it("never deletes the source when the storage reports a conflict", async () => {
		const backend = new MemoryBackend();
		await backend.put(KEY, bytes("photo"));
		backend.move = async () => {
			throw Object.assign(new Error("conflict"), { status: 409 });
		};
		await expect(moveToTrash(backend, KEY, NOW)).rejects.toThrow("conflict");
		expect(backend.text(KEY)).toBe("photo");
	});

	it("survives restoring and trashing the same file on the same day (review finding)", async () => {
		// S3-like storage: copies itself, has no atomic move.
		const backend = new MemoryBackend();
		backend.copy = async (from, to) => {
			await backend.put(to, await backend.get(from));
			return true;
		};
		await backend.put(KEY, bytes("photo"));
		await moveToTrash(backend, KEY, NOW);
		const healer = new TrashHealer(() => backend, () => "", () => NOW);
		// Phone brings it back (copy only: the trash copy stays) ...
		expect(await healer.restore(KEY)).toBe(true);
		// ... and a desktop trashes it again the same day.
		await moveToTrash(backend, KEY, NOW);
		expect(backend.text(trashKeyOf(backend, KEY) ?? "")).toBe("photo");
	});
});

describe("occupied targets (Codex review)", () => {
	it("copying through the device never replaces a file at the target", async () => {
		const backend = new MemoryBackend();
		await backend.put(KEY, bytes("mine"));
		await backend.put("elsewhere.jpg", bytes("other"));
		await expect(relocate(backend, KEY, "elsewhere.jpg", "move")).rejects.toMatchObject({ status: 409 });
		expect(backend.text(KEY)).toBe("mine");
		expect(backend.text("elsewhere.jpg")).toBe("other");
	});

	it("never reuses a trash key: another version of the same key gets a copy of its own", async () => {
		const backend = new MemoryBackend();
		await backend.put(trashed(`2026-12-11`, `${KEY}`, SEED_ID), bytes("first version"));
		await backend.put(KEY, bytes("second version"));
		await moveToTrash(backend, KEY, NOW);
		expect(backend.text(trashed(`2026-12-11`, `${KEY}`, SEED_ID))).toBe("first version");
		const keys = [...backend.objects.keys()].filter((k) => k.startsWith("trash/2026-12-11/2026-11-"));
		expect(keys).toHaveLength(2);
		expect(keys.map((k) => backend.text(k)).sort()).toEqual(["first version", "second version"]);
	});

	it("restoring onto a file that is back already changes nothing and counts as done", async () => {
		const backend = new MemoryBackend();
		await backend.put(trashed(`2026-12-01`, `${KEY}`, SEED_ID), bytes("trash copy"));
		const healer = new TrashHealer(() => backend, () => "", () => NOW);
		await backend.put(KEY, bytes("back already"));
		expect(await healer.restore(KEY)).toBe(true);
		expect(backend.text(KEY)).toBe("back already");
	});

	it("refuses to copy a large file through the device", async () => {
		const backend = new MemoryBackend();
		await backend.put(KEY, new ArrayBuffer(2000));
		await expect(moveToTrash(backend, KEY, NOW, 1000)).rejects.toBeInstanceOf(TooLargeToCopyError);
		expect(backend.objects.has(KEY)).toBe(true);
	});

	it("shares one restore when two players ask for the same file at once", async () => {
		const backend = new MemoryBackend();
		await backend.put(trashed(`2026-12-01`, `${KEY}`, SEED_ID), bytes("photo"));
		let moves = 0;
		backend.move = async (from, to) => {
			moves++;
			await backend.put(to, await backend.get(from));
			await backend.delete(from);
			return true;
		};
		const healer = new TrashHealer(() => backend, () => "", () => NOW);
		expect(await Promise.all([healer.restore(KEY), healer.restore(KEY)])).toEqual([true, true]);
		expect(moves).toBe(1);
	});
});

describe("self-healing", () => {
	it("brings the most recent copy back, also from the trash of an older prefix", async () => {
		const backend = new MemoryBackend();
		await backend.put(trashed(`2026-10-01`, `${KEY}`, SEED_ID), bytes("older"));
		await backend.put(trashed(`2026-12-01`, `${KEY}`, "000000002-seed0002"), bytes("newer"));
		await backend.put(trashed(`2026-12-01`, `old/${KEY}`, SEED_ID), bytes("old prefix"));
		const healer = new TrashHealer(() => backend, () => "new/", () => NOW);
		expect(await healer.restore(KEY)).toBe(true);
		expect(backend.text(KEY)).toBe("newer");
		expect(await healer.restore(`old/${KEY}`)).toBe(true);
		expect(backend.text(`old/${KEY}`)).toBe("old prefix");
	});

	it("remembers misses and shares listings, so broken links do not list the trash again and again", async () => {
		const backend = new MemoryBackend();
		let lists = 0;
		const list = backend.list.bind(backend);
		backend.list = async (prefix) => {
			if (prefix.endsWith("trash/")) lists++;
			return list(prefix);
		};
		let now = NOW;
		const healer = new TrashHealer(() => backend, () => "", () => now);
		const missing = Array.from({ length: 12 }, (_, i) => `2026/11/${String(i).padStart(16, "0")}-gone.jpg`);
		await Promise.all(missing.map((k) => healer.restore(k)));
		await Promise.all(missing.map((k) => healer.restore(k)));
		expect(lists).toBe(1);
		now += 10 * 60 * 1000;
		expect(await healer.restore(missing[0] as string)).toBe(false);
		expect(lists).toBe(2);
	});

	it("treats a missing trash folder as an empty trash", async () => {
		const backend = new MemoryBackend();
		backend.list = async () => {
			throw Object.assign(new Error("not found"), { status: 404 });
		};
		expect(await listTrash(backend, "")).toEqual([]);
		expect(await new TrashHealer(() => backend, () => "").restore(KEY)).toBe(false);
	});
});

describe("emptying", () => {
	const entry = (original: string, day: string, lastModified = 0): TrashEntry =>
		trashEntries([{ key: trashed(`${day}`, `${original}`, SEED_ID), size: 1, lastModified }], "")[0] as TrashEntry;

	it("picks entries at least N days old, never fewer than MIN_TRASH_DAYS", () => {
		const old = entry(KEY, "2026-10-01");
		const recent = entry("2026/12/2222222222222222-recent.jpg", "2026-12-01");
		expect(oldTrashEntries([old, recent], NOW, 0, "")).toEqual([old]);
		expect(oldTrashEntries([old, recent], NOW, 5, "")).toEqual([old]);
		expect(oldTrashEntries([old, recent], NOW, 365, "")).toEqual([]);
		expect(MIN_TRASH_DAYS).toBe(30);
	});

	it("counts the age from the end of the day, or from the storage's date if later", () => {
		// 2026-11-10 ends 2026-11-11T00:00Z: exactly 30 days before NOW's midnight, plus 15 h.
		expect(oldTrashEntries([entry(KEY, "2026-11-10")], NOW, 30, "")).toHaveLength(1);
		expect(oldTrashEntries([entry(KEY, "2026-11-11")], NOW, 30, "")).toHaveLength(0);
		// A device with its clock a year behind filed it under an old day; the storage's date says today.
		expect(oldTrashEntries([entry(KEY, "2025-12-01", NOW - 3600 * 1000)], NOW, 30, "")).toHaveLength(0);
	});
});

describe("S3 copy", () => {
	it("encodes the copy source per segment", () => {
		expect(copySource("my-bucket", "2026/11/0123456789abcdef-smoke test ä.txt")).toBe("/my-bucket/2026/11/0123456789abcdef-smoke%20test%20%C3%A4.txt");
	});

	it("only counts a confirmed copy as done", async () => {
		const creds = { accessKeyId: "a", secretAccessKey: "b", region: "auto" };
		const send = (text: string) => async (_r: SendRequest) => ({ text, headers: {} });
		const url = new URL("https://s3.example.com/b/trash/x.jpg");
		await expect(copyObject(send("<CopyObjectResult><ETag>x</ETag></CopyObjectResult>"), creds, "b", "x.jpg", url)).resolves.toBeUndefined();
		await expect(copyObject(send(""), creds, "b", "x.jpg", url)).rejects.toThrow();
		await expect(copyObject(send("<Error><Message>nope</Message></Error>"), creds, "b", "x.jpg", url)).rejects.toThrow("nope");
	});
});

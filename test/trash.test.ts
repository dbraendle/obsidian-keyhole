import { describe, expect, it } from "vitest";
import { copyObject, copySource } from "../src/storage/s3-copy";
import type { SendRequest } from "../src/storage/multipart";
import { listTrash, moveToTrash, parseTrashKey, planTrash, relocate, trashEntries, trashKey, trashPrefixFor, TrashHealer, type TrashEntry } from "../src/trash";
import { bytes, MemoryBackend } from "./memory-backend";

const DAY = 24 * 3600 * 1000;
const NOW = Date.parse("2026-12-11T15:00:00Z");
const KEY = "2026/11/0123456789abcdef-photo.jpg";

describe("trash keys", () => {
	it("carry the day and the original key, next to the file's own prefix", () => {
		expect(trashKey(KEY, "", NOW)).toBe(`trash/2026-12-11/${KEY}`);
		expect(trashKey(`vault/${KEY}`, "vault/", NOW)).toBe(`vault/trash/2026-12-11/vault/${KEY}`);
		// The prefix setting changed since the upload: the trash stays next to the file.
		expect(trashKey(`old/${KEY}`, "new/", NOW)).toBe(`old/trash/2026-12-11/old/${KEY}`);
		expect(trashPrefixFor("vault/2026/11/0123456789abcdef0123456789abcdef.khe", "")).toBe("vault/");
		expect(trashPrefixFor("notes/readme.txt", "vault")).toBe("vault/");
		const entry = parseTrashKey({ key: `vault/trash/2026-12-11/vault/${KEY}`, size: 3, lastModified: 0 }, "vault/");
		expect(entry?.original).toBe(`vault/${KEY}`);
		expect(entry?.trashedAt).toBe(Date.parse("2026-12-11T00:00:00Z"));
	});

	it("ignore anything that is not this vault's trash", () => {
		const parse = (key: string, prefix = "") => parseTrashKey({ key, size: 1, lastModified: 0 }, prefix);
		expect(parse(KEY)).toBeNull();
		expect(parse(`trash/2026-12-11/${KEY}`, "vault/")).toBeNull();
		expect(parse(`other/trash/2026-12-11/${KEY}`)).toBeNull();
		expect(parse("trash/yesterday/a.jpg")).toBeNull();
		expect(parse("trash/2026-12-11/../a.jpg")).toBeNull();
		expect(parse("trash/2026-13-45/a.jpg")).toBeNull();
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
		await moveToTrash(backend, KEY, "", NOW);
		expect(calls).toEqual([`${KEY} -> trash/2026-12-11/${KEY}`]);

		const old = new MemoryBackend();
		await old.put(KEY, bytes("photo"));
		old.move = async () => false; // a server before MOVE
		await moveToTrash(old, KEY, "", NOW);
		expect(old.text(`trash/2026-12-11/${KEY}`)).toBe("photo");
		expect(old.objects.has(KEY)).toBe(false);
	});

	it("never deletes the source when the storage reports a conflict", async () => {
		const backend = new MemoryBackend();
		await backend.put(KEY, bytes("photo"));
		backend.move = async () => {
			throw Object.assign(new Error("conflict"), { status: 409 });
		};
		await expect(moveToTrash(backend, KEY, "", NOW)).rejects.toThrow("conflict");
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
		await moveToTrash(backend, KEY, "", NOW);
		const healer = new TrashHealer(() => backend, () => "", () => NOW);
		// Phone brings it back (copy only: the trash copy stays) ...
		expect(await healer.restore(KEY)).toBe(true);
		// ... and a desktop trashes it again the same day.
		await moveToTrash(backend, KEY, "", NOW);
		expect(backend.text(`trash/2026-12-11/${KEY}`)).toBe("photo");
	});
});

describe("self-healing", () => {
	it("brings the most recent copy back, also from the trash of an older prefix", async () => {
		const backend = new MemoryBackend();
		await backend.put(`trash/2026-10-01/${KEY}`, bytes("older"));
		await backend.put(`trash/2026-12-01/${KEY}`, bytes("newer"));
		await backend.put(`old/trash/2026-12-01/old/${KEY}`, bytes("old prefix"));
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
			lists++;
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
	const entry = (original: string, day: string, size = 1): TrashEntry =>
		trashEntries([{ key: `trash/${day}/${original}`, size, lastModified: 0 }], "")[0] as TrashEntry;
	const none = new Map<string, number>();

	it("puts back what a note still links and only removes what is old enough", () => {
		const linked = entry(KEY, "2026-01-01");
		const old = entry("2026/01/1111111111111111-old.jpg", "2026-10-01");
		const recent = entry("2026/12/2222222222222222-recent.jpg", "2026-12-01");
		const plan = planTrash([linked, old, recent], new Set([KEY]), none, NOW, 30);
		expect(plan.restore).toEqual([linked]);
		expect(plan.remove).toEqual([old]);
	});

	it("by hand (0 days) removes everything that no note links", () => {
		const recent = entry("2026/12/2222222222222222-recent.jpg", "2026-12-11");
		expect(planTrash([recent], new Set(), none, NOW, 0).remove).toEqual([recent]);
	});

	it("removes leftovers of files that are back, but not on the same day, and keeps differing copies", () => {
		const leftover = entry(KEY, "2026-12-01", 5);
		const today = entry(KEY, "2026-12-11", 5);
		const truncated = entry("2026/11/fedcba9876543210-video.mp4", "2026-11-01", 3);
		const inPlace = new Map([
			[KEY, 5],
			["2026/11/fedcba9876543210-video.mp4", 9],
		]);
		const plan = planTrash([leftover, today, truncated], new Set([KEY]), inPlace, NOW, 0);
		expect(plan.remove).toEqual([leftover]);
		expect(plan.restore).toEqual([]);
		expect(plan.conflicts).toEqual([truncated]);
	});

	it("restores only the newest copy of a linked file; older same-size copies age out", () => {
		const older = entry(KEY, "2026-01-01");
		const newer = entry(KEY, "2026-12-10");
		const plan = planTrash([older, newer], new Set([KEY]), none, NOW, 30);
		expect(plan.restore).toEqual([newer]);
		expect(plan.remove).toEqual([older]);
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

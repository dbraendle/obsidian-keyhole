import { describe, expect, it } from "vitest";
import { copySource } from "../src/storage/s3-copy";
import { listTrash, moveObject, moveToTrash, parseTrashKey, planTrash, restoreFromTrash, trashEntries, trashKey, type TrashEntry } from "../src/trash";
import { bytes, MemoryBackend } from "./memory-backend";

const DAY = 24 * 3600 * 1000;
const NOW = Date.parse("2026-12-11T15:00:00Z");
const KEY = "2026/11/0123456789abcdef-photo.jpg";

describe("trash keys", () => {
	it("carry the day and the original key", () => {
		expect(trashKey(KEY, "", NOW)).toBe(`trash/2026-12-11/${KEY}`);
		expect(trashKey(`vault/${KEY}`, "vault/", NOW)).toBe(`vault/trash/2026-12-11/vault/${KEY}`);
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

describe("moving", () => {
	it("copies through the device when the backend cannot move, and keeps the source until the copy is there", async () => {
		const backend = new MemoryBackend();
		await backend.put(KEY, bytes("photo"));
		await moveObject(backend, KEY, "trash/2026-12-11/x.jpg");
		expect(backend.text("trash/2026-12-11/x.jpg")).toBe("photo");
		expect(backend.objects.has(KEY)).toBe(false);

		const failing = new MemoryBackend();
		await failing.put(KEY, bytes("photo"));
		failing.put = async () => {
			throw new Error("disk full");
		};
		await expect(moveObject(failing, KEY, "elsewhere.jpg")).rejects.toThrow("disk full");
		expect(failing.text(KEY)).toBe("photo");
	});

	it("uses the backend's own move when it has one", async () => {
		const backend = new MemoryBackend();
		const calls: string[] = [];
		backend.move = async (from, to) => {
			calls.push(`${from} -> ${to}`);
		};
		await moveToTrash(backend, KEY, "", NOW);
		expect(calls).toEqual([`${KEY} -> trash/2026-12-11/${KEY}`]);
	});
});

describe("restoring", () => {
	it("brings the most recent copy back and reports when there is none", async () => {
		const backend = new MemoryBackend();
		await backend.put(`trash/2026-10-01/${KEY}`, bytes("older"));
		await backend.put(`trash/2026-12-01/${KEY}`, bytes("newer"));
		expect(await restoreFromTrash(backend, KEY, "")).toBe(true);
		expect(backend.text(KEY)).toBe("newer");
		expect(backend.objects.has(`trash/2026-10-01/${KEY}`)).toBe(true);
		expect(await restoreFromTrash(backend, "2026/11/ffffffffffffffff-other.jpg", "")).toBe(false);
	});

	it("treats a missing trash folder as an empty trash", async () => {
		const backend = new MemoryBackend();
		backend.list = async () => {
			throw Object.assign(new Error("not found"), { status: 404 });
		};
		expect(await listTrash(backend, "")).toEqual([]);
		expect(await restoreFromTrash(backend, KEY, "")).toBe(false);
	});
});

describe("emptying", () => {
	const entry = (original: string, day: string): TrashEntry =>
		trashEntries([{ key: `trash/${day}/${original}`, size: 1, lastModified: 0 }], "")[0] as TrashEntry;

	it("puts back what a note still links and only removes what is old enough", () => {
		const linked = entry(KEY, "2026-01-01");
		const old = entry("2026/01/1111111111111111-old.jpg", "2026-10-01");
		const recent = entry("2026/12/2222222222222222-recent.jpg", "2026-12-01");
		const plan = planTrash([linked, old, recent], new Set([KEY]), NOW, 30);
		expect(plan.restore).toEqual([linked]);
		expect(plan.remove).toEqual([old]);
	});

	it("by hand (0 days) removes everything that no note links", () => {
		const recent = entry("2026/12/2222222222222222-recent.jpg", "2026-12-11");
		expect(planTrash([recent], new Set(), NOW, 0).remove).toEqual([recent]);
	});

	it("restores only the newest copy of a linked file", () => {
		const older = entry(KEY, "2026-01-01");
		const newer = entry(KEY, "2026-12-10");
		const plan = planTrash([older, newer], new Set([KEY]), NOW, 30);
		expect(plan.restore).toEqual([newer]);
		expect(plan.remove).toEqual([older]);
		expect(planTrash([older, newer], new Set([KEY]), NOW + 400 * DAY, 30).remove).toEqual([older]);
	});
});

describe("S3 copy", () => {
	it("encodes the copy source per segment", () => {
		expect(copySource("my-bucket", "2026/11/0123456789abcdef-smoke test ä.txt")).toBe("/my-bucket/2026/11/0123456789abcdef-smoke%20test%20%C3%A4.txt");
	});
});

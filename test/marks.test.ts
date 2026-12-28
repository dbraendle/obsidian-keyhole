import { afterEach, describe, expect, it, vi } from "vitest";
import { isUploadKey } from "../src/link";
import {
	isKeptMark,
	isNewerMark,
	listMarks,
	mark,
	markKeyOf,
	MarkKeeper,
	markState,
	MarkStuckError,
	MIN_MARK_DAYS,
	oldMarks,
	parseMark,
	SHOWN_DAYS,
	SHOWN_MAX,
	stillMarked,
	SWEEP_RETRY_MS,
	SweepRunner,
	takeBackMark,
	unmark,
	unmarkIfMarked,
	uploadPrefixOf,
	type Mark,
	type Timers,
} from "../src/marks";
import { bytes, MemoryBackend } from "./memory-backend";

const KEY = "2026/11/0123456789abcdef-photo.jpg";
const ENCRYPTED = "vault/2026/11/0123456789abcdef0123456789abcdef.khe";
const DAY = 24 * 3600 * 1000;
const NOW = Date.parse("2026-12-11T15:00:00Z");
const OTHER = "2026/11/fedcba9876543210-other.jpg";
/** Lets background work (unmarking after a file was shown) finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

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

	it("lists the whole prefix when the folder of marks may not be listed (S3 policy on exactly the vault's prefix)", async () => {
		const backend = new MemoryBackend();
		const key = `vault/${KEY}`;
		await backend.put(key, bytes("photo"));
		await mark(backend, key);
		const list = backend.list.bind(backend);
		backend.list = async (prefix) => {
			if (prefix !== "vault/") throw Object.assign(new Error("forbidden"), { status: 403 });
			return list(prefix);
		};
		expect((await listMarks(backend, "vault/")).map((m) => m.key)).toEqual([key]);
		backend.list = async () => {
			throw Object.assign(new Error("forbidden"), { status: 403 });
		};
		await expect(listMarks(backend, "vault/")).rejects.toThrow();
	});

	it("takes a mark back on upload only if there is one, and never asks to delete otherwise", async () => {
		const backend = new MemoryBackend();
		const deletes: string[] = [];
		const del = backend.delete.bind(backend);
		backend.delete = async (key) => {
			deletes.push(key);
			return del(key);
		};
		expect(await unmarkIfMarked(backend, KEY)).toBe(false);
		expect(deletes).toEqual([]);
		await mark(backend, KEY);
		expect(await unmarkIfMarked(backend, KEY)).toBe(true);
		expect(deletes).toEqual([markKeyOf(KEY)]);
		// S3 answers 403 for a missing key without s3:ListBucket: no mark, as far as anyone can tell.
		backend.getFresh = async () => {
			throw Object.assign(new Error("forbidden"), { status: 403 });
		};
		expect(await unmarkIfMarked(backend, KEY)).toBe(false);
		expect(deletes).toHaveLength(1);
		// A mark that is there but cannot be deleted is written over with a kept mark; if that is
		// refused too, it is an error the caller decides about.
		const denied = new MemoryBackend();
		await mark(denied, KEY);
		denied.refuse = (op) => (op === "delete" ? 403 : undefined);
		expect(await unmarkIfMarked(denied, KEY)).toBe(true);
		expect(await markState(denied, markKeyOf(KEY) ?? "")).toBe("kept");
		await mark(denied, KEY);
		denied.refuse = (op) => (op === "delete" || op === "put" ? 403 : undefined);
		await expect(unmarkIfMarked(denied, KEY)).rejects.toThrow();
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

	it("unmarks a file shown offline (from the cache) once the storage can be reached again", async () => {
		const backend = new MemoryBackend();
		await backend.put(KEY, bytes("photo"));
		await mark(backend, KEY);
		let clock = NOW;
		const keeper = new MarkKeeper(() => backend, () => "", () => clock);
		backend.fail = true;
		keeper.used(KEY);
		await settle();
		backend.fail = false;
		expect(await listMarks(backend, "")).toHaveLength(1);
		clock += 2 * 60 * 1000; // past the wait after a failed listing
		await keeper.sweep();
		expect(await listMarks(backend, "")).toEqual([]);
	});

	it("unmarks a file shown while the device's list did not know the mark yet, with the next list, at no extra cost", async () => {
		const backend = new MemoryBackend();
		await backend.put(KEY, bytes("photo"));
		let lists = 0;
		const list = backend.list.bind(backend);
		backend.list = async (prefix) => {
			lists++;
			return list(prefix);
		};
		let clock = NOW;
		backend.now = NOW;
		const keeper = new MarkKeeper(() => backend, () => "", () => clock);
		await keeper.takeBack(OTHER); // the device fetches its list: no marks
		backend.now = NOW + 60_000; // another device marks the file a minute later
		await mark(backend, KEY);
		clock = NOW + 120_000;
		keeper.used(KEY); // shown: the cached list does not know the mark
		keeper.used(OTHER);
		await settle();
		expect(lists).toBe(1);
		expect(backend.objects.has(markKeyOf(KEY) ?? "")).toBe(true);
		clock = NOW + 11 * 60 * 1000; // the list is refreshed (by the next file shown, or a sweep)
		keeper.used(OTHER);
		await settle();
		expect(lists).toBe(2);
		expect(backend.objects.has(markKeyOf(KEY) ?? "")).toBe(false);
	});

	it("keeps the mark of a file shown here only before it was marked, until it is shown again", async () => {
		const backend = new MemoryBackend();
		await backend.put(KEY, bytes("photo"));
		let clock = NOW;
		const keeper = new MarkKeeper(() => backend, () => "", () => clock);
		keeper.used(KEY);
		await settle();
		backend.now = NOW + 3600_000; // marked an hour later, elsewhere
		await mark(backend, KEY);
		clock = NOW + 2 * 3600_000;
		await keeper.sweep();
		expect(backend.objects.has(markKeyOf(KEY) ?? "")).toBe(true);
		keeper.used(KEY);
		await settle();
		expect(backend.objects.has(markKeyOf(KEY) ?? "")).toBe(false);
	});

	it("forgets earlier showings of a file this device marks", async () => {
		const backend = new MemoryBackend();
		await backend.put(KEY, bytes("photo"));
		const keeper = new MarkKeeper(() => backend, () => "", () => NOW);
		keeper.used(KEY);
		await settle();
		backend.now = NOW;
		await mark(backend, KEY);
		keeper.markedHere(KEY);
		keeper.forget();
		await keeper.sweep();
		expect(backend.objects.has(markKeyOf(KEY) ?? "")).toBe(true);
	});

	it("remembers shown files across restarts, for SHOWN_DAYS and at most SHOWN_MAX", async () => {
		const backend = new MemoryBackend();
		backend.fail = true; // nothing to unmark here; only what is remembered counts
		const store = { data: null as unknown, saves: 0, load() { return this.data; }, save(data: unknown) { this.data = data; this.saves++; } };
		const keeper = new MarkKeeper(() => backend, () => "", () => NOW, store);
		keeper.used(KEY);
		keeper.used(KEY);
		keeper.used("notes/readme.txt"); // not a Keyhole upload: not remembered
		await settle();
		expect(store.data).toEqual([[KEY, NOW]]);
		expect(store.saves).toBe(1);

		const recent = "vault/2026/12/fedcba9876543210-recent.jpg";
		store.data = [[KEY, NOW - (SHOWN_DAYS + 1) * DAY], [recent, NOW - DAY], ["2026/11/photo.jpg", NOW], "junk", [1, 2]];
		backend.fail = false;
		await backend.put(KEY, bytes("old"));
		await backend.put(recent, bytes("recent"));
		// Both marked before they were last shown: only forgetting can keep a mark.
		backend.now = NOW - 70 * DAY;
		await mark(backend, KEY);
		backend.now = NOW - 2 * DAY;
		await mark(backend, recent);
		await new MarkKeeper(() => backend, () => "", () => NOW, store).sweep();
		expect(backend.objects.has(markKeyOf(KEY) ?? "")).toBe(true); // shown too long ago: forgotten
		expect(backend.objects.has(markKeyOf(recent) ?? "")).toBe(false);

		backend.fail = true;
		const many = new MarkKeeper(() => backend, () => "", () => NOW, store);
		const key = (i: number) => `2026/11/${i.toString(16).padStart(16, "0")}-a.jpg`;
		for (let i = 0; i <= SHOWN_MAX; i++) many.used(key(i));
		await settle();
		const saved = store.data as [string, number][];
		expect(saved).toHaveLength(SHOWN_MAX);
		expect(saved.some(([k]) => k === key(0))).toBe(false);
		expect(saved.some(([k]) => k === key(SHOWN_MAX))).toBe(true);
	});

	it("never throws while offline", async () => {
		const backend = new MemoryBackend();
		backend.fail = true;
		const keeper = new MarkKeeper(() => backend, () => "");
		expect(() => keeper.used(KEY)).not.toThrow();
		await expect(keeper.takeBack(KEY)).rejects.toThrow();
	});
});

describe("showings and the deletion period (Codex, beta.7)", () => {
	const DAY_MS = 24 * 3600 * 1000;
	const storeOf = () => {
		let saved: unknown = null;
		return { load: () => saved, save: (d: unknown) => void (saved = d) };
	};
	const flush = () => new Promise((r) => setTimeout(r, 0));

	it("a showing offline still counts after a deletion period longer than 60 days", async () => {
		for (const [keepDays, expectMarked] of [[60, true], [120, false]] as const) {
			const backend = new MemoryBackend();
			let now = Date.parse("2026-01-01T00:00:00Z");
			backend.now = now;
			await backend.put(KEY, bytes("photo"));
			await mark(backend, KEY);
			const store = storeOf();
			now += DAY_MS;
			backend.fail = true; // the phone shows it offline, from its cache
			new MarkKeeper(() => backend, () => "", () => now, store, () => keepDays).used(KEY);
			await flush();
			backend.fail = false;
			now += 90 * DAY_MS; // back online after 90 days, Obsidian restarted
			await new MarkKeeper(() => backend, () => "", () => now, store, () => keepDays).sweep(true);
			expect((await listMarks(backend, "")).length > 0).toBe(expectMarked);
		}
	});

	it("back online, a fresh check takes back a mark the cached list did not know", async () => {
		const backend = new MemoryBackend();
		let now = Date.parse("2026-01-01T00:00:00Z");
		backend.now = now;
		await backend.put(KEY, bytes("photo"));
		const keeper = new MarkKeeper(() => backend, () => "", () => now, storeOf());
		await keeper.takeBack(KEY); // caches a list without marks
		now += 60 * 1000;
		backend.now = now;
		await mark(backend, KEY); // the laptop marks it
		now += 60 * 1000;
		backend.fail = true;
		keeper.used(KEY); // the phone shows it offline
		await flush();
		backend.fail = false;
		await keeper.sweep();
		expect(await listMarks(backend, "")).toHaveLength(1); // the cached list still does not know
		await keeper.sweep(true);
		expect(await listMarks(backend, "")).toHaveLength(0);
	});
});

describe("credentials that may read and write but not delete (Codex, beta.8)", () => {
	const MARK = markKeyOf(KEY) ?? "";
	const denyDeletes = (backend: MemoryBackend) => {
		backend.refuse = (op) => (op === "delete" ? 403 : undefined);
	};
	const count = (backend: MemoryBackend, op: string) => backend.calls.filter((c) => c.startsWith(`${op} `)).length;

	it("take a mark back by writing a kept mark over it, which counts as no mark", async () => {
		const backend = new MemoryBackend();
		await backend.put(KEY, bytes("photo"));
		await mark(backend, KEY);
		expect(backend.text(MARK)).toBe(`keyhole-removed-v1\n${KEY}\n`);
		denyDeletes(backend);
		expect(await takeBackMark(backend, KEY)).toBe("kept");
		expect(backend.text(MARK)).toBe(`keyhole-removed-v1\n${KEY}\nkept\n`);
		expect(backend.text(KEY)).toBe("photo");
		// Still listed (the device could not remove it), but no mark any more.
		const [m] = await listMarks(backend, "");
		expect(m?.key).toBe(KEY);
		expect(await stillMarked(backend, m as Mark)).toBe(false);
		expect(await markState(backend, MARK)).toBe("kept");
		// Taken back again: read, nothing written.
		const puts = count(backend, "put");
		expect(await takeBackMark(backend, KEY)).toBe("kept");
		expect(count(backend, "put")).toBe(puts);
		// An upload does not even ask to delete a kept mark.
		const deletes = count(backend, "delete");
		expect(await unmarkIfMarked(backend, KEY)).toBe(false);
		expect(count(backend, "delete")).toBe(deletes);
		// Marking again writes a plain mark over the kept one.
		await mark(backend, KEY);
		expect(await markState(backend, MARK)).toBe("marked");
	});

	it("only a third line `kept` after the header makes a kept mark (older marks stay marks)", () => {
		expect(isKeptMark(bytes(`keyhole-removed-v1\n${KEY}\nkept\n`))).toBe(true);
		expect(isKeptMark(bytes(`keyhole-removed-v1\n${KEY}\n`))).toBe(false);
		expect(isKeptMark(bytes("mark"))).toBe(false);
		expect(isKeptMark(bytes(`something-else\n${KEY}\nkept\n`))).toBe(false);
	});

	it("tells a mark in a later format from a plain, an empty and a damaged one", () => {
		expect(isNewerMark(bytes(`keyhole-removed-v2\n${KEY}\n`))).toBe(true);
		expect(isNewerMark(bytes(`keyhole-removed-v10\n${KEY}\nkept\n`))).toBe(true);
		expect(isNewerMark(bytes(`keyhole-removed-v1\n${KEY}\n`))).toBe(false);
		expect(isNewerMark(bytes(`keyhole-removed-v1\n${KEY}\nkept\n`))).toBe(false);
		// No header of the family at all: a plain mark, as before.
		expect(isNewerMark(bytes(""))).toBe(false);
		expect(isNewerMark(bytes("mark"))).toBe(false);
	});

	it("a mark in a later format is not for this version to read, but is taken back like any mark", async () => {
		const backend = new MemoryBackend();
		await backend.put(KEY, bytes("photo"));
		await backend.put(MARK, bytes(`keyhole-removed-v2\n${KEY}\nsomething new\n`));
		expect(await markState(backend, MARK)).toBe("newer");
		// A device that may not delete writes a kept mark over it: "no mark" in every version.
		denyDeletes(backend);
		expect(await takeBackMark(backend, KEY)).toBe("kept");
		expect(backend.text(MARK)).toBe(`keyhole-removed-v1\n${KEY}\nkept\n`);
		// A device that may delete removes it.
		backend.refuse = undefined;
		await backend.put(MARK, bytes(`keyhole-removed-v2\n${KEY}\n`));
		expect(await unmarkIfMarked(backend, KEY)).toBe(true);
		expect(await markState(backend, MARK)).toBe("none");
	});

	it("reject when the storage refuses both deleting and writing the mark, and when it cannot be reached", async () => {
		const backend = new MemoryBackend();
		await mark(backend, KEY);
		backend.refuse = (op) => (op === "delete" || op === "put" ? 403 : undefined);
		await expect(takeBackMark(backend, KEY)).rejects.toBeInstanceOf(MarkStuckError);
		expect(await markState(backend, MARK)).toBe("marked");
		// No answer at all: not a refusal, so no kept mark is tried (tried again later).
		backend.refuse = () => "offline";
		const puts = count(backend, "put");
		await expect(takeBackMark(backend, KEY)).rejects.not.toBeInstanceOf(MarkStuckError);
		expect(count(backend, "put")).toBe(puts);
	});

	it("a device showing the file writes the kept mark once, and does not loop on it while it is listed", async () => {
		const backend = new MemoryBackend();
		await backend.put(KEY, bytes("photo"));
		let clock = NOW;
		backend.now = clock;
		await mark(backend, KEY);
		denyDeletes(backend);
		const keeper = new MarkKeeper(() => backend, () => "", () => clock);
		clock += 60 * 1000;
		keeper.used(KEY);
		await settle();
		await settle();
		expect(await markState(backend, MARK)).toBe("kept");
		expect(count(backend, "put")).toBe(3); // the file and the mark, then the kept mark
		const deletes = count(backend, "delete");
		for (let i = 0; i < 3; i++) expect(await keeper.sweep(true)).toBe(true);
		expect(count(backend, "put")).toBe(3);
		expect(count(backend, "delete")).toBe(deletes);
		// After a restart it asks once more (the delete is refused), sees the kept mark, writes nothing.
		const restarted = new MarkKeeper(() => backend, () => "", () => clock);
		restarted.used(KEY);
		await settle();
		await settle();
		expect(await restarted.sweep(true)).toBe(true);
		expect(count(backend, "put")).toBe(3);
		expect(count(backend, "delete")).toBe(deletes + 1);
		// Marked again later and shown again: taken back again.
		clock += 10 * 60 * 1000;
		backend.now = clock;
		await mark(backend, KEY);
		clock += 10 * 60 * 1000;
		keeper.used(KEY);
		await settle();
		await settle();
		expect(await keeper.sweep(true)).toBe(true);
		expect(await markState(backend, MARK)).toBe("kept");
	});

	it("a device that may delete removes a kept mark of a file it shows", async () => {
		const backend = new MemoryBackend();
		await mark(backend, KEY);
		denyDeletes(backend);
		await takeBackMark(backend, KEY);
		backend.refuse = undefined;
		expect(await new MarkKeeper(() => backend, () => "").takeBack(KEY)).toBe(true);
		expect(await listMarks(backend, "")).toEqual([]);
	});

	it("say once per file that the mark could not be taken back when the storage refuses both", async () => {
		const backend = new MemoryBackend();
		await mark(backend, KEY);
		await mark(backend, OTHER);
		backend.refuse = (op) => (op === "delete" || op === "put" ? 403 : undefined);
		const told: string[] = [];
		const keeper = new MarkKeeper(() => backend, () => "", () => NOW + 60 * 1000, null, () => SHOWN_DAYS, (key) => told.push(key));
		keeper.used(KEY);
		keeper.used(OTHER);
		await settle();
		await settle();
		// Retrying soon would not help: the sweep counts as done.
		expect(await keeper.sweep(true)).toBe(true);
		expect(await keeper.sweep(true)).toBe(true);
		expect(told.sort()).toEqual([KEY, OTHER].sort());
		expect(await markState(backend, MARK)).toBe("marked");
	});
});

describe("sweeps that fail are retried soon (Codex, beta.8)", () => {
	afterEach(() => {
		vi.useRealTimers();
	});
	const fakeTimers = (): Timers => {
		vi.useFakeTimers();
		return {
			set: (callback, ms) => setTimeout(callback, ms) as unknown as number,
			clear: (id) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
		};
	};
	const MIN = 60 * 1000;

	it("sweep says whether the list of marks could be fetched and the marks taken back", async () => {
		const backend = new MemoryBackend();
		await mark(backend, KEY);
		const keeper = new MarkKeeper(() => backend, () => "", () => NOW);
		backend.fail = true;
		keeper.used(KEY);
		await settle();
		backend.fail = false;
		// The network is back, the storage not yet (a VPN still connecting): the listing fails.
		backend.refuse = (op) => (op === "list" ? "offline" : undefined);
		expect(await keeper.sweep(true)).toBe(false);
		// Listed, but the mark could not be deleted for lack of an answer: not done either.
		backend.refuse = (op) => (op === "delete" ? "offline" : undefined);
		expect(await keeper.sweep(true)).toBe(false);
		backend.refuse = undefined;
		expect(await keeper.sweep(true)).toBe(true);
		expect(await listMarks(backend, "")).toEqual([]);
	});

	it("tries again after 1, 2 and 5 minutes, then leaves it to the regular check", async () => {
		const timers = fakeTimers();
		const calls: [number, boolean][] = [];
		const start = Date.now();
		const runner = new SweepRunner(async (fresh) => {
			calls.push([Date.now() - start, fresh]);
			return false;
		}, timers);
		await runner.run(false);
		await vi.advanceTimersByTimeAsync(60 * MIN);
		expect(SWEEP_RETRY_MS).toEqual([MIN, 2 * MIN, 5 * MIN]);
		expect(calls).toEqual([
			[0, false],
			[MIN, true],
			[3 * MIN, true],
			[8 * MIN, true],
		]);
		expect(runner.retrying).toBe(false);
	});

	it("stops retrying once a sweep succeeds, and a new trigger starts the retries anew", async () => {
		const timers = fakeTimers();
		const results = [false, false, true, false];
		let calls = 0;
		const runner = new SweepRunner(async () => results[calls++] ?? false, timers);
		await runner.run();
		await vi.advanceTimersByTimeAsync(60 * MIN);
		expect(calls).toBe(3);
		expect(runner.retrying).toBe(false);
		await runner.run(); // fails: retries again
		expect(runner.retrying).toBe(true);
		await runner.run(); // a trigger meanwhile replaces the waiting retry, it does not add one
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(MIN);
		expect(calls).toBe(6);
	});

	it("never runs two sweeps at once", async () => {
		const timers = fakeTimers();
		let running = 0;
		let most = 0;
		let calls = 0;
		let release: (ok: boolean) => void = () => undefined;
		const runner = new SweepRunner(() => {
			calls++;
			running++;
			most = Math.max(most, running);
			return new Promise<boolean>((resolve) => {
				release = (ok) => {
					running--;
					resolve(ok);
				};
			});
		}, timers);
		const first = runner.run();
		void runner.run(); // online event while the start-up sweep still waits for the storage
		void runner.run(); // and the app comes to the foreground
		expect(calls).toBe(1);
		release(false);
		await first;
		await vi.advanceTimersByTimeAsync(MIN); // the retry starts and hangs too
		expect(calls).toBe(2);
		void runner.run();
		expect(calls).toBe(2);
		release(true);
		await vi.advanceTimersByTimeAsync(60 * MIN);
		expect(calls).toBe(2);
		expect(most).toBe(1);
	});

	it("cleans up its timer when stopped (the plugin unloads)", async () => {
		const timers = fakeTimers();
		let calls = 0;
		const runner = new SweepRunner(async () => {
			calls++;
			return false;
		}, timers);
		await runner.run();
		expect(vi.getTimerCount()).toBe(1);
		runner.stop();
		expect(vi.getTimerCount()).toBe(0);
		await runner.run();
		await vi.advanceTimersByTimeAsync(60 * MIN);
		expect(calls).toBe(1);
	});

	it("with the MarkKeeper: a mark the first sweep could not reach is taken back by a retry", async () => {
		const timers = fakeTimers();
		const backend = new MemoryBackend();
		await mark(backend, KEY);
		const keeper = new MarkKeeper(() => backend, () => "", () => NOW);
		backend.fail = true;
		keeper.used(KEY);
		await vi.advanceTimersByTimeAsync(0);
		backend.fail = false;
		backend.refuse = () => "offline"; // online event, but the VPN is not up yet
		const runner = new SweepRunner((fresh) => keeper.sweep(fresh), timers);
		await runner.run();
		expect(runner.retrying).toBe(true);
		backend.refuse = undefined; // the VPN connects
		await vi.advanceTimersByTimeAsync(MIN);
		expect(await listMarks(backend, "")).toEqual([]);
		expect(runner.retrying).toBe(false);
	});
});

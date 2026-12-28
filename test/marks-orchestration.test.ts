import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto";
import { ContentIndex, pointerKey } from "../src/dedup";
import { FileActions, type FilesContext } from "../src/files";
import { listMarks, markKeyOf, MarkKeeper, markState } from "../src/marks";
import { DEFAULT_SETTINGS, type KeyholeSettings } from "../src/settings";
import { Uploader } from "../src/upload";
import { TFile } from "obsidian";
import { bytes, MemoryBackend } from "./memory-backend";

const DAY = 24 * 3600 * 1000;

/** A vault whose notes are text in a map, with the events a sync fires. */
function fakeVault(notes: Record<string, string>) {
	const file = (path: string) => Object.assign(Object.create(TFile.prototype) as TFile, { path, extension: path.split(".").pop() ?? "" });
	const unreadable = new Set<string>();
	const listeners = new Map<object, { name: string; callback: (f: TFile) => void }>();
	const read = async (f: { path: string }) => {
		if (unreadable.has(f.path)) throw new Error("cannot read");
		return notes[f.path] ?? "";
	};
	return {
		unreadable,
		listeners,
		getFiles: () => Object.keys(notes).map(file),
		getMarkdownFiles: () => Object.keys(notes).filter((p) => p.endsWith(".md")).map(file),
		getAbstractFileByPath: (path: string) => (path in notes ? file(path) : null),
		cachedRead: read,
		read,
		on(name: string, callback: (f: TFile) => void) {
			const ref = {};
			listeners.set(ref, { name, callback });
			return ref;
		},
		offref(ref: object) {
			listeners.delete(ref);
		},
		/** A note arrives or changes, as a sync writes it. */
		sync(path: string, text: string) {
			const event = path in notes ? "modify" : "create";
			notes[path] = text;
			for (const l of [...listeners.values()]) if (l.name === event) l.callback(file(path));
		},
	};
}

/** Lets background work (unmarking after a file was shown) finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A FileActions on an in-memory storage with a clock, and a vault of notes given as text. */
function setup(notes: Record<string, string>, settings: Partial<KeyholeSettings> = {}) {
	const backend = new MemoryBackend();
	backend.serverTime = async () => Date.now();
	const s: KeyholeSettings = { ...DEFAULT_SETTINGS, keyPrefix: "", ...settings };
	const vault = fakeVault(notes);
	const keeper = new MarkKeeper(() => backend, () => s.keyPrefix);
	const ctx = {
		app: { vault },
		settings: () => s,
		backend: () => backend,
		resolver: { invalidate: async () => undefined, prime: async () => undefined },
		keeper,
		canEncrypt: () => false,
	} as unknown as FilesContext;
	return { actions: new FileActions(ctx), backend, settings: s, notes, vault, keeper, ctx };
}

/** A key named after its content, as Keyhole uploads it. */
async function keyFor(content: string, name: string): Promise<string> {
	return `2026/11/${(await sha256Hex(new TextEncoder().encode(content))).slice(0, 16)}-${name}`;
}

/** Stores a file and marks it `daysAgo` days ago (the storage dates the mark). */
async function markedFile(env: ReturnType<typeof setup>, content: string, name: string, daysAgo: number): Promise<string> {
	const key = await keyFor(content, name);
	await env.backend.put(key, bytes(content));
	env.backend.now = Date.now() - daysAgo * DAY;
	await env.actions.markForDeletion(key);
	env.backend.now = 1_000_000;
	return key;
}

describe("marking for deletion", () => {
	it("leaves the file where it is and writes a mark", async () => {
		const env = setup({});
		const key = await markedFile(env, "photo", "photo.jpg", 0);
		expect(env.backend.text(key)).toBe("photo");
		expect((await listMarks(env.backend, "")).map((m) => m.key)).toEqual([key]);
	});

	it("leaves files alone that Keyhole did not upload (hand-written keys)", async () => {
		const { actions, backend } = setup({});
		await backend.put("notes/readme.txt", bytes("mine"));
		await expect(actions.markForDeletion("notes/readme.txt")).rejects.toThrow();
		expect(await listMarks(backend, "")).toEqual([]);
	});
});

describe("deleting marked files: by the age of the mark only", () => {
	it("deletes files marked at least N days ago (never fewer than 30), and their marks", async () => {
		const env = setup({});
		const old = await markedFile(env, "old", "old.pdf", 45);
		const recent = await markedFile(env, "recent", "recent.pdf", 10);
		const result = await env.actions.deleteMarked(0); // asks for 0 days, gets 30
		expect(result.deleted).toBe(1);
		expect(env.backend.objects.has(old)).toBe(false);
		expect(env.backend.objects.has(markKeyOf(old) ?? "")).toBe(false);
		expect(env.backend.text(recent)).toBe("recent");
		expect((await env.actions.deleteMarked(60)).deleted).toBe(0);
	});

	it("keeps a file a note here links, and takes its mark back (YAML, any text file and extension case, large NDJSON)", async () => {
		const yaml = await keyFor("a", "a.pdf");
		const csv = await keyFor("sheet", "sheet.pdf");
		const ndjson = await keyFor("export", "export.pdf");
		// Larger than the 5 MB an earlier filter skipped, with the link at the end.
		const filler = `{"row":"${"x".repeat(1000)}"}\n`.repeat(6 * 1024);
		const env = setup({
			"data.yaml": `file: keyhole://main/${yaml}\n`,
			"DATA.CSV": `x;keyhole://main/${csv};y`,
			"nb.ipynb": "{}",
			"dump.ndjson": `${filler}{"file":"keyhole://main/${ndjson}"}\n`,
		});
		await markedFile(env, "a", "a.pdf", 45);
		await markedFile(env, "sheet", "sheet.pdf", 45);
		await markedFile(env, "export", "export.pdf", 45);
		const result = await env.actions.deleteMarked(30);
		expect(result).toMatchObject({ deleted: 0, kept: 3 });
		for (const [k, v] of [[yaml, "a"], [csv, "sheet"], [ndjson, "export"]] as const) expect(env.backend.text(k)).toBe(v);
		expect(await listMarks(env.backend, "")).toEqual([]);
	});

	it("spares a file whose mark another device took back meanwhile", async () => {
		const env = setup({});
		const key = await markedFile(env, "back", "back.pdf", 45);
		// Right after this device listed the marks, another device shows the file.
		const list = env.backend.list.bind(env.backend);
		env.backend.list = async (prefix) => {
			const out = await list(prefix);
			if (prefix === "removed/") await env.backend.delete(markKeyOf(key) ?? "");
			return out;
		};
		await env.actions.deleteMarked(30);
		expect(env.backend.text(key)).toBe("back");
	});

	it("spares a file a device without delete rights took back with a kept mark, and removes that mark (Codex, beta.8)", async () => {
		const env = setup({});
		const key = await markedFile(env, "kept", "kept.pdf", 45);
		const gone = await markedFile(env, "gone", "gone.pdf", 45);
		// The phone (no s3:DeleteObject) shows the file just before the laptop deletes.
		env.backend.refuse = (op) => (op === "delete" ? 403 : undefined);
		const phone = new MarkKeeper(() => env.backend, () => "");
		expect(await phone.takeBack(key)).toBe(true);
		env.backend.refuse = undefined;
		// The kept mark is still listed (and offered), but it is no mark any more.
		expect((await listMarks(env.backend, "")).map((m) => m.key).sort()).toEqual([gone, key].sort());
		const result = await env.actions.deleteMarked(30);
		expect(result).toEqual({ deleted: 1, kept: 0, failed: [] });
		expect(env.backend.text(key)).toBe("kept");
		expect(env.backend.text(gone)).toBeUndefined();
		expect(await listMarks(env.backend, "")).toEqual([]);
	});

	it("leaves a file alone whose mark a later version wrote in a format this one cannot read, and says so", async () => {
		const env = setup({});
		const newer = await markedFile(env, "newer", "newer.pdf", 45);
		const gone = await markedFile(env, "gone", "gone.pdf", 45);
		const empty = await markedFile(env, "empty", "empty.pdf", 45);
		// Written over by a later version; the storage's date of the mark stays old.
		const at = (key: string) => env.backend.objects.get(markKeyOf(key) ?? "");
		Object.assign(at(newer) ?? {}, { data: bytes(`keyhole-removed-v2\n${newer}\nkeep until 2099\n`) });
		// A mark without any text is still a mark (a format is only newer if it says so).
		Object.assign(at(empty) ?? {}, { data: bytes("") });
		const result = await env.actions.deleteMarked(30);
		expect(result.deleted).toBe(2);
		expect(result.failed).toEqual([`${newer} (marked by a newer version of Keyhole; this version leaves the file alone, update Keyhole on this device)`]);
		expect(env.backend.text(newer)).toBe("newer");
		expect(env.backend.text(gone)).toBeUndefined();
		expect(env.backend.text(empty)).toBeUndefined();
		// Its mark stays for the version that can read it.
		expect((await listMarks(env.backend, "")).map((m) => m.key)).toEqual([newer]);
	});

	it("a note here that links a file marked in a later format still takes that mark back", async () => {
		const key = await keyFor("linked", "linked.pdf");
		const env = setup({ "Note.md": `![linked.pdf](keyhole://main/${key})` });
		await markedFile(env, "linked", "linked.pdf", 45);
		Object.assign(env.backend.objects.get(markKeyOf(key) ?? "") ?? {}, { data: bytes(`keyhole-removed-v2\n${key}\n`) });
		const result = await env.actions.deleteMarked(30);
		expect(result).toEqual({ deleted: 0, kept: 1, failed: [] });
		expect(env.backend.text(key)).toBe("linked");
		expect(await listMarks(env.backend, "")).toEqual([]);
	});

	it("spares a file another device protected with a kept mark, although this device read the plain mark before (never a cached copy)", async () => {
		const env = setup({});
		env.backend.caching = true;
		const key = await markedFile(env, "kept", "kept.pdf", 45);
		const markKey = markKeyOf(key) ?? "";
		// This device read the mark once, while it was a plain mark: that copy is in its cache.
		expect(await markState(env.backend, markKey)).toBe("marked");
		expect(new TextDecoder().decode(await env.backend.get(markKey))).toBe(`keyhole-removed-v1\n${key}\n`);
		// A device that may not delete shows the file and writes a kept mark over it.
		env.backend.changeElsewhere(markKey, bytes(`keyhole-removed-v1\n${key}\nkept\n`));
		expect(new TextDecoder().decode(await env.backend.get(markKey))).toBe(`keyhole-removed-v1\n${key}\n`);
		const result = await env.actions.deleteMarked(30);
		expect(result).toEqual({ deleted: 0, kept: 0, failed: [] });
		expect(env.backend.text(key)).toBe("kept");
	});

	it("spares a file whose mark another device took back between the listing and the deletion, also with the old mark in the cache", async () => {
		const env = setup({});
		env.backend.caching = true;
		const key = await markedFile(env, "back", "back.pdf", 45);
		const markKey = markKeyOf(key) ?? "";
		await env.backend.get(markKey);
		// Right after this device listed the marks, the other device deletes this one.
		const list = env.backend.list.bind(env.backend);
		env.backend.list = async (prefix) => {
			const out = await list(prefix);
			if (prefix === "removed/") env.backend.deleteElsewhere(markKey);
			return out;
		};
		const result = await env.actions.deleteMarked(30);
		expect(result.deleted).toBe(0);
		expect(env.backend.text(key)).toBe("back");
	});

	it("deletes nothing when the storage does not tell its time", async () => {
		const env = setup({});
		const key = await markedFile(env, "old", "old.pdf", 45);
		env.backend.serverTime = async () => null;
		await expect(env.actions.deleteMarked(30)).rejects.toThrow();
		expect(env.backend.text(key)).toBe("old");
	});

	it("stops before deleting anything when a note cannot be read", async () => {
		const env = setup({ "Broken.md": "" });
		env.vault.unreadable.add("Broken.md");
		const key = await markedFile(env, "one", "one.pdf", 45);
		await expect(env.actions.deleteMarked(30)).rejects.toThrow();
		expect(env.backend.text(key)).toBe("one");
	});

	it("deletes only the marks that were confirmed, on the storage they were listed from", async () => {
		const env = setup({});
		const one = await markedFile(env, "one", "one.pdf", 45);
		const two = await markedFile(env, "two", "two.pdf", 45);
		const other = new MemoryBackend();
		other.serverTime = async () => Date.now();
		await other.put(one, bytes("other storage"));
		const result = await env.actions.deleteMarked(30, new Set([markKeyOf(one) ?? ""]), env.backend, "");
		expect(result.deleted).toBe(1);
		expect(env.backend.text(two)).toBe("two");
		expect(other.text(one)).toBe("other storage");
	});

	it("drops pointers of files that exist nowhere, but not fresh ones and not ones whose file is still there", async () => {
		const env = setup({});
		const index = new ContentIndex(() => env.backend, () => "");
		const kept = await markedFile(env, "kept", "kept.pdf", 10);
		const gone = await markedFile(env, "gone", "gone.pdf", 45);
		const young = await keyFor("c", "c.pdf");
		await index.remember("1".repeat(64), kept, null);
		await index.remember("2".repeat(64), gone, null);
		env.backend.now = Date.now(); // a pointer written just now, for a file the listing does not show (yet)
		await index.remember("3".repeat(64), young, null);
		await env.actions.deleteMarked(30);
		expect(env.backend.objects.has(pointerKey("", "1".repeat(64), kept))).toBe(true);
		expect(env.backend.objects.has(pointerKey("", "2".repeat(64), gone))).toBe(false);
		expect(env.backend.objects.has(pointerKey("", "3".repeat(64), young))).toBe(true);
	});

	it("leaves the marks of another key prefix alone", async () => {
		const env = setup({}, { keyPrefix: "team/" });
		const key = `team/${await keyFor("a", "a.jpg")}`;
		await env.backend.put(key, bytes("a"));
		env.backend.now = Date.now() - 45 * DAY;
		await env.actions.markForDeletion(key);
		const foreign = await keyFor("b", "b.jpg"); // under the empty prefix: another vault's
		await env.backend.put(foreign, bytes("b"));
		await env.actions.markForDeletion(foreign);
		env.backend.now = 1_000_000;
		await env.actions.deleteMarked(30);
		expect(env.backend.objects.has(key)).toBe(false);
		expect(env.backend.text(foreign)).toBe("b");
	});
});

describe("deleting marked files: notes that sync in meanwhile, large runs", () => {
	it("keeps a file that a note arriving during the run links, and stops listening afterwards", async () => {
		const env = setup({ "Old.md": "nothing here" });
		const linked = await markedFile(env, "arrives", "arrives.pdf", 45);
		const other = await markedFile(env, "other", "other.pdf", 45);
		// The sync writes a note that links `linked` while its mark is being read.
		const get = env.backend.getFresh.bind(env.backend);
		env.backend.getFresh = async (key) => {
			if (key === markKeyOf(linked)) env.vault.sync("New.md", `![](keyhole://main/${linked})`);
			return get(key);
		};
		const result = await env.actions.deleteMarked(30);
		expect(result).toMatchObject({ deleted: 1, kept: 1, failed: [] });
		expect(env.backend.text(linked)).toBe("arrives");
		expect(env.backend.objects.has(markKeyOf(linked) ?? "")).toBe(false);
		expect(env.backend.objects.has(other)).toBe(false);
		expect(env.vault.listeners.size).toBe(0);
	});

	it("reads a note changed or renamed during the run, not only new ones", async () => {
		const env = setup({ "Note.md": "first draft" });
		const key = await markedFile(env, "edited", "edited.pdf", 45);
		const get = env.backend.getFresh.bind(env.backend);
		env.backend.getFresh = async (k) => {
			env.vault.sync("Note.md", `now links keyhole://main/${key}`);
			return get(k);
		};
		expect(await env.actions.deleteMarked(30)).toMatchObject({ deleted: 0, kept: 1 });
		expect(env.backend.text(key)).toBe("edited");
	});

	it("stops deleting when a note that arrives cannot be read", async () => {
		const env = setup({});
		const key = await markedFile(env, "one", "one.pdf", 45);
		const get = env.backend.getFresh.bind(env.backend);
		env.backend.getFresh = async (k) => {
			env.vault.unreadable.add("Broken.md");
			env.vault.sync("Broken.md", "?");
			return get(k);
		};
		const result = await env.actions.deleteMarked(30);
		expect(result.deleted).toBe(0);
		expect(result.failed).toHaveLength(1);
		expect(env.backend.text(key)).toBe("one");
		expect(env.vault.listeners.size).toBe(0);
	});

	it("stops listening when the run fails", async () => {
		const env = setup({ "Broken.md": "" });
		env.vault.unreadable.add("Broken.md");
		await markedFile(env, "one", "one.pdf", 45);
		await expect(env.actions.deleteMarked(30)).rejects.toThrow();
		expect(env.vault.listeners.size).toBe(0);
	});

	it("handles a few files at a time, tells its progress, and still reads each mark right before deleting", async () => {
		const env = setup({});
		const keys: string[] = [];
		for (let i = 0; i < 10; i++) keys.push(await markedFile(env, `file ${i}`, `f${i}.pdf`, 45));
		// Another device takes one mark back while the run is under way.
		const spared = keys[7] ?? "";
		let running = 0;
		let most = 0;
		const del = env.backend.delete.bind(env.backend);
		env.backend.delete = async (key) => {
			running++;
			most = Math.max(most, running);
			if (key === keys[0]) env.backend.objects.delete(markKeyOf(spared) ?? "");
			await settle();
			running--;
			return del(key);
		};
		const progress: [number, number][] = [];
		const result = await env.actions.deleteMarked(30, undefined, env.backend, "", (done, count) => progress.push([done, count]));
		expect(result.deleted).toBe(9);
		expect(env.backend.text(spared)).toBe("file 7");
		expect(most).toBeGreaterThan(1);
		expect(most).toBeLessThanOrEqual(4);
		expect(progress).toHaveLength(10);
		expect(progress.at(-1)).toEqual([10, 10]);
	});
});

describe("marking on this device", () => {
	it("is not undone by this device having shown the file before", async () => {
		const env = setup({});
		const key = await keyFor("seen", "seen.jpg");
		await env.backend.put(key, bytes("seen"));
		env.keeper.used(key);
		await settle();
		await env.actions.markForDeletion(key);
		await env.keeper.sweep();
		expect((await listMarks(env.backend, "")).map((m) => m.key)).toEqual([key]);
	});
});

describe("uploads with credentials that may not delete (no s3:DeleteObject)", () => {
	const denyDeletes = (backend: MemoryBackend) => {
		let attempts = 0;
		backend.delete = async () => {
			attempts++;
			throw Object.assign(new Error("forbidden"), { status: 403 });
		};
		return () => attempts;
	};
	const uploader = (env: ReturnType<typeof setup>) =>
		new Uploader({
			settings: () => env.settings,
			backend: () => env.backend,
			resolver: env.ctx.resolver,
			encryptionKey: async () => null,
		});

	it("upload without asking to delete anything when the file is not marked", async () => {
		const env = setup({});
		const attempts = denyDeletes(env.backend);
		const stored = await uploader(env).store(new File([bytes("fresh")], "a.txt", { type: "text/plain" }), "a.txt", false);
		expect(env.backend.text(stored.ref.key)).toBe("fresh");
		expect(attempts()).toBe(0);
	});

	it("still upload when the file is marked and the mark cannot be taken back", async () => {
		const env = setup({});
		const file = new File([bytes("again")], "a.txt", { type: "text/plain" });
		const first = await uploader(env).store(file, "a.txt", false);
		await env.actions.markForDeletion(first.ref.key);
		denyDeletes(env.backend);
		await expect(uploader(env).store(file, "a.txt", false)).resolves.toMatchObject({ ref: { key: first.ref.key } });
	});

	it("reuse a file that is not marked, and a marked file whose mark they take back with a kept mark", async () => {
		const env = setup({}, { dedupUploads: true });
		const first = await uploader(env).store(new File([bytes("dedup me")], "a.txt", { type: "text/plain" }), "a.txt", false);
		const attempts = denyDeletes(env.backend);
		const reused = await uploader(env).store(new File([bytes("dedup me")], "b.txt", { type: "text/plain" }), "b.txt", false);
		expect(reused.ref.key).toBe(first.ref.key);
		expect(attempts()).toBe(0);
		const markKey = markKeyOf(first.ref.key) ?? "";
		await env.backend.put(markKey, bytes("mark"));
		const again = await uploader(env).store(new File([bytes("dedup me")], "c.txt", { type: "text/plain" }), "c.txt", false);
		expect(again.ref.key).toBe(first.ref.key);
		expect(await markState(env.backend, markKey)).toBe("kept");
	});

	it("upload anew instead of reusing a marked file whose mark they can neither delete nor write over", async () => {
		const env = setup({}, { dedupUploads: true });
		const first = await uploader(env).store(new File([bytes("dedup me")], "a.txt", { type: "text/plain" }), "a.txt", false);
		const markKey = markKeyOf(first.ref.key) ?? "";
		await env.backend.put(markKey, bytes("mark"));
		denyDeletes(env.backend);
		env.backend.refuse = (op, key) => (op === "put" && key === markKey ? 403 : undefined);
		const fresh = await uploader(env).store(new File([bytes("dedup me")], "c.txt", { type: "text/plain" }), "c.txt", false);
		expect(fresh.ref.key).not.toBe(first.ref.key);
		expect(env.backend.text(fresh.ref.key)).toBe("dedup me");
	});
});

describe("deduplicating videos the phone hands out anew each time", () => {
	const box = (type: string, payload: string) => {
		const p = new TextEncoder().encode(payload);
		const out = new Uint8Array(8 + p.length);
		new DataView(out.buffer).setUint32(0, out.length);
		out.set(new TextEncoder().encode(type), 4);
		out.set(p, 8);
		return out;
	};
	const video = (moov: string) => new File([box("ftyp", "qt  "), box("mdat", "identical frames"), box("moov", moov)], "IMG_1238.MOV", { type: "video/quicktime" });

	it("links the stored video when only the container differs (store each file only once on)", async () => {
		const env = setup({}, { dedupUploads: true });
		const up = new Uploader({ settings: () => env.settings, backend: () => env.backend, resolver: env.ctx.resolver, encryptionKey: async () => null });
		const first = await up.store(video("exported 00:24"), "IMG_1238.MOV", false);
		const second = await up.store(video("exported 00:26, other"), "IMG_1238.MOV", false);
		expect(second.ref.key).toBe(first.ref.key);
		expect([...env.backend.objects.keys()].filter((k) => /\.mov$/i.test(k) && !k.includes("index/"))).toHaveLength(1);
	});

	it("uploads each copy when deduplication is off", async () => {
		const env = setup({}, { dedupUploads: false });
		const up = new Uploader({ settings: () => env.settings, backend: () => env.backend, resolver: env.ctx.resolver, encryptionKey: async () => null });
		const first = await up.store(video("exported 00:24"), "IMG_1238.MOV", false);
		const second = await up.store(video("exported 00:26, other"), "IMG_1238.MOV", false);
		expect(second.ref.key).not.toBe(first.ref.key);
	});
});

describe("uploads take marks back", () => {
	const uploader = (env: ReturnType<typeof setup>) =>
		new Uploader({
			settings: () => env.settings,
			backend: () => env.backend,
			resolver: env.ctx.resolver,
			encryptionKey: async () => null,
		});

	it("storing the same bytes again unmarks the file", async () => {
		const env = setup({});
		const file = new File([bytes("same bytes")], "doc.txt", { type: "text/plain" });
		const first = await uploader(env).store(file, "doc.txt", false);
		await env.actions.markForDeletion(first.ref.key);
		const again = await uploader(env).store(file, "doc.txt", false);
		expect(again.ref.key).toBe(first.ref.key);
		expect(await listMarks(env.backend, "")).toEqual([]);
	});

	it("reusing a marked file (store each file only once) unmarks it", async () => {
		const env = setup({}, { dedupUploads: true });
		const first = await uploader(env).store(new File([bytes("dedup me")], "a.txt", { type: "text/plain" }), "a.txt", false);
		await env.actions.markForDeletion(first.ref.key);
		const reused = await uploader(env).store(new File([bytes("dedup me")], "b.txt", { type: "text/plain" }), "b.txt", false);
		expect(reused.ref.key).toBe(first.ref.key);
		expect(await listMarks(env.backend, "")).toEqual([]);
	});
});

import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto";
import { ContentIndex, pointerKey } from "../src/dedup";
import { FileActions, type FilesContext } from "../src/files";
import { listMarks, markKeyOf, MarkKeeper } from "../src/marks";
import { DEFAULT_SETTINGS, type KeyholeSettings } from "../src/settings";
import { Uploader } from "../src/upload";
import { TFile } from "obsidian";
import { bytes, MemoryBackend } from "./memory-backend";

const DAY = 24 * 3600 * 1000;

/** A vault whose notes are text in a map. */
function fakeVault(notes: Record<string, string>) {
	const file = (path: string) => Object.assign(Object.create(TFile.prototype) as TFile, { path, extension: path.split(".").pop() ?? "" });
	const unreadable = new Set<string>();
	return {
		unreadable,
		getFiles: () => Object.keys(notes).map(file),
		getMarkdownFiles: () => Object.keys(notes).filter((p) => p.endsWith(".md")).map(file),
		cachedRead: async (f: { path: string }) => {
			if (unreadable.has(f.path)) throw new Error("cannot read");
			return notes[f.path] ?? "";
		},
	};
}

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

describe("uploads take marks back", () => {
	const uploader = (env: ReturnType<typeof setup>) =>
		new Uploader({
			app: {} as never,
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

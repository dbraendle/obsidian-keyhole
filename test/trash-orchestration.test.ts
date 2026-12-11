import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto";
import { ContentIndex, pointerKey } from "../src/dedup";
import { FileActions, type FilesContext } from "../src/files";
import { DEFAULT_SETTINGS, type KeyholeSettings } from "../src/settings";
import { TFile } from "obsidian";
import { TrashHealer } from "../src/trash";
import { bytes, MemoryBackend, SEED_ID, trashed } from "./memory-backend";

const TODAY = new Date().toISOString().slice(0, 10);

/** A vault whose notes are text in a map; `arrive` adds a note and tells the listeners, like a sync. */
function fakeVault(notes: Record<string, string>) {
	const listeners: ((file: unknown) => void)[] = [];
	const file = (path: string) => Object.assign(Object.create(TFile.prototype) as TFile, { path, extension: path.split(".").pop() ?? "" });
	const files = () => Object.keys(notes).map(file);
	const unreadable = new Set<string>();
	return {
		unreadable,
		getFiles: files,
		cachedRead: async (f: { path: string }) => {
			if (unreadable.has(f.path)) throw new Error("cannot read");
			return notes[f.path] ?? "";
		},
		on: (_name: string, cb: (file: unknown) => void) => {
			listeners.push(cb);
			return cb;
		},
		offref: (ref: (file: unknown) => void) => listeners.splice(listeners.indexOf(ref), 1),
		arrive: (path: string, text: string) => {
			notes[path] = text;
			for (const cb of [...listeners]) cb(file(path));
		},
	};
}

/** A FileActions on an in-memory storage, with a vault of notes given as text. */
function setup(notes: Record<string, string>, settings: Partial<KeyholeSettings> = {}) {
	const backend = new MemoryBackend();
	backend.serverTime = async () => Date.now();
	const s: KeyholeSettings = { ...DEFAULT_SETTINGS, keyPrefix: "", ...settings };
	const vault = fakeVault(notes);
	const ctx = {
		app: { vault },
		settings: () => s,
		backend: () => backend,
		resolver: { invalidate: async () => undefined },
		healer: new TrashHealer(() => backend, () => s.keyPrefix),
		saveSettings: async () => undefined,
		readKey: async () => {
			throw new Error("no key");
		},
		maxDeviceCopyBytes: () => Number.POSITIVE_INFINITY,
		canEncrypt: () => false,
	} as unknown as FilesContext;
	return { actions: new FileActions(ctx), backend, settings: s, notes, vault };
}

/** A key named after its content, as Keyhole uploads it. */
async function keyFor(content: string, name: string): Promise<string> {
	return `2026/11/${(await sha256Hex(new TextEncoder().encode(content))).slice(0, 16)}-${name}`;
}

const DAY = 24 * 3600 * 1000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);

describe("emptying the trash: by age only", () => {
	it("deletes only entries at least N days old, and never fewer than 30", async () => {
		const old = await keyFor("old", "old.pdf");
		const recent = await keyFor("recent", "recent.pdf");
		const fresh = await keyFor("fresh", "fresh.pdf");
		const { actions, backend } = setup({});
		await backend.put(trashed(`${daysAgo(45)}`, `${old}`, SEED_ID), bytes("old"));
		await backend.put(trashed(`${daysAgo(10)}`, `${recent}`, SEED_ID), bytes("recent"));
		await backend.put(trashed(`${TODAY}`, `${fresh}`, SEED_ID), bytes("fresh"));
		const result = await actions.emptyTrash(0); // asks for 0 days, gets 30
		expect(result.removed).toBe(1);
		expect(backend.objects.has(trashed(`${daysAgo(45)}`, `${old}`, SEED_ID))).toBe(false);
		expect(backend.text(trashed(`${daysAgo(10)}`, `${recent}`, SEED_ID))).toBe("recent");
		expect(backend.text(trashed(`${TODAY}`, `${fresh}`, SEED_ID))).toBe("fresh");
		expect((await actions.emptyTrash(60)).removed).toBe(0);
	});

	it("decides by age alone: an old copy goes even if a file is in place under its key", async () => {
		const key = await keyFor("photo", "photo.jpg");
		const { actions, backend } = setup({ "Note.md": `![p](keyhole://main/${key})` });
		await backend.put(key, bytes("photo"));
		await backend.put(trashed(`2026-10-01`, `${key}`, SEED_ID), bytes("photo"));
		await actions.emptyTrash(30);
		expect(backend.objects.has(trashed(`2026-10-01`, `${key}`, SEED_ID))).toBe(false);
		expect(backend.text(key)).toBe("photo");
	});

	it("first puts back a missing file a note here links (from its newest copy), then deletes the old copies", async () => {
		const key = await keyFor("linked", "linked.pdf");
		const { actions, backend } = setup({ "Note.md": `[l](keyhole://main/${key})` });
		await backend.put(trashed(`2026-09-01`, `${key}`, SEED_ID), bytes("linked"));
		await backend.put(trashed(`2026-10-01`, `${key}`, "000000002-seed0002"), bytes("linked"));
		const result = await actions.emptyTrash(30);
		expect(result.restored).toBe(1);
		expect(backend.text(key)).toBe("linked");
		expect((await actions.trashContents()).length).toBe(0);
	});

	it("keeps the copies of a linked file it could not put back", async () => {
		const key = await keyFor("stuck", "stuck.pdf");
		const { actions, backend } = setup({ "Note.md": `[s](keyhole://main/${key})` });
		await backend.put(trashed(`2026-10-01`, `${key}`, SEED_ID), bytes("stuck"));
		const put = backend.put.bind(backend);
		backend.put = async (k, data) => {
			if (k === key) throw new Error("quota exceeded");
			return put(k, data);
		};
		const result = await actions.emptyTrash(30);
		expect(backend.text(trashed(`2026-10-01`, `${key}`, SEED_ID))).toBe("stuck");
		expect(result.kept.join(" ")).toContain(key);
		expect(result.removed).toBe(0);
	});

	it("reads links in YAML, any text file whatever the case of its extension, and large NDJSON", async () => {
		const yaml = await keyFor("a", "a.pdf");
		const csv = await keyFor("sheet", "sheet.pdf");
		const ndjson = await keyFor("export", "export.pdf");
		// Larger than the 5 MB an earlier filter skipped, with the link at the end.
		const filler = `{"row":"${"x".repeat(1000)}"}\n`.repeat(6 * 1024);
		const { actions, backend } = setup({
			"data.yaml": `file: keyhole://main/${yaml}\n`,
			"DATA.CSV": `x;keyhole://main/${csv};y`,
			"nb.ipynb": "{}",
			"dump.ndjson": `${filler}{"file":"keyhole://main/${ndjson}"}\n`,
		});
		for (const [k, v] of [[yaml, "a"], [csv, "sheet"], [ndjson, "export"]] as const) await backend.put(trashed(`2026-10-01`, `${k}`, SEED_ID), bytes(v));
		expect((await actions.emptyTrash(30)).restored).toBe(3);
		expect(backend.text(yaml)).toBe("a");
		expect(backend.text(csv)).toBe("sheet");
		expect(backend.text(ndjson)).toBe("export");
	});

	it("stops before deleting anything when a note cannot be read", async () => {
		const key = await keyFor("one", "one.pdf");
		const { actions, backend, vault } = setup({ "Broken.md": "" });
		vault.unreadable.add("Broken.md");
		await backend.put(trashed(`2026-10-01`, `${key}`, SEED_ID), bytes("one"));
		await expect(actions.emptyTrash(30)).rejects.toThrow();
		expect(backend.text(trashed(`2026-10-01`, `${key}`, SEED_ID))).toBe("one");
	});

	it("keeps the only copy when putting back hits a conflict but the file is not there (a folder in the way)", async () => {
		const key = await keyFor("only", "only.pdf");
		const trashKey = trashed(`2026-10-01`, `${key}`, SEED_ID);
		const { actions, backend } = setup({ "Note.md": `[o](keyhole://main/${key})` });
		await backend.put(trashKey, bytes("only"));
		await backend.put(`${key}/inner.txt`, bytes("x")); // a folder named like the file
		backend.move = async () => {
			throw Object.assign(new Error("conflict"), { status: 409 });
		};
		const result = await actions.emptyTrash(30);
		expect(backend.text(trashKey)).toBe("only");
		expect(result.removed).toBe(0);
		expect(result.kept.join(" ")).toContain(key);
	});

	it("deletes nothing when the storage does not tell its time", async () => {
		const key = await keyFor("old", "old.pdf");
		const { actions, backend } = setup({});
		backend.serverTime = async () => null;
		await backend.put(trashed(`2026-10-01`, `${key}`, SEED_ID), bytes("old"));
		await expect(actions.emptyTrash(30)).rejects.toThrow();
		expect(backend.text(trashed(`2026-10-01`, `${key}`, SEED_ID))).toBe("old");
	});

	it("never takes an upload for a trash entry, whatever the prefix (a 0.11 vault under team/trash/<day>/<id>/team/)", async () => {
		const { actions, backend } = setup({}, { keyPrefix: "team/" });
		const key = await keyFor("b", "b.jpg");
		// Vault B (0.11, no checks) uploads with the prefix "team/trash/2026-10-01/000000001-seed0001/team/".
		const foreign = `team/trash/2026-10-01/${SEED_ID}/team/${key}`;
		await backend.put(foreign, bytes("b"));
		const own = trashed(`2026-10-01`, `team/${await keyFor("a", "a.jpg")}`, "000000002-seed0002");
		await backend.put(own, bytes("a"));
		expect((await actions.trashContents()).map((e) => e.key)).toEqual([own]);
		await actions.emptyTrash(30);
		expect(backend.text(foreign)).toBe("b");
		expect(backend.objects.has(own)).toBe(false);
		// Self-healing leaves it alone too: vault A's note linking team/<key> does not take B's file.
		const healer = new TrashHealer(() => backend, () => "team/");
		expect(await healer.restore(`team/${key}`)).toBe(false);
		expect(backend.text(foreign)).toBe("b");
	});

	it("moves nothing to the trash when the storage does not tell its time", async () => {
		const key = await keyFor("keep", "keep.pdf");
		const { actions, backend } = setup({});
		await backend.put(key, bytes("keep"));
		backend.serverTime = async () => null;
		await expect(actions.removeFromStorage(key)).rejects.toThrow();
		expect(backend.text(key)).toBe("keep");
	});

	it("empties the storage the dialog listed, even if the settings switch storage meanwhile", async () => {
		const key = await keyFor("old", "old.pdf");
		const { actions, backend } = setup({});
		const other = new MemoryBackend();
		other.serverTime = async () => Date.now();
		const inTrash = trashed(`2026-10-01`, `${key}`, SEED_ID);
		await backend.put(inTrash, bytes("A"));
		await other.put(inTrash, bytes("B"));
		await actions.emptyTrash(30, new Set([inTrash]), backend, "");
		expect(backend.objects.has(inTrash)).toBe(false);
		expect(other.text(inTrash)).toBe("B");
	});

	it("deletes only the entries that were confirmed", async () => {
		const one = await keyFor("one", "one.pdf");
		const two = await keyFor("two", "two.pdf");
		const { actions, backend } = setup({});
		await backend.put(trashed(`2026-10-01`, `${one}`, SEED_ID), bytes("one"));
		await backend.put(trashed(`2026-10-01`, `${two}`, SEED_ID), bytes("two"));
		const result = await actions.emptyTrash(30, new Set([trashed(`2026-10-01`, `${one}`, SEED_ID)]));
		expect(result.removed).toBe(1);
		expect(backend.text(trashed(`2026-10-01`, `${two}`, SEED_ID))).toBe("two");
	});

	it("drops pointers of files that exist nowhere, but not fresh ones and not ones whose file still exists", async () => {
		const linked = await keyFor("a", "a.pdf");
		const loose = await keyFor("b", "b.pdf");
		const young = await keyFor("c", "c.pdf");
		const { actions, backend } = setup({ "Note.md": `[a](keyhole://main/${linked})` });
		const index = new ContentIndex(() => backend, () => "");
		await backend.put(trashed(`2026-10-01`, `${linked}`, SEED_ID), bytes("a"));
		await backend.put(trashed(`2026-10-01`, `${loose}`, SEED_ID), bytes("b"));
		await index.remember("1".repeat(64), linked, null);
		await index.remember("2".repeat(64), loose, null);
		backend.now = Date.now(); // a pointer written just now, for a file the listing does not show (yet)
		await index.remember("3".repeat(64), young, null);
		await actions.emptyTrash(30);
		expect(backend.text(linked)).toBe("a"); // put back
		expect(backend.objects.has(pointerKey("", "1".repeat(64), linked))).toBe(true);
		expect(backend.objects.has(pointerKey("", "2".repeat(64), loose))).toBe(false);
		expect(backend.objects.has(pointerKey("", "3".repeat(64), young))).toBe(true);
	});
});

describe("self-healing from the trash", () => {
	it("brings back the later copy of the same day", async () => {
		const key = await keyFor("v2", "doc.pdf");
		const { backend } = setup({});
		await backend.put(trashed(`${TODAY}`, `${key}`, SEED_ID), bytes("v1"));
		await backend.put(trashed(`${TODAY}`, `${key}`, "000000002-seed0002"), bytes("v2"));
		const healer = new TrashHealer(() => backend, () => "");
		expect(await healer.restore(key)).toBe(true);
		expect(backend.text(key)).toBe("v2");
	});
});

describe("removing", () => {
	it("treats a file that is already gone as removed", async () => {
		const { actions } = setup({});
		await expect(actions.removeFromStorage(await keyFor("x", "x.pdf"))).resolves.toBeUndefined();
	});

	it("leaves files alone that Keyhole did not upload (hand-written keys)", async () => {
		const { actions, backend } = setup({});
		await backend.put("notes/readme.txt", bytes("mine"));
		await expect(actions.removeFromStorage("notes/readme.txt")).rejects.toThrow();
		expect(backend.text("notes/readme.txt")).toBe("mine");
	});

	it("never deletes for good: removing always ends in the trash, and the pointer stays", async () => {
		const key = await keyFor("c", "c.pdf");
		const { actions, backend } = setup({});
		await backend.put(key, bytes("c"));
		await new ContentIndex(() => backend, () => "").remember("3".repeat(64), key, null);
		await actions.removeFromStorage(key);
		expect(backend.objects.has(key)).toBe(false);
		expect([...backend.objects.keys()].some((k) => k.startsWith("trash/") && k.endsWith(`-${key.split("/").pop() ?? ""}`))).toBe(true);
		expect(backend.objects.has(pointerKey("", "3".repeat(64), key))).toBe(true);
	});
});

describe("clean-up (Codex regression, fourth pass)", () => {
	it("clean-up does not remove a file re-linked while it waited for arriving notes", async () => {
		const key = await keyFor("relinked", "relinked.pdf");
		const { actions, backend, vault } = setup({});
		await backend.put(key, bytes("relinked"));
		// The link arrives during the removal attempt itself is covered by quiet(); here it
		// arrives as a note before the removal: the file must stay.
		vault.arrive("New.md", `![r](keyhole://main/${key})`);
		const linked = new Set<string>();
		await actions.watchingLinks(linked, async (watch) => {
			vault.arrive("New.md", `![r](keyhole://main/${key})`);
			expect(watch.quiet()).toBe(false); // still being read: nothing may be removed now
			await watch.settled();
			expect(linked.has(key)).toBe(true);
		});
		expect(backend.text(key)).toBe("relinked");
	});
});

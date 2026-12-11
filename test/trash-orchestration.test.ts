import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto";
import { ContentIndex, pointerKey } from "../src/dedup";
import { FileActions, type FilesContext } from "../src/files";
import { DEFAULT_SETTINGS, type KeyholeSettings } from "../src/settings";
import { TFile } from "obsidian";
import { TrashHealer } from "../src/trash";
import { bytes, MemoryBackend, SEED_ID } from "./memory-backend";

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

describe("emptying the trash (Codex review, round 2)", () => {
	it("keeps the last copy when another device moves the file into it meanwhile", async () => {
		const key = await keyFor("report", "report.pdf");
		const { actions, backend } = setup({ "Note.md": `![r](keyhole://main/${key})` });
		await backend.put(key, bytes("report"));
		await backend.put(`trash/2026-10-01/${SEED_ID}/${key}`, bytes("report"));
		// Right after this device listed the storage, another device moves the file into the
		// identical trash copy (the server drops the source, 204).
		const list = backend.list.bind(backend);
		let listed = false;
		backend.list = async (prefix) => {
			const out = await list(prefix);
			if (prefix === "" && !listed) {
				listed = true;
				await backend.delete(key);
			}
			return out;
		};
		await actions.emptyTrash(0);
		expect(backend.text(`trash/2026-10-01/${SEED_ID}/${key}`)).toBe("report");
	});

	it("keeps a linked trash copy when the file in place is not what its name says", async () => {
		const key = await keyFor("good bytes", "photo.jpg");
		const { actions, backend } = setup({ "Note.md": `![p](keyhole://main/${key})` });
		await backend.put(key, bytes("BAD  bytes")); // same length, different content
		await backend.put(`trash/2026-10-01/${SEED_ID}/${key}`, bytes("good bytes"));
		const result = await actions.emptyTrash(0);
		expect(backend.text(`trash/2026-10-01/${SEED_ID}/${key}`)).toBe("good bytes");
		expect(result.kept.join(" ")).toContain(key);
	});

	it("removes a leftover once the file in place is provably the same", async () => {
		const key = await keyFor("photo", "photo.jpg");
		const { actions, backend } = setup({ "Note.md": `![p](keyhole://main/${key})` });
		await backend.put(key, bytes("photo"));
		await backend.put(`trash/2026-10-01/${SEED_ID}/${key}`, bytes("photo"));
		await actions.emptyTrash(0);
		expect(backend.objects.has(`trash/2026-10-01/${SEED_ID}/${key}`)).toBe(false);
		expect(backend.text(key)).toBe("photo");
	});

	it("finds links in YAML too, and drops the pointer only when the file is gone for good", async () => {
		const linked = await keyFor("a", "a.pdf");
		const loose = await keyFor("b", "b.pdf");
		const { actions, backend } = setup({ "data.yaml": `file: keyhole://main/${linked}\n` });
		const index = new ContentIndex(() => backend, () => "");
		await backend.put(`trash/2026-10-01/${SEED_ID}/${linked}`, bytes("a"));
		await backend.put(`trash/2026-10-01/${SEED_ID}/${loose}`, bytes("b"));
		await index.remember("1".repeat(64), linked, null);
		await index.remember("2".repeat(64), loose, null);
		await actions.emptyTrash(0);
		expect(backend.text(linked)).toBe("a"); // put back
		expect(backend.objects.has(`trash/2026-10-01/${SEED_ID}/${loose}`)).toBe(false);
		expect(backend.objects.has(pointerKey("", "2".repeat(64), loose))).toBe(false);
		expect(backend.objects.has(pointerKey("", "1".repeat(64), linked))).toBe(true);
	});

	it("brings back the later copy of the same day", async () => {
		const key = await keyFor("v2", "doc.pdf");
		const { backend } = setup({});
		await backend.put(`trash/${TODAY}/${SEED_ID}/${key}`, bytes("v1"));
		await backend.put(`trash/${TODAY}/000000002-seed0002/${key}`, bytes("v2"));
		const healer = new TrashHealer(() => backend, () => "");
		expect(await healer.restore(key)).toBe(true);
		expect(backend.text(key)).toBe("v2");
	});
});

describe("removing", () => {
	it("treats a file that is already gone as removed", async () => {
		const { actions } = setup({});
		await expect(actions.removeFromStorage(await keyFor("x", "x.pdf"))).resolves.toEqual([]);
	});

	it("reports pointers it could not remove when deleting without the trash", async () => {
		const key = await keyFor("c", "c.pdf");
		const { actions, backend } = setup({}, { trashEnabled: false });
		await backend.put(key, bytes("c"));
		await new ContentIndex(() => backend, () => "").remember("3".repeat(64), key, null);
		const del = backend.delete.bind(backend);
		backend.delete = async (k) => {
			if (k.startsWith("index/")) throw new Error("denied");
			return del(k);
		};
		expect(await actions.removeFromStorage(key)).toEqual([pointerKey("", "3".repeat(64), key)]);
	});
});

describe("emptying on copy-only storage", () => {
	it("puts a linked file back in the first run and removes the leftover copy in the next", async () => {
		const key = await keyFor("linked", "linked.pdf");
		const { actions, backend } = setup({ "Note.md": `[l](keyhole://main/${key})` });
		await backend.put(`trash/2026-10-01/${SEED_ID}/${key}`, bytes("linked"));
		expect((await actions.emptyTrash(0)).restored).toBe(1);
		expect(backend.text(key)).toBe("linked");
		await actions.emptyTrash(0);
		expect((await actions.trashContents()).length).toBe(0);
		expect(backend.text(key)).toBe("linked");
	});

	it("never deletes the key a file was just put back from (Codex regression)", async () => {
		const key = await keyFor("moved", "moved.pdf");
		const trashKey = `trash/2026-10-01/${SEED_ID}/${key}`;
		const { actions, backend } = setup({ "Note.md": `[m](keyhole://main/${key})` });
		await backend.put(trashKey, bytes("moved"));
		// An atomic move back; right after it, another device moves the file into the same key again.
		backend.move = async (from, to) => {
			await backend.put(to, await backend.get(from));
			await backend.delete(from);
			if (from === trashKey) {
				await backend.put(trashKey, await backend.get(to));
				await backend.delete(to);
			}
			return true;
		};
		await actions.emptyTrash(0);
		expect(backend.text(trashKey)).toBe("moved");
	});
});

describe("links that arrive while emptying (Kimi review)", () => {
	it("spares a file whose link syncs in between two deletions", async () => {
		const first = await keyFor("first", "first.pdf");
		const second = await keyFor("second", "second.pdf");
		const { actions, backend, vault } = setup({});
		await backend.put(`trash/2026-10-01/${SEED_ID}/${first}`, bytes("first"));
		await backend.put(`trash/2026-10-01/${SEED_ID}/${second}`, bytes("second"));
		// The note linking the second file arrives right after the first deletion.
		const del = backend.delete.bind(backend);
		backend.delete = async (key) => {
			await del(key);
			if (key.endsWith(first)) {
				vault.arrive("Later.md", `![s](keyhole://main/${second})`);
				await new Promise((r) => setTimeout(r, 0));
			}
		};
		await actions.emptyTrash(0);
		expect(backend.objects.has(`trash/2026-10-01/${SEED_ID}/${first}`)).toBe(false);
		expect(backend.text(`trash/2026-10-01/${SEED_ID}/${second}`)).toBe("second");
	});

	it("reads links in any text file, whatever the case of its extension", async () => {
		const key = await keyFor("sheet", "sheet.pdf");
		const { actions, backend } = setup({ "DATA.CSV": `x;keyhole://main/${key};y`, "nb.ipynb": "{}" });
		await backend.put(`trash/2026-10-01/${SEED_ID}/${key}`, bytes("sheet"));
		await actions.emptyTrash(0);
		expect(backend.text(key)).toBe("sheet");
	});
});

describe("a note that arrives but cannot be read (Codex regression, second pass)", () => {
	it("stops emptying instead of deleting without it", async () => {
		const first = await keyFor("one", "one.pdf");
		const second = await keyFor("two", "two.pdf");
		const { actions, backend, vault } = setup({});
		await backend.put(`trash/2026-10-01/${SEED_ID}/${first}`, bytes("one"));
		await backend.put(`trash/2026-10-01/${SEED_ID}/${second}`, bytes("two"));
		const del = backend.delete.bind(backend);
		backend.delete = async (key) => {
			await del(key);
			if (key.endsWith(first)) {
				vault.unreadable.add("Broken.md");
				vault.arrive("Broken.md", `![t](keyhole://main/${second})`);
			}
		};
		await expect(actions.emptyTrash(0)).rejects.toThrow();
		expect(backend.text(`trash/2026-10-01/${SEED_ID}/${second}`)).toBe("two");
	});
});

describe("Codex regression, third pass", () => {
	it("reads large files of any text format (NDJSON) for links", async () => {
		const key = await keyFor("export", "export.pdf");
		// Really larger than the 5 MB an earlier filter skipped, with the link at the end.
		const filler = `{"row":"${"x".repeat(1000)}"}\n`.repeat(6 * 1024);
		const { actions, backend } = setup({ "dump.ndjson": `${filler}{"file":"keyhole://main/${key}"}\n` });
		await backend.put(`trash/2026-10-01/${SEED_ID}/${key}`, bytes("export"));
		await actions.emptyTrash(0);
		expect(backend.text(key)).toBe("export");
	});

	it("keeps a copy whose link arrives while another copy is being checked", async () => {
		const checkedKey = await keyFor("checked", "checked.pdf");
		const lateKey = await keyFor("late", "late.pdf");
		const { actions, backend, vault } = setup({});
		await backend.put(checkedKey, bytes("checked")); // in place: its copy is a leftover and gets checked
		await backend.put(`trash/2026-10-01/${SEED_ID}/${checkedKey}`, bytes("checked"));
		await backend.put(`trash/2026-10-01/${SEED_ID}/${lateKey}`, bytes("late"));
		// While the storage is asked about the first file, a note linking the second one arrives.
		const list = backend.list.bind(backend);
		backend.list = async (prefix) => {
			if (prefix === checkedKey) vault.arrive("Late.md", `![l](keyhole://main/${lateKey})`);
			return list(prefix);
		};
		await actions.emptyTrash(0);
		expect(backend.text(`trash/2026-10-01/${SEED_ID}/${lateKey}`)).toBe("late");
	});
});

describe("Codex regression, fourth pass", () => {
	it("never deletes a key another device may be moving a file into (today's folder)", async () => {
		const key = await keyFor("fresh", "fresh.pdf");
		const { actions, backend } = setup({});
		const todayKey = `trash/${TODAY}/${SEED_ID}/${key}`;
		await backend.put(todayKey, bytes("fresh"));
		await actions.emptyTrash(0);
		expect(backend.text(todayKey)).toBe("fresh");
	});

	it("clean-up does not remove a file re-linked while it waited for arriving notes", async () => {
		const key = await keyFor("relinked", "relinked.pdf");
		const { actions, backend, vault } = setup({}, { trashEnabled: false });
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

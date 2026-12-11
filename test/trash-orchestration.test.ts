import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto";
import { ContentIndex, pointerKey } from "../src/dedup";
import { FileActions, type FilesContext } from "../src/files";
import { DEFAULT_SETTINGS, type KeyholeSettings } from "../src/settings";
import { TrashHealer } from "../src/trash";
import { bytes, MemoryBackend } from "./memory-backend";

const TODAY = new Date().toISOString().slice(0, 10);

/** A FileActions on an in-memory storage, with a vault of notes given as text. */
function setup(notes: Record<string, string>, settings: Partial<KeyholeSettings> = {}) {
	const backend = new MemoryBackend();
	const s: KeyholeSettings = { ...DEFAULT_SETTINGS, keyPrefix: "", trashPrefixes: [], ...settings };
	const files = Object.keys(notes).map((path) => ({ path, extension: path.split(".").pop() ?? "" }));
	const ctx = {
		app: { vault: { getFiles: () => files, cachedRead: async (f: { path: string }) => notes[f.path] ?? "" } },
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
	return { actions: new FileActions(ctx), backend, settings: s, notes };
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
		await backend.put(`trash/2026-10-01/${key}`, bytes("report"));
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
		expect(backend.text(`trash/2026-10-01/${key}`)).toBe("report");
	});

	it("keeps a linked trash copy when the file in place is not what its name says", async () => {
		const key = await keyFor("good bytes", "photo.jpg");
		const { actions, backend } = setup({ "Note.md": `![p](keyhole://main/${key})` });
		await backend.put(key, bytes("BAD  bytes")); // same length, different content
		await backend.put(`trash/2026-10-01/${key}`, bytes("good bytes"));
		const result = await actions.emptyTrash(0);
		expect(backend.text(`trash/2026-10-01/${key}`)).toBe("good bytes");
		expect(result.kept.join(" ")).toContain(key);
	});

	it("removes a leftover once the file in place is provably the same", async () => {
		const key = await keyFor("photo", "photo.jpg");
		const { actions, backend } = setup({ "Note.md": `![p](keyhole://main/${key})` });
		await backend.put(key, bytes("photo"));
		await backend.put(`trash/2026-10-01/${key}`, bytes("photo"));
		await actions.emptyTrash(0);
		expect(backend.objects.has(`trash/2026-10-01/${key}`)).toBe(false);
		expect(backend.text(key)).toBe("photo");
	});

	it("finds links in YAML too, and drops the pointer only when the file is gone for good", async () => {
		const linked = await keyFor("a", "a.pdf");
		const loose = await keyFor("b", "b.pdf");
		const { actions, backend } = setup({ "data.yaml": `file: keyhole://main/${linked}\n` });
		const index = new ContentIndex(() => backend, () => "");
		await backend.put(`trash/2026-10-01/${linked}`, bytes("a"));
		await backend.put(`trash/2026-10-01/${loose}`, bytes("b"));
		await index.remember("1".repeat(64), linked, null);
		await index.remember("2".repeat(64), loose, null);
		await actions.emptyTrash(0);
		expect(backend.text(linked)).toBe("a"); // put back
		expect(backend.objects.has(`trash/2026-10-01/${loose}`)).toBe(false);
		expect(backend.objects.has(pointerKey("", "2".repeat(64), loose))).toBe(false);
		expect(backend.objects.has(pointerKey("", "1".repeat(64), linked))).toBe(true);
	});

	it("brings back the copy from the later folder of the same day", async () => {
		const key = await keyFor("v2", "doc.pdf");
		const { backend } = setup({});
		await backend.put(`trash/${TODAY}/${key}`, bytes("v1"));
		await backend.put(`trash/${TODAY}.2/${key}`, bytes("v2"));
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
	it("empties the trash in one run, also the copy a linked file was put back from", async () => {
		const key = await keyFor("linked", "linked.pdf");
		const { actions, backend } = setup({ "Note.md": `[l](keyhole://main/${key})` });
		await backend.put(`trash/2026-10-01/${key}`, bytes("linked"));
		const result = await actions.emptyTrash(0);
		expect(result.restored).toBe(1);
		expect(backend.text(key)).toBe("linked");
		expect((await actions.trashContents()).length).toBe(0);
	});
});

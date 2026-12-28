import { beforeAll, describe, expect, it, vi } from "vitest";
import { MarkdownView, TFile, type App, type Editor } from "obsidian";
import { Attacher, saveLocal } from "../src/attach";
import { contentId, ContentIndex, pointerId } from "../src/dedup";
import { decrypt, encryptedSize, generateVaultKey } from "../src/e2e/format";
import { sha256Hex } from "../src/crypto";
import { Migrator } from "../src/migrate";
import { changedRange, mentionsFile } from "../src/migrate-rules";
import { DEFAULT_SETTINGS, type KeyholeSettings } from "../src/settings";
import { confirmStored, Uploader } from "../src/upload";
import { bytes, MemoryBackend } from "./memory-backend";

beforeAll(() => {
	// Notices hide themselves with window.setTimeout.
	vi.stubGlobal("window", globalThis);
});

/** An editor over a string, with a cursor, as much of Obsidian's Editor as Keyhole uses. */
function fakeEditor(initial: string) {
	let value = initial;
	let cursor = initial.length;
	const posOf = (offset: number) => {
		const before = value.slice(0, offset).split("\n");
		return { line: before.length - 1, ch: (before[before.length - 1] ?? "").length };
	};
	const offsetOf = (pos: { line: number; ch: number }) =>
		value.split("\n").slice(0, pos.line).reduce((sum, l) => sum + l.length + 1, 0) + pos.ch;
	const editor = {
		getValue: () => value,
		getCursor: () => posOf(cursor),
		getLine: (n: number) => value.split("\n")[n] ?? "",
		offsetToPos: posOf,
		posToOffset: offsetOf,
		replaceSelection(text: string) {
			value = value.slice(0, cursor) + text + value.slice(cursor);
			cursor += text.length;
		},
		replaceRange(text: string, from: { line: number; ch: number }, to: { line: number; ch: number }) {
			const a = offsetOf(from);
			const b = offsetOf(to);
			value = value.slice(0, a) + text + value.slice(b);
			if (cursor >= b) cursor += text.length - (b - a);
		},
		/** Types into the note, as the user keeps writing while the upload runs. */
		type(text: string) {
			editor.replaceSelection(text);
		},
	};
	return editor;
}

/**
 * A vault in memory: notes as text, attachments as bytes, Obsidian's trash, and the parts of
 * the link index, file manager and workspace that the move uses. Notes with an open editor
 * reach the disk only when the editor saves, like in Obsidian.
 */
function fakeApp(notes: Record<string, string>) {
	const binaries = new Map<string, ArrayBuffer>();
	const trashed: { path: string; data: ArrayBuffer | undefined; noteOnDisk: Record<string, string> }[] = [];
	const files = new Map<string, TFile>();
	const fileOf = (path: string): TFile => {
		let file = files.get(path);
		if (!file) {
			const name = path.split("/").pop() ?? path;
			const dot = name.lastIndexOf(".");
			file = Object.assign(Object.create(TFile.prototype) as TFile, {
				path,
				name,
				basename: dot > 0 ? name.slice(0, dot) : name,
				extension: dot > 0 ? name.slice(dot + 1) : "",
				stat: { size: 0, ctime: 0, mtime: 0 },
			});
			files.set(path, file);
		}
		if (binaries.has(path)) file.stat.size = binaries.get(path)?.byteLength ?? 0;
		return file;
	};
	const existing = (path: string) => path in notes || binaries.has(path);
	const embedsIn = (text: string) =>
		[...text.matchAll(/!\[\[([^\]|]+)(\|[^\]]*)?\]\]/g)].map((m) => ({
			link: m[1] ?? "",
			original: m[0],
			position: { start: { offset: m.index ?? 0 }, end: { offset: (m.index ?? 0) + m[0].length } },
		}));
	const byName = (link: string) => [...binaries.keys()].find((p) => p === link || p.endsWith(`/${link}`));
	const leaves: { view: MarkdownView }[] = [];

	const app = {
		vault: {
			getAbstractFileByPath: (path: string) => (existing(path) ? fileOf(path) : null),
			getFiles: () => [...Object.keys(notes), ...binaries.keys()].map(fileOf),
			read: async (f: TFile) => notes[f.path] ?? "",
			cachedRead: async (f: TFile) => notes[f.path] ?? "",
			readBinary: async (f: TFile) => binaries.get(f.path) ?? new ArrayBuffer(0),
			process: async (f: TFile, fn: (text: string) => string) => {
				notes[f.path] = fn(notes[f.path] ?? "");
				return notes[f.path];
			},
			createBinary: async (path: string, data: ArrayBuffer) => {
				if (existing(path)) throw new Error("exists");
				binaries.set(path, data.slice(0));
				return fileOf(path);
			},
			appendBinary: async (f: TFile, data: ArrayBuffer) => {
				const old = new Uint8Array(binaries.get(f.path) ?? new ArrayBuffer(0));
				const next = new Uint8Array(old.length + data.byteLength);
				next.set(old);
				next.set(new Uint8Array(data), old.length);
				binaries.set(f.path, next.buffer);
			},
		},
		fileManager: {
			getAvailablePathForAttachment: async (name: string) => {
				const dot = name.lastIndexOf(".");
				let path = `attachments/${name}`;
				for (let i = 1; existing(path); i++) path = `attachments/${name.slice(0, dot)} ${i}${name.slice(dot)}`;
				return path;
			},
			generateMarkdownLink: (file: TFile) => `[[${file.name}]]`,
			trashFile: async (file: TFile) => {
				trashed.push({ path: file.path, data: binaries.get(file.path), noteOnDisk: { ...notes } });
				binaries.delete(file.path);
				return true;
			},
		},
		metadataCache: {
			get resolvedLinks() {
				const out: Record<string, Record<string, number>> = {};
				for (const [path, text] of Object.entries(notes)) {
					out[path] = {};
					for (const e of embedsIn(text)) {
						const target = byName(e.link);
						if (target) out[path][target] = (out[path][target] ?? 0) + 1;
					}
				}
				return out;
			},
			getFileCache: (f: TFile) => ({ embeds: embedsIn(notes[f.path] ?? "") }),
			getFirstLinkpathDest: (link: string) => {
				const target = byName(link);
				return target ? fileOf(target) : null;
			},
		},
		workspace: {
			iterateAllLeaves: (cb: (leaf: { view: MarkdownView }) => void) => leaves.forEach(cb),
		},
	};

	/**
	 * Opens the note in an editor; saving writes the editor's text to the note. In Reading view
	 * ("preview") the view saves its own copy of the text, as Obsidian does: edits made through
	 * its editor never reach the file. `saves: false` is a view whose save does not arrive.
	 */
	const open = (path: string, { mode = "source", saves = true }: { mode?: "source" | "preview"; saves?: boolean } = {}) => {
		const editor = fakeEditor(notes[path] ?? "");
		const data = notes[path] ?? "";
		const view = Object.assign(Object.create(MarkdownView.prototype) as MarkdownView, {
			file: fileOf(path),
			editor: editor as unknown as Editor,
			getMode: () => mode,
			save: async () => {
				if (saves) notes[path] = mode === "source" ? editor.getValue() : data;
			},
		});
		leaves.push({ view });
		return editor;
	};

	return { app: app as unknown as App, notes, binaries, trashed, fileOf, open };
}

function setup(notes: Record<string, string>, settings: Partial<KeyholeSettings> = {}, vaultKey: Uint8Array<ArrayBuffer> | null = null) {
	const env = fakeApp(notes);
	const backend = new MemoryBackend();
	const s: KeyholeSettings = { ...DEFAULT_SETTINGS, keyPrefix: "", ...settings };
	const uploader = new Uploader({
		settings: () => s,
		backend: () => backend,
		resolver: { prime: async () => undefined } as never,
		encryptionKey: async () => vaultKey,
	});
	const migrator = new Migrator({ app: env.app, settings: () => s, uploader });
	let settled = 0;
	const attacher = new Attacher({ app: env.app, settings: () => s, migrator, onSettled: () => settled++ });
	return { ...env, backend, settings: s, uploader, migrator, attacher, settled: () => settled };
}

const pdf = (text = "%PDF-1.7 a document", name = "doc.pdf") => new File([bytes(text)], name, { type: "application/pdf" });
const KEYHOLE_EMBED = /!\[doc\.pdf\]\(keyhole:\/\/main\/(\d{4}\/\d{2}\/[0-9a-f]{16}-doc\.pdf)\)/;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("pasting, dropping or picking a file: into the vault first", () => {
	it("saves it locally, links it, uploads it and only then switches the link and trashes the local copy", async () => {
		const env = setup({ "Note.md": "Hello" });
		const editor = env.open("Note.md");
		await env.attacher.attach([pdf()], editor as unknown as Editor, env.fileOf("Note.md"));

		const key = KEYHOLE_EMBED.exec(editor.getValue())?.[1];
		expect(key).toBeDefined();
		expect(editor.getValue()).toBe(`Hello\n![doc.pdf](keyhole://main/${key})\n`);
		expect(env.backend.text(key ?? "")).toBe("%PDF-1.7 a document");
		// The local copy went to the trash, and only after the note on disk carried the new link.
		expect(env.trashed.map((t) => t.path)).toEqual(["attachments/doc.pdf"]);
		expect(env.trashed[0]?.noteOnDisk["Note.md"]).toContain(`keyhole://main/${key}`);
		expect(env.binaries.size).toBe(0);
		expect(env.migrator.busy.size).toBe(0);
		expect(env.settled()).toBe(1);
	});

	it("leaves a working local attachment in the note while the upload runs (what is left if the app is closed)", async () => {
		const env = setup({ "Note.md": "" });
		let putCalled = false;
		env.backend.put = () => {
			putCalled = true;
			return new Promise<void>(() => undefined); // never finishes: the app is closed meanwhile
		};
		const editor = env.open("Note.md");
		void env.attacher.attach([pdf("a large video", "clip.mp4")], editor as unknown as Editor, env.fileOf("Note.md"));
		while (!putCalled) await settle();

		expect(editor.getValue()).toBe("![[clip.mp4]]\n");
		// Saved before the upload started: on disk even if the app is killed now.
		expect(env.notes["Note.md"]).toBe("![[clip.mp4]]\n");
		expect(new TextDecoder().decode(env.binaries.get("attachments/clip.mp4"))).toBe("a large video");
		expect(env.trashed).toEqual([]);
		// The hint bar does not offer to move a file that is being uploaded.
		expect(env.migrator.countLocalAttachments(env.fileOf("Note.md"))).toBe(0);
		expect(env.migrator.movable()).toEqual([]);
	});

	it("keeps the local attachment when the upload fails, and moving it later works", async () => {
		const env = setup({ "Note.md": "Text\n" });
		env.backend.fail = true;
		const editor = env.open("Note.md");
		await env.attacher.attach([pdf()], editor as unknown as Editor, env.fileOf("Note.md"));

		expect(editor.getValue()).toBe("Text\n![[doc.pdf]]\n");
		expect(env.binaries.has("attachments/doc.pdf")).toBe(true);
		expect(env.trashed).toEqual([]);
		expect(env.migrator.busy.size).toBe(0);

		// Back online: the hint bar offers it, and "move" uploads it like any local attachment.
		expect(env.notes["Note.md"]).toBe("Text\n![[doc.pdf]]\n");
		expect(env.migrator.countLocalAttachments(env.fileOf("Note.md"))).toBe(1);
		env.backend.fail = false;
		await env.migrator.moveNote(env.fileOf("Note.md"));
		expect(editor.getValue()).toMatch(KEYHOLE_EMBED);
		expect(env.trashed.map((t) => t.path)).toEqual(["attachments/doc.pdf"]);
	});

	it("puts several files on their own lines below the text, and keeps what the user typed meanwhile", async () => {
		const env = setup({ "Note.md": "Photos:" });
		const editor = env.open("Note.md");
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const put = env.backend.put.bind(env.backend);
		env.backend.put = async (key: string, data: ArrayBuffer) => {
			await gate;
			return put(key, data);
		};
		const done = env.attacher.attach([pdf("one", "a.pdf"), pdf("two", "b.pdf")], editor as unknown as Editor, env.fileOf("Note.md"));
		while (!editor.getValue().includes("![[b.pdf]]")) await settle();
		editor.type("still writing");
		release();
		await done;
		const text = editor.getValue();
		expect(text).toMatch(/^Photos:\n!\[a\.pdf\]\(keyhole:\/\/main\/[^)]+\)\n!\[b\.pdf\]\(keyhole:\/\/main\/[^)]+\)\nstill writing$/);
		expect(env.trashed.map((t) => t.path).sort()).toEqual(["attachments/a.pdf", "attachments/b.pdf"]);
	});

	it("links into the file when the note is not open anymore", async () => {
		const env = setup({ "Note.md": "Text" });
		const closed = fakeEditor("") as unknown as Editor;
		await env.attacher.attach([pdf()], closed, env.fileOf("Note.md"));
		expect(env.notes["Note.md"]).toMatch(new RegExp(`^Text\\n${KEYHOLE_EMBED.source}\\n$`));
	});

	it("encrypts the upload; the local copy was the plain file", async () => {
		const key = generateVaultKey();
		const env = setup({ "Note.md": "" }, {}, key);
		const editor = env.open("Note.md");
		await env.attacher.attach([pdf()], editor as unknown as Editor, env.fileOf("Note.md"));
		const m = /!\[doc\.pdf\]\(keyhole:\/\/main\/(\d{4}\/\d{2}\/[0-9a-f]{32}\.khe)#doc\.pdf\)/.exec(editor.getValue());
		expect(m?.[1]).toBeDefined();
		const stored = env.backend.objects.get(m?.[1] ?? "");
		expect(stored?.data.byteLength).toBe(encryptedSize("%PDF-1.7 a document".length));
		expect(new TextDecoder().decode(await decrypt(key, stored?.data ?? new ArrayBuffer(0)))).toBe("%PDF-1.7 a document");
		expect(new TextDecoder().decode(env.trashed[0]?.data)).toBe("%PDF-1.7 a document");
	});
});

describe("moving a just-added attachment (Migrator.moveAdded)", () => {
	async function added(env: ReturnType<typeof setup>, note: string, content = "%PDF-1.7 a document") {
		const file = await env.app.vault.createBinary("attachments/doc.pdf", bytes(content));
		return { file, data: pdf(content), note: env.fileOf(note) };
	}

	it("keeps the local file when another note links it too (only this note's link is switched)", async () => {
		const env = setup({ "Note.md": "![[doc.pdf]]", "Other.md": "see ![[doc.pdf]]" });
		const { file, data, note } = await added(env, "Note.md");
		const result = await env.migrator.moveAdded(file, note, "![[doc.pdf]]", data);
		expect(result).toMatchObject({ rewritten: true, trashed: false });
		expect(env.notes["Note.md"]).toMatch(KEYHOLE_EMBED);
		expect(env.notes["Other.md"]).toBe("see ![[doc.pdf]]");
		expect(env.binaries.has("attachments/doc.pdf")).toBe(true);
	});

	it("keeps the local file when the note links it a second time (copied while uploading)", async () => {
		const env = setup({ "Note.md": "![[doc.pdf]]\n\n![[doc.pdf|300]]" });
		const { file, data, note } = await added(env, "Note.md");
		const result = await env.migrator.moveAdded(file, note, "![[doc.pdf]]", data);
		expect(result).toMatchObject({ rewritten: true, trashed: false });
		expect(env.notes["Note.md"]).toMatch(/^!\[doc\.pdf\]\(keyhole:[^)]+\)\n\n!\[\[doc\.pdf\|300\]\]$/);
	});

	it("changes nothing when the link is gone or was changed meanwhile", async () => {
		const env = setup({ "Note.md": "![[doc.pdf|300]]" });
		const { file, data, note } = await added(env, "Note.md");
		const result = await env.migrator.moveAdded(file, note, "![[doc.pdf]]", data);
		expect(result).toMatchObject({ rewritten: false, trashed: false });
		expect(env.notes["Note.md"]).toBe("![[doc.pdf|300]]");
		expect(env.binaries.has("attachments/doc.pdf")).toBe(true);
	});

	it("rewrites the file, not the hidden editor, when the note is open in Reading view", async () => {
		const env = setup({ "Note.md": "![[doc.pdf]]" });
		const editor = env.open("Note.md", { mode: "preview" });
		const { file, data, note } = await added(env, "Note.md");
		expect(await env.migrator.moveAdded(file, note, "![[doc.pdf]]", data)).toMatchObject({ rewritten: true, trashed: true });
		expect(env.notes["Note.md"]).toMatch(KEYHOLE_EMBED);
		expect(editor.getValue()).toBe("![[doc.pdf]]"); // untouched: Obsidian reloads the view from the file
	});

	it("trashes nothing when the rewritten note did not reach the disk (moving a note's attachments too)", async () => {
		const env = setup({ "Note.md": "![[doc.pdf]]" });
		env.open("Note.md", { saves: false });
		const { file, data, note } = await added(env, "Note.md");
		expect(await env.migrator.moveAdded(file, note, "![[doc.pdf]]", data)).toMatchObject({ rewritten: false, trashed: false });
		await env.migrator.moveNote(note);
		expect(env.notes["Note.md"]).toBe("![[doc.pdf]]");
		expect(env.trashed).toEqual([]);
		expect(env.binaries.has("attachments/doc.pdf")).toBe(true);
	});

	it("moving a note's attachments in Reading view rewrites the file and only then trashes", async () => {
		const env = setup({ "Note.md": "a ![[doc.pdf|300]] b" });
		env.open("Note.md", { mode: "preview" });
		await env.app.vault.createBinary("attachments/doc.pdf", bytes("%PDF-1.7 a document"));
		await env.migrator.moveNote(env.fileOf("Note.md"));
		expect(env.notes["Note.md"]).toMatch(/^a !\[doc\.pdf\|300\]\(keyhole:\/\/main\/[^)]+\) b$/);
		expect(env.trashed[0]?.noteOnDisk["Note.md"]).toMatch(/keyhole:\/\//);
	});

	it("keeps the local file when local copies should stay (setting off)", async () => {
		const env = setup({ "Note.md": "![[doc.pdf]]" }, { trashMovedAttachments: false });
		const { file, data, note } = await added(env, "Note.md");
		expect(await env.migrator.moveAdded(file, note, "![[doc.pdf]]", data)).toMatchObject({ rewritten: true, trashed: false });
		expect(env.binaries.has("attachments/doc.pdf")).toBe(true);
	});

	it("keeps the local file when a canvas shows it", async () => {
		const env = setup({ "Note.md": "![[doc.pdf]]", "Board.canvas": JSON.stringify({ nodes: [{ type: "file", file: "attachments/doc.pdf" }] }) });
		const { file, data, note } = await added(env, "Note.md");
		expect(await env.migrator.moveAdded(file, note, "![[doc.pdf]]", data)).toMatchObject({ rewritten: true, trashed: false });
	});

	it("changes nothing when the storage does not show the upload with its size", async () => {
		const env = setup({ "Note.md": "![[doc.pdf]]" });
		const put = env.backend.put.bind(env.backend);
		env.backend.put = (key: string, data: ArrayBuffer) => put(key, data.slice(0, 4)); // cut short on the way
		const { file, data, note } = await added(env, "Note.md");
		await expect(env.migrator.moveAdded(file, note, "![[doc.pdf]]", data)).rejects.toThrow(/bytes instead of/);
		expect(env.notes["Note.md"]).toBe("![[doc.pdf]]");
		expect(env.binaries.has("attachments/doc.pdf")).toBe(true);
	});

	it("links a file that is in the storage already (store each file only once), but only if it is still there", async () => {
		const env = setup({ "Note.md": "![[doc.pdf]]" }, { dedupUploads: true });
		const content = "%PDF-1.7 a document";
		const id = await pointerId(await contentId(await sha256Hex(new TextEncoder().encode(content)), null), null);
		const index = new ContentIndex(() => env.backend, () => "");

		// A pointer that leads to a file someone deleted: uploaded anew, under its own key.
		const gone = `2025/01/${(await sha256Hex(new TextEncoder().encode(content))).slice(0, 16)}-old.pdf`;
		await index.remember(id, gone, null);
		const { file, data, note } = await added(env, "Note.md", content);
		const first = await env.migrator.moveAdded(file, note, "![[doc.pdf]]", data);
		expect(first.stored.ref.key).not.toBe(gone);
		expect(env.backend.text(first.stored.ref.key)).toBe(content);

		// A pointer to a file that exists: linked, nothing uploaded.
		const existing = `2025/02/${(await sha256Hex(new TextEncoder().encode(content))).slice(0, 16)}-kept.pdf`;
		await env.backend.put(existing, bytes(content));
		env.backend.objects.delete(first.stored.ref.key);
		await index.remember(id, existing, null);
		env.notes["Note.md"] = "![[doc 1.pdf]]";
		const second = await env.app.vault.createBinary("attachments/doc 1.pdf", bytes(content));
		const result = await env.migrator.moveAdded(second, note, "![[doc 1.pdf]]", pdf(content, "doc 1.pdf"));
		expect(result).toMatchObject({ rewritten: true, trashed: true, stored: { ref: { key: existing } } });
		expect(env.backend.objects.has(first.stored.ref.key)).toBe(false);
	});
});

describe("confirming an upload", () => {
	it("accepts an object the storage lists with the size that went up, or without a size", async () => {
		const backend = new MemoryBackend();
		await backend.put("2026/12/a.txt", bytes("12345"));
		await expect(confirmStored(backend, "2026/12/a.txt", 5, [0])).resolves.toBeUndefined();
		backend.list = async (prefix) => [{ key: prefix, size: 0, lastModified: 0 }];
		await expect(confirmStored(backend, "2026/12/a.txt", 5, [0])).resolves.toBeUndefined();
	});

	it("refuses a missing object, a different size, and a storage that cannot be asked", async () => {
		const backend = new MemoryBackend();
		await expect(confirmStored(backend, "2026/12/missing.txt", 5, [0])).rejects.toThrow(/does not show/);
		await backend.put("2026/12/a.txt", bytes("123"));
		await expect(confirmStored(backend, "2026/12/a.txt", 5, [0])).rejects.toThrow(/3 bytes instead of 5/);
		backend.fail = true;
		await expect(confirmStored(backend, "2026/12/a.txt", 3, [0])).rejects.toThrow(/offline/);
	});

	it("takes a storage that cannot list at its word: the upload it accepted stands", async () => {
		// 403: S3 credentials without s3:ListBucket, or allowed to list the vault's folder only.
		// 405, 501: a WebDAV server without PROPFIND (plain nginx).
		for (const status of [403, 405, 501]) {
			const backend = new MemoryBackend();
			backend.refuse = (op) => (op === "list" ? status : undefined);
			await backend.put("2026/12/a.txt", bytes("12345"));
			await expect(confirmStored(backend, "2026/12/a.txt", 5, [0])).resolves.toBeUndefined();
		}
		// Any other failure of the listing confirms nothing.
		for (const status of [401, 500, 503]) {
			const backend = new MemoryBackend();
			backend.refuse = (op) => (op === "list" ? status : undefined);
			await backend.put("2026/12/a.txt", bytes("12345"));
			await expect(confirmStored(backend, "2026/12/a.txt", 5, [0])).rejects.toThrow(/refused/);
		}
	});

	it("uploads with credentials that may put and get but not list, also with a look-up for the same file", async () => {
		for (const dedupUploads of [false, true]) {
			const env = setup({ "Note.md": "" }, { dedupUploads });
			// Listing is allowed for exactly the vault's folder, as some S3 policies have it; here: never.
			env.backend.refuse = (op) => (op === "list" ? 403 : undefined);
			const stored = await env.uploader.store(pdf(), "doc.pdf");
			expect(new TextDecoder().decode(await env.backend.get(stored.ref.key))).toBe("%PDF-1.7 a document");
		}
	});

	it("asks again when the storage lists a new object a moment late", async () => {
		const backend = new MemoryBackend();
		await backend.put("2026/12/a.txt", bytes("123"));
		let calls = 0;
		const list = backend.list.bind(backend);
		backend.list = async (prefix) => (++calls === 1 ? [] : list(prefix));
		await expect(confirmStored(backend, "2026/12/a.txt", 3, [0, 1])).resolves.toBeUndefined();
		expect(calls).toBe(2);
	});
});

describe("writing a file into the vault", () => {
	it("writes large files in pieces and gets the same bytes", async () => {
		const env = fakeApp({});
		const file = await saveLocal(env.app, new Blob([bytes("0123456789")]), "big.mp4", "Note.md", 4);
		expect(file.path).toBe("attachments/big.mp4");
		expect(new TextDecoder().decode(env.binaries.get("attachments/big.mp4"))).toBe("0123456789");
	});

	it("removes a file it could not write completely", async () => {
		const env = fakeApp({});
		(env.app.vault as unknown as { appendBinary: () => Promise<void> }).appendBinary = async () => {
			throw new Error("disk full");
		};
		await expect(saveLocal(env.app, new Blob([bytes("0123456789")]), "big.mp4", "Note.md", 4)).rejects.toThrow("disk full");
		expect(env.trashed.map((t) => t.path)).toEqual(["attachments/big.mp4"]);
	});
});

describe("rules for rewriting", () => {
	it("finds the part that changed", () => {
		expect(changedRange("a ![[x.png]] b", "a ![x](keyhole://m/k) b")).toEqual({ from: 4, to: 12, text: "x](keyhole://m/k)" });
		expect(changedRange("same", "same")).toBeNull();
		expect(changedRange("aaa", "aaaa")).toEqual({ from: 3, to: 3, text: "a" });
	});

	it("tells whether a note still refers to a local file, ignoring Keyhole links with the same name", () => {
		expect(mentionsFile("![[Pasted image 1.png]]", "Pasted image 1.png")).toBe(true);
		expect(mentionsFile("![](attachments/Pasted%20image%201.png)", "Pasted image 1.png")).toBe(true);
		expect(mentionsFile("![Pasted image 1.png](keyhole://main/2026/12/0123456789abcdef-Pasted-image-1.png)", "Pasted image 1.png")).toBe(false);
		expect(mentionsFile("nothing here", "a.png")).toBe(false);
	});
});

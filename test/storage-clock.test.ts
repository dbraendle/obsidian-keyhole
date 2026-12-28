import { beforeEach, describe, expect, it, vi } from "vitest";

/** Requests the backends send, and how the fake server answers them. */
const calls: { url: string; method?: string }[] = [];
let answer: (req: { url: string; method?: string }) => { status: number; headers: Record<string, string>; text?: string } = () => ({ status: 200, headers: {} });

vi.mock("obsidian", async (original) => ({
	...(await original<Record<string, unknown>>()),
	requestUrl: async (req: { url: string; method?: string }) => {
		calls.push(req);
		const res = answer(req);
		return { ...res, text: res.text ?? "", json: undefined, arrayBuffer: new ArrayBuffer(0) };
	},
}));

const { S3Backend } = await import("../src/storage/s3");
const { HttpBackend } = await import("../src/storage/webdav");

const DATE = "Fri, 11 Dec 2026 15:00:00 GMT";

beforeEach(() => {
	calls.length = 0;
});

describe("the storage's clock (Codex, final pass)", () => {
	it("S3 reads the time from any answer, also a 403 where the key may only list under the vault's prefix", async () => {
		const s3 = new S3Backend({ endpoint: "https://s3.example.com", region: "eu-central-1", bucket: "b", pathStyle: true, accessKeyId: "AK", secretAccessKey: "SK" });
		answer = () => ({ status: 403, headers: { date: DATE } });
		expect(await s3.serverTime()).toBe(Date.parse(DATE));
		answer = () => ({ status: 200, headers: {} });
		expect(await s3.serverTime()).toBeNull();
	});
});

describe("WebDAV listing (Codex, final pass)", () => {
	const dav = (paths: { path: string; folder?: boolean }[]) =>
		`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${paths
			.map(
				(p) =>
					`<d:response><d:href>${p.path}</d:href><d:propstat><d:prop>${p.folder ? "<d:resourcetype><d:collection/></d:resourcetype>" : "<d:resourcetype/><d:getcontentlength>1</d:getcontentlength>"}<d:getlastmodified>${DATE}</d:getlastmodified></d:prop></d:propstat></d:response>`,
			)
			.join("")}</d:multistatus>`;

	it("only walks folders that can hold keys under the prefix", async () => {
		const backend = new HttpBackend({ baseUrl: "https://dav.example.com/files/", auth: "basic", username: "u", secret: "s", keyholeServer: false });
		answer = (req) => {
			const path = new URL(req.url).pathname;
			if (path === "/files/index/")
				return {
					status: 207,
					headers: {},
					text: dav([{ path: "/files/index/", folder: true }, { path: "/files/index/ab-1" }, { path: "/files/index/cd-2" }, { path: "/files/index/ab/", folder: true }, { path: "/files/index/cd/", folder: true }]),
				};
			if (path === "/files/index/ab/") return { status: 207, headers: {}, text: dav([{ path: "/files/index/ab/", folder: true }, { path: "/files/index/ab/x" }]) };
			return { status: 404, headers: {} };
		};
		const keys = (await backend.list("index/ab")).map((o) => o.key).sort();
		expect(keys).toEqual(["index/ab-1", "index/ab/x"]);
		expect(calls.map((c) => new URL(c.url).pathname)).not.toContain("/files/index/cd/");
	});
});

describe("S3 error reasons (beta feedback)", () => {
	it("names the reason R2 or S3 gave for a 403, but only known codes", async () => {
		const s3 = new S3Backend({ endpoint: "https://s3.example.com", region: "auto", bucket: "b", pathStyle: true, accessKeyId: "AK", secretAccessKey: "SK" });
		answer = () => ({ status: 403, headers: {}, text: "<Error><Code>SignatureDoesNotMatch</Code><Message>secret details</Message></Error>" });
		await expect(s3.put("2026/11/0123456789abcdef-a.txt", new ArrayBuffer(1), "text/plain")).rejects.toThrow(/SignatureDoesNotMatch/);
		answer = () => ({ status: 403, headers: {}, text: "<Error><Code>SomethingElse</Code></Error>" });
		await expect(s3.put("2026/11/0123456789abcdef-a.txt", new ArrayBuffer(1), "text/plain")).rejects.not.toThrow(/SomethingElse/);
	});
});

import { beforeEach, describe, expect, it, vi } from "vitest";

/** Requests the backends send. */
const calls: { url: string; method?: string; headers?: Record<string, string> }[] = [];

vi.mock("obsidian", async (original) => ({
	...(await original<Record<string, unknown>>()),
	requestUrl: async (req: { url: string; method?: string; headers?: Record<string, string> }) => {
		calls.push(req);
		return { status: 200, headers: {}, text: "", json: undefined, arrayBuffer: new ArrayBuffer(0) };
	},
}));

const { S3Backend } = await import("../src/storage/s3");
const { HttpBackend } = await import("../src/storage/webdav");

/** Header names in lower case, as HTTP compares them. */
const headersOf = (call: (typeof calls)[number] | undefined) => Object.fromEntries(Object.entries(call?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));

beforeEach(() => {
	calls.length = 0;
});

describe("reading what can change in the storage (the vault file, marks, pointers)", () => {
	const s3 = () => new S3Backend({ endpoint: "https://s3.example.com", region: "eu-central-1", bucket: "b", pathStyle: true, accessKeyId: "AK", secretAccessKey: "SK" });
	const servers = {
		"Keyhole server": () => new HttpBackend({ baseUrl: "https://files.example.com/f/", auth: "bearer", username: "", secret: "token", keyholeServer: true }),
		WebDAV: () => new HttpBackend({ baseUrl: "https://dav.example.com/dav/", auth: "basic", username: "u", secret: "p", keyholeServer: false }),
	};

	it("S3: a fresh read asks past the cache; the signature does not cover those headers", async () => {
		await s3().getFresh("v/keyhole-vault.json");
		const fresh = headersOf(calls[0]);
		expect(fresh["cache-control"]).toBe("no-cache");
		expect(fresh["pragma"]).toBe("no-cache");
		expect(fresh["authorization"]).toMatch(/SignedHeaders=host;x-amz-content-sha256;x-amz-date,/);
		expect(calls[0]?.url).toBe("https://s3.example.com/b/v/keyhole-vault.json");
	});

	it("S3: an upload is read as before (it never changes, a cached copy is as good)", async () => {
		await s3().get("v/2026/12/0123456789abcdef-photo.jpg");
		const plain = headersOf(calls[0]);
		expect(plain["cache-control"]).toBeUndefined();
		expect(plain["pragma"]).toBeUndefined();
	});

	for (const [name, make] of Object.entries(servers)) {
		it(`${name}: a fresh read asks past the cache, an upload is read as before`, async () => {
			const backend = make();
			await backend.getFresh("v/removed/2026-12-0123456789abcdef-photo.jpg");
			await backend.get("v/2026/12/0123456789abcdef-photo.jpg");
			expect(headersOf(calls[0])["cache-control"]).toBe("no-cache");
			expect(headersOf(calls[0])["authorization"]).toBeDefined();
			expect(calls[0]?.url.includes("?")).toBe(false);
			expect(headersOf(calls[1])["cache-control"]).toBeUndefined();
		});
	}

	it("the connection test reads its file back fresh (the same key is written again on every test)", async () => {
		await s3()
			.test()
			.catch(() => undefined);
		const get = calls.find((c) => c.method === "GET");
		expect(headersOf(get)["cache-control"]).toBe("no-cache");
	});
});

import { describe, expect, it } from "vitest";
import { isIsoMedia, mediaDataSha256 } from "../src/media-id";

/** A minimal ISO base media file: boxes of [size][type][payload]. */
function box(type: string, payload: Uint8Array): Uint8Array {
	const out = new Uint8Array(8 + payload.length);
	new DataView(out.buffer).setUint32(0, out.length);
	out.set(new TextEncoder().encode(type), 4);
	out.set(payload, 8);
	return out;
}
const join = (...parts: Uint8Array[]) => new Blob(parts.map((p) => p.slice().buffer));
const bytes = (text: string) => new TextEncoder().encode(text);

describe("video media data (same video picked twice on iPhone)", () => {
	it("is the same when only the container's metadata differs", async () => {
		const samples = bytes("the same frames and sound");
		const first = join(box("ftyp", bytes("qt  ")), box("mdat", samples), box("moov", bytes("created 2026-12-12T00:24")));
		const second = join(box("ftyp", bytes("qt  ")), box("mdat", samples), box("moov", bytes("created 2026-12-12T00:26 other length")));
		expect(await mediaDataSha256(first)).toBe(await mediaDataSha256(second));
		expect(await mediaDataSha256(first)).not.toBeNull();
	});

	it("differs when the video itself changed (trimmed, re-encoded)", async () => {
		const a = join(box("ftyp", bytes("qt  ")), box("mdat", bytes("frames 1-100")), box("moov", bytes("m")));
		const b = join(box("ftyp", bytes("qt  ")), box("mdat", bytes("frames 1-50")), box("moov", bytes("m")));
		expect(await mediaDataSha256(a)).not.toBe(await mediaDataSha256(b));
	});

	it("gives up on anything that is not a well-formed ISO media file", async () => {
		expect(await mediaDataSha256(new Blob([bytes("not a video at all, just text")]))).toBeNull();
		expect(await mediaDataSha256(join(box("ftyp", bytes("qt  ")), box("moov", bytes("no mdat"))))).toBeNull();
		const truncated = join(box("ftyp", bytes("qt  ")), box("mdat", bytes("frames"))).slice(0, 20);
		expect(await mediaDataSha256(truncated)).toBeNull();
	});

	it("knows the video formats", () => {
		expect(isIsoMedia("IMG_1238.MOV", "")).toBe(true);
		expect(isIsoMedia("clip", "video/mp4")).toBe(true);
		expect(isIsoMedia("song.mp3", "audio/mpeg")).toBe(false);
	});
});

import { Sha256 } from "./sha256";

const CHUNK_BYTES = 4 * 1024 * 1024;
const ISO_MEDIA = /\.(mp4|m4v|mov|3gp)$/i;
const ISO_TYPES = new Set(["video/mp4", "video/quicktime", "video/x-m4v", "video/3gpp"]);

/** Video files in the ISO base media format (MP4, MOV, M4V, 3GP): samples in `mdat`, metadata in `moov`. */
export function isIsoMedia(name: string, type: string): boolean {
	return ISO_MEDIA.test(name) || ISO_TYPES.has(type.split(";")[0]?.trim().toLowerCase() ?? "");
}

/**
 * SHA-256 of a video's media data only: the payloads of its top-level `mdat` boxes, in order.
 * Phones hand out the same video with new timestamps in the container each time it is picked
 * (the `moov` box changes, the samples do not), so for deduplication two such copies count as
 * the same file. A video that was edited (trimmed, filtered, re-encoded) has other media data and
 * counts as a new file; a change of metadata only (date, place) links the copy stored before.
 * Null if the file is not a well-formed ISO base media file or has no media data.
 */
export async function mediaDataSha256(blob: Blob): Promise<string | null> {
	const hash = new Sha256();
	let offset = 0;
	let found = false;
	while (offset + 8 <= blob.size) {
		const head = new DataView(await blob.slice(offset, offset + 16).arrayBuffer());
		let size = head.getUint32(0);
		const type = String.fromCharCode(head.getUint8(4), head.getUint8(5), head.getUint8(6), head.getUint8(7));
		if (!/^[\x20-\x7e]{4}$/.test(type)) return null;
		let header = 8;
		if (size === 1) {
			if (head.byteLength < 16) return null;
			size = head.getUint32(8) * 2 ** 32 + head.getUint32(12);
			header = 16;
		} else if (size === 0) {
			size = blob.size - offset;
		}
		if (size < header || offset + size > blob.size) return null;
		if (type === "mdat") {
			found = true;
			for (let at = offset + header; at < offset + size; at += CHUNK_BYTES) {
				hash.update(new Uint8Array(await blob.slice(at, Math.min(at + CHUNK_BYTES, offset + size)).arrayBuffer()));
			}
		}
		offset += size;
	}
	if (!found || offset !== blob.size) return null;
	return Array.from(new Uint8Array(hash.digest()), (b) => b.toString(16).padStart(2, "0")).join("");
}

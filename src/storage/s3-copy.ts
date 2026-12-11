/**
 * S3 CopyObject: copies an object inside a bucket on the server, without downloading it.
 * Used to move files into the trash and back. Objects up to 5 GB can be copied this way,
 * far above Keyhole's upload limit.
 * Reference: https://docs.aws.amazon.com/AmazonS3/latest/API/API_CopyObject.html
 */
import { tag } from "./listing";
import type { Send } from "./multipart";
import { EMPTY_SHA256, signHeaders, type Credentials } from "./sigv4";

/** `x-amz-copy-source`: bucket and key, each path segment URL-encoded. */
export function copySource(bucket: string, key: string): string {
	return `/${encodeURIComponent(bucket)}/${key.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * `onlyIfAbsent` makes the storage refuse (412) instead of replacing an existing target:
 * `If-None-Match: *` for AWS (since October 2025), `cf-copy-destination-if-none-match: *` for
 * Cloudflare R2, which ignores the standard header on copies. Storages that know neither may
 * ignore both, so callers check the target first as well.
 */
export async function copyObject(send: Send, creds: Credentials, bucket: string, fromKey: string, toUrl: URL, onlyIfAbsent = false): Promise<void> {
	const headers: Record<string, string> = { "x-amz-copy-source": copySource(bucket, fromKey) };
	if (onlyIfAbsent) {
		headers["if-none-match"] = "*";
		headers["cf-copy-destination-if-none-match"] = "*";
	}
	const res = await send({
		url: toUrl.toString(),
		method: "PUT",
		headers: await signHeaders(creds, { method: "PUT", url: toUrl, headers, payloadHash: EMPTY_SHA256 }),
	});
	// S3 can answer 200 and still report a failure in the body. Only a CopyObjectResult
	// confirms the copy: the caller deletes the source afterwards.
	if (/<Error\b/i.test(res.text) || !/<CopyObjectResult\b/i.test(res.text)) {
		throw new Error(tag(res.text, "Message") ?? "The storage did not confirm the copy");
	}
}

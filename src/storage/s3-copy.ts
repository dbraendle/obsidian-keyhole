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
 * `onlyIfAbsent` sends `If-None-Match: *`, so the storage refuses (412) instead of replacing
 * an existing target. AWS supports it since October 2025; storages that do not may ignore it,
 * so callers check the target first as well.
 */
export async function copyObject(send: Send, creds: Credentials, bucket: string, fromKey: string, toUrl: URL, onlyIfAbsent = false): Promise<void> {
	const headers: Record<string, string> = { "x-amz-copy-source": copySource(bucket, fromKey) };
	if (onlyIfAbsent) headers["if-none-match"] = "*";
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

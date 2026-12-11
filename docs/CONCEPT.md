# Keyhole – concept

Status: v0.4, November 2026. This document records the decisions behind Keyhole and the traps that shaped them.

## Goal

Attachments (images, PDFs, audio, video, any file) live on storage the user controls, not in the vault. They stay private and still feel like normal attachments: drop or paste a file, and it shows up in the note on desktop and mobile, in Reading view and Live Preview, and offline where possible. The vault, and Obsidian Sync, stay small.

## Does the idea hold? Prior art

Uploading attachments is a solved problem; keeping them private while showing them is not.

- **Image Auto Upload, Image Upload Toolkit, S3 Image Uploader, Imgur**: upload on paste or drop and write a public URL. The file is readable by anyone who has the link. This is the opposite of what we want.
- **Aktar** (MIT, listed in the directory since 10/2026, unreviewed): the closest relative. It renders private S3 objects through presigned URLs, with SecretStorage and an image cache. But it keeps plain `https://` links in notes, so Obsidian fires one unauthenticated request before the swap. It is S3 only, caches only images offline, and has no PDF viewer.
- **Vault S3 Bridge, NotePix, File Relay, Unchanged Attachments to OSS**: each solves part of the problem. They are desktop-only, tied to one provider, or keep data in memory only.

Keyhole's niche: standards-based storage (S3-compatible *and* a token-protected HTTP/WebDAV server), every file type, desktop *and* mobile, offline cache for everything, and a link format that never makes a request on its own.

## Key decisions

### 1. Link format: `![name](keyhole://<alias>/<key>)`

- **A private scheme, not an https URL.** Obsidian's sanitizer allows unknown protocols (`ALLOW_UNKNOWN_PROTOCOLS: true` in 1.15). We verified that `![](keyhole://…)` becomes an `<img>` in both Reading view and Live Preview, for every extension. The browser cannot load the scheme, so nothing leaves the device until Keyhole resolves it. An https link would leak one unauthenticated request per view and flash a broken image.
- **Alias instead of host.** `main` names a storage in the settings. Moving from one provider to another means changing settings, not notes.
- **Content-addressed keys.** `{prefix}{yyyy}/{mm}/{sha256[0:16]}-{safe-name}`. The same file always maps to the same key, so caches never go stale and duplicate uploads cost nothing.
- **Each file once, across months and devices (setting "Store each file only once", off by default in 0.12 because 0.11 clean-up deletes for good and does not know the pointers; planned on by default later).** Files keep their readable place, and the key keeps the hash of the bytes that went up: one key always holds one content, so no key is ever overwritten with different bytes. Next to the files, a pointer per content, `{prefix}index/{id}-{tag}`, holds the key the content went to (`keyhole-index-v1\n<key>\n<mac>\n`); `{tag}` is the first 16 hex of the target key's own hash (or encrypted id). Before an upload Keyhole lists `index/{id}-`, reads the newest pointer and checks that its target still exists; then the new link points there and nothing goes up. Otherwise the file is uploaded and a pointer written.
  - **The pointer's id is taken from the file as it was picked**, because image encoders produce different bytes on different devices. A picture that was shrunk or stripped of metadata gets `sha256("keyhole-rendition-v1\n" + sha256(original) + "\n" + settings)`, so the same original prepared differently (say, with and without location) never gets linked in place of the other. The key is still named after the uploaded bytes, so two devices that encode the same picture differently and miss each other's pointer store two objects (both links stay valid); nothing is overwritten. On reuse, the device does not put its own encoding into its cache, because the stored file may be another device's.
  - **A pointer is only a shortcut.** Missing, unreadable or leading nowhere means "upload it"; every error is swallowed. Nothing about pointers can lose a file, and they need no migration: files from before simply get a pointer the next time they are uploaded.
  - **Encrypted files**: the pointer name is a keyed hash of the content id (`indexId`), so the storage cannot tell which content a pointer stands for, and the pointer carries an HMAC over its name and target (`indexMac`), so the storage cannot point new links at another of the vault's files. Plain and encrypted pointers are never mixed. The encrypted object's own name stays the keyed hash of the uploaded bytes, so the check after decrypting is unchanged.
  - **With the trash**: a pointer whose file is in the trash brings the file back instead of uploading it again; the pointer stays while the file is in the trash. Deleting a file for good removes the pointers that lead to it, and every emptying sweeps pointers whose tag matches no object in place or in the trash (from the listing alone, no reads), also those left by older versions or by deletes outside Keyhole. So no content hash or file name outlives the file, for example after "Encrypt existing files" and clean-up.
  - **Clean-up**: pointers are not uploads and are never offered. Reusing a file rewrites its pointer, then checks once more that the file is there; clean-up reads only the pointers rewritten within the grace period and treats their files as new, because the note that reuses one may not have reached this device yet. A recent pointer that cannot be read stops clean-up. The confirmation re-checks storage, notes and grace period before anything is moved.
- **Trade-off:** without the plugin the embed shows as broken. It still shows a readable file name, and it never makes an unauthenticated request.

### 2. Credentials never touch the vault

- Tokens and secret keys live in Obsidian's keychain (`app.secretStorage`, 1.11.4+), which is device-local: encrypted with the OS keychain on desktop and native secure storage on mobile.
- `data.json` (which may be synced or committed) holds only the *name* of the keychain entry. The names are fixed in the code; the setting is never used to choose which entry is read.
- Each secret is bound to the origin it was saved for (a second keychain entry, `<name>-host`). The storage URL is a synced setting, so without the binding anyone who can change `data.json` could redirect a bearer token or Basic password to their own server. On a mismatch Keyhole refuses and asks for the secret again.
- The DOM only ever sees `blob:` URLs, or short-lived signed URLs for streaming that carry a signature, never a token.
- Error messages never echo headers or signed URLs.

### 3. Rendering: one observer for every surface

- Obsidian keeps owning the `<img>`. A `MutationObserver` on each window's body finds `img[src^="keyhole:"]`, and a Markdown post-processor resolves Reading view sections before they are attached.
- This covers Live Preview, Reading view, hover popovers, embeds, Canvas and the lightbox (verified: the image viewer picks up the swapped `blob:` URL).
- **Images**: `blob:` URL, served from memory, then the IndexedDB cache, then a download.
- **Audio and video**: a cached copy if there is one, otherwise a signed URL that streams with Range requests. This avoids loading whole videos into memory on phones.
- **PDF**: rendered with Obsidian's own pdf.js (`loadPdfJs`), with pages drawn lazily.
- **Other files**: a card with a download button that uses the share sheet on mobile.
- **Lessons from other plugins applied:**
  - never revoke blob URLs because a node left the DOM, since Live Preview moves nodes constantly; evict by memory size instead;
  - re-check the element after every await, since nodes get reused;
  - the inline-flex `.image-wrapper` collapses non-image embeds, so CSS overrides it.

### 4. Storage: standards, no SDKs

| Backend | Covers | Auth | Streaming |
|---|---|---|---|
| S3-compatible | AWS S3, Cloudflare R2, Backblaze B2, Wasabi, Garage, SeaweedFS, MinIO | SigV4, hand-written on Web Crypto (verified against AWS test vectors and a real server) | presigned GET |
| WebDAV | Nextcloud, Synology, rclone serve webdav, Caddy, nginx | Basic or Bearer | no (full download) |
| Keyhole server | own server, 1 file, 0 dependencies | Bearer | HMAC-signed URL |

- All HTTP goes through `requestUrl`, which bypasses CORS on desktop and mobile, so no bucket CORS setup is needed.
- No AWS SDK: bundle size, and the SDK's fetch handler fails CORS.
- The **Keyhole server** ([dbraendle/keyhole-server](https://github.com/dbraendle/keyhole-server), its own repository since November 2026) exists because plain WebDAV cannot stream to `<video>`: media elements cannot send an Authorization header. It adds short-lived signed URLs, Range support and hardened response headers (`nosniff`, CSP sandbox).

### 5. Uploads

- Workspace events `editor-paste` and `editor-drop`. Keyhole respects `defaultPrevented`, leaves mixed drops and rich-text pastes (Office, mail) to Obsidian, and only takes files that match the configured scope and size.
- **Placeholder** `![name](keyhole://uploading/<id>)` is rendered as an "Uploading…" pill and then replaced:
  - in any open editor, with `replaceRange`, so cursor and undo history survive;
  - otherwise in the file with `vault.process`;
  - if the user deleted it meanwhile, the link goes to the clipboard.
- **Failure** (offline, storage down): the file is saved as a normal local attachment instead of being lost. This is a setting, on by default.
- **Multi-select picker**: the "Upload files" command, ribbon button and editor menu open the system picker with `multiple`. On phones this is the native picker (photo library, camera, files), where many files can be picked at once. Obsidian's own attachment button takes one file at a time and cannot be intercepted (no API).
- At most 3 uploads run at once, because `requestUrl` holds the whole body in memory.

### 6. Offline

- IndexedDB, outside the vault, never synced.
- LRU, with a size limit and a per-file limit.
- Files are cached when viewed and after upload. The command "Keep attachments of the current note on this device" prefetches a note.

### 7. End-to-end encryption (optional, since 0.6)

With it, the storage provider sees only ciphertext and no file names. It is off by default: it costs streaming, and a lost key means lost files.

- **File format "KHE1"** (`src/e2e/format.ts`): 4 bytes magic, 16 bytes random salt, then the plaintext in 1 MiB chunks, each sealed with AES-256-GCM. The file key is HKDF-SHA256(vault key, salt). The nonce is the chunk index plus a last-chunk flag (the STREAM construction, as in age), so chunks cannot be reordered, dropped or cut off unnoticed. Chunks are independent, which allows decrypting a byte range later. Web Crypto only, so it runs on mobile.
- **Vault key**: 32 random bytes in the device keychain, exported as text (`keyhole-key-v1:…`). No passphrase: a random key cannot be weak. The set-up dialog only turns encryption on after the key was pasted back from wherever it was saved and the "no recovery" consequence was acknowledged. A non-secret fingerprint in the settings lets other devices reject a wrong key. Uploads are only encrypted with the key that matches the fingerprint; a key that is already on a device is never replaced by a newly generated one.
- **Bound to the name**: after decrypting, the keyed hash of the content is compared with the id in the object name, so the storage cannot serve another or an older encrypted file under that name.
- **Object names**: `{prefix}yyyy/mm/{keyed hash of the content, 32 hex}.khe`. Deterministic per vault key (uploading twice stores once), meaningless without the key.
- **The file name lives in the link's fragment**: `keyhole://main/2026/11/<id>.khe#photo.jpg`. The fragment never leaves the vault. It tells the renderer the file type and gives the file its name back. This extends the link format without changing existing links; versions before 0.6 show such a file as a download card with unreadable content.
- **Uploads**: the file is encrypted while it is read (`encryptedSource`), so encrypted uploads in parts need no more memory than plain ones.
- **Offline cache**: holds what the storage holds, so ciphertext for encrypted files; it is decrypted on every load.
- **Consequences**: no streaming (media is downloaded and decrypted as a whole, until range decryption is built); files uploaded before stay readable and unencrypted.
- **Existing files** (0.7): "Encrypt existing files" downloads each unencrypted file, uploads it again encrypted (without shrinking it a second time) and rewrites the URLs in notes and canvases. It does not delete the old objects: other devices may not have synced the rewritten notes yet, so that is left to the clean-up.
- **Not yet**: changing the key.

### 8. Deleting: the trash (since 0.12)

**Status in 0.12: emptying decides by age alone.** Removing always moves to the trash; there is no "trash off" switch and no automatic emptying. "Empty trash" deletes entries at least N days old (setting, `MIN_TRASH_DAYS` = 30 at least), counted from the end of the day in the key or the storage's date if later, with the storage's clock only (no storage clock: emptying refuses, since a device clock ahead would make fresh entries look old). Only entries whose original is an upload key under this vault's prefix count. The day of a trash entry also comes from the storage's clock (no storage clock: the file is not moved), so a device clock that is behind cannot file a fresh entry under an old day. The confirmation dialog deletes exactly the entries it listed, from the storage and prefix it listed them from; if the settings changed meanwhile, it stops (clean-up too). Before that, missing files a note on this device links are put back from their newest copy (a courtesy; if that fails, or a conflict leaves something other than the file at its place, their copies stay). Pointers whose file exists nowhere and that are older than a day are swept; at worst that costs a later upload its shortcut.

Why not more: six review rounds by three models kept finding interleavings of two devices in which the earlier emptying (which put back linked files, verified leftovers against the file in place, watched arriving notes and re-checked before each delete) lost the last copy. The root is not the code: without a coordinator, no device can know that no other device still needs a file (one may be off for two years). So the promise changed from "never deletes a file someone needs" to "deletes exactly what is older than N days", and the risk is stated in the settings and the README. The earlier emptying is tagged `backup/dedup-trash-with-emptying`. Parts of the text below describe that earlier design and are kept for the record; where they differ, this paragraph wins.

Later (0.13 or after): a view of orphaned files with origin device, upload time and the note they were uploaded for (written once into the pointer, encrypted with end-to-end encryption; extra lines in the pointer are ignored by 0.12), an explicit "delete note and its Keyhole files" command, a local index of where a file is used, and emptying on the Keyhole server itself.

No device can know that a file is unused. It sees only its own copy of the notes, and that copy may be behind: another device may not have synced for months, and scripts can write notes while Obsidian is closed. A grace period on upload age does not help against that: a two-year-old photo can be linked again tomorrow. So Keyhole itself never deletes for good on its own initiative unless asked to.

- **Removing moves** the object to `{prefix}trash/{yyyy-mm-dd}/{yyyy}-{mm}-{copy id}-{name}` for the upload `{prefix}{yyyy}/{mm}/{name}` (`src/trash.ts`); only uploads are moved. The copy id (time in base 36, then random) is unique, so a trash key is never reused. Flat per day, so a WebDAV listing of the trash costs one request per day, not per file (an earlier layout mirrored the key and cost several per copy). And no upload, from any version and under any key prefix, can take the shape of a trash entry: an upload's last segment starts with 16 or 32 hex digits, a trash entry's with `<yyyy>-` (an earlier layout with the copy id in the middle could be imitated by a 0.11 vault with a prefix like `team/trash/<day>/<id>/team/`) and a deletion can only remove the one copy that was checked, where `{prefix}` is the prefix the key itself was uploaded with (so a changed prefix setting does not hide older trash). The day is part of the key because WebDAV `MOVE` keeps the old modification time; the age in the trash must not depend on the storage's dates. Moves never lose the source: S3 copies on the server (`CopyObject`) and deletes after; WebDAV `MOVE` with `Overwrite: F` after creating the target folders (servers disagree on how they report a missing one: 409, rclone 403); the Keyhole server (0.8+) moves on its own disk (`MOVE /f/<key>` with the target key in `X-Keyhole-Destination`; hard link, so it never overwrites); older servers answer 405 and the file is copied through the device and deleted afterwards. Only "cannot move" (405/501, and 502 from a proxy on WebDAV) falls back to copying; network errors, 401 and 5xx are reported, so a phone never downloads a whole video because of a hiccup.
- **Self-healing**: when a download answers 404, the resolver looks for the key in the trash (under the key's own prefix and the current one) and brings the newest copy back, then loads it. Streamed media are loaded by the player, so a media `error` triggers the same once. Listings are shared for a minute and misses remembered for five, so a note full of broken links does not list the trash again and again.
- **Restoring copies on copy-only storage** (S3 `CopyObject`, copying through the device) and leaves the trash copy. Otherwise a delete that arrives late (app suspended between copy and delete) could remove the copy another device has just trashed again the same day, losing both (found in review, reproduced against SeaweedFS). Atomic moves (WebDAV `MOVE`, Keyhole server `MOVE`) have no such window and move. Emptying removes such leftovers like any other entry (by hand at once, automatically after the set number of days).
- **An occupied target is never replaced and never resolved by deleting.** Moving into the trash always goes to a fresh key (unique copy id); restoring treats "something is in place" as done. WebDAV `MOVE`/`COPY` use `Overwrite: F` (412 = conflict); S3 `CopyObject` checks the target first and sends `If-None-Match: *` (AWS, since October 2025) and `cf-copy-destination-if-none-match: *` (Cloudflare R2, which ignores the standard header on copies); AWS, R2 and SeaweedFS all refuse with 412 (tested), the check covers storages that know neither; copying through the device checks before its `PUT`. No storage merges into an existing file: the Keyhole server answers 409 even for the same bytes (merging was tried and removed: it turned any copy at the target into the last one, and a device that had just decided to delete that copy as a leftover deleted the only one). The server serializes all changes and listings, so no upload slips into a move and no listing shows a file under both names; across file systems it answers 501 and the plugin copies through the device. S3 copies are only trusted with a `<CopyObjectResult>` in the answer. Copying through the device is refused on phones above 100 MB. MOVE falls back to copying only when the storage says it cannot move (405/501, or 502 from a proxy), never on network errors or 5xx.
- **Copying through the device, and its one remaining window.** It is used when the storage cannot move or copy by itself: Keyhole servers before 0.8, WebDAV servers without `MOVE`/`COPY`, S3 clones that reject the copy condition (400/501). It checks the target and then writes it with a plain `PUT`, which cannot be conditional on these storages, so a file written to the same key in between would be replaced. The same window exists on an S3 clone that ignores both copy conditions. Because a key always holds one content (and an encrypted key one plaintext), whatever another device writes to that key in between is the same file; the window cannot replace a file with a different one. On phones the copy is refused for files larger than 100 MB or of unknown size.
- **Emptying** (by hand, or automatically if turned on) deletes trash entries for good, except those whose original key anything in this vault links: those go back. Links count in notes, canvases, `.txt`, `.json`, `.html`, `.csv` and Bases, under any storage name, also as bare URLs in text; the vault is read once before and once more right before deleting, so a note that syncs in meanwhile still counts. An older copy of a linked file is only removed once its newest copy is back. Ages count from the end of the day in the key, or from the storage's date if later, so a device with a wrong clock cannot make a fresh entry look old. Entries from today and yesterday (by the storage's clock) are never deleted, not even by hand: other devices move files into today's folder, so a key that is being deleted is never one another device is moving into (found in review: a check-then-delete with a wait in between deleted a file another device had just moved into the freed key). Each copy is checked right before its deletion with no waiting in between; if a note is still being read at that moment, the copy stays for this run. The automatic run is switched on per device (device-local, not synced, off by default: one device is enough, and several would race each other), never removes entries younger than 30 days, runs at most once a day (device-local timestamp) and first about 15 minutes after start.
- **Taken out again (known limits instead).** Three additions from review rounds made deleting less safe and were removed: emptying a copy in the same run a linked file was put back from (raced with another device moving the file back under that key; now it takes a second run), remembering earlier key prefixes to empty their trash too (could reach into another vault's trash after a storage change; now an old prefix's trash stays and only self-heals), and the Keyhole server merging into a target with the same bytes (see above). Also dropped: a size limit on reading notes for links, and the server copying across file systems.
- **Residual risk, stated plainly**: a file deleted from the trash is gone. A device that was offline longer than the trash was kept loses it. The trash makes that window as long as the user wants and puts the decision with them; it cannot close it.

## Known limits and open questions

- **Android is not yet verified on a device.** iOS (iPhone) is. On Android, verify that the scheme renders as `<img>`, paste, the multi-select picker and the share sheet for downloads.
- **`requestUrl` buffers everything.** A request body cannot be streamed. S3 uploads over 16 MB therefore go up as a multipart upload in 8 MB parts, with the content hash computed incrementally (Web Crypto can only hash a complete buffer). The Keyhole server and WebDAV still take one request per file, and downloads are always buffered as a whole.
- **iOS ignores user-installed CA certificates** for `requestUrl`. Self-hosted servers need a publicly trusted certificate (Let's Encrypt).
- **Surfaces that render their own `<img>` from the raw link** (e.g. Bases card covers) may not be covered.
- **Plain WebDAV cannot stream video**; it downloads the file fully. Use S3 or the Keyhole server for large media.
- **Videos that are not cached do not play offline.**
- **Deleting a link does not delete the file.** "Clean up storage" lists unused files; it only offers keys that have the shape Keyhole writes under the vault's prefix.
- **Without end-to-end encryption the provider sees plaintext and file names.** Keys contain the file name.
- **The offline cache survives removing the plugin** (Obsidian has no uninstall hook) and holds unencrypted files in the clear.
- **No isolation between plugins.** Any plugin in the vault can read the keychain and blob URLs. This is Obsidian's model, not something Keyhole can change.

## Roadmap

Done: moving a note's local attachments (0.2), image shrinking (0.2), the way back into the vault and storage clean-up (0.4), the file overview and the metadata choice (0.8), the set-up guide and "move all" (0.10).

1. **Next**
   - Uploads in parts for the Keyhole server too (S3 has them since 0.5).
   - Range decryption so encrypted media can stream; changing the encryption key.
2. **Later**
   - Several storages at the same time (the alias is already in the link).
   - Show the cache status in settings; offline marker on video.
   - Bases covers.

## Guidelines compliance

- Follows the plugin guidelines: id `keyhole`, `isDesktopOnly: false`, no Node or Electron APIs, `requestUrl` only, no telemetry, eslint-plugin-obsidianmd clean.
- The README discloses network use and the need for a storage account.
- Changes reach `main` only through pull requests with green CI. A version bump on `main` publishes the release automatically.

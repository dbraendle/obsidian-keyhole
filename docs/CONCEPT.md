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
- **One place per vault, named by the vault file** (`src/vault-identity.ts`). `{prefix}` (setting "Folder in storage") is optional: empty is the top level, for a bucket or account used by one vault only. `{prefix}keyhole-vault.json` names the vault by `vaultId`, the random id from the synced settings (`src/keychain.ts`). Every device checks it once per session (again after a settings change) before the first write; all puts and deletes go through a backend wrapper that waits for the check (`guardWrites`), reads never do, and neither does taking a mark back (it only keeps a file this device shows). Decisions, by what the file in this vault's folder names, and for a vault in a folder also the file at the top level of the bucket:

  | Folder's file | Top-level file (vault in a folder only) | Result |
  | --- | --- | --- |
  | missing (404, or 403 = missing without `s3:ListBucket`), or no `vaultId` | missing, unreadable, no `vaultId`, or this vault | claim: write this vault's id (never into a file naming another key than the settings), go on |
  | this vault's id, or an id this device used before (`keyhole-vault-ids`) | same | go on, write nothing |
  | unreadable (offline, server error, malformed) | not read | go on (fail open), write nothing, check again next time |
  | another id | not read | ask "is it this vault?"; Connect: take the id over (`vaultId` in the settings; the old id joins this device's earlier ids, so keychain entries migrate), go on; otherwise held back: "choose another folder" (vault in a folder) or "use a bucket of its own" (vault at the top level) |
  | missing or this vault | another id | ask; Connect as above; otherwise held back: "use a bucket of its own" |

  Held back means no upload, mark, pointer or delete in that place for this session (until the settings change or a connection test asks again); reading links goes on. Choosing the top level as a new place (set-up guide, connection test, emptying the setting; skipped if the top-level file already names a vault, then the table decides) is refused while folders of the bucket hold another vault's file: one folder listing (`listFolders`: S3 `delimiter=/`, one page; WebDAV one PROPFIND Depth 1; Keyhole server one listing request), then the vault file of at most 50 top-level folders (month folders, `index/` and `removed/` skipped). Deeper folders are not looked into; if listing fails, nothing is refused. This check runs before the top level is claimed. Nothing is ever moved automatically; moving a top-level vault into a folder with a redirect through the Keyhole server is a possible later addition.
- **Content-addressed keys.** `{prefix}{yyyy}/{mm}/{sha256[0:16]}-{safe-name}`. The same file always maps to the same key, so caches never go stale and duplicate uploads cost nothing.
- **Each file once, across months and devices (setting "Store each file only once", off by default in 0.12 because 0.11 clean-up deletes for good and knows neither pointers nor marks; planned on by default later).** Files keep their readable place, and the key keeps the hash of the bytes that went up: one key always holds one content, so no key is ever overwritten with different bytes. Next to the files, a pointer per content, `{prefix}index/{id}-{tag}`, holds the key the content went to (`keyhole-index-v1\n<key>\n<mac>\n`); `{tag}` is the first 16 hex of the target key's own hash (or encrypted id). Before an upload Keyhole lists `index/{id}-`, reads the newest pointer and checks that its target still exists; then the new link points there and nothing goes up. Otherwise the file is uploaded and a pointer written.
  - **The pointer's id is taken from the file as it was picked**, because image encoders produce different bytes on different devices. A picture that was shrunk or stripped of metadata gets `sha256("keyhole-rendition-v1\n" + sha256(original) + "\n" + settings)`, so the same original prepared differently (say, with and without location) never gets linked in place of the other. The key is still named after the uploaded bytes, so two devices that encode the same picture differently and miss each other's pointer store two objects (both links stay valid); nothing is overwritten. On reuse, the device does not put its own encoding into its cache, because the stored file may be another device's.
  - **A pointer is only a shortcut.** Missing, unreadable or leading nowhere means "upload it"; every error is swallowed. Nothing about pointers can lose a file, and they need no migration: files from before simply get a pointer the next time they are uploaded.
  - **Encrypted files**: the pointer name is a keyed hash of the content id (`indexId`), so the storage cannot tell which content a pointer stands for, and the pointer carries an HMAC over its name and target (`indexMac`), so the storage cannot point new links at another of the vault's files. Plain and encrypted pointers are never mixed. The encrypted object's own name stays the keyed hash of the uploaded bytes, so the check after decrypting is unchanged.
  - **With marks for deletion** (see 8): reusing a file through its pointer takes its mark back; a reuse whose unmark fails uploads instead. Deleting marked files sweeps pointers whose tag matches no object in the storage (from the listing alone, no reads) and that are older than a day, also those left by older versions or by deletes outside Keyhole. So no content hash or file name outlives the file for long, for example after "Encrypt existing files" and clean-up.
  - **Clean-up**: pointers are not uploads and are never offered. Reusing a file rewrites its pointer, then checks once more that the file is there; clean-up reads only the pointers rewritten within the grace period and treats their files as new, because the note that reuses one may not have reached this device yet. A recent pointer that cannot be read stops clean-up. The confirmation re-checks storage, notes and grace period before anything is moved.
- **Trade-off:** without the plugin the embed shows as broken. It still shows a readable file name, and it never makes an unauthenticated request.

### 2. Credentials never touch the vault

- Tokens and secret keys live in Obsidian's keychain (`app.secretStorage`, 1.11.4+), which is device-local: encrypted with the OS keychain on desktop and native secure storage on mobile. It is vault-scoped on desktop but shared by all vaults on mobile, so every entry is named per vault: `<base id>-<vault id>` (`src/keychain.ts`), with a random vault id created once in the synced settings. Entries under the fixed ids of 0.11 and before are copied over once when their host binding (or, for the encryption key, its fingerprint) fits, and never removed.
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
- **Local first** (since 0.12): each file is saved as a normal attachment (`getAvailablePathForAttachment`, large files written in 16 MB pieces) and linked in the note before anything goes up. Then it takes the same way as moving an existing local attachment (`Migrator.moveAdded`): upload, **confirm** (the storage lists the key, with the size that went up where it reports one; a linked existing file counts only if it still exists; a storage that cannot list at all, answering 403, 405 or 501 to the listing, is taken at its word for the upload it accepted, as before 0.12), rewrite that one link, save the note, and only then move the local file to the trash, unless another note, a canvas or a second link in the same note still uses it.
  - The link is rewritten in an editor that is editing the note (Live Preview or source mode; only the changed part, so cursor and undo history survive), otherwise in the file with `vault.process`. Reading view does not count: it saves its own copy of the text, so a change made through its editor never reaches the file. Either way, a rewrite counts only once the note read back from disk contains it.
  - Failure (offline, storage down) or the app being killed (iOS ends Obsidian in the background during a large upload): the note keeps the local attachment, nothing is lost, and the hint bar offers to move it later. Files being uploaded are left out of the hint and "move", so nothing goes up twice.
  - The local copy is the file as added (original), not the shrunk picture: it is saved without waiting for image processing, opens in Obsidian like any attachment, and moving it later gives the same content id (and so the same storage file with "store each file only once").
  - Notes from earlier versions may still hold a placeholder `![name](keyhole://uploading/<id>)` whose upload never finished. It renders as "upload did not finish".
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
- **The storage names the vault's key** (`src/vault-key.ts`): the vault file `{prefix}keyhole-vault.json` holds `{"format":"keyhole-vault-v1","vaultId":"<16 hex>","e2eFingerprint":"<16 hex>"}`; both fields are optional (files of 0.12.0-beta.10 hold only the fingerprint), a field Keyhole does not know means nothing to it but is kept when it rewrites the file (so a later version can add fields to the same format), a known field that is malformed makes the file unreadable (left alone). Keyhole only ever adds a missing field to it, never writes over another value, and never writes while the file cannot be read. Settings sync is not guaranteed; a device without the settings would otherwise create a second key. Before a key is created or accepted, the file is read: if it names a key, no new one is created and the fingerprint is taken over into the settings; only that key is accepted. Without the file (vaults encrypted before it existed), the vault's encrypted uploads stand in: a new key is refused if there are any, and a key is accepted only if it decrypts one of the three smallest. If the storage cannot be asked, nothing is created or accepted. Before an encrypted upload, the device's key is compared with the file once per session (again after a settings change); a mismatch refuses the upload, an unreachable storage falls back to the settings' fingerprint. Where the file is missing, a device whose key fits writes it (on start or before an upload). It is never overwritten with another fingerprint. Its name is never an upload key, pointer or mark under any prefix. Multiple keys per vault are out of scope.
- **Bound to the name**: after decrypting, the keyed hash of the content is compared with the id in the object name, so the storage cannot serve another or an older encrypted file under that name.
- **Object names**: `{prefix}yyyy/mm/{keyed hash of the content, 32 hex}.khe`. Deterministic per vault key (uploading twice stores once), meaningless without the key.
- **The file name lives in the link's fragment**: `keyhole://main/2026/11/<id>.khe#photo.jpg`. The fragment never leaves the vault. It tells the renderer the file type and gives the file its name back. This extends the link format without changing existing links; versions before 0.6 show such a file as a download card with unreadable content.
- **Uploads**: the file is encrypted while it is read (`encryptedSource`), so encrypted uploads in parts need no more memory than plain ones.
- **Offline cache**: holds what the storage holds, so ciphertext for encrypted files; it is decrypted on every load.
- **Consequences**: no streaming (media is downloaded and decrypted as a whole, until range decryption is built); files uploaded before stay readable and unencrypted.
- **Existing files** (0.7): "Encrypt existing files" downloads each unencrypted file, uploads it again encrypted (without shrinking it a second time) and rewrites the URLs in notes and canvases. It does not delete the old objects: other devices may not have synced the rewritten notes yet, so that is left to the clean-up.
- **Not yet**: changing the key.

### 8. Deleting: mark first, delete later (since 0.12)

No device can know that a file is unused. It sees only its own copy of the notes, and that copy may be behind: another device may not have synced for weeks, a folder may be left out of sync on a phone, and scripts can write notes while Obsidian is closed. A grace period on upload age does not help: a two-year-old photo can be linked again tomorrow, or sit in a note only a phone has. So deleting is a decision that waits, and the waiting starts when the decision is made, not when the file was last used.

- **Marking, nothing else.** Clean-up and "Mark for deletion in storage" write a mark `{prefix}removed/{yyyy}-{mm}-{name}` for the upload `{prefix}{yyyy}/{mm}/{name}` (`src/marks.ts`), under the prefix the key itself was uploaded with. The file is not moved or touched, so every link keeps working on every device and every version, including 0.11. The storage dates the mark when it writes it (`LastModified`), so the age needs no clock on the device. Only uploads can be marked. A mark is never an upload key and no upload is a mark, under any prefix: marks lie one level above the month folders and their name starts with `<yyyy>-`, an upload's last segment with hex digits. One flat folder, so listing all marks is one request on every backend. The mark's text is `keyhole-removed-v1\n<key>\n`, with a third line `kept` for a mark taken back by a device that may not delete. A mark whose first line names a later format (`keyhole-removed-v2` …) is not for this version to read: deleting leaves its file alone and says so, taking it back works as for any mark. A text without such a line (empty, damaged) is a plain mark.
- **Taking marks back** whenever a file turns out to be needed: the resolver tells the `MarkKeeper` about every file it shows (also a file card, for which nothing is loaded), and the keeper unmarks it if it is in its list of marks (fetched per prefix at most every ten minutes, so showing files costs nothing extra); every upload unmarks the key it stored and every dedup reuse the key it links (a reuse whose unmark fails uploads instead); clean-up unmarks marked files that this vault links; deleting unmarks those instead of deleting them.
- **Deleting** ("Delete marked files", manual, never automatic) deletes the files whose mark is at least N days old (setting, at least `MIN_MARK_DAYS` = 30), comparing the mark's storage date with the storage's clock (`serverTime()`, the `Date` header of any answer; without one it refuses). It reads each mark once more right before deleting its file (a fresh `GET`, cheap on every backend), deletes the file, then the mark. Fresh means past the app's HTTP cache (`StorageBackend.getFresh`, request header `Cache-Control: no-cache`): web requests are cached, the Keyhole server declares every file immutable for a year and other storage is kept for a while by its `Last-Modified` alone, so a plain read can return a mark that was deleted or written over since. The vault file, marks and pointers are always read this way; uploads never change and are read with `get`. The confirmation deletes exactly the marks it listed, from the storage and prefix it listed them from; if the settings changed meanwhile it stops (clean-up too). Pointers whose file exists nowhere and that are older than a day are swept; at worst that costs a later upload its shortcut.
- **The promise** is "deletes exactly the files marked at least N days ago and not shown or linked since", not "never deletes a file someone needs". Without a coordinator no device can know the second (one may be off for months), and Keyhole has none on purpose. Remaining windows, stated in the README: a device unused for longer than N days, a device still on 0.11 (does not know marks), and a file shown elsewhere in the very second it is deleted.
- **Why not a trash folder.** Until shortly before release, removing moved files to `trash/<day>/…` and devices brought them back on demand. Nine review rounds kept finding problems that all came from the file being in a second place: copying through the device (phones, size limits), conflicts when moving back, the day of a trash entry needing the device's or storage's clock, trash keys that an upload under a crafted prefix could imitate, slow WebDAV searches of the trash, S3 credentials limited to a prefix, and a MOVE request in the Keyhole server just for this. Marks keep the file in place and remove all of that. The trash format never shipped. (The design before was tagged `backup/dedup-trash-with-emptying`.)

Later (0.13 or after): a view of marked and unused files with origin device, upload time and the note they were uploaded for (written once into the pointer, encrypted with end-to-end encryption; extra lines in the pointer are ignored by 0.12), an explicit "delete note and its Keyhole files" command, a local index of where a file is used, and deleting marked files on the Keyhole server itself.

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

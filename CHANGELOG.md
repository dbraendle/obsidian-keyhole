# Changelog

## 0.12.2

- **Keyhole no longer works from an old copy of the vault file, a mark for deletion or a pointer.** It read them like uploads, through Obsidian's cache for web requests. The Keyhole server declares every file unchanging, and other storage is kept for a while by its date alone, so the answer could be what the file held earlier. A device could miss encryption that was turned on elsewhere after it first read the vault file, and "Delete marked files" could delete a file that another device had protected since this device last read its mark (reproduced only by putting the old mark into the cache on purpose, but a deleted file is gone). Everything that can change in the storage is now always read fresh; uploads never change and are read as before. This closes the gap named under 0.12.1 as far as the cache goes. What stays: Keyhole asks the storage about the vault once per session, so a device that simply keeps running notices encryption that was turned on elsewhere only at its next start, after a settings change or after a connection test. With "Store each file only once" on, "Clean up storage" now reads the pointers of the last 7 days anew each time it opens, which takes longer after many uploads. Tested in Obsidian on desktop with the Keyhole server and with an imitated S3 that checks every signature; not on phones or against a real S3 service.

## 0.12.1

- Keyhole asks once per vault whether to turn on "Store each file only once": after the update (at the next start, or at once when Obsidian updates the plugin while it runs), or the start after the set-up guide, never together with another question. It stays off by default because Keyhole cannot see whether a device with 0.11 is still around; the question says when it is safe (every device on 0.12 or later) and turns it on with one tap. "Leave it off" changes nothing and is not asked again; the setting is under Uploads. A vault that has it on already is not asked.
- **A device whose plugin settings did not sync no longer uploads unencrypted into an encrypted vault.** Such a device believed the vault was unencrypted and uploaded in the clear, also after answering "Connect" to "Is this the same vault?". The vault file in the storage names the vault's key: Keyhole now takes that fingerprint over into the settings like the vault's id, turns "Encrypt new uploads" on and asks for the key. It asks the storage before every upload decides whether to encrypt, also when the storage was not reachable on start; until the key is on the device, nothing is uploaded from it (files stay local attachments). A device where encryption was switched off on purpose keeps its setting. The question about storing each file only once waits until the key is there. Files such a device uploaded before this version stay unencrypted in the storage: "Encrypt existing files" uploads them again encrypted and rewrites the links; the old copies are then only marked by "Clean up storage" and stay until you delete marked files.
- Known gap, to be closed next: Keyhole reads the vault file and the marks for deletion through Obsidian's cache for web requests, and the Keyhole server (0.7.1 and older) declares every file unchanging. A device that read the vault file before encryption was turned on elsewhere can therefore keep working from an old copy and miss it. Seen with the Keyhole server; whether other storage is affected, and for how long, is not checked yet.

## 0.12.0

- **Coming from 0.11:** update every device before you clean up, delete marked files or turn on "Store each file only once" (older versions delete for good and know neither marks nor pointers). A second device whose plugin settings do not sync asks once whether it is the same vault: answer **Connect**. If one vault uses the top level of a bucket and another vault a folder in the same bucket, the vault in the folder is held back after the update (it uploads, marks and deletes nothing there; its links keep showing): give it a bucket of its own.
- Uploads also work where the storage cannot list files: S3 credentials without the right to list (or allowed to list the vault's folder only) and WebDAV servers without `PROPFIND` (plain nginx). There the upload counts as stored when the storage accepts it, as before 0.12; everywhere else Keyhole still waits until the storage lists the file. In the release candidates such uploads were reported as failed although the file was stored.
- A file shown as a card (documents, archives and other files without a preview) now counts as shown, like pictures, audio, video and PDFs: its mark for deletion is taken back. Before, only pressing its download button did that.
- Marks for deletion and the vault file leave room for later versions. A mark written in a later format (`keyhole-removed-v2` …) never gets its file deleted by this version; "Delete marked files" says so and leaves it. Fields a later version adds to `keyhole-vault.json` are kept when this version adds a missing field.
- The README says how "Store each file only once" compares videos: by their picture and sound data, so a copy that differs only in rotation or in a cut noted in the container links the video stored before.
- If a picture cannot be prepared while its location (or all metadata) is set to be removed, it no longer goes up as the original with its metadata: the upload fails, the local attachment stays, and Keyhole says why. With metadata kept, a picture that cannot be shrunk still goes up as it is.
- "Delete marked files" lists the names of the files it is about to delete.
- The README says that videos and other files go up with their metadata (a phone video usually carries its location).
- Marks are taken back more reliably. A device that fails to check its marks (back online, but the storage not reachable yet, for example while a VPN connects) tries again after 1, 2 and 5 minutes instead of waiting for the 30-minute check. A device whose credentials may not delete (no `s3:DeleteObject`) takes a mark back by writing it over with a "kept" mark (a third line `kept`); "Delete marked files" treats such a mark as no mark and removes it. If the storage refuses both, Keyhole says so once on that device. The confirmation of "Delete marked files" and the README now say plainly that a device protects a file it shows only once it could take the mark back, with a connection to the storage.
- **No second encryption key by accident.** A device whose plugin settings had not synced believed the vault was unencrypted and offered to create a new key; files encrypted with it could not be read on any other device. The key's fingerprint (not secret) is now also kept in the storage, as `keyhole-vault.json` in the vault's folder. Keyhole reads it before creating or accepting a key: if the vault already uses encryption, no new key is created, the fingerprint is taken over into the settings, and only the existing key is accepted. Vaults encrypted with an earlier version get the file from the first device with the right key; until then their encrypted files decide (a key must open them). Before an encrypted upload, the device's key is compared with the storage's fingerprint; on a mismatch the upload is refused instead of encrypted with the wrong key. If the storage cannot be reached, no key is created or accepted, and uploads fall back to the settings' check. Reading files is not affected.
- **Each vault's place in the storage is marked with the vault's id** ("Key prefix" is now called "Folder in storage" and stays optional: a vault with a bucket of its own can use the top level). The first device of a vault that uses a place writes the vault's random id (from the plugin settings, not secret) into `keyhole-vault.json` there; vaults from earlier versions get it silently from their first 0.12 device. Every device checks it before uploading, marking or deleting. If it names another vault, Keyhole asks whether it is this vault, set up on a device whose plugin settings did not sync: **Connect** takes the id over (secrets and the encryption key saved on the device keep working) and is not asked again; otherwise Keyhole uploads, marks and deletes nothing there for this vault until another folder is chosen (reading links goes on; a connection test asks again). A vault at the top level owns the whole bucket: no second vault can go there, neither at the top level nor into a folder ("use a bucket of its own"), and the top level cannot be chosen as a new place while other vaults keep files in folders of the bucket (checked once when it is chosen: one folder listing, at most 50 folders). A vault file that cannot be read never blocks uploads and is never written over. The set-up guide asks for the folder with the vault's name as a suggestion and allows leaving it empty; the warnings about vaults without a folder are gone. Nothing is moved automatically; links and keys do not change.
- **Pasted, dropped and picked files are saved in the vault first.** Keyhole saves each file as a normal attachment (where Obsidian's "Files & links" settings put attachments) and links it, then uploads it, and switches the link to `keyhole://` and moves the local copy to the trash only once the storage confirms the upload (it lists the file, with its size where the storage reports one). Before, the note held an "Uploading…" placeholder: if the app was closed during the upload (iOS ends Obsidian in the background during a large video upload), the placeholder stayed and the file was neither in the storage nor in the vault. Now a failed or interrupted upload leaves a working local attachment that the hint bar offers to move. The setting "Keep a local copy if the upload fails" is gone (that is now always the case); "Remove local copies after moving" also applies to these files. A large video is briefly on the device twice, and a sync service may pick up the local copy before it goes to the trash. Placeholders left in notes by earlier versions show "Upload did not finish".
- Every upload is confirmed the same way before a link is rewritten, also when moving local attachments. Moving rewrites a note that is open for editing through its editor (cursor and undo history stay; in Reading view through the file), and a local file goes to the trash only once the saved note carries the new link.

- **Store each file only once** (setting, off by default in this version): before uploading, Keyhole looks up a small pointer per file (folder `index` in the storage) and links the file that is there already, also across months, file names and devices. Files keep their readable names; files uploaded before get a pointer the next time they are uploaded. If the look-up fails, the file is simply uploaded as before. Turn it on only once every device runs 0.12 or later: older versions delete for good when they clean up and do not know that a file was linked again.
- **Deleting in two steps.** Clean-up and "Mark for deletion in storage" (formerly "Delete from storage") no longer delete: they mark the file. The file stays where it is, and every link keeps working; the marks are small files in the folder `removed/` next to the uploads. A mark is taken back as soon as a file turns out to be needed: when a device shows it, when it is uploaded or linked again, or when a note on the deleting device links it.
- **Delete marked files** (settings, and the clean-up dialog) deletes the files marked at least a set number of days ago (30 by default, never fewer), by the storage's clock. Keyhole never does this on its own. Update every device to 0.12 first; pick the number of days longer than any of your devices goes unused. A storage that does not report its time cannot have marked files deleted from Keyhole. Only files Keyhole uploaded are marked.
- Marks are taken back reliably: each device remembers which files it showed (for 60 days) and takes back their marks the next time it reads the list of marks, so a file shown offline, or just after another device marked it, keeps its place too. A file shown only before it was marked keeps its mark.
- "Delete marked files" also reads notes that sync in or change while it runs and keeps the files they link. It works on four files at a time and shows how far it is ("12 of 340").
- Uploads no longer fail with S3 credentials that may not delete (no `s3:DeleteObject`): a mark is deleted only if there is one. Credentials that may list exactly the vault's prefix, but not the folder `removed/` below it, can read the marks too.
- Clean-up leaves files alone that were linked again within the last 7 days, like new uploads.
- S3 reads the storage's clock from any answer, so credentials limited to the vault's prefix work too.
- Secret and key fields (settings and set-up guide) read what is in the field when you press the button: on phones, pasting or autofill did not always register, and Keyhole asked you to paste again. A storage secret field now refuses an encryption key (`keyhole-key-v1:…`) and says where it belongs.
- Storage errors from S3 and R2 name the reason when it tells what to fix (secret does not match the access key ID, unknown access key ID, device clock off, no such bucket, missing permission).
- An encrypted picture whose link lost its file name on the way into the page (seen on a Mac) showed as a download card with the storage id as name. Keyhole now takes the name from the embed's alt text, so it shows as a picture again, or says clearly that this device lacks the encryption key.
- The set-up guide no longer opens on its own on a device that already has a storage secret (after an update, or when only the encryption key is missing there). Keyhole says once what is missing and where to add it.
- A video or audio file uploaded on a phone could stay black after the app had been in the background: Keyhole kept it as a reference to the picked file, which can stop being readable. It now keeps only bytes already in memory (or streams/downloads), and a player that fails to load retries once without the in-memory copy.
- "Delete marked files" is labelled as a beta feature, with a short explanation of what it cannot protect. Showings now count longer than the deletion period, and a device checks them again as soon as it is back online or in the foreground, and every 30 minutes while Obsidian runs.
- New tool and command "Move all local attachments to the storage", next to "Bring all files back into the vault" (the same as "Move all" in the file overview, easier to find).
- "Store each file only once" compares videos (MP4, MOV, M4V) by their media data, so a copy whose container differs only in metadata is recognized. Videos picked from the iPhone's photo library are converted by iOS on every pick and are not recognized again (see Limitations in the README).
- Metadata in pictures is kept by default (date, camera, place); removing the location or everything is a choice in the settings. Settings saved before keep their value.
- Upload status moved into the note: the bar at the top of the note says "Uploading 2 files…" and then "uploaded", instead of a notice that covered the app's top bar on phones. Problems are still reported as notices and go away after 10 seconds (or with a tap).
- WebDAV listings ask for a few folders at a time and skip folders outside what is asked for.
- **Several vaults on one phone.** Obsidian shares one keychain between all vaults on phones and tablets, so two vaults with different storages overwrote each other's secrets and encryption key. Keyhole now keeps them per vault, named after a random vault id it adds to the settings once. Secrets and keys saved by earlier versions are carried over automatically (a storage secret only if it was saved for the configured address, a key only if it is the vault's key) and stay where they were for other vaults; nobody is asked again for a secret this device has.
- The set-up guide opens on its own only on a truly new device. A device that worked with the vault's storage before (a secret saved, a connection test passed) or holds a Keyhole secret or key gets a one-time notice about what is missing instead.
- Settings: the vault-wide actions (file overview, clean-up, deleting marked files with its number of days, bringing all files back) are now together under **Tools**. "Clear cache" stays with the offline cache.
- Editing view (Live Preview): a click on a Keyhole file card, PDF header or status line places the cursor at the end of its line, so you can keep writing below it. Before, the click went nowhere. Buttons, links, audio and video controls and PDF pages work as before.
- Editing view: a right click on the bottom-right corner of a Keyhole picture (where Obsidian puts its resize handle) or on the buttons over it opens Keyhole's menu instead of Obsidian's image menu, whose items do nothing for these files.

## 0.11.6

- WebDAV: uploads into folders that do not exist yet work on Nextcloud again. Nextcloud answers 404 instead of 409 when more than one folder level is missing, so the first upload of a new account and the first upload of a new year (`2027/01/`) failed; Keyhole now creates the folders in that case too.

## 0.11.5

- Updates development dependencies (Obsidian API types 1.16.0, ESLint, typescript-eslint, Vitest, Node types) and the CI's setup-node action, and moves two build-time packages past published advisories (cross-spawn 7.1.2, minimatch 11.0.10). None of them is part of the plugin itself; no functional change.

## 0.11.4

- Adds Buy Me a Coffee as a third funding link. No functional change.

## 0.11.3

- Adds Ko-fi as a second funding link. No functional change.

## 0.11.2

- Pasting: whether the clipboard holds real text next to a picture is now decided by a small scanner that only looks at the text between tags, instead of stripping tags with patterns (a code-scanning finding). The result was only ever used as a yes/no; nothing from the clipboard was inserted as HTML.

## 0.11.1

- Adds a funding link (GitHub Sponsors) to the plugin's entry in Obsidian. No functional change.

## 0.11.0

- One switch per kind of file instead of the choice "all files / media only / images only": pictures, audio, video, PDFs and other files can be turned on and off separately, for example to upload PDFs only. An existing choice is carried over.

## 0.10.0

- Set-up guide: the first time Keyhole is enabled in a vault without storage, a guide goes through storage (with a connection test), uploads, encryption, the upload button on phones and the attachments already in the vault. On a device that has the vault's settings but not its secret or encryption key, a short version asks only for those. Both open once, can be left at any point, and are available again from the settings and the command palette.
- "Move all" in the file overview moves every local attachment that notes show to the storage in one go.

## 0.9.0

- The upload button in the mobile toolbar can take the place of the paper clip, so that the one button left uploads instead of saving into the vault. The setting has three choices now: not in the toolbar, next to the paper clip, instead of the paper clip. Keyhole puts the paper clip back when it is switched off or uninstalled.
- The question Keyhole asks once on a phone or tablet offers both placements.

## 0.8.0

- File overview (Settings → Keyhole, or the command palette): one window that lists the attachments stored in the vault and the files in your storage, with sizes. Each file can be uploaded or brought back on its own.
- "Metadata in pictures" is a setting of its own now, independent of shrinking: keep everything, remove the location, or remove everything. JPEG and PNG are cleaned without re-encoding. Before, a picture lost all metadata when it was shrunk and kept all of it otherwise.
- A picture that could not be made smaller was uploaded with its location even though shrinking was on. Its metadata is now treated like that of every other picture.
- The upload button for the mobile toolbar is a switch that shows whether the button is there and removes it again.

Existing settings keep their behaviour: with shrinking on, metadata is removed as before; with shrinking off, it is kept as before.

## 0.7.1

- "Storage name in links" can no longer be changed by typing into a field. The setting shows the current name and explains what it is; changing it goes through a dialog that counts the links in the vault that would stop working.
- Clearer description for "Folder in storage".

## 0.7.0

- "Encrypt existing files" (Settings → Keyhole → Encryption, or the command palette): files uploaded before encryption was turned on are uploaded again encrypted, and the links in notes and canvases are rewritten. The old unencrypted copies stay in the storage until you remove them with "Clean up storage".
- The Keyhole server lives in its own repository now: https://github.com/dbraendle/keyhole-server. Nothing changes for the plugin or for running servers.

## 0.6.0

- Optional end-to-end encryption (Settings → Keyhole → Encryption). Files are encrypted on the device with AES-256-GCM before upload; the storage provider sees neither content nor file names. You get a key that you save in your password manager and paste once on every device. There is no recovery if the key is lost, so encryption only turns on after you pasted the saved key back.
- Encrypted files keep their name in the link (`…/<id>.khe#photo.jpg`); existing links and files are unchanged and stay unencrypted.
- The offline cache keeps encrypted files encrypted.
- Encrypted audio and video are downloaded completely instead of streamed.

## 0.5.0

- Large files on S3-compatible storage are uploaded in parts (multipart upload, 8 MB each, for files over 16 MB). Only one part is in memory at a time, which avoids crashes with big videos on phones. If a part fails, the unfinished upload is aborted, so no leftovers are stored.
- Keys stay the same: the content hash is now computed piece by piece for large files.

## 0.4.6

Hardening after a security review. No change to notes or links.

- Secrets are tied to the server they were saved for. If the storage address in the settings changes to another host, Keyhole asks for the secret again instead of sending a token or password there. Existing secrets are tied to the configured server on first start.
- The keychain entries Keyhole reads are fixed in the code and can no longer be chosen through the settings file.
- Clean up storage only offers files that Keyhole uploaded under this vault's key prefix, never other files in the same bucket.
- Moving attachments keeps local files that a canvas still uses.
- Files show up right after Keyhole is switched on. Before, the notes stayed empty until Obsidian was restarted if the settings were open in their own window.
- PDFs are rendered with code evaluation switched off in pdf.js.
- Keyhole no longer undoes other plugins' changes to link handling when it is switched off, and it copes with Obsidian versions that do not let plugins change the mobile toolbar.
- "Bring back into the vault" in the file viewer reports failures instead of always reporting success.
- README: more precise about what is synced (settings, including the access key ID), what the storage provider sees (file names), the clipboard and the offline cache.

## 0.4.5

- Release files come with GitHub artifact attestations (verifiable build provenance).
- Styles no longer use `!important` or `:has()` (faster style updates, easier for themes to override).
- README explains why Keyhole reads all notes (clean-up, restore) and the clipboard (paste, copy link).

## 0.4.4

- "Clear offline cache" also reloads the files in open notes, so they come fresh from storage right away.

## 0.4.3

- PDF box in notes is a little lower (65 % of the window instead of 70 %).

## 0.4.2

- PDFs and other embeds always fit the note width (on iOS a PDF could grow to its pixel width and scroll sideways).
- File viewer shows "Loading…" right away and hides PDFs of the note behind it while open (iOS drew them through the window).

## 0.4.1

- Hint bar sits in the scrolling note content below the title (it hid under the floating header on phones and did not scroll).
- PDF viewer: page count, pages rendered only near the visible area and released when far away (long PDFs on phones), stable layout while scrolling, the file name from the link.
- Clean-up explains when only recent unused files exist.

## 0.4.0

- Right-click (long-press) menu on Keyhole files: open, copy link, download/share, bring back into the vault, delete from storage.
- Plain links `[text](keyhole://…)` open the file in a viewer.
- Bring Keyhole files back into the vault, per note or for the whole vault – your way out.
- Clean up storage: lists files no note in this vault uses anymore; delete what you pick (files from the last 7 days hidden by default).
- Hint bar on notes that still have local attachments, with a one-tap move.
- Keyhole server: `GET /f/?list=1` lists stored files (bearer token only).
- Proper singular/plural texts.

## 0.3.0

- Interface in English and German, following Obsidian's language setting. More languages: add a file in `src/i18n/`.
- Moving attachments reports attachments that are not on this device yet (e.g. still syncing) instead of skipping them silently.

## 0.2.0

- Move a note's local attachments to your storage (command and note context menu): uploads, shrinks images, rewrites embeds (sizes like `|300` are kept), trashes local files no other note uses.
- Setting: remove local copies after moving (on by default).

## 0.1.0 – unreleased

- Upload on paste and drop, plus an *Upload files* picker with multi-select (ribbon, command, editor menu).
- Storage: S3-compatible (SigV4 on Web Crypto), WebDAV, and the Keyhole server.
- Rendering of `keyhole://` embeds in Reading view and Live Preview: images, PDF (pdf.js), audio and video (streamed via signed URLs), download cards for other files.
- Credentials in Obsidian's device-local keychain; offline cache in IndexedDB.
- Fallback to a local attachment when an upload fails.
- Keyhole server: zero-dependency Node server with bearer tokens, signed URLs and Range support.

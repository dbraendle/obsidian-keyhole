# Keyhole

Keep your Obsidian attachments on storage that belongs to you. Drop or paste a file into a note as usual: Keyhole uploads it to your own S3-compatible bucket, WebDAV or server and shows it in the note. Your vault stays small, and nothing is ever public.

![Drop in a file. It goes to your storage: a note showing a picture, a video, an audio file and a PDF that all load from private storage](docs/listing/desktop-1-note.png)

**[Install from the Obsidian community directory](https://community.obsidian.md/plugins/keyhole)** · [Website](https://keyhole.dbraendle.com/) · [Set-up](#setup) · [Privacy](#privacy-and-network-use) · [Limitations](#limitations)

## What it does

- **Private by design:** nothing is publicly readable. Notes contain only `keyhole://` links, never tokens or signed URLs.
- **Secrets stay on the device:** keys, tokens and passwords live in Obsidian's keychain, not in your vault, so they are never synced or committed to Git.
- **All kinds of files:** pictures, PDFs rendered in the note, audio and video (streamed from S3 or the Keyhole server), and any other file as a download card. One switch per kind decides what is uploaded.
- **Works where attachments work:** Reading view, Live Preview, hover previews, Canvas and the image viewer, on desktop and mobile.
- **Optional end-to-end encryption:** files are encrypted on your device before upload, so the storage provider sees neither content nor file names.
- **Smaller pictures, metadata your choice:** photos are shrunk on the device; date, camera and place are kept unless you choose to remove them.
- **Offline:** files you have viewed are kept on the device, up to a size limit you choose.
- **No lock-in:** every file can come back into the vault as a normal attachment, one by one or all at once.
- **Never lose a file:** a file you add is saved in the vault as a normal attachment first and replaced by its Keyhole link only once the storage confirms the upload (it lists the file; a storage that cannot list, such as S3 credentials without the right to list or a WebDAV server without `PROPFIND`, is taken at its word when it accepts the upload). If the upload fails or the app is closed meanwhile, the local attachment stays, and you can move it later.

| | |
|---|---|
| ![See where every attachment lives: the file overview](docs/listing/desktop-2-overview.png) | ![Optional end-to-end encryption](docs/listing/desktop-3-encryption.png) |
| ![Smaller pictures, no location data](docs/listing/desktop-4-pictures.png) | ![Bring any file back. No lock-in.](docs/listing/desktop-5-bring-back.png) |

On phones and tablets:

<p>
  <img src="docs/listing/mobile-1-note.png" alt="Your attachments on every device" width="32%">
  <img src="docs/listing/mobile-2-insert.png" alt="Add a photo, skip the vault: the upload button next to the paper clip" width="32%">
  <img src="docs/listing/mobile-3-move.png" alt="Photos already in the vault? One tap moves them to your storage" width="32%">
</p>

> Keyhole is in beta. It is tested on macOS and iPhone. The newer features (end-to-end encryption, large uploads, the file overview and the set-up guide) have not been tried on a phone yet, and Android has not been tested at all. Design notes: [docs/CONCEPT.md](docs/CONCEPT.md).

## Storage you can use

| Storage | Examples |
|---|---|
| S3-compatible | AWS S3, Cloudflare R2, Backblaze B2, Wasabi, Garage, SeaweedFS, MinIO |
| Keyhole server | [keyhole-server](https://github.com/dbraendle/keyhole-server): a small server of its own, no dependencies, Docker image |
| WebDAV | Nextcloud, Synology, rclone `serve webdav`, Caddy, nginx |

Keep your bucket **private**. Keyhole never needs public access, and it needs no CORS configuration.

## Install

Open *Settings → Community plugins → Browse* in Obsidian, search for **Keyhole**, install and enable it. Or start from its [page in the community directory](https://community.obsidian.md/plugins/keyhole).

Manual install: download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/dbraendle/obsidian-keyhole/releases/latest) into `<vault>/.obsidian/plugins/keyhole/`.

## Setup

The first time you enable Keyhole, a **set-up guide** opens and goes through it step by step: connect your storage, choose this vault's folder in it, test it, choose what is uploaded, decide about encryption, place the upload button (on phones) and move the attachments you already have. You can leave it at any point and open it again from the settings or the command palette. On a second device that already has the vault's settings, a short version only asks for what never syncs: the secret and, if you use encryption, the key.

The same by hand:

1. Enable Keyhole under *Settings → Community plugins*.
2. Open **Settings → Keyhole** and choose your storage.
3. Enter the endpoint, bucket and access key ID, or your server URL.
4. Paste the **Secret access key** (or **Token or password**) and press **Save**. It is stored in this device's keychain, not in the vault, so do this once on every device.
5. Click **Test connection**.
6. Under **Uploads**, set the **Folder in storage** if several vaults share this storage (for example the vault's name), or leave it empty.

### Folder in storage

The setting *Folder in storage* (a key prefix such as `my-vault/`) is optional. Uploads, the pointers of "Store each file only once" (`index/`), the marks for deletion (`removed/`) and the vault file (`keyhole-vault.json`) all go into it. Leave it empty if the bucket (or WebDAV account, or Keyhole server) is only for this vault: then everything goes to the top level, without a pointless subfolder. The set-up guide asks for it and offers the vault's name as a suggestion, but fills nothing in.

**Several vaults in one storage** are fine as long as every one of them has a folder of its own. Keyhole keeps them apart with the vault file: the first device of a vault that uses a place writes the vault's id (a random id from the plugin settings, not secret) into `keyhole-vault.json` there, and every device checks it before it uploads, marks or deletes anything:

- **The file names this vault:** nothing happens.
- **No file yet** (a new vault, or one set up with an earlier version): Keyhole writes it, without asking.
- **The file names another vault:** this can be the same vault, set up on a device whose plugin settings did not sync. Keyhole asks: *"This storage folder is already set up for a vault. Is it this vault (set up on another device)?"* **Connect** takes the vault's id over into this device's settings (secrets and the encryption key saved on this device keep working) and is not asked again. If it is another vault, Keyhole uploads, marks and deletes nothing there for this vault until you choose another folder; existing links still show. Answered by mistake? **Test connection** asks again.
- **A vault at the top level owns the whole bucket.** If the top level belongs to another vault, this vault can use neither the top level nor a folder of that bucket: use a bucket (or credentials) of its own. For the same reason, the top level cannot be chosen as a new place (in the set-up guide, the connection test, or by emptying the setting) while other vaults keep their files in folders of the bucket; a vault that already lives at the top level is checked as above instead. To find them, Keyhole lists the folders at the top level once (one request) and reads `keyhole-vault.json` in at most 50 of them; deeper folders are not looked into. If the storage cannot list them, nothing is refused.
- **If the file cannot be read** (offline, no permission), Keyhole goes on as before and never writes over it.

Keyhole never moves files to another folder on its own. A vault at the top level that should share its bucket stays where it is for now; moving it with a redirect through the Keyhole server may come later.

Changing the folder:

- **It only affects new uploads.** Files keep the key they were uploaded with, so every existing link keeps working, on every device.
- **Clean-up, the file overview and "Delete marked files" only see the folder that is set.** Files uploaded before stay where they are; Keyhole no longer lists them for clean-up. Files marked under the earlier folder keep their marks there, and deleting does not reach them.
- Set the same folder on all devices (it syncs with the plugin settings).

### Cloudflare R2 example

- Endpoint: `https://<account-id>.r2.cloudflarestorage.com`
- Region: `auto`
- Bucket: your private bucket
- Credentials: an R2 API token with *Object Read & Write* on that bucket only

### Keyhole server

```sh
docker run -d -p 127.0.0.1:8080:8080 -v keyhole-data:/data \
  -e KEYHOLE_TOKENS="$(openssl rand -hex 32)" ghcr.io/dbraendle/keyhole-server:latest
```

Put it behind HTTPS with a publicly trusted certificate (iOS ignores self-installed ones). Then use `https://your-host/f/` as the server URL. See the [keyhole-server repository](https://github.com/dbraendle/keyhole-server).

## Using it

- **Drop or paste** files into a note. Keyhole takes the kinds of files you switched on (pictures, audio, video, PDFs, other files, each with its own switch) that are under the size limit; everything else is left to Obsidian. Images are shrunk on the device first (configurable).
- Each file is first saved in the vault as a normal attachment (where Obsidian's *Files & links* settings put attachments) and linked in the note, so it shows right away. Then it is uploaded. Only once the storage lists the uploaded file (with its size) does the link switch to `keyhole://` and the local copy go to the trash (setting *Remove local copies after moving*). If the upload fails, or the app is closed meanwhile (iOS ends Obsidian in the background during a long upload), the note keeps the local attachment, and the hint bar below offers to move it. A large video is briefly on the device twice (the picked file and the vault copy), and a sync service may pick up the local copy before it goes to the trash.
- **Upload files** (ribbon icon, command palette or the editor's context menu) picks several files at once. On phones Keyhole asks once where this button should go in the toolbar above the keyboard: next to the paper clip, or instead of it, so that the one button left uploads. The setting can be changed later, and Keyhole puts the paper clip back when it is switched off or uninstalled.
- **Right-click a Keyhole file** (long-press on mobile) to open it, copy its link, download or share it, bring it back into the vault, or delete it from your storage.
- **Links work too:** `[Booking](keyhole://…)` without the `!` is a plain link; tapping it opens the file.
- Links look like `![photo.jpg](keyhole://main/2026/11/3f2a9c1e0b7d4a55-photo.jpg)`. Resize images as usual: `![photo.jpg|300](…)`.

### Moving existing attachments

![Hint bar on a note with local attachments](docs/images/01-hint.png)

Notes that still have local attachments show a small bar: **Move to Keyhole** uploads them (images shrunk), rewrites the embeds (sizes like `|300` are kept) and moves the local files to the trash. Files that other notes or canvases still use are kept. Shrinking is lossy: if you want to keep originals in full quality, switch off *Shrink images before upload* or *Remove local copies after moving* first. The same is available as a command and in the note's ⋯ menu.

To move everything at once, open the **File overview** and press **Move all**: every attachment that a note shows and that matches the upload settings is uploaded, one after the other. Let your other devices sync first.

### Your way out

**File overview** (settings or command palette) shows in one window which attachments are stored in the vault and which are in your storage, with sizes. Each file can be uploaded or brought back on its own.

**Bring all Keyhole files back into the vault** (settings or command palette) turns every Keyhole file into a normal attachment again. Your storage keeps its copies. You are never locked in.

### Keeping the storage tidy

Deleting a link does not delete the file. **Clean up storage** compares your storage with the notes of this vault and lists files no note uses anymore; you pick which ones to mark for deletion. Only files that Keyhole uploaded under this vault's folder in storage are listed, never other files in the same bucket. Files from the last 7 days are hidden by default, because notes on other devices may not have synced yet.

**Update Keyhole to 0.12 on every device before you clean up, delete marked files, or turn on "Store each file only once".** Keyhole 0.11 and older delete for good when they clean up, they do not know marks, and they do not know that a newer device has linked an old file again (deduplication). That is why "Store each file only once" is off by default in this version. Keyhole cannot see which versions your other devices run, so it asks once per vault whether to turn it on (at the next start after the update, or after the set-up); say yes once all of them are updated. If your plugin settings do not sync, the question comes on each device, and it should be on on all of them: a device that has it off writes no pointers, so its uploads are not recognized later.

### Deleting files: mark first, delete later

Keyhole can never know for sure that a file is no longer needed. It only sees the notes on the device it runs on. A phone that has not synced for weeks, a folder that is left out of sync on one device, or a script that writes notes while Obsidian is closed may all still link a file that looks unused here. A file deleted from the storage is gone for every one of them.

So deleting takes two steps:

1. **Marking.** Clean-up, or "Mark for deletion in storage" on a file in a note, only marks the file. **The file stays exactly where it is in your storage**, and every link to it keeps working, on every device and with every Keyhole version. The marks are small files in the folder `removed/` next to your uploads (`removed/2026-11-<name>` for the file `2026/11/<name>`); that folder is the list of what is marked. Don't be surprised to still see marked files in your storage: they are only deleted in step 2.
2. **Deleting (beta).** **Delete marked files** (under Tools in the settings, and in the clean-up dialog) deletes, for good, the files marked at least a set number of days ago (30 by default, never fewer), and their marks. Keyhole never does this on its own; you decide when.

**A mark is taken back as soon as a file turns out to be needed:** when any device with Keyhole 0.12 shows it, when the same file is uploaded or linked again ("Store each file only once"), and when a note on the device that deletes links it. So a phone that comes back after two weeks with a note that still uses a marked file simply shows it, and the file stays.

**Showing a file on another device protects it only once that device could take the mark back**, and that needs a connection to the storage. A file shown offline, or while a VPN to your storage is still connecting, stays marked until the device gets through: it tries again when it is back online or in the foreground, 1, 2 and 5 minutes after a failed attempt, and every 30 minutes while Obsidian runs. A device whose credentials may not delete (for example S3 without `s3:DeleteObject`) takes a mark back by writing it over with a "kept" mark, which "Delete marked files" treats as no mark and removes. If the storage refuses that too, Keyhole tells you on that device that the file may still be deleted elsewhere.

What this means for you: pick the number of days to be longer than any of your devices goes without being used. A device that stays off for longer, or still runs Keyhole 0.11, may find files gone that it still links. Deleting decides by the age of the mark alone; no check across devices can know for sure that nobody needs a file without a central coordinator, and Keyhole has none on purpose.

> **Deleting marked files is a beta feature, still in development. Use it with care.** Why it is not trivial: every device sees only its own notes, and there is no central place that knows all of them. Keyhole protects a marked file when a note on the deleting device links it, or when any device with Keyhole 0.12 shows it with a connection while it is marked (also shortly after coming back online; devices remember what they showed, longer than the deletion period). What it cannot protect: a file whose note exists on only one device, for example because a folder is left out of sync elsewhere, and that this device never opened with a connection during the period.

#### Known limits

- **Marked files take space until you delete them.** Marking never frees space by itself.
- **Deleting decides by the age of the mark.** A file that only a device unused for longer than the set number of days still links can be gone; so can a file another device shows in the very second it is deleted.
- **A device protects a file only once it reached the storage.** Showing a marked file takes the mark back only when the device can reach the storage; until then, another device may delete the file.
- **Deleting needs the storage's clock.** The age of a mark is counted by the date your storage gave it and the time your storage reports (its `Date` header), never by the device's clock, which may be off. A storage that does not report its time cannot have marked files deleted from Keyhole.
- **Only files Keyhole uploaded can be marked.** A link to a file with another kind of name is left alone; remove such a file in your storage yourself.
- **If the settings change while a clean-up or deleting dialog is open** (another storage or folder in storage arrives through sync), Keyhole changes nothing and asks you to open the dialog again.
- **Changing the folder in storage:** files marked under an earlier folder keep their marks in `<old folder>/removed/`; deleting does not reach them.
- **Links in hidden folders** (starting with a dot) are not seen by Obsidian, so clean-up and deleting do not count them. Every other file in the vault is read for links, whatever its size, except known media and archive formats (pictures, audio, video, PDF, ZIP …). A very large file of an unusual format is read too, which can make this slow on a phone; skipping files was tried and missed links.
- **If a note cannot be read,** deleting stops before deleting anything and tells you; try again later.
- **Several vaults in one storage** need one folder in storage each; otherwise clean-up in one vault could mark a file the other still uses. Keyhole refuses to upload, mark or delete in a place that another vault's `keyhole-vault.json` names (see [Folder in storage](#folder-in-storage)).

### End-to-end encryption (optional)

Without it, your files are private because the bucket is private, but the provider can read them. With it, they are encrypted on your device (AES-256-GCM) before they leave it, and the object names in the storage are random-looking ids instead of file names.

1. Open **Settings → Keyhole → Encryption** and choose **End-to-end encryption**.
2. Keyhole shows a key (`keyhole-key-v1:…`). Save it in your password manager, then paste it back from there. Encryption turns on only after that.
3. On every other device, paste the same key into the Keyhole settings once.

**One key per vault, guarded by the storage.** The key's fingerprint (not secret: it only tells keys apart) is also written into the storage, in the vault file `keyhole-vault.json` in the vault's folder (next to the vault's id). Plugin settings do not always reach every device; a device without them would otherwise think the vault is unencrypted and offer to create a second key, whose files no other device can read. So before Keyhole creates or accepts a key, it asks the storage:

- If the storage names a key, no new one is created: Keyhole says this vault already uses encryption, takes the fingerprint over into the settings and asks for the existing key ("I already have a key" / "Encryption key"). Only that key is accepted.
- For vaults encrypted with an earlier version (no `keyhole-vault.json` yet), Keyhole looks for the vault's encrypted files instead: a new key is refused if there are any, and a pasted key is accepted only if it opens them. The first device with the right key writes the file.
- If the storage cannot be asked (offline), Keyhole changes nothing and asks you to try again; it never creates a key blindly.
- Before encrypting an upload, Keyhole compares the device's key with the storage's fingerprint (once per session, again after a settings change). If they differ, it refuses instead of encrypting with a key the other devices do not have; keep that device's key ("Show encryption key") and switch *Encrypt new uploads* off there until the keys are sorted out. If the storage cannot be asked, the check against the settings' fingerprint still applies. Reading files never depends on this file.
- The file belongs to the vault's folder in storage: after changing the folder, the first encrypted upload writes it there again.

What you should know before you turn it on:

- **There is no recovery.** If you lose the key, the encrypted files are gone. The key is kept in each device's keychain, never in your vault.
- Encrypted audio and video cannot be streamed; they are downloaded completely before they play.
- Files you uploaded before stay unencrypted and keep working; only new uploads are encrypted. To encrypt the old ones too, run **Encrypt existing files** (in the settings or the command palette): it uploads them again encrypted and rewrites the links in your notes and canvases. The old unencrypted copies stay in your storage. Once all your devices have synced, **Clean up storage** marks them for deletion, and **Delete marked files** deletes them after the set number of days. To get rid of them sooner, delete them in your storage yourself.
- The file name moves from the storage into the link in your note: `![photo.jpg](keyhole://main/2026/11/<id>.khe#photo.jpg)`. The part after `#` never leaves your vault.
- Still visible to the provider: file sizes, upload times and how many files you have.
- You can switch *Encrypt new uploads* off again at any time; encrypted files stay readable as long as the device has the key.

### Offline

Files you have viewed stay on the device (size limit in the settings). **Keep attachments of the current note on this device** downloads all of a note's files ahead of a trip.

## Languages

Keyhole follows Obsidian's interface language. Available: English, German. Translations are welcome: copy `src/i18n/en.ts` to a new file named after the language code and register it in `src/i18n/index.ts`.

## Privacy and network use

Keyhole connects **only** to the storage you configure, to upload and download your files. It sends no telemetry and contacts no other service. You need an account with an S3-compatible provider (often paid beyond a free tier), or your own server.

- **Secrets** (secret access key, token, password) are stored in Obsidian's keychain on each device. Each one is tied to the server it was saved for: if the storage address in the settings changes to another host, Keyhole asks for the secret again instead of sending it there. Each vault has its own keychain entries (named after a random vault id in the settings), because on phones and tablets Obsidian shares one keychain between all vaults: several vaults with different storages work side by side.
- **Settings** are stored in the plugin's `data.json` inside your vault, like for every plugin, and are synced with it if you sync plugin settings. They contain the storage address, bucket, access key ID and WebDAV user name, but no secrets.
- Obsidian does not separate plugins from each other: other plugins you install can read the keychain and the files shown in your notes. Only install plugins you trust.
- **The offline cache** lives in the app's local storage (IndexedDB) on each device, outside your vault. It holds files as they are in your storage: end-to-end encrypted files stay encrypted there, others are not encrypted by Keyhole. It stays there when you remove the plugin: run **Clear offline cache on this device** first.
- **What your storage provider sees:** the files themselves and their names. The file name is part of the key (`2026/11/3f2a…-photo.jpg`), so it appears in the provider's listings and logs. Unless you turn on end-to-end encryption (see above), Keyhole does not encrypt files; then use a provider or server you trust.
- **Images** are shrunk on your device, never by a service. **Metadata in pictures** is a setting of its own, independent of shrinking: keep everything (the default), remove the location, or remove everything. JPEG and PNG are cleaned without re-encoding the picture; when everything is removed, the orientation and the colour profile stay, because the picture needs them. Limits: formats such as HEIC, AVIF, WebP and TIFF only lose the location unless they are shrunk; a PNG with a location loses its whole EXIF block, not only the location; GIF and SVG are never touched; videos and other files always go up as they are, with their metadata (a phone video usually carries the place where it was recorded); a shrunk picture that keeps metadata is saved as JPEG and carries the EXIF data over, but not XMP or IPTC.
- To stream audio and video, Keyhole gives the media player a signed link that expires after a few hours. This is a presigned URL for S3, or an HMAC-signed URL for the Keyhole server. These links exist only while the note is open and are never written to your notes.
- **Reading your notes:** "Clean up storage", "Restore all notes" and the file overview go through every note in the vault, to find which stored files are still linked and which notes contain Keyhole links. Keyhole only looks for `keyhole://` links and never sends note contents anywhere.
- **Encryption key:** when you press *Copy* in the encryption dialogs, the key is put on the clipboard so you can save it in your password manager.
- **Clipboard:** when you paste, Keyhole checks whether the clipboard holds files (which it uploads) or text (which it leaves to Obsidian). It writes to the clipboard only when you choose "Copy link" on a file.
- **Release files** carry GitHub artifact attestations, so you can check that `main.js` and `styles.css` were built from this repository: `gh attestation verify main.js -R dbraendle/obsidian-keyhole`.

## Limitations

- **Videos from the iPhone's photo library are converted by iOS** when they are picked in Obsidian (Obsidian's app decides this, not Keyhole), with slightly different bytes each time. The same video picked twice is therefore stored twice, even with "Store each file only once". Videos recorded directly in Obsidian, or picked from the Files app, arrive unchanged. Videos recorded directly in Obsidian are not saved to the Photos app by iOS.
- **"Store each file only once" compares videos (MP4, MOV, M4V) by their picture and sound data only.** A copy that differs only in what the container says about it (date, place, but also a rotation, or a cut that keeps the data and only notes where to start and stop) counts as the same video and links the one stored before.
- Without Keyhole installed, the embeds show as broken images. The links contain the file name, so nothing is lost, and *Bring all Keyhole files back* restores normal attachments at any time.
- Obsidian Publish cannot show Keyhole files.
- Plain WebDAV downloads media completely before playback. Use S3 or the Keyhole server for large videos.
- Large files: on S3-compatible storage, files over 16 MB are uploaded in parts of 8 MB, so they do not have to fit into memory. The Keyhole server and WebDAV take a file in one request; on phones, very large files can run into memory limits there. The default maximum is 100 MB (*Maximum upload size*).

## Development

```sh
pnpm install
pnpm dev        # watch build into main.js
pnpm check      # lint, tests, production build
pnpm smoke:s3   # SigV4 against a real S3 server (see test/integration/s3-smoke.ts)
```

## License

[MIT](LICENSE)

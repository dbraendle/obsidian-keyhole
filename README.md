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
- **Smaller pictures, no location data:** photos are shrunk on the device, and you choose what happens to their metadata.
- **Offline:** files you have viewed are kept on the device, up to a size limit you choose.
- **No lock-in:** every file can come back into the vault as a normal attachment, one by one or all at once.
- **Never lose a file:** if an upload fails (you are offline, say), the file is saved as a normal local attachment instead.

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

The first time you enable Keyhole, a **set-up guide** opens and goes through it step by step: connect your storage and test it, choose what is uploaded, decide about encryption, place the upload button (on phones) and move the attachments you already have. You can leave it at any point and open it again from the settings or the command palette. On a second device that already has the vault's settings, a short version only asks for what never syncs: the secret and, if you use encryption, the key.

The same by hand:

1. Enable Keyhole under *Settings → Community plugins*.
2. Open **Settings → Keyhole** and choose your storage.
3. Enter the endpoint, bucket and access key ID, or your server URL.
4. Paste the **Secret access key** (or **Token or password**) and press **Save**. It is stored in this device's keychain, not in the vault, so do this once on every device.
5. Click **Test connection**.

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

Deleting a link does not delete the file. **Clean up storage** compares your storage with the notes of this vault and lists files no note uses anymore; you pick what to remove. Only files that Keyhole uploaded under this vault's key prefix are listed, never other files in the same bucket. Files from the last 7 days are hidden by default, because notes on other devices may not have synced yet.

**Update Keyhole on every device before you clean up, and before you turn on "Store each file only once".** Keyhole 0.11 and older delete for good when they clean up, and they do not know that a newer device has linked an old file again (deduplication). Their clean-up can offer and delete such a file. That is why "Store each file only once" is off by default in this version.

### The trash, and when files are deleted for good

Keyhole can never know for sure that a file is no longer needed. It only sees the notes on the device it runs on. A phone that has not synced for months, a laptop that was off, or a script that writes notes while Obsidian is closed may all still link a file that looks unused here. A file deleted from the storage is gone for every one of them.

So **removing a file never deletes it.** Removing a file (clean-up, or "Move to the trash in storage" on a file in a note) moves it to the trash: one folder per day, `trash/<date>/`, in your storage next to the file (under the key prefix it was uploaded with). A file `2026/11/<name>` lands there as `2026-11-<copy id>-<name>`: every copy gets an id of its own, so a trash entry is never overwritten or reused, and no upload can ever look like a trash entry. Only files Keyhole uploaded are moved; a link to a file with another kind of name is left alone.

- **Files come back on their own.** When a device needs a file that is in the trash (a note shows it, a video plays it), Keyhole brings it back to where it was. The old phone that syncs after months just works, as long as the file is still in the trash. On storage that can only copy (S3, servers without the move request), the copy in the trash stays where it is.
- **Only "Empty trash" deletes for good, and only by age.** It deletes what has been in the trash for at least the number of days set in the settings (30 by default, never fewer). That is the whole rule: emptying does not try to find out whether some device still needs a file, because no check across devices can know that without a central coordinator, and every such check we built added new ways to lose a file. Before deleting, it puts back files that a note on this device links and that are missing, as a courtesy, not a promise.
- **What that means for you:** pick the number of days to be longer than any of your devices goes without being used. A device that stays off for longer may find files gone that it still links. Keyhole never empties the trash on its own; you decide when.
- **You can also delete old date folders under `trash/` yourself**, with your storage's own tools (the provider's web console, a file manager, `rclone`), or let the storage do it: S3, R2 and similar services can delete everything under `trash/` after a number of days with a lifecycle rule.

Moving does not replace a file and never deletes one because something is in the way (one exception under "Known limits"). Days come from the storage's clock, never from the device's (see "Known limits").

#### Known limits

Most of these are deliberate: they keep a file rather than risk losing it.

- **The trash grows until you empty it** (see above). Clean-up and "Move to the trash in storage" never free space by themselves.
- **Emptying the trash decides by age alone.** A file that a device not used for longer than the set number of days still links can be gone; so can a file another device brings back from the trash at the very moment it is deleted.
- **Emptying needs the storage's clock.** Ages are counted by the time your storage reports (its `Date` header), never by the device's clock, which may be off. A storage that does not report it cannot be emptied from Keyhole; delete old `trash/` folders there yourself.
- **Emptying only touches copies of files Keyhole uploaded under this vault's key prefix.** Anything else in the trash (a file with a hand-written key) stays until you delete it yourself.
- **Moving to the trash needs the storage's clock too**, because the trash dates its entries by it. If the storage does not answer with its time at that moment, the file is not moved and Keyhole says so; try again.
- **If the settings change while a clean-up or emptying dialog is open** (another storage or key prefix arrives through sync), Keyhole changes nothing and asks you to open the dialog again.
- **Changing the key prefix leaves the old trash where it is.** Files trashed under an earlier prefix stay in `<old prefix>/trash/` and still come back on their own when a note needs them; emptying does not reach them.
- **On a phone, files larger than 100 MB (or of unknown size) are not copied through the phone.** This only matters where the storage cannot move files itself; move such files to the trash on a computer.
- **Copying through the device has a short window.** Where the storage cannot move or copy by itself (Keyhole servers before 0.8, WebDAV servers without move or copy, S3 services that do not support conditional copies), Keyhole checks that the target is free and then writes it. A file written to the same name by another device in that moment would be replaced. Because a name always stands for exactly one content, it would be replaced by the same file.
- **The Keyhole server moves files only within one disk.** If its data folder spans several file systems (a mount inside it), a move across them is refused and Keyhole copies the file through the device instead, with the limits above.
- **A device that shows a file from Keyhole's offline cache** does not notice that the file went to the trash, so it does not bring it back; another device will when it needs the file.
- **Links in hidden folders** (starting with a dot) are not seen by Obsidian, so clean-up does not count them. Every other file in the vault is read for links, whatever its size, except known media and archive formats (pictures, audio, video, PDF, ZIP …). A very large file of an unusual format is read too, which can make clean-up slow on a phone; skipping files was tried and missed links.
- **If a note arrives during clean-up and cannot be read,** clean-up stops and tells you; run it again later.
- **Several vaults in one storage** need one key prefix each; otherwise clean-up in one vault can move a file the other still uses to the trash (it comes back when needed, but it is confusing).

### End-to-end encryption (optional)

Without it, your files are private because the bucket is private, but the provider can read them. With it, they are encrypted on your device (AES-256-GCM) before they leave it, and the object names in the storage are random-looking ids instead of file names.

1. Open **Settings → Keyhole → Encryption** and choose **End-to-end encryption**.
2. Keyhole shows a key (`keyhole-key-v1:…`). Save it in your password manager, then paste it back from there. Encryption turns on only after that.
3. On every other device, paste the same key into the Keyhole settings once.

What you should know before you turn it on:

- **There is no recovery.** If you lose the key, the encrypted files are gone. The key is kept in each device's keychain, never in your vault.
- Encrypted audio and video cannot be streamed; they are downloaded completely before they play.
- Files you uploaded before stay unencrypted and keep working; only new uploads are encrypted. To encrypt the old ones too, run **Encrypt existing files** (in the settings or the command palette): it uploads them again encrypted and rewrites the links in your notes and canvases. The old unencrypted copies stay in your storage. Once all your devices have synced, **Clean up storage** moves them to the trash; they are deleted for good when you empty the trash after the set number of days, or right away if you delete them from `trash/` in your storage yourself.
- The file name moves from the storage into the link in your note: `![photo.jpg](keyhole://main/2026/11/<id>.khe#photo.jpg)`. The part after `#` never leaves your vault.
- Still visible to the provider: file sizes, upload times and how many files you have.
- You can switch *Encrypt new uploads* off again at any time; encrypted files stay readable as long as the device has the key.

### Offline

Files you have viewed stay on the device (size limit in the settings). **Keep attachments of the current note on this device** downloads all of a note's files ahead of a trip.

## Languages

Keyhole follows Obsidian's interface language. Available: English, German. Translations are welcome: copy `src/i18n/en.ts` to a new file named after the language code and register it in `src/i18n/index.ts`.

## Privacy and network use

Keyhole connects **only** to the storage you configure, to upload and download your files. It sends no telemetry and contacts no other service. You need an account with an S3-compatible provider (often paid beyond a free tier), or your own server.

- **Secrets** (secret access key, token, password) are stored in Obsidian's keychain on each device. Each one is tied to the server it was saved for: if the storage address in the settings changes to another host, Keyhole asks for the secret again instead of sending it there.
- **Settings** are stored in the plugin's `data.json` inside your vault, like for every plugin, and are synced with it if you sync plugin settings. They contain the storage address, bucket, access key ID and WebDAV user name, but no secrets.
- Obsidian does not separate plugins from each other: other plugins you install can read the keychain and the files shown in your notes. Only install plugins you trust.
- **The offline cache** lives in the app's local storage (IndexedDB) on each device, outside your vault. It holds files as they are in your storage: end-to-end encrypted files stay encrypted there, others are not encrypted by Keyhole. It stays there when you remove the plugin: run **Clear offline cache on this device** first.
- **What your storage provider sees:** the files themselves and their names. The file name is part of the key (`2026/11/3f2a…-photo.jpg`), so it appears in the provider's listings and logs. Unless you turn on end-to-end encryption (see above), Keyhole does not encrypt files; then use a provider or server you trust.
- **Images** are shrunk on your device, never by a service. **Metadata in pictures** is a setting of its own, independent of shrinking: keep everything, remove the location, or remove everything (the default). JPEG and PNG are cleaned without re-encoding the picture; when everything is removed, the orientation and the colour profile stay, because the picture needs them. Limits: formats such as HEIC, AVIF, WebP and TIFF only lose the location unless they are shrunk; a PNG with a location loses its whole EXIF block, not only the location; GIF and SVG are never touched; a shrunk picture that keeps metadata is saved as JPEG and carries the EXIF data over, but not XMP or IPTC.
- To stream audio and video, Keyhole gives the media player a signed link that expires after a few hours. This is a presigned URL for S3, or an HMAC-signed URL for the Keyhole server. These links exist only while the note is open and are never written to your notes.
- **Reading your notes:** "Clean up storage", "Restore all notes" and the file overview go through every note in the vault, to find which stored files are still linked and which notes contain Keyhole links. Keyhole only looks for `keyhole://` links and never sends note contents anywhere.
- **Encryption key:** when you press *Copy* in the encryption dialogs, the key is put on the clipboard so you can save it in your password manager.
- **Clipboard:** when you paste, Keyhole checks whether the clipboard holds files (which it uploads) or text (which it leaves to Obsidian). It writes to the clipboard in two cases: when you choose "Copy link" on a file, and when an upload finishes after you deleted its placeholder from the note (the finished link is put on the clipboard so it is not lost).
- **Release files** carry GitHub artifact attestations, so you can check that `main.js` and `styles.css` were built from this repository: `gh attestation verify main.js -R dbraendle/obsidian-keyhole`.

## Limitations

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

import { MarkdownView, setIcon, type App, type TFile } from "obsidian";
import { t } from "./i18n";
import type { Migrator } from "./migrate";
import type { KeyholeSettings } from "./settings";

/** How long "uploaded" stays in the bar after the last upload of a note. */
const UPLOADED_SHOWN_MS = 3000;

/**
 * A small bar at the top of a note: while files of this note upload, it says so (a status of the
 * note, inside its content, never over the app's navigation); otherwise, if the note still has
 * local attachments, it offers to move them – e.g. photos shared into Obsidian from the phone.
 * Nothing happens without a tap; dismissed notes stay quiet until the app restarts.
 */
export class LocalAttachmentHint {
	private readonly dismissed = new Set<string>();
	/** Uploads per note path: how many are running, and how many finished in this burst. */
	private readonly uploads = new Map<string, { running: number; done: number; finishedAt: number }>();

	/** Files of `notePath` started uploading. */
	uploadStarted(notePath: string, count: number): void {
		const u = this.uploads.get(notePath) ?? { running: 0, done: 0, finishedAt: 0 };
		u.running += count;
		this.uploads.set(notePath, u);
		this.update();
	}

	/** One file of `notePath` finished uploading (or stayed local). */
	uploadFinished(notePath: string, uploaded: boolean): void {
		const u = this.uploads.get(notePath);
		if (!u) return;
		u.running = Math.max(0, u.running - 1);
		if (uploaded) u.done++;
		if (!u.running) {
			u.finishedAt = Date.now();
			// "Uploaded" stays for a moment, then the bar goes back to its usual job.
			window.setTimeout(() => {
				const now = this.uploads.get(notePath);
				if (now && !now.running) this.uploads.delete(notePath);
				this.update();
			}, UPLOADED_SHOWN_MS);
		}
		this.update();
	}

	constructor(
		private readonly app: App,
		private readonly migrator: Migrator,
		private readonly settings: () => KeyholeSettings,
	) {}

	private pending = 0;

	/** Coalesces bursts of events (e.g. every section render in Reading view) into one update. */
	scheduleUpdate(): void {
		window.clearTimeout(this.pending);
		this.pending = window.setTimeout(() => this.update(), 150);
	}

	update(): void {
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view instanceof MarkdownView) this.updateView(leaf.view);
		});
	}

	/**
	 * The bar lives inside the scrolling content, right above the note title – in both
	 * Live Preview / source mode and Reading view – so it scrolls away with the text and
	 * never hides under the floating header on phones.
	 */
	private targets(view: MarkdownView): HTMLElement[] {
		const out: HTMLElement[] = [];
		const source = view.contentEl.querySelector<HTMLElement>(".markdown-source-view .cm-sizer");
		// Reading view rebuilds sections while scrolling; its header block (title, properties) stays.
		const preview = view.contentEl.querySelector<HTMLElement>(".markdown-preview-view .markdown-preview-sizer > .mod-header");
		if (source) out.push(source);
		if (preview) out.push(preview);
		return out;
	}

	private updateView(view: MarkdownView): void {
		const file = view.file;
		const upload = file ? this.uploads.get(file.path) : undefined;
		if (file && upload && (upload.running || upload.done)) {
			const state = upload.running ? `uploading-${upload.running}` : `uploaded-${upload.done}`;
			for (const target of this.targets(view)) {
				const existing = target.querySelector(":scope > .keyhole-hint");
				if (existing?.getAttribute("data-state") === state) continue;
				existing?.remove();
				const bar = createDiv({ cls: "keyhole-hint keyhole-hint-status", attr: { "data-state": state } });
				setIcon(bar.createSpan({ cls: "keyhole-hint-icon" }), upload.running ? "loader" : "check");
				bar.createSpan({
					cls: "keyhole-hint-text",
					text: upload.running ? t("hint.uploading", { count: upload.running }) : t("hint.uploaded", { count: upload.done }),
				});
				const title = target.querySelector(":scope > .inline-title");
				target.insertBefore(bar, title ? title.nextSibling : target.firstChild);
			}
			return;
		}
		const count = file && this.settings().suggestMove && !this.dismissed.has(file.path) ? this.migrator.countLocalAttachments(file) : 0;
		for (const target of this.targets(view)) {
			const existing = target.querySelector(":scope > .keyhole-hint");
			if (!count || !file) {
				existing?.remove();
				continue;
			}
			if (existing?.getAttribute("data-path") === file.path && existing.getAttribute("data-count") === String(count)) continue;
			existing?.remove();
			const bar = this.render(view, file, count);
			// Right below the note title, where properties would start.
			const title = target.querySelector(":scope > .inline-title");
			target.insertBefore(bar, title ? title.nextSibling : target.firstChild);
		}
	}

	private render(view: MarkdownView, file: TFile, count: number): HTMLElement {
		const bar = createDiv({ cls: "keyhole-hint", attr: { "data-path": file.path, "data-count": String(count) } });
		setIcon(bar.createSpan({ cls: "keyhole-hint-icon" }), "cloud-upload");
		bar.createSpan({ cls: "keyhole-hint-text", text: t("hint.text", { count }) });
		const actions = bar.createDiv({ cls: "keyhole-hint-actions" });
		const move = actions.createEl("button", { cls: "mod-cta", text: t("hint.move") });
		move.addEventListener("click", () => {
			this.removeAll(view);
			void this.migrator.moveNote(file).then(() => this.update());
		});
		const close = actions.createEl("button", { cls: "clickable-icon keyhole-hint-close", attr: { "aria-label": t("hint.dismiss") } });
		setIcon(close, "x");
		close.addEventListener("click", () => {
			this.dismissed.add(file.path);
			this.removeAll(view);
		});
		return bar;
	}

	private removeAll(view: MarkdownView): void {
		view.contentEl.querySelectorAll(".keyhole-hint").forEach((el) => el.remove());
	}

	clear(): void {
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view instanceof MarkdownView) this.removeAll(leaf.view);
		});
	}
}

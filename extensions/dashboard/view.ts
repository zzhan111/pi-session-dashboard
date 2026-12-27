import type { Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, decodeKittyPrintable, Editor, Input, isKeyRelease, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type TUI } from "@earendil-works/pi-tui";
import type { Workspace, WorkspaceDetail } from "./workspace.ts";
import { draftKey, isActive, plain, relatedSessionKeys, type Preview, type SessionRow } from "./state.ts";

function agentLabel(agent: string) {
	return ({ pi: "Pi", codex: "Codex", grok: "Grok", claude: "Claude", "claude-code": "Claude" } as Record<string, string>)[agent.toLowerCase()] ?? plain(agent, 24);
}

export class DashboardView {
	private input = new Input({ prompt: "/ ", placeholder: "Search session or folder" });
	private searching = false;
	private composing = false;
	private editor: Editor;
	private recipient = "";
	private scope: "repository" | "folder" | "all" = "repository";
	private historyExpanded = false;
	private scopeRoot?: Workspace;
	private workspace?: WorkspaceDetail;
	private previewOffset = 0;
	private rows: SessionRow[] = [];
	private related = new Set<string>();
	private selected = "";
	private offset = 0;
	private page = 1;
	private notice = "";
	private status = "Loading sessions…";
	private preview: Preview = { prompt: "", activity: "", text: "" };
	private _focused = false;

	constructor(
		private tui: TUI, private theme: Theme, private cwd: string,
		private choose: (row: SessionRow, prompt?: string) => boolean, private close: () => void,
		private refresh: () => void, private selectPreview: (row: SessionRow | undefined) => void,
		private drafts: Map<string, string>,
		private isolate?: (row: SessionRow) => void,
	) {
		this.editor = new Editor(tui, {
			borderColor: text => theme.fg(this.composing ? "accent" : "borderMuted", text),
			selectList: {
				selectedPrefix: text => theme.fg("accent", text), selectedText: text => theme.fg("accent", text),
				description: text => theme.fg("muted", text), scrollInfo: text => theme.fg("dim", text),
				noMatch: text => theme.fg("warning", text),
			},
		});
		this.editor.onChange = () => {
			if (this.recipient) {
				const text = this.editor.getExpandedText();
				if (text) this.drafts.set(this.recipient, text); else this.drafts.delete(this.recipient);
			}
			this.tui.requestRender();
		};
		this.editor.onSubmit = text => {
			const row = this.selection;
			if (!text.trim()) { this.setNotice("Type a prompt before sending"); return; }
			if (!row || !this.choose(row, text)) this.editor.setText(text);
		};
	}
	get focused() { return this._focused; }
	set focused(value: boolean) { this._focused = value; this.focusInput(); }
	private focusInput() {
		this.input.focused = this.focused && this.searching;
		this.editor.focused = this.focused && this.composing;
	}
	invalidate() { this.input.invalidate(); this.editor.invalidate(); }
	get selection() { return this.visibleRows().find(row => row.key === this.selected); }
	setScopeRoot(workspace: Workspace | undefined) { this.scopeRoot = workspace; }
	setWorkspace(key: string, workspace: WorkspaceDetail) {
		if (key !== this.selected) return;
		this.workspace = workspace; this.tui.requestRender();
	}
	private canCompose(row = this.selection) { return !!row && (row.current || (row.agent === "pi" && !isActive(row))); }
	private scopedRows() {
		const query = this.input.getValue().toLowerCase();
		return this.rows.filter(row => {
			const folder = row.directory ?? row.cwd;
			const current = this.scopeRoot?.cwd ?? this.cwd;
			const inScope = this.scope === "all" || this.related.has(row.key) || (this.scope === "repository" && this.scopeRoot?.repo
				? row.repo === this.scopeRoot.repo : folder === current);
			return inScope && `${row.name}\n${row.cwd}\n${row.id}\n${row.agent}`.toLowerCase().includes(query);
		});
	}
	private groups() {
		const scoped = this.scopedRows();
		return [
			scoped.filter(row => this.related.has(row.key)).sort((a, b) => Number(b.current) - Number(a.current)),
			scoped.filter(row => !this.related.has(row.key) && isActive(row)),
			scoped.filter(row => !this.related.has(row.key) && !isActive(row)),
		];
	}
	private visibleRows() {
		const [current, live, history] = this.groups();
		return [...current, ...live, ...(this.historyExpanded || this.input.getValue() ? history : [])];
	}

	update(rows: SessionRow[], notice = "") {
		const previous = this.selection;
		this.rows = rows;
		this.related = relatedSessionKeys(rows);
		// The current session gains a file path on first persistence; keep its identity and draft.
		if (previous && !rows.some(row => row.key === this.selected)) {
			this.selected = rows.find(row => draftKey(row) === draftKey(previous))?.key ?? this.selected;
		}
		this.status = notice;
		this.ensureSelection();
		this.tui.requestRender();
	}
	setPreview(key: string, preview: Preview) {
		if (key !== this.selected) return;
		this.preview = preview;
		this.tui.requestRender();
	}
	setNotice(notice: string) { this.notice = notice; this.tui.requestRender(); }
	private ensureSelection() {
		const rows = this.visibleRows();
		if (!rows.some(row => row.key === this.selected)) {
			this.selected = (rows.find(row => row.current) ?? rows[0])?.key ?? "";
			this.preview = { prompt: "", activity: "", text: "" }; this.workspace = undefined; this.previewOffset = 0;
		}
		this.syncRecipient();
		this.selectPreview(this.selection);
	}
	private syncRecipient() {
		const row = this.selection;
		const key = row ? draftKey(row) : "";
		if (key === this.recipient) return;
		// Polling must not silently redirect a prompt if its recipient disappears.
		if (this.composing) this.setNotice("Session changed; select a recipient before sending");
		this.composing = false;
		this.recipient = key;
		this.editor.setText(this.drafts.get(key) ?? "");
		this.focusInput();
	}
	private move(index: number) {
		const rows = this.visibleRows();
		const next = rows[Math.max(0, Math.min(rows.length - 1, index))]?.key ?? "";
		if (next === this.selected) return;
		this.selected = next;
		this.syncRecipient();
		this.preview = { prompt: "", activity: "", text: "" }; this.workspace = undefined; this.previewOffset = 0;
		this.selectPreview(this.selection);
		this.tui.requestRender();
	}
	handleInput(data: string) {
		if (isKeyRelease(data)) return;
		// Legacy terminals can deliver repeated navigation keys in one packet.
		// A paste retains its bracket markers and still goes to the composer.
		if (!this.searching && !this.composing && /^(j{2,}|k{2,}|g{2,}|h{2,})$/.test(data)) {
			for (const key of data) this.handleInput(key);
			return;
		}
		this.notice = "";
		if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
			if (!this.canCompose()) { this.setNotice("Continue this agent in its terminal; preview only"); return; }
			this.searching = false; this.composing = !this.composing;
			this.focusInput();
		} else if (this.composing) {
			if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
				this.composing = false; this.focusInput();
			} else this.editor.handleInput(data);
		} else if (this.searching) {
			if (matchesKey(data, "escape")) { this.input.setValue(""); this.searching = false; }
			else if (matchesKey(data, "enter")) this.searching = false;
			else this.input.handleInput(data);
			this.focusInput();
			this.ensureSelection();
		} else {
			const rows = this.visibleRows();
			const index = rows.findIndex(row => row.key === this.selected);
			if (matchesKey(data, "escape")) {
				if (this.input.getValue()) { this.input.setValue(""); this.ensureSelection(); }
				else this.close();
			} else if (matchesKey(data, "q") || matchesKey(data, "ctrl+c")) this.close();
			else if (matchesKey(data, "/")) { this.searching = true; this.input.focused = this.focused; }
			else if (matchesKey(data, "up") || matchesKey(data, "k")) this.move(index - 1);
			else if (matchesKey(data, "down") || matchesKey(data, "j")) this.move(index + 1);
			else if (matchesKey(data, "pageUp")) this.move(index - this.page);
			else if (matchesKey(data, "pageDown")) this.move(index + this.page);
			else if (matchesKey(data, "home")) this.move(0);
			else if (matchesKey(data, "end")) this.move(rows.length - 1);
			else if (matchesKey(data, "g")) { this.scope = this.scope === "repository" ? "folder" : this.scope === "folder" ? "all" : "repository"; this.ensureSelection(); }
			else if (matchesKey(data, "h")) { this.historyExpanded = !this.historyExpanded; this.ensureSelection(); }
			else if (matchesKey(data, "w") && this.selection) this.isolate?.(this.selection);
			else if (matchesKey(data, "ctrl+up")) this.previewOffset = Math.max(0, this.previewOffset - 3);
			else if (matchesKey(data, "ctrl+down")) this.previewOffset += 3;
			else if (matchesKey(data, "r")) this.refresh();
			else if (matchesKey(data, "enter") && this.selection) this.choose(this.selection);
			else if (data.startsWith("\x1b[200~") || decodeKittyPrintable(data) || /^[^\x00-\x1f\x7f-\x9f]+$/u.test(data)) {
				if (this.canCompose()) { this.composing = true; this.focusInput(); this.editor.handleInput(data); }
				else this.setNotice("Continue this agent in its terminal; preview only");
			}
		}
		this.tui.requestRender();
	}
	render(width: number): string[] {
		const height = Math.max(1, this.tui.terminal.rows);
		const rows = this.visibleRows(), scoped = this.scopedRows();
		const row = this.selection;
		const line = (text: string, columns = width) => truncateToWidth(text, Math.max(1, columns));
		const scope = this.scope === "all" ? "All folders" : this.scope === "folder" || !this.scopeRoot?.repo ? "Current folder" : "Current repository";
		const header = [line(this.theme.fg("accent", " π Dashboard") + this.theme.fg("muted", ` · ${scope} · ${scoped.length} sessions`))];
		if (height >= 10) header.push(this.searching ? line(` Search: ${this.input.render(Math.max(1, width - 9))[0] ?? ""}`)
			: line(this.theme.fg("muted", this.input.getValue() ? ` Filter: ${plain(this.input.getValue())}` : " ◆ current · ↑↓ select · / search · g scope · h history · r refresh")));

		const editable = this.canCompose();
		const composer = [line(this.theme.fg(this.composing ? "accent" : "muted", editable
			? ` Prompt → ${row ? plain(row.name, 60) : "(select a session)"} · ${this.composing ? "Enter send · Shift+Enter newline · Tab/Esc list" : "Tab to write"}`
			: ` ${row ? plain(row.name, 60) : "No recipient"} · ${row?.herdr.length ? "Enter → terminal" : "Preview only"}`))];
		if (editable && height >= 6 && (this.composing || this.editor.getExpandedText())) {
			const rendered = this.editor.render(width).map(text => {
				const fitted = line(text);
				return text.includes(CURSOR_MARKER) && !fitted.includes(CURSOR_MARKER) ? CURSOR_MARKER + fitted : fitted;
			});
			const budget = Math.max(1, Math.floor(height / 3) - 1);
			if (rendered.length <= budget) composer.push(...rendered);
			else {
				const cursor = Math.max(0, rendered.findIndex(text => text.includes(CURSOR_MARKER)));
				const start = Math.max(0, Math.min(rendered.length - budget, cursor - Math.floor(budget / 2)));
				composer.push(...rendered.slice(start, start + budget));
			}
		}
		const bodyHeight = Math.max(0, height - header.length - composer.length - 1);
		const wide = width >= 96 && bodyHeight >= 10;
		const listWidth = wide ? Math.max(36, Math.floor(width * .44)) : width;
		const previewWidth = wide ? width - listWidth - 3 : width;
		const listHeight = wide ? bodyHeight : Math.max(bodyHeight >= 4 ? 2 : 1, Math.floor(bodyHeight * .46));
		const [current, live, history] = this.groups();
		const historyOpen = this.historyExpanded || !!this.input.getValue();
		const headings = [
			` Current + worktrees · ${current.length}`,
			` Other live agents · ${live.length}`,
			` ${historyOpen ? "▾" : "▸"} History · ${history.length} · h ${this.historyExpanded ? "collapse" : "expand"}`,
		];
		const rowLine = (item: SessionRow) => {
			const marker = item.current ? this.theme.fg("accent", "◆") : " ";
			const state = item.state === "needs-input" ? "Needs input" : item.state[0].toUpperCase() + item.state.slice(1);
			const color = item.state === "working" ? "accent" : item.state === "needs-input" ? "warning" : "muted";
			const text = line(` ${item.key === this.selected ? "›" : " "} ${marker} [${agentLabel(item.agent)}] ${this.theme.fg(color, state.padEnd(11))} ${plain(item.name, 100)}`, listWidth);
			return item.key === this.selected ? this.theme.bg("selectedBg", text) : text;
		};
		const list: string[] = [];
		if (listHeight < 5) {
			// Keep the selected row usable when there is no room for three headings.
			this.page = Math.max(1, listHeight - 1);
			const index = rows.findIndex(item => item.key === this.selected);
			this.offset = Math.max(0, Math.min(this.offset, rows.length - this.page));
			if (index < this.offset) this.offset = Math.max(0, index);
			if (index >= this.offset + this.page) this.offset = index - this.page + 1;
			list.push(...rows.slice(this.offset, this.offset + this.page).map(rowLine));
			if (!rows.length && listHeight > 1) list.push(line(this.theme.fg("muted", " No matching sessions"), listWidth));
			while (list.length < listHeight - 1) list.push("");
			if (listHeight > 1) list.push(line(this.theme.fg("muted", headings[2]), listWidth));
		} else {
			const entries: { text: string; key?: string; group: number }[] = [];
			for (const [group, items] of [current, live, historyOpen ? history : []].entries()) {
				if (group === 2 && !historyOpen) while (entries.length < listHeight - 1) entries.push({ text: "", group });
				entries.push({ text: line(this.theme.fg("muted", headings[group]), listWidth), group });
				if (group === 0 && !rows.length) entries.push({ text: line(this.theme.fg("muted", " No matching sessions"), listWidth), group });
				entries.push(...items.map(item => ({ text: rowLine(item), key: item.key, group })));
			}
			this.page = Math.max(1, listHeight - 3);
			const index = entries.findIndex(item => item.key === this.selected);
			this.offset = Math.max(0, Math.min(this.offset, entries.length - listHeight));
			if (index < this.offset) this.offset = Math.max(0, index - 1);
			// A continued section repeats its heading above the selected row.
			if (index >= this.offset + listHeight - 1) this.offset = Math.max(0, index - listHeight + 2);
			if (this.offset && entries[this.offset]?.key) list.push(line(this.theme.fg("muted", headings[entries[this.offset].group]), listWidth));
			list.push(...entries.slice(this.offset, this.offset + listHeight - list.length).map(item => item.text));
		}

		const previewHeight = wide ? bodyHeight : Math.max(0, bodyHeight - listHeight);
		const detail = this.workspace;
		const info = [line(this.theme.fg("accent", " Preview") + this.theme.fg("muted", row ? ` · ${agentLabel(row.agent)} · ${row.id.startsWith("herdr:") ? "terminal" : row.id.slice(0, 12)}` : ""), previewWidth)];
		if (row) info.push(...wrapTextWithAnsi(this.theme.fg("dim", ` ${plain(row.cwd, 400)}`), Math.max(1, previewWidth)).slice(0, previewHeight >= 8 ? 2 : 1));
		if (detail?.repo && previewHeight >= 7) info.push(line(this.theme.fg(detail.dirty ? "warning" : "muted", ` ${detail.branch ?? "Git"} · ${detail.head ?? ""} · ${detail.dirty === undefined ? "Checking…" : detail.dirty ? "Dirty" : "Clean"}`), previewWidth));
		if (detail?.error) info.push(line(this.theme.fg("warning", ` ${detail.error}`), previewWidth));
		const content = [
			...wrapTextWithAnsi(` Prompt: ${plain(this.preview.prompt) || "(no prompt)"}`, Math.max(1, previewWidth)),
			...wrapTextWithAnsi(` ${plain(this.preview.activity, 120) || "Activity"}: ${plain(this.preview.text) || "(no text preview)"}`, Math.max(1, previewWidth)),
		];
		const available = Math.max(0, previewHeight - info.length);
		this.previewOffset = Math.min(this.previewOffset, Math.max(0, content.length - available));
		info.push(...content.slice(this.previewOffset, this.previewOffset + available).map(text => line(text, previewWidth)));
		const body: string[] = [];
		if (wide) for (let i = 0; i < bodyHeight; i++) {
			const left = list[i] ?? "";
			body.push(left + " ".repeat(Math.max(0, listWidth - visibleWidth(left))) + this.theme.fg("borderMuted", " │ ") + (info[i] ?? ""));
		} else body.push(...list.slice(0, listHeight), ...info.slice(0, previewHeight));
		while (body.length < bodyHeight) body.push("");
		const action = row?.current ? "Enter returns · w new worktree · Ctrl+↑↓ preview · Esc/q back" : row?.herdr.length ? "Enter focuses terminal · Ctrl+↑↓ preview · Esc/q back" : row?.owners.length ? "Open in another Pi · preview only · Esc/q back" : "Enter resumes · w new worktree · Ctrl+↑↓ preview · Esc/q back";
		return [...header, ...body, ...composer, line(this.theme.fg("muted", this.notice || this.status || action))].slice(0, height);
	}
}

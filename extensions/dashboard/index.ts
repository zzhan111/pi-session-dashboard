import { readFile, stat } from "node:fs/promises";
import { getAgentDir, SessionManager, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { createLiveWriter, draftKey, mergeRows, messageText, plain, previewMessages, readLive, sessionKey, type LiveSession, type Preview, type SessionRow } from "./state.ts";
import { DashboardView } from "./view.ts";
import { HerdrSource, herdrRequest, readHerdrAgents } from "./herdr.ts";
import { git, inspectWorkspace, resolveWorkspace, WorkspaceIndex } from "./workspace.ts";
import { planWorktree, prepareWorktree, type PreparedSession } from "./worktree.ts";

// Native replacement reloads extension factories in the same process. Drafts stay
// in that process and never enter conversation history or model context.
const draftStorage = Symbol.for("pi.dashboard.drafts");
const processStorage = globalThis as typeof globalThis & { [draftStorage]?: Map<string, string> };
const drafts = processStorage[draftStorage] ??= new Map<string, string>();

export default function (pi: ExtensionAPI) {
	const writer = createLiveWriter(getAgentDir());
	let context: ExtensionContext | undefined;
	let preview: Preview = { prompt: "", activity: "", text: "" };
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	let pending: ReturnType<typeof setTimeout> | undefined;
	let publishingError = "";
	let activityAt = Date.now();
	let blocked = 0;
	const questions = new Set<string>();
	let closeDashboard: (() => void) | undefined;
	const herdrEndpoint = process.env.HERDR_ENV === "1" ? process.env.HERDR_SOCKET_PATH : undefined;
	let runtimeVersion = 0, transitioning = false;
	let activitySerial = 0;

	function snapshot(): LiveSession | undefined {
		if (!context) return;
		return {
			...preview, instance: writer.instance, pid: process.pid, updated: Date.now(), activityAt,
			id: context.sessionManager.getSessionId(), path: context.sessionManager.getSessionFile() ?? undefined,
			cwd: context.cwd, name: context.sessionManager.getSessionName(),
			parentSessionPath: context.sessionManager.getHeader()?.parentSession,
			herdrEndpoint, herdrPane: herdrEndpoint ? process.env.HERDR_PANE_ID : undefined,
			state: questions.size || blocked ? "needs-input" : context.isIdle() ? "idle" : "working",
		};
	}
	function publish() {
		pending = undefined;
		const current = snapshot();
		if (!current) return;
		try { writer.write(current); publishingError = ""; }
		catch (error) { publishingError = `Live report unavailable: ${plain(String(error), 120)}`; }
	}
	function changed(ctx: ExtensionContext) {
		if (ctx.mode !== "tui" || !heartbeat) return;
		context = ctx;
		activityAt = Date.now();
		activitySerial++;
		if (!pending) pending = setTimeout(publish, 150);
	}
	function stop() {
		runtimeVersion++;
		closeDashboard?.();
		closeDashboard = undefined;
		clearInterval(heartbeat); heartbeat = undefined;
		clearTimeout(pending); pending = undefined;
		context = undefined;
		try { writer.remove(); } catch { /* Stale snapshots expire even when cleanup cannot write. */ }
	}
	pi.on("session_start", (_event, ctx) => {
		stop();
		if (ctx.mode !== "tui") return;
		context = ctx; blocked = 0; questions.clear(); activityAt = Date.now();
		preview = previewMessages(ctx.sessionManager.buildSessionProjection().messages);
		publish();
		heartbeat = setInterval(publish, 5000);
		heartbeat.unref();
	});
	pi.on("session_shutdown", stop);
	pi.on("session_before_switch", () => closeDashboard?.());
	pi.on("agent_start", (_event, ctx) => { preview.activity = "Starting"; preview.text = ""; changed(ctx); });
	pi.on("agent_settled", (_event, ctx) => { questions.clear(); changed(ctx); });
	pi.on("message_update", (event, ctx) => {
		if (ctx.mode !== "tui" || !heartbeat) return; // nothing publishes this preview
		const update = event.assistantMessageEvent;
		if (update.type === "text_delta") { preview.activity = "Response"; preview.text = messageText(update.partial); }
		else if (update.type === "thinking_delta") {
			preview.activity = "Thinking";
			preview.text = plain(update.partial.content.filter(c => c.type === "thinking").map(c => c.thinking).join("\n"));
		}
		changed(ctx);
	});
	pi.on("message_end", (event, ctx) => {
		if (event.message.role === "user") preview.prompt = messageText(event.message);
		else if (event.message.role === "assistant") {
			const text = messageText(event.message);
			if (text) { preview.activity = "Response"; preview.text = text; }
			if (event.message.stopReason === "error") { preview.activity = "Error"; preview.text = plain(event.message.errorMessage ?? "Model request failed"); }
		}
		changed(ctx);
	});
	pi.on("tool_execution_start", (event, ctx) => {
		if (["question", "ask_user_question"].includes(event.toolName)) questions.add(event.toolCallId);
		preview.activity = event.toolName;
		preview.text = plain(JSON.stringify(event.args) ?? "");
		changed(ctx);
	});
	pi.on("tool_execution_end", (event, ctx) => {
		questions.delete(event.toolCallId);
		preview.activity = `${event.toolName}${event.isError ? " · error" : ""}`;
		preview.text = messageText(event.result);
		changed(ctx);
	});
	pi.events.on("herdr:blocked", data => { blocked = Math.max(0, blocked + (data?.active ? 1 : -1)); if (context) changed(context); });

	pi.registerCommand("dashboard", {
		description: "Browse sessions, preview activity, resume and send prompts",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui" || closeDashboard || transitioning) return;
			const version = runtimeVersion;
			let history: SessionRow[] = [], live: LiveSession[] = [];
			let disposed = false, discovering = false, polling = false;
			let view: DashboardView;
			let selectedKey = "", previewVersion = "", previewRequest = 0;
			let discoveryError = "", liveError = "";
			let liveFiles = "";
			const abort = new AbortController();
			let poll: ReturnType<typeof setInterval> | undefined;
			const workspaces = new WorkspaceIndex(abort.signal, () => renderRows());
			let inspecting = false, inspectedKey = "", inspectedAt = 0;
			const herdr = herdrEndpoint ? new HerdrSource(herdrEndpoint, () => renderRows()) : undefined;
			const renderRows = () => {
				const current = snapshot();
				if (!disposed && current) {
					const rows = mergeRows(history, live, current, herdr?.agents);
					for (const row of rows) { const workspace = workspaces.get(row.cwd); row.directory = workspace?.cwd; row.repo = workspace?.repo; }
					view.setScopeRoot(workspaces.get(ctx.cwd));
					view.update(rows, publishingError || liveError || discoveryError || herdr?.error || (discovering ? "Loading sessions…" : workspaces.pending ? "Indexing folders…" : ""));
				}
			};
			async function discover() {
				if (discovering || disposed) return;
				discovering = true; discoveryError = ""; renderRows();
				try {
					const ownDir = ctx.sessionManager.getSessionDir();
					const lists = await Promise.all([
						SessionManager.listAll(undefined, abort.signal),
						ownDir ? SessionManager.listAll(ownDir, undefined, abort.signal) : Promise.resolve([]),
					]);
					history = [...new Map(lists.flat().map(info => [info.path, {
						key: sessionKey(info.path, info.id), id: info.id, path: info.path, cwd: info.cwd,
						parentSessionPath: info.parentSessionPath,
						name: plain(info.name || info.firstMessage.split("\n")[0] || "Untitled session", 100),
						modified: info.modified.getTime(), state: "inactive" as const, current: false, owners: [], agent: "pi", herdr: [],
					}])).values()];
				} catch (error) { if (!disposed) discoveryError = `Session listing failed: ${plain(String(error), 120)}`; }
				finally { discovering = false; renderRows(); }
			}
			async function refreshLive() {
				if (polling || disposed) return;
				polling = true;
				try {
					live = await readLive(writer.directory); liveError = "";
					const files = live.map(record => sessionKey(record.path, record.id)).sort().join("\n");
					if (files !== liveFiles) { liveFiles = files; void discover(); }
				}
				catch (error) { liveError = `Live reports unavailable: ${plain(String(error), 120)}`; live = []; }
				finally { polling = false; renderRows(); }
			}
			async function selectPreview(row: SessionRow | undefined) {
				if (!row || disposed) return;
				const workspace = workspaces.get(row.cwd);
				if (workspace && !inspecting && (`${row.key}:${workspace.repo}` !== inspectedKey || Date.now() - inspectedAt > 2000)) {
					inspecting = true; inspectedKey = `${row.key}:${workspace.repo}`; inspectedAt = Date.now();
					void inspectWorkspace(workspace, abort.signal).then(detail => { if (!disposed) view.setWorkspace(row.key, detail); })
						.catch(() => {}).finally(() => { inspecting = false; });
				}
				if (row.key !== selectedKey) { selectedKey = row.key; previewVersion = ""; previewRequest++; }
				const owner = row.owners.find(owner => owner.instance === writer.instance) ?? row.owners[0];
				if (owner) { previewRequest++; view.setPreview(row.key, owner); return; }
				const terminal = row.herdr[0];
				if (terminal) {
					const version = `${row.key}:${terminal.revision}:${terminal.sequence}:${terminal.available}`;
					if (version === previewVersion) return;
					previewVersion = version;
					const request = ++previewRequest;
					try {
						if (!terminal.available) throw new Error("Herdr disconnected; last known agent remains protected");
						const result = await herdrRequest(terminal.endpoint, "agent.read", { target: terminal.pane, source: "visible", strip_ansi: true }, abort.signal);
						if (!disposed && request === previewRequest) view.setPreview(row.key, { prompt: "", activity: `${terminal.agent} · terminal`, text: plain(result.read?.text ?? "") });
					} catch (error) {
						if (!disposed && request === previewRequest) view.setPreview(row.key, { prompt: "", activity: "Preview unavailable", text: plain(String(error), 200) });
					}
					return;
				}
				if (!row.path) return;
				const request = ++previewRequest;
				try {
					const stats = await stat(row.path);
					const version = `${row.key}:${stats.mtimeMs}:${stats.size}`;
					if (disposed || request !== previewRequest || version === previewVersion) return;
					const raw = (await readFile(row.path, "utf8")).split(/\r?\n/).filter(line => line.trim());
					const entries = raw.map(line => JSON.parse(line)).filter(entry => entry.type !== "session") as SessionEntry[];
					const manager = SessionManager.inMemory(row.cwd, undefined, entries);
					const content = previewMessages(manager.buildSessionProjection().messages);
					if (!disposed && request === previewRequest) { previewVersion = version; view.setPreview(row.key, content); }
				} catch (error) {
					if (!disposed && request === previewRequest) view.setPreview(row.key, { prompt: "", activity: "Preview unavailable", text: plain(String(error), 200) });
				}
			}
			const target = await ctx.ui.custom<{ row: SessionRow; prompt?: string; draft?: string; isolate?: boolean } | undefined>((tui, theme, _keys, done) => {
				const close = () => done(undefined);
				closeDashboard = close;
				view = new DashboardView(tui, theme, ctx.cwd, (row, prompt) => {
					if (row.current) {
						if (!prompt) { close(); return true; }
						const idle = ctx.isIdle();
						pi.sendUserMessage(prompt, { deliverAs: "followUp" });
						view.setNotice(idle ? "Prompt sent" : "Follow-up queued; waits for the current run to finish");
						return true;
					}
					if (row.herdr.length) {
						if (prompt) { view.setNotice("Continue this agent in its terminal"); return false; }
						const terminal = row.herdr[0];
						if (!terminal.available) { view.setNotice("Herdr disconnected; cannot focus this terminal"); return false; }
						void herdrRequest(terminal.endpoint, "agent.focus", { target: terminal.pane }, abort.signal)
							.catch(error => { if (!disposed) view.setNotice(`Could not focus terminal: ${plain(String(error), 120)}`); });
						return true;
					}
					if (!ctx.isIdle()) { view.setNotice("Wait for the current run to finish before resuming"); return false; }
					if (row.owners.length) { view.setNotice("Open in another Pi process; return to its terminal to continue"); return false; }
					if (!row.path) { view.setNotice("This session has no saved history"); return false; }
					done({ row, prompt, draft: drafts.get(draftKey(row)) });
					return true;
				}, close, () => { workspaces.refresh(); inspectedAt = 0; void discover(); void refreshLive(); herdr?.refresh(); }, row => { void selectPreview(row); }, drafts, row => {
					if (row.agent !== "pi" || (!row.current && (row.owners.length || row.herdr.length))) { view.setNotice("Continue this agent in its terminal; cannot fork a live external session"); return; }
					if (!ctx.isIdle() || ctx.hasPendingMessages()) { view.setNotice("Wait for the current run and queued messages before creating a worktree"); return; }
					done({ row, isolate: true, draft: drafts.get(draftKey(row)) });
				});
				void discover(); void refreshLive(); herdr?.start();
				poll = setInterval(() => { void refreshLive(); }, 1000);
				return {
					get focused() { return view.focused; }, set focused(value: boolean) { view.focused = value; },
					render: (width: number) => view.render(width), invalidate: () => view.invalidate(),
					handleInput: (data: string) => view.handleInput(data),
					dispose() { disposed = true; abort.abort(); herdr?.stop(); clearInterval(poll); closeDashboard = undefined; },
				};
			}, { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", margin: 0 } });
			if (!target) return;
			const { row, prompt, draft } = target;
			if (target.isolate) {
				transitioning = true;
				let prepared: PreparedSession | undefined, reportContext: ExtensionContext = ctx;
				const ensureIdle = () => {
					if (version !== runtimeVersion) throw new Error("Pi runtime changed; reopen dashboard and try again");
					if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Wait for the current run and queued messages before switching worktrees");
				};
				async function ensureSourceClosed() {
					ensureIdle();
					if (row.current) return;
					const active = await readLive(writer.directory);
					const agents = herdrEndpoint ? await readHerdrAgents(herdrEndpoint) : [];
					const rows = mergeRows([row], active, snapshot()!, agents);
					const source = rows.find(candidate => candidate.key === row.key);
					if (source?.owners.length || source?.herdr.length) throw new Error("Source session became active in another process; use its terminal");
					ensureIdle();
				}
				try {
					await ensureSourceClosed();
					const workspace = await resolveWorkspace(row.cwd);
					if (!workspace.root) throw new Error(workspace.error || "This session is not in a Git repository");
					const [head, branches, commits, status, submodules] = await Promise.all([
						git(workspace.root, ["rev-parse", "HEAD"]),
						git(workspace.root, ["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes"]),
						git(workspace.root, ["log", "-10", "--format=%h%x09%H%x09%s"]),
						git(workspace.root, ["status", "--porcelain", "-z"]),
						git(workspace.root, ["submodule", "status"]),
					]);
					const choices = [
						{ label: `Current HEAD · ${head.trim().slice(0, 12)}`, ref: head.trim() },
						...branches.trim().split("\n").filter(Boolean).slice(0, 60).map(ref => ({ label: `Branch · ${plain(ref, 100)}`, ref })),
						...commits.trim().split("\n").filter(Boolean).map(line => { const [short, ref, ...subject] = line.split("\t"); return { label: `Commit · ${short} · ${plain(subject.join(" "), 80)}`, ref }; }),
					];
					const code = await ctx.ui.select("New worktree · code start", choices.map(choice => choice.label));
					if (!code) return;
					const base = choices.find(choice => choice.label === code)!.ref;
					let carry = false;
					if (status) {
						const reason = submodules.trim() ? " · submodules: clean only" : base !== head.trim() ? " · different base: clean only" : "";
						const dirty = await ctx.ui.select(`Uncommitted changes in the source worktree${reason}`, ["Clean worktree · leave changes in source", ...(base === head.trim() && !submodules.trim() ? ["Copy changes · preserve staged, unstaged and untracked"] : [])]);
						if (!dirty) return;
						carry = dirty.startsWith("Copy");
					}
					const plan = await planWorktree(row.cwd, row.name, base, carry);
					const location = plan.path === plan.cwd ? plan.path : `${plan.path}\nWorking directory: ${plan.cwd}`;
					if (!(await ctx.ui.confirm("Create isolated Pi session?", `${row.name}\n${location}\nBranch: ${plan.branch}\nBase: ${plan.base.slice(0, 12)}\nChanges: ${carry ? "copy staged, unstaged and untracked" : "leave in source"}\nParent history stays available. Ignored files are excluded; dependencies are not installed and no setup scripts run.`))) return;
					await ensureSourceClosed();
					const source = { path: row.path, cwd: row.cwd, id: row.id, name: row.name, ...(row.current ? {
						leaf: ctx.sessionManager.getLeafId(), header: ctx.sessionManager.getHeader()!, entries: ctx.sessionManager.getEntries(), sessionDir: ctx.sessionManager.getSessionDir(),
					} : {}) };
					const nativeDraft = ctx.ui.getEditorText();
					const serial = activitySerial;
					ctx.ui.setStatus("dashboard-worktree", "Preparing worktree…");
					prepared = await prepareWorktree(plan, source);
					await ensureSourceClosed();
					if (serial !== activitySerial) throw new Error("Current Pi activity changed during preparation; review the prepared session before switching");
					if (draft) drafts.set(draftKey({ cwd: prepared.cwd, id: prepared.id }), draft);
					const result = await ctx.switchSession(prepared.path, { withSession: async replacement => {
						reportContext = replacement;
						replacement.ui.setEditorText(nativeDraft);
						// The replacement runtime has fresh tools; drafts remain process-local.
						void replacement.sendUserMessage("/dashboard", { expandPromptTemplates: true })
							.catch(error => replacement.ui.notify(`Could not reopen dashboard: ${plain(String(error), 200)}`, "error"));
					} });
					if (result.cancelled) ctx.ui.notify(`Switch canceled. Worktree and session kept for recovery:\n${prepared.cwd}\n${prepared.path}`, "info");
				} catch (error) {
					const recovery = prepared ? `\nReady session: ${prepared.path}\nWorktree: ${prepared.cwd}` : "";
					const ui = reportContext === ctx && version !== runtimeVersion ? context?.ui : reportContext.ui;
					ui?.notify(`Could not create/switch worktree: ${plain(String(error), 1000)}${recovery}`, "error");
				} finally {
					const ui = reportContext === ctx && version !== runtimeVersion ? context?.ui : reportContext.ui;
					ui?.setStatus("dashboard-worktree", undefined); transitioning = false;
				}
				return;
			}
			if (!row.path || !ctx.isIdle()) return;
			// Keep the submitted text available if draft confirmation or native switching is canceled.
			if (prompt) drafts.set(draftKey(row), prompt);
			if (ctx.ui.getEditorText() && !(await ctx.ui.confirm("Resume session?", "Resuming replaces the current prompt draft. Resume anyway?"))) return;
			let reportContext: ExtensionContext = ctx;
			try {
				// Recheck after closing the panel: another instrumented Pi may have opened it meanwhile.
				if ((await readLive(writer.directory)).some(record => sessionKey(record.path, record.id) === row.key && record.instance !== writer.instance)) {
					ctx.ui.notify("Session is open in another Pi process; use its terminal to continue.", "info"); return;
				}
				if (herdrEndpoint) {
					// A detected Pi may not publish a dashboard heartbeat. Fail closed when
					// its authoritative source is unavailable rather than opening a live file.
					const agents = await readHerdrAgents(herdrEndpoint);
					if (mergeRows([row], [], snapshot()!, agents).some(candidate => candidate.key === row.key && candidate.herdr.length)) {
						ctx.ui.notify("Session is open in Herdr; use its terminal to continue.", "info"); return;
					}
				}
				await stat(row.path);
				if (!(await stat(row.cwd).catch(() => undefined))?.isDirectory()) throw new Error(`Session directory unavailable: ${row.cwd}`);
				if (!ctx.isIdle()) { ctx.ui.notify("Wait for the current run to finish before resuming.", "info"); return; }
				await ctx.switchSession(row.path, { withSession: async replacement => {
					// Both the old pi and ctx are invalid after replacement.
					reportContext = replacement;
					if (prompt) {
						drafts.delete(draftKey(row));
						// Reopen through the new runtime: the old dashboard owns an invalid context.
						// Do not await this command; it resolves only when its panel closes.
						void replacement.sendUserMessage("/dashboard", { expandPromptTemplates: true })
							.catch(error => replacement.ui.notify(`Could not reopen dashboard: ${plain(String(error), 200)}`, "error"));
						try { await replacement.sendUserMessage(prompt); }
						catch (error) { drafts.set(draftKey(row), prompt); replacement.ui.setEditorText(prompt); throw error; }
					} else if (draft) replacement.ui.setEditorText(draft);
				} });
			} catch (error) { reportContext.ui.notify(`Could not resume/send: ${plain(String(error), 200)}`, "error"); }
		},
	});
}

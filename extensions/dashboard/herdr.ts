import net from "node:net";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { plain, type LiveState } from "./state.ts";

export type AgentState = LiveState | "done" | "unknown";
export type HerdrAgent = {
	endpoint: string; terminal: string; pane: string; agent: string; name: string; cwd: string;
	id?: string; path?: string; state: AgentState; available: boolean; modified: number;
	revision: number; sequence: number; pids: number[];
};
type Method = "session.snapshot" | "pane.process_info" | "agent.read" | "agent.focus";
const LIMIT = 1024 * 1024;

// Requests are bounded and correlated. Subscriptions use a separate connection.
export function herdrRequest(endpoint: string, method: Method, params: object = {}, signal?: AbortSignal): Promise<any> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) { reject(new Error("Herdr request canceled")); return; }
		const id = `dashboard:${randomUUID()}`;
		const socket = net.createConnection(endpoint);
		let buffer = "", settled = false;
		const finish = (error?: Error, result?: unknown) => {
			if (settled) return;
			settled = true; clearTimeout(timer); signal?.removeEventListener("abort", abort);
			socket.destroy(); error ? reject(error) : resolve(result);
		};
		const abort = () => finish(new Error("Herdr request canceled"));
		const timer = setTimeout(() => finish(new Error("Herdr request timed out")), 2000);
		timer.unref(); socket.setEncoding("utf8");
		signal?.addEventListener("abort", abort, { once: true });
		socket.on("connect", () => socket.write(JSON.stringify({ id, method, params }) + "\n"));
		socket.on("error", error => finish(error));
		socket.on("close", () => finish(new Error("Herdr connection closed")));
		socket.on("data", data => {
			buffer += data;
			if (buffer.length > LIMIT) { finish(new Error("Herdr response is too large")); return; }
			let end: number;
			while (!settled && (end = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
				if (!line.trim()) continue;
				try {
					const record = JSON.parse(line);
					if (record.id !== id) continue;
					if (record.error) finish(new Error(plain(record.error.message || record.error.code || "Herdr request failed", 200)));
					else if (record.result && typeof record.result === "object") finish(undefined, record.result);
					else finish(new Error("Invalid Herdr response"));
				} catch { finish(new Error("Invalid Herdr response")); }
			}
		});
	});
}

function parseAgent(value: any, endpoint: string, previous?: HerdrAgent): HerdrAgent {
	if (!value || typeof value.terminal_id !== "string" || typeof value.pane_id !== "string"
		|| typeof value.agent !== "string" || !["idle", "working", "blocked", "done", "unknown"].includes(value.agent_status)) {
		throw new Error("Invalid Herdr agent metadata");
	}
	const ref = value.agent_session;
	const validRef = ref?.agent === value.agent && typeof ref.value === "string" && ref.value.length > 0;
	const path = validRef && value.agent === "pi" && ref.kind === "path" && isAbsolute(ref.value) ? ref.value : undefined;
	const id = validRef && ref.kind === "id" ? ref.value : undefined;
	const state: AgentState = value.agent_status === "blocked" ? "needs-input" : value.agent_status;
	const cwd = typeof value.foreground_cwd === "string" ? value.foreground_cwd : typeof value.cwd === "string" ? value.cwd : "";
	const sequence = value.state_change_seq ?? 0;
	const changed = !previous || previous.sequence !== sequence || previous.state !== state
		|| previous.agent !== value.agent || previous.id !== id || previous.path !== path;
	return {
		endpoint, terminal: value.terminal_id, pane: value.pane_id, agent: plain(value.agent, 40),
		name: plain(value.name || value.title || value.terminal_title_stripped || value.terminal_title || value.agent, 100),
		cwd, id, path, state, available: true, modified: changed ? Date.now() : previous.modified,
		revision: value.revision ?? 0, sequence, pids: changed ? [] : previous.pids,
	};
}

export async function readHerdrAgents(endpoint: string, signal?: AbortSignal, previous: HerdrAgent[] = []): Promise<HerdrAgent[]> {
	const result = await herdrRequest(endpoint, "session.snapshot", {}, signal);
	if (result.type !== "session_snapshot" || !Array.isArray(result.snapshot?.agents)) throw new Error("Invalid Herdr snapshot");
	const old = new Map(previous.map(agent => [agent.terminal, agent]));
	const agents = result.snapshot.agents.map((value: any) => parseAgent(value, endpoint, old.get(value.terminal_id)));
	// Pi can be detected before its integration supplies a native session reference.
	// A foreground PID joins that live terminal to an instrumented Pi without guessing from cwd.
	const unresolved = agents.filter((agent: HerdrAgent) => agent.agent === "pi" && !agent.path && !agent.id && !agent.pids.length);
	await Promise.all(Array.from({ length: Math.min(4, unresolved.length) }, async () => {
		for (let agent = unresolved.shift(); agent; agent = unresolved.shift()) {
			try {
				const result = await herdrRequest(endpoint, "pane.process_info", { pane_id: agent.pane }, signal);
				agent.pids = (result.process_info?.foreground_processes ?? []).map((process: any) => process.pid)
					.filter((pid: unknown) => Number.isInteger(pid) && Number(pid) > 0);
			} catch { /* Keep the detected agent visible even without process metadata. */ }
		}
	}));
	return agents;
}

// Events invalidate the cache. Only authoritative snapshots replace it; snapshots and
// events have no common sequence boundary in Herdr, including after events_lost.
export class HerdrSource {
	agents: HerdrAgent[] = [];
	available = false;
	error = "";
	private stopped = true;
	private dirty = false;
	private reading = false;
	private ready = false;
	private epoch = 0;
	private watch?: net.Socket;
	private panes: string[] = [];
	private retry?: ReturnType<typeof setTimeout>;
	private refreshTimer?: ReturnType<typeof setInterval>;
	private attempts = 0;
	private abort = new AbortController();

	constructor(readonly endpoint: string, private changed: () => void) {}
	start() {
		if (!this.stopped) return;
		this.stopped = false; this.abort = new AbortController();
		this.subscribe(this.panes);
		this.refreshTimer = setInterval(() => this.refresh(), 10000);
		this.refreshTimer.unref();
	}
	stop() {
		this.stopped = true; this.epoch++; this.abort.abort();
		const previous = this.watch; this.watch = undefined; previous?.destroy();
		clearTimeout(this.retry); this.retry = undefined; clearInterval(this.refreshTimer);
	}
	refresh() {
		if (this.stopped) return;
		this.dirty = true;
		void this.reconcile();
	}
	private disconnected(error: Error) {
		if (this.stopped) return;
		this.epoch++; this.ready = false;
		const previous = this.watch; this.watch = undefined; previous?.destroy();
		this.available = false; this.error = `Herdr unavailable: ${plain(error.message, 120)}`;
		this.agents = this.agents.map(agent => ({ ...agent, available: false, state: "unknown" }));
		this.changed();
		if (!this.retry) {
			this.retry = setTimeout(() => { this.retry = undefined; this.subscribe(this.panes); }, Math.min(5000, 250 * 2 ** this.attempts++));
			this.retry.unref();
		}
	}
	private async reconcile() {
		if (this.reading || this.stopped || !this.ready) return;
		this.reading = true;
		try {
			while (this.dirty && !this.stopped && this.ready) {
				this.dirty = false;
				const epoch = this.epoch;
				let agents: HerdrAgent[];
				try { agents = await readHerdrAgents(this.endpoint, this.abort.signal, this.agents); }
				catch (error) { if (epoch === this.epoch) this.disconnected(error as Error); continue; }
				if (this.stopped) return;
				if (epoch !== this.epoch) { this.dirty = true; continue; }
				this.agents = agents; this.available = true; this.error = ""; this.attempts = 0;
				this.changed();
				const panes = [...new Set(agents.map(agent => agent.pane))].sort();
				if (panes.join("\n") !== this.panes.join("\n")) this.subscribe(panes);
			}
		} finally { this.reading = false; }
	}
	private subscribe(panes: string[]) {
		if (this.stopped) return;
		// One connection owns the subscription. A fresh snapshot after its ACK closes
		// the event gap when the pane set changes; superseded responses cannot win.
		this.epoch++; this.ready = false; this.panes = panes;
		const previous = this.watch;
		const socket = net.createConnection(this.endpoint); this.watch = socket; previous?.destroy();
		const id = `dashboard:watch:${randomUUID()}`;
		let buffer = "", started = false, failed = false;
		const timer = setTimeout(() => fail(new Error("Herdr subscription timed out")), 2000);
		timer.unref(); socket.setEncoding("utf8");
		const fail = (error: Error) => {
			if (failed) return;
			failed = true; clearTimeout(timer); socket.destroy();
			if (socket === this.watch) this.disconnected(error);
		};
		socket.on("connect", () => socket.write(JSON.stringify({ id, method: "events.subscribe", params: { subscriptions: [
			...["pane.created", "pane.updated", "pane.closed", "pane.exited", "pane.moved", "pane.agent_detected"].map(type => ({ type })),
			...panes.map(pane_id => ({ type: "pane.agent_status_changed", pane_id })),
		] } }) + "\n"));
		socket.on("error", fail);
		socket.on("close", () => fail(new Error("Herdr subscription closed")));
		socket.on("data", data => {
			buffer += data;
			if (buffer.length > LIMIT) { fail(new Error("Herdr event is too large")); return; }
			let end: number;
			while (!failed && (end = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
				if (!line.trim()) continue;
				try {
					const record = JSON.parse(line);
					if (record.error) { fail(new Error(record.error.code || "Herdr subscription failed")); return; }
					if (!started) {
						if (record.id !== id || record.result?.type !== "subscription_started") continue;
						started = true; clearTimeout(timer);
						if (this.stopped || socket !== this.watch) { socket.destroy(); return; }
						this.ready = true; clearTimeout(this.retry); this.retry = undefined;
					}
					this.refresh();
				} catch { fail(new Error("Invalid Herdr event")); }
			}
		});
	}
}

import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { readdir, readFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AgentState, HerdrAgent } from "./herdr.ts";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

export type LiveState = "needs-input" | "working" | "idle";
export type Preview = { prompt: string; activity: string; text: string };
export type LiveSession = Preview & {
	instance: string; pid: number; id: string; path?: string; cwd: string; name?: string;
	state: LiveState; updated: number; activityAt: number; herdrPane?: string; herdrEndpoint?: string;
	parentSessionPath?: string;
};
export type SessionRow = {
	key: string; id: string; path?: string; cwd: string; name: string; modified: number;
	state: AgentState | "inactive"; current: boolean; owners: LiveSession[]; agent: string; herdr: HerdrAgent[];
	directory?: string; repo?: string;
	parentSessionPath?: string;
};
export const LIVE_TTL = 15000;
export const PREVIEW_LIMIT = 2000;

// Previews keep only the head of a text, but streaming calls these on every delta with the whole
// message so far. Cleaning only a bounded head keeps each call O(limit) instead of O(message).
const headRoom = (limit: number) => limit * 4;
const clean = (text: string) => stripTerminalSequences(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
// A cut can split an escape sequence; demand this much spare output so its debris falls past `limit`.
const CUT_MARGIN = 64;
let lastPlain = { head: "", limit: 0, out: "" }; // once a streamed head is full it stops changing
export function plain(text: string, limit = PREVIEW_LIMIT): string {
	for (let size = headRoom(limit); ; size *= 2) {
		if (size >= text.length) return clean(text).slice(0, limit);
		const head = text.slice(0, size);
		if (head === lastPlain.head && limit === lastPlain.limit) return lastPlain.out;
		const cleaned = clean(head);
		if (cleaned.length < limit + CUT_MARGIN) continue; // escape-heavy head: look further
		lastPlain = { head, limit, out: cleaned.slice(0, limit) };
		return lastPlain.out;
	}
}
export function messageText(message: { content?: unknown }): string {
	if (typeof message.content === "string") return plain(message.content);
	if (!Array.isArray(message.content)) return "";
	let text = "";
	for (const c of message.content) {
		if (c?.type !== "text") continue;
		text += (text ? "\n" : "") + (c.text ?? "");
	}
	return plain(text);
}
export function previewMessages(messages: readonly { role: string; content?: unknown }[]): Preview {
	const preview: Preview = { prompt: "", activity: "", text: "" };
	for (const message of messages) {
		const text = messageText(message);
		if (message.role === "user") { preview.prompt = text; preview.activity = ""; preview.text = ""; }
		else if (text && (message.role === "assistant" || message.role === "toolResult")) {
			preview.activity = message.role === "assistant" ? "Response" : "Tool result";
			preview.text = text;
		}
	}
	return preview;
}

// One small atomic snapshot per extension instance; reload cannot delete its replacement's file.
export function createLiveWriter(agentDir: string) {
	const instance = `${process.pid}-${randomUUID()}`;
	const directory = join(agentDir, "dashboard", "live");
	const path = join(directory, `${instance}.json`);
	return {
		instance, directory,
		write(session: Omit<LiveSession, "instance" | "pid" | "updated">) {
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			writeFileSync(`${path}.tmp`, JSON.stringify({ ...session, instance, pid: process.pid, updated: Date.now() }), { mode: 0o600 });
			renameSync(`${path}.tmp`, path);
		},
		remove() {
			for (const file of [path, `${path}.tmp`]) {
				try { unlinkSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
			}
		},
	};
}
const STALE_REAP_MS = 60 * 60 * 1000;
function processExists(pid: number) {
	try { process.kill(pid, 0); return true; }
	catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}
export async function readLive(directory: string): Promise<LiveSession[]> {
	let files: string[];
	try { files = await readdir(directory); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
	const records = await Promise.all(files.filter(file => file.endsWith(".json")).map(async file => {
		try {
			const live = JSON.parse(await readFile(join(directory, file), "utf8")) as LiveSession;
			if (typeof live.instance !== "string" || !Number.isInteger(live.pid) || live.pid <= 0
				|| typeof live.id !== "string" || typeof live.cwd !== "string"
				|| (live.name !== undefined && typeof live.name !== "string")
				|| (live.path !== undefined && typeof live.path !== "string")
				|| (live.parentSessionPath !== undefined && typeof live.parentSessionPath !== "string")
				|| !["needs-input", "working", "idle"].includes(live.state)
				|| !Number.isFinite(live.activityAt) || !Number.isFinite(live.updated)
				|| live.updated > Date.now() + 5000) return;
			if (Date.now() - live.updated > LIVE_TTL) {
				// Writers that crash or are killed never remove their snapshot. Reap the long-dead ones;
				// a live writer recreates its file on the next heartbeat, so a wrong guess only flickers.
				if (Date.now() - live.updated > STALE_REAP_MS || !processExists(live.pid)) await unlink(join(directory, file)).catch(() => {});
				return;
			}
			if (!processExists(live.pid)) return;
			return { ...live, prompt: plain(live.prompt ?? ""), activity: plain(live.activity ?? "", 120), text: plain(live.text ?? "") };
		} catch { return; } // A concurrent cleanup or damaged snapshot must not hide the other rows.
	}));
	return records.filter((record): record is LiveSession => !!record);
}
export function sessionKey(path: string | undefined, id: string) { return path ? resolve(path) : `memory:${id}`; }
export function draftKey(row: Pick<SessionRow, "cwd" | "id">) { return JSON.stringify([row.cwd, row.id]); }
export function isActive(row: SessionRow) { return row.current || row.owners.length > 0 || row.herdr.length > 0; }
// Parent paths come from Pi, not cwd guesses. Traverse both directions so returning
// to a parent keeps its children and sibling worktree sessions beside it.
export function relatedSessionKeys(rows: SessionRow[]) {
	const edges = new Map<string, Set<string>>();
	for (const row of rows) {
		if (row.agent !== "pi" || !row.parentSessionPath) continue;
		const parent = sessionKey(row.parentSessionPath, "");
		for (const [from, to] of [[row.key, parent], [parent, row.key]]) {
			if (!edges.has(from)) edges.set(from, new Set());
			edges.get(from)!.add(to);
		}
	}
	const related = new Set(rows.filter(row => row.current).map(row => row.key));
	const queue = [...related];
	for (let i = 0; i < queue.length; i++) for (const key of edges.get(queue[i]) ?? []) {
		if (!related.has(key)) { related.add(key); queue.push(key); }
	}
	return related;
}
export function mergeRows(history: SessionRow[], live: LiveSession[], current: LiveSession, agents: HerdrAgent[] = []): SessionRow[] {
	const rows = new Map(history.map(row => [row.key, { ...row, owners: [] as LiveSession[], herdr: [] as HerdrAgent[], agent: "pi", current: false, state: "inactive" as SessionRow["state"] }]));
	const states = { "needs-input": 0, working: 1, done: 2, unknown: 3, idle: 4, inactive: 5 };
	for (const record of [...live.filter(record => record.instance !== current.instance), current]) {
		const key = sessionKey(record.path, record.id);
		const row = rows.get(key) ?? {
			key, id: record.id, path: record.path, cwd: record.cwd,
			name: record.name || record.prompt.split("\n")[0] || "Untitled session",
			modified: record.activityAt, state: record.state, current: false, owners: [], agent: "pi", herdr: [],
			parentSessionPath: record.parentSessionPath,
		};
		row.owners.push(record);
		if (record.instance === current.instance || row.owners.length === 1 || states[record.state] < states[row.state]) {
			row.state = record.state;
			row.cwd = record.cwd;
			if (record.name) row.name = record.name;
			row.parentSessionPath = record.parentSessionPath ?? row.parentSessionPath;
		}
		row.current ||= record.instance === current.instance;
		row.modified = Math.max(row.modified, record.activityAt);
		rows.set(key, row);
	}
	for (const agent of agents) {
		let matches: SessionRow[] = [];
		if (agent.agent === "pi") {
			// The local integration can be ahead of Herdr after native session replacement.
			matches = [...rows.values()].filter(row => row.owners.some(owner => owner.herdrEndpoint === agent.endpoint && owner.herdrPane === agent.pane));
			if (!matches.length && agent.path) matches = [...rows.values()].filter(row => row.path && resolve(row.path) === resolve(agent.path!));
			if (!matches.length && !agent.path && agent.id) matches = [...rows.values()].filter(row => row.id === agent.id);
			if (!matches.length && !agent.path && !agent.id) matches = [...rows.values()].filter(row => row.owners.some(owner => agent.pids.includes(owner.pid)
				&& (!owner.herdrEndpoint || owner.herdrEndpoint === agent.endpoint)));
		}
		// Ambiguous native IDs stay separate; cwd alone never identifies a session.
		const match = matches.length === 1 ? matches[0] : undefined;
		const key = match?.key ?? `herdr:${JSON.stringify([agent.endpoint, agent.terminal])}`;
		const row = match ?? {
			key, id: agent.id ?? key, path: agent.path, cwd: agent.cwd, name: agent.name,
			modified: agent.modified, state: agent.state, current: false, owners: [], agent: agent.agent, herdr: [],
		};
		row.herdr.push(agent);
		if (!row.owners.length && (row.herdr.length === 1 || states[agent.state] < states[row.state])) {
			row.state = agent.state; row.cwd = agent.cwd || row.cwd;
		}
		row.modified = Math.max(row.modified, agent.modified);
		rows.set(key, row);
	}
	return [...rows.values()].sort((a, b) => states[a.state] - states[b.state] || Number(b.current) - Number(a.current) || b.modified - a.modified || a.key.localeCompare(b.key));
}

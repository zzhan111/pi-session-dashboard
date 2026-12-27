import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";

const execute = promisify(execFile);
export type Workspace = { cwd: string; root?: string; repo?: string; error?: string };
export type WorkspaceDetail = Workspace & { branch?: string; head?: string; dirty?: boolean };

export async function git(cwd: string, args: string[], signal?: AbortSignal) {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
	for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) delete env[key];
	const result = await execute("git", ["-C", cwd, ...args], {
		signal, timeout: 5000, maxBuffer: 32 * 1024 * 1024,
		env,
	});
	return result.stdout;
}
export async function resolveWorkspace(cwd: string, signal?: AbortSignal): Promise<Workspace> {
	let canonical: string;
	try { canonical = await realpath(cwd); }
	catch { return { cwd, error: "Directory unavailable" }; }
	try {
		const root = (await git(canonical, ["rev-parse", "--show-toplevel"], signal)).trimEnd();
		const common = (await git(canonical, ["rev-parse", "--path-format=absolute", "--git-common-dir"], signal)).trimEnd();
		return { cwd: canonical, root: await realpath(root), repo: await realpath(common) };
	} catch (error) {
		if (signal?.aborted) throw error;
		const failure = error as { code?: number | string; stderr?: string };
		return { cwd: canonical, error: failure.stderr?.includes("not a git repository") ? undefined : "Git metadata unavailable" };
	}
}
export async function inspectWorkspace(workspace: Workspace, signal?: AbortSignal): Promise<WorkspaceDetail> {
	if (!workspace.repo) return workspace;
	try {
		const [branch, head, status] = await Promise.all([
			git(workspace.cwd, ["symbolic-ref", "--short", "-q", "HEAD"], signal).catch(() => ""),
			git(workspace.cwd, ["rev-parse", "--short", "HEAD"], signal).catch(() => ""),
			git(workspace.cwd, ["status", "--porcelain", "-z"], signal),
		]);
		return { ...workspace, branch: branch.trimEnd() || "Detached HEAD", head: head.trimEnd(), dirty: !!status };
	} catch (error) {
		if (signal?.aborted) throw error;
		return { ...workspace, error: "Git status unavailable" };
	}
}

// Resolve each directory once per panel, with bounded concurrency. Reading Git is
// never part of rendering. Native session cwd and Git common dir remain authoritative.
export class WorkspaceIndex {
	private values = new Map<string, Workspace>();
	private queued = new Set<string>();
	private inFlight = new Set<string>();
	constructor(private signal: AbortSignal, private changed: () => void) {}
	get pending() { return this.inFlight.size + this.queued.size > 0; }
	get(cwd: string) {
		if (!this.values.has(cwd) && !this.queued.has(cwd) && !this.inFlight.has(cwd)) { this.queued.add(cwd); this.run(); }
		return this.values.get(cwd);
	}
	refresh() {
		for (const cwd of this.values.keys()) if (!this.inFlight.has(cwd)) this.queued.add(cwd);
		this.run();
	}
	private run() {
		while (this.inFlight.size < 4 && this.queued.size && !this.signal.aborted) {
			const cwd = this.queued.values().next().value!;
			this.queued.delete(cwd); this.inFlight.add(cwd);
			void resolveWorkspace(cwd, this.signal).then(workspace => {
				if (!this.signal.aborted) this.values.set(cwd, workspace);
			}).catch(() => {}).finally(() => { this.inFlight.delete(cwd); this.run(); if (!this.signal.aborted) this.changed(); });
		}
	}
}

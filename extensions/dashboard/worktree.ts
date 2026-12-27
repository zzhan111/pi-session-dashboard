import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readlink, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { devNull } from "node:os";
import { SessionManager, type SessionEntry, type SessionHeader } from "@earendil-works/pi-coding-agent";
import { git, resolveWorkspace, type Workspace } from "./workspace.ts";

export type WorktreePlan = { workspace: Workspace; primary: string; base: string; branch: string; path: string; cwd: string; carry: boolean };
export type SessionSource = { path?: string; cwd: string; id: string; name: string; leaf?: string | null; header?: SessionHeader; entries?: SessionEntry[]; sessionDir?: string };
export type PreparedSession = { path: string; id: string; cwd: string; branch: string; parent: string };
type Changes = { staged: string; unstaged: string; files: { path: string; data: Buffer | string; mode: number; link: boolean }[]; fingerprint: string };
const CAPTURE_LIMIT = 32 * 1024 * 1024;

function safeRelative(path: string) {
	if (!path || isAbsolute(path) || path.split(/[\\/]/).includes("..") || path.split(/[\\/]/)[0] === ".git") throw new Error("Unsafe untracked path");
	return path;
}
async function captureChanges(root: string): Promise<Changes> {
	const [staged, unstaged, untracked, submodules] = await Promise.all([
		git(root, ["diff", "--no-ext-diff", "--no-textconv", "--binary", "--cached", "HEAD"]), git(root, ["diff", "--no-ext-diff", "--no-textconv", "--binary"]),
		git(root, ["ls-files", "--others", "--exclude-standard", "-z"]), git(root, ["submodule", "status"]),
	]);
	if (submodules.trim()) throw new Error("Carrying changes with submodules is unsupported; choose a clean worktree");
	const files: Changes["files"] = []; let size = Buffer.byteLength(staged) + Buffer.byteLength(unstaged);
	if (size > CAPTURE_LIMIT) throw new Error("Changes exceed 32 MiB; choose a clean worktree or commit first");
	for (const name of untracked.split("\0").filter(Boolean)) {
		const path = safeRelative(name), file = join(root, path), stats = await lstat(file);
		if (!stats.isFile() && !stats.isSymbolicLink()) throw new Error("Cannot copy special untracked files");
		if (stats.size + size > CAPTURE_LIMIT) throw new Error("Changes exceed 32 MiB; choose a clean worktree or commit first");
		const data = stats.isSymbolicLink() ? await readlink(file) : await readFile(file);
		size += Buffer.byteLength(data);
		if (size > CAPTURE_LIMIT) throw new Error("Changes exceed 32 MiB; choose a clean worktree or commit first");
		files.push({ path, data, mode: stats.mode & 0o777, link: stats.isSymbolicLink() });
	}
	const digest = createHash("sha256").update(staged).update("\0").update(unstaged);
	for (const file of files) digest.update(JSON.stringify([file.path, file.mode, file.link, Buffer.byteLength(file.data)])).update("\0").update(file.data);
	return { staged, unstaged, files, fingerprint: digest.digest("hex") };
}
export async function planWorktree(cwd: string, name: string, baseRef = "HEAD", carry = false): Promise<WorktreePlan> {
	const workspace = await resolveWorkspace(cwd);
	if (!workspace.repo || !workspace.root) throw new Error(workspace.error || "This session is not in a Git repository");
	const base = (await git(workspace.root, ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`])).trim();
	const main = (await git(workspace.root, ["worktree", "list", "--porcelain", "-z"])).split("\0").find(line => line.startsWith("worktree "))?.slice(9);
	if (!main) throw new Error("Cannot locate the primary Git worktree");
	const slug = name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "session";
	const topic = `${slug}-${randomUUID().slice(0, 8)}`, branch = `pi/${topic}`;
	const storage = join(dirname(main), ".pi-worktrees", `${basename(main)}-${createHash("sha256").update(workspace.repo).digest("hex").slice(0, 8)}`);
	const path = join(storage, topic);
	return { workspace, primary: await realpath(main), base, branch, path, cwd: join(path, relative(workspace.root, workspace.cwd)), carry };
}

async function applyChanges(target: string, changes: Changes) {
	// Patches go through files to keep binary diffs out of shell and stdin APIs.
	for (const [kind, content] of [["staged", changes.staged], ["unstaged", changes.unstaged]] as const) {
		if (!content) continue;
		const directory = (await git(target, ["rev-parse", "--absolute-git-dir"])).trimEnd();
		const file = join(directory, `dashboard-${kind}-${randomUUID()}.patch`);
		try {
			await writeFile(file, content, { flag: "wx", mode: 0o600 });
			await git(target, ["apply", ...(kind === "staged" ? ["--index"] : []), "--binary", file]);
		} finally {
			await unlink(file).catch(() => {});
		}
	}
	for (const file of changes.files) {
		const targetFile = resolve(target, safeRelative(file.path)), parent = dirname(targetFile);
		await mkdir(parent, { recursive: true });
		const canonical = await realpath(parent), inside = relative(await realpath(target), canonical);
		if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error("Untracked file parent escapes the new worktree");
		if (file.link) await symlink(file.data as string, targetFile);
		else await writeFile(targetFile, file.data, { flag: "wx", mode: file.mode });
	}
}

export async function prepareWorktree(plan: WorktreePlan, source: SessionSource): Promise<PreparedSession> {
	const root = plan.workspace.root!;
	let created = false, child: SessionManager | undefined;
	const historyBefore = source.path ? await readFile(source.path).catch(error => {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return undefined;
	}) : undefined;
	const entries = historyBefore ? historyBefore.toString("utf8").split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line))
		: source.header && source.entries ? JSON.parse(JSON.stringify([source.header, ...source.entries])) : undefined;
	if (!entries) throw new Error("Source session has no saved history");
	// Native open/forkFrom may repair a missing trailing newline or migrate a file.
	// In-memory migration plus an owned child file keeps the parent strictly read-only.
	const original = SessionManager.inMemory(source.cwd, undefined, entries);
	if (original.getSessionId() !== source.id) throw new Error("Source session identity changed; refresh and try again");
	const header = original.getHeader();
	if (!header || typeof header.cwd !== "string" || await realpath(header.cwd) !== await realpath(source.cwd)) throw new Error("Source session directory changed; refresh and try again");
	const currentHead = (await git(root, ["rev-parse", "HEAD"])).trim();
	if (plan.carry && plan.base !== currentHead) throw new Error("Carrying changes requires the selected session's current HEAD as base");
	const changes = plan.carry ? await captureChanges(root) : undefined;
	try {
		const outside = (parent: string) => {
			for (const checkout of [plan.workspace.root!, plan.primary]) {
				const within = relative(checkout, parent);
				if (!within || (within !== ".." && !within.startsWith(`..${sep}`) && !isAbsolute(within))) throw new Error("Worktree storage must be outside the source checkout");
			}
		};
		outside(resolve(dirname(plan.path)));
		await mkdir(dirname(plan.path), { recursive: true });
		// Refuse a redirected storage directory and nested checkouts.
		const canonicalParent = await realpath(dirname(plan.path));
		outside(canonicalParent);
		await git(root, ["-c", `core.hooksPath=${devNull}`, "worktree", "add", "-b", plan.branch, plan.path, plan.base]); created = true;
		if (!changes && (await git(root, ["rev-parse", "HEAD"])).trim() !== currentHead) throw new Error("Source HEAD changed during preparation; review the prepared worktree before continuing");
		if (changes) {
			await applyChanges(plan.path, changes);
			if ((await git(root, ["rev-parse", "HEAD"])).trim() !== currentHead || (await captureChanges(root)).fingerprint !== changes.fingerprint) {
				throw new Error("Source changed during copying; prepared worktree was kept, but no session was switched");
			}
		}
		let parent = source.path;
		if (!parent || !(await lstat(parent).catch(() => undefined))) {
			if (!source.header || !source.entries) throw new Error("Source session has no saved history");
			// An unsaved native session must not be flushed behind its runtime's back.
			// Save a separate parent checkpoint using the public JSONL contract instead.
			const checkpoint = SessionManager.create(source.cwd, source.sessionDir, { parentSession: source.header.parentSession });
			const proposed = checkpoint.getSessionFile()!;
			parent = join(dirname(proposed), `${basename(proposed, ".jsonl")}.checkpoint-${randomUUID().slice(0, 8)}.jsonl`);
			await writeFile(parent, [checkpoint.getHeader(), ...original.getEntries()].map(entry => JSON.stringify(entry)).join("\n") + "\n", { flag: "wx", mode: 0o600 });
			const saved = SessionManager.open(parent);
			saved.appendSessionInfo(`${source.name} · checkpoint`);
			saved.appendCustomEntry("dashboard-checkpoint", { sourceId: source.id, sourcePath: source.path, sourceCwd: source.cwd });
		}
		if (!(await lstat(plan.cwd).catch(() => undefined))?.isDirectory()) throw new Error("Selected base does not contain the source working directory");
		const destination = SessionManager.create(plan.cwd, undefined, { parentSession: parent });
		const childPath = destination.getSessionFile()!;
		await writeFile(childPath, [destination.getHeader(), ...original.getEntries()].map(entry => JSON.stringify(entry)).join("\n") + "\n", { flag: "wx", mode: 0o600 });
		child = SessionManager.open(childPath);
		if (source.leaf === null) child.resetLeaf();
		else if (source.leaf !== undefined) child.branch(source.leaf);
		child.appendSessionInfo(`${source.name} · ${plan.branch}`);
		const details = { parent, sourceId: source.id, sourceCwd: source.cwd, cwd: plan.cwd, root: plan.path, repo: plan.workspace.repo, branch: plan.branch, base: plan.base, carry: plan.carry };
		child.appendCustomMessageEntry("dashboard-worktree", [
			"This conversation continues in an isolated Git worktree.", `Working directory: ${plan.cwd}`, `Branch: ${plan.branch}`, `Base commit: ${plan.base}`,
			`Previous directory: ${source.cwd}`, `Uncommitted changes: ${plan.carry ? "copied, preserving staged and unstaged state" : "not copied; remain in the original worktree"}.`,
			"Prior absolute paths and tool output refer to the previous directory. Recheck the current files before acting. Ignored files were not copied; dependencies were not installed and no setup scripts ran.",
		].join("\n"), true, details);
		if (historyBefore && !historyBefore.equals(await readFile(source.path!))) throw new Error("Source history changed during preparation; no session was switched");
		return { path: child.getSessionFile()!, id: child.getSessionId(), cwd: plan.cwd, branch: plan.branch, parent };
	} catch (error) {
		const recovery = created || await lstat(plan.path).catch(() => undefined) ? `\nPrepared worktree kept: ${plan.path}\nBranch: ${plan.branch}${child ? `\nSession: ${child.getSessionFile()}` : ""}` : "";
		throw new Error(`${(error as Error).message}${recovery}`);
	}
}

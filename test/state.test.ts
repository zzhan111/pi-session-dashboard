import assert from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { messageText, plain, PREVIEW_LIMIT } from "../extensions/dashboard/state.ts";

// The previous, unbounded implementation: the bounded one must agree with it.
const reference = (text: string, limit = PREVIEW_LIMIT) =>
	stripTerminalSequences(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").slice(0, limit);

test("bounded plain matches the unbounded result on long and escaped text", () => {
	const samples = ["短", "x".repeat(50_000), "\x1b[31m红\x1b[0m".repeat(3000), "a\tb\x07c\n".repeat(9000)];
	for (const s of samples) {
		assert.equal(plain(s), reference(s));
		assert.equal(plain(s), reference(s), "cached call returns the same result");
		assert.equal(plain(s, 10), reference(s, 10), "cache is keyed by limit too");
	}
});

test("messageText joins text parts and ignores others, bounded like before", () => {
	const content = [{ type: "text", text: "a" }, { type: "thinking", thinking: "x" }, { type: "text", text: "b".repeat(20_000) }];
	assert.equal(messageText({ content }), reference(`a\n${"b".repeat(20_000)}`));
	const escaped = [{ type: "text", text: "\x1b[31m红\x1b[0m".repeat(3000) }];
	assert.equal(messageText({ content: escaped }), reference(escaped[0].text));
	assert.equal(messageText({ content: "plain string" }), "plain string");
	assert.equal(messageText({}), "");
});

test("readLive reaps snapshots left by dead or long-silent writers, keeps live ones", async () => {
	const { mkdtempSync, writeFileSync, readdirSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { readLive, LIVE_TTL } = await import("../extensions/dashboard/state.ts");
	const dir = mkdtempSync(join(tmpdir(), "dash-live-"));
	const base = { id: "s", cwd: "/", state: "idle", activityAt: 0, prompt: "", activity: "", text: "" };
	const put = (name: string, pid: number, ageMs: number) =>
		writeFileSync(join(dir, `${name}.json`), JSON.stringify({ ...base, instance: name, pid, updated: Date.now() - ageMs }));
	const deadPid = 2 ** 22 + 12345; // above pid_max on default Linux: never a live process
	try {
		put("fresh-self", process.pid, 0);
		put("expired-self", process.pid, LIVE_TTL + 1000); // alive but quiet: keep, writer will refresh
		put("expired-dead", deadPid, LIVE_TTL + 1000);
		put("ancient-self", process.pid, 2 * 60 * 60 * 1000);
		const live = await readLive(dir);
		assert.deepEqual(live.map((l) => l.instance), ["fresh-self"]);
		assert.deepEqual(readdirSync(dir).sort(), ["expired-self.json", "fresh-self.json"]);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

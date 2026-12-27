#!/usr/bin/env python3
"""Offline, isolated Pi/tmux integration check: python docs/check-dashboard.py."""
import argparse
import json
import os
import html
from pathlib import Path
import shlex
import subprocess
import tempfile
import time

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--artifacts", type=Path, help="Save representative TUI frames for visual review")
options = parser.parse_args()
repo = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix="pi-dashboard-check-") as tmp:
    root = Path(tmp)
    socket = str(root / "tmux.sock")
    cwd = root / "project-a"
    other = root / "project-b"
    cwd.mkdir()
    subprocess.run(["git", "init", "-q", "-b", "main", str(cwd)], check=True)
    (cwd / "tracked.txt").write_text("initial\n")
    subprocess.run(["git", "-C", str(cwd), "add", "tracked.txt"], check=True)
    subprocess.run(["git", "-C", str(cwd), "-c", "user.name=Dashboard test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"], check=True)
    subprocess.run(["git", "-C", str(cwd), "worktree", "add", "-q", "-b", "test-other", str(other)], check=True)
    (cwd / "untracked.txt").write_text("dirty preview\n")
    (root / "settings.json").write_text(json.dumps({"theme": "build"}))
    stamp = "2026-01-01T00:00:00.000Z"
    usage = dict(input=0, output=0, cacheRead=0, cacheWrite=0, totalTokens=0,
                 cost=dict(input=0, output=0, cacheRead=0, cacheWrite=0, total=0))

    def assistant(text):
        return dict(role="assistant", content=[dict(type="text", text=text)], api="openai-completions",
                    provider="openai", model="gpt-4o", usage=usage, stopReason="stop", timestamp=1767225600000)

    def session(ident, directory, name, prompt, answer, edited=False, target_dir=None, folded=False):
        encoded = "--" + str(directory).lstrip("/").replace("/", "-") + "--"
        folder = target_dir or root / "sessions" / encoded
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / f"{ident}.jsonl"
        entries = [dict(type="session", version=3, id=ident, timestamp=stamp, cwd=str(directory))]
        def add(kind, id, parent, **data):
            entries.append(dict(type=kind, id=id, parentId=parent, timestamp=stamp, **data))
        parent = None
        if folded:
            add("message", "old-user", None, message=dict(role="user", content="OLDER_TOOL_PROMPT", timestamp=1767225600000))
            old = assistant("OLDER_TOOL_RESPONSE")
            old["content"].append(dict(type="toolCall", id="old-call", name="bash", arguments=dict(command="printf dashboard-old-tool")))
            old["stopReason"] = "toolUse"
            add("message", "old-assistant", "old-user", message=old)
            add("message", "old-tool", "old-assistant", message=dict(role="toolResult", toolCallId="old-call", toolName="bash",
                content=[dict(type="text", text="OLDER_TOOL_RESULT")], isError=False, timestamp=1767225600000))
            parent = "old-tool"
        add("message", "user", parent, message=dict(role="user", content=prompt, timestamp=1767225600000))
        if edited:
            add("message", "abandoned", "user", message=assistant("ABANDONED_BRANCH"))
        add("message", "answer", "user", message=assistant(answer))
        leaf = "answer"
        if edited:
            add("context_edit", "edit", leaf, targetId="answer", replacement=dict(content=[dict(type="text", text="EDITED_ACTIVE_PREVIEW 中文🙂")]))
            leaf = "edit"
        add("session_info", "name", leaf, name=name)
        path.write_text("".join(json.dumps(entry, ensure_ascii=False) + "\n" for entry in entries))
        return path

    main = session("main", cwd, "Main session", "MAIN_PROMPT", "MAIN_RESPONSE", folded=True)
    alpha = session("alpha", cwd, "Alpha 中文🙂", "ALPHA_PROMPT 中文🙂", "OLD_ACTIVE_TEXT", edited=True, folded=True)
    beta = session("beta", other, "Beta archive", "BETA_PROMPT", "BETA_RESPONSE")
    worker = session("worker", other, "Worker live", "WORKER_PROMPT", "WORKER_IDLE_RESPONSE")
    # A session outside default discovery must still appear when it is the current session.
    custom = session("custom", cwd, "Custom storage", "CUSTOM_PROMPT", "CUSTOM_RESPONSE", target_dir=root / "custom-sessions")
    for n in range(30):
        path = session(f"archive-{n:02d}", other, f"Archive {n:02d}", f"ARCHIVE_PROMPT_{n:02d}", f"ARCHIVE_RESPONSE_{n:02d}")
        os.utime(path, (1767225600 + n, 1767225600 + n))

    fixture = root / "fixture.ts"
    fixture.write_text('''
import { existsSync, unlinkSync, writeFileSync, readFileSync } from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
export default function(pi) {
 const base = process.env.PI_CODING_AGENT_DIR;
 const label = process.env.DASHBOARD_TEST_INSTANCE;
 let activeSession;
 const flag = name => `${base}/${label}-${name}`;
 const take = name => { if (!existsSync(flag(name))) return false; unlinkSync(flag(name)); return true; };
 pi.registerProvider("dashboard-test", {
  api: "dashboard-test", apiKey: "fixture", baseUrl: "http://unused.invalid",
  models: [{ id: "stream", name: "stream", reasoning: false, input: ["text"],
   cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
  streamSimple(model, context) {
   const count = existsSync(flag("calls")) ? Number(readFileSync(flag("calls"), "utf8")) : 0;
   writeFileSync(flag("calls"), String(count + 1));
   const user = context.messages.filter(message => message.role === "user").at(-1);
   const prompt = typeof user.content === "string" ? user.content : user.content.filter(part => part.type === "text").map(part => part.text).join("\\n");
   writeFileSync(flag(`request-${count + 1}`), JSON.stringify({session:activeSession,prompt}));
   const stream = createAssistantMessageEventStream();
   const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
    content: [{type:"text",text:""}], stopReason:"stop", timestamp:Date.now(),
    usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}} };
   if (prompt === "WORKTREE_NATIVE_PROBE") {
    const result = context.messages.filter(message => message.role === "toolResult").at(-1);
    if (result?.toolCallId === "worktree-probe") {
     writeFileSync(flag("probe-output"), result.content.filter(part=>part.type==="text").map(part=>part.text).join("\\n"));
     message.content=[{type:"text",text:"WORKTREE_NATIVE_VERIFIED"}];
     stream.push({type:"start",partial:message});stream.push({type:"done",reason:"stop",message});stream.end();
    } else {
     message.content=[{type:"toolCall",id:"worktree-probe",name:"bash",arguments:{command:"pwd\\ncat tracked.txt"}}];message.stopReason="toolUse";
     stream.push({type:"start",partial:message});stream.push({type:"done",reason:"toolUse",message});stream.end();
    }
    return stream;
   }
   void (async () => {
    stream.push({type:"start",partial:message});
    stream.push({type:"text_start",contentIndex:0,partial:message});
    const delta = "LIVE_STREAM_PREVIEW 中文🙂";
    message.content[0].text = delta;
    stream.push({type:"text_delta",contentIndex:0,delta,partial:message});
    writeFileSync(flag("streamed"), "ready");
    while (!take("finish")) await new Promise(resolve => setTimeout(resolve,25));
    stream.push({type:"text_end",contentIndex:0,content:delta,partial:message});
    stream.push({type:"done",reason:"stop",message}); stream.end();
   })(); return stream;
  },
 });
 let timer;
 pi.on("session_start", (_event,ctx) => {
  activeSession = ctx.sessionManager.getSessionId();
  writeFileSync(flag("context"), JSON.stringify({id:activeSession,cwd:ctx.cwd,path:ctx.sessionManager.getSessionFile(),systemPrompt:ctx.getSystemPrompt()}));
  writeFileSync(flag("session"), activeSession);
  timer=setInterval(() => {
   if (take("open")) pi.sendUserMessage("/dashboard", {expandPromptTemplates:true});
   if (take("run")) pi.sendUserMessage("WORKER_NEW_PROMPT");
   if (take("block")) pi.events.emit("herdr:blocked", {active:true,label:"test question"});
   if (take("probe")) pi.sendUserMessage("WORKTREE_NATIVE_PROBE");
   if (take("unblock")) pi.events.emit("herdr:blocked", {active:false});
  },25);
 });
 pi.on("session_shutdown", () => clearInterval(timer));
 pi.on("session_before_switch", () => take("cancel-switch") ? {cancel:true} : undefined);
 pi.registerCommand("test-draft", {handler: (_args,ctx) => ctx.ui.setEditorText("保留草稿🙂")});
}
''')

    def tmux(*args):
        return subprocess.check_output(["tmux", "-S", socket, *args], text=True)

    def send(*keys, pane="main"):
        for key in keys:
            tmux("send-keys", "-t", pane, key)
            # Legacy terminals distinguish Escape from Alt+<next key> by a short timeout.
            if key == "Escape": time.sleep(.2)

    def text(value, pane="main"):
        tmux("send-keys", "-t", pane, "-l", value)

    def paste(value, pane="main"):
        subprocess.run(["tmux", "-S", socket, "load-buffer", "-"], input=value, text=True, check=True)
        tmux("paste-buffer", "-p", "-r", "-t", pane)

    def screen(pane="main"):
        return tmux("capture-pane", "-p", "-t", pane)

    def capture_artifact(name):
        destination = options.artifacts
        if not destination: return
        folder = Path(destination)
        folder.mkdir(parents=True, exist_ok=True)
        captured = screen()
        for _ in range(20):
            time.sleep(.05)
            next_frame = screen()
            if next_frame == captured: break
            captured = next_frame
        captured = captured.rstrip("\n")
        (folder / f"{name}.txt").write_text(captured)
        lines = captured.splitlines()
        width = max((len(line) for line in lines), default=1) * 9 + 24
        body = "".join(f'<text x="12" y="{23 + n * 20}">{html.escape(line)}</text>' for n, line in enumerate(lines))
        (folder / f"{name}.svg").write_text(f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{len(lines) * 20 + 16}"><rect width="100%" height="100%" fill="#101114"/><g font-family="monospace" font-size="14" fill="#e4e4e7" xml:space="preserve">{body}</g></svg>')

    def check_crashes():
        path = root / "crashes.json"
        if path.exists():
            crashes = json.loads(path.read_text())
            assert not crashes, f"Pi crashed: {json.dumps(crashes, ensure_ascii=False, indent=2)}"

    def wait_for(value, present=True, pane="main"):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            check_crashes()
            capture = screen(pane)
            if (value in capture) == present:
                return capture
            time.sleep(.05)
        raise AssertionError(f"Expected {value!r}, present={present}\n{capture}")

    def wait_for_draft(value):
        # pi's npm build (1.3.0) does not repaint after ctx.ui.setEditorText(): the text is set but
        # only appears after the next input or resize, while the compiled binary repaints at once.
        # Nudge the editor once so this checks that the draft is preserved, not that quirk.
        try:
            return wait_for(value)
        except AssertionError:
            send("End")
            return wait_for(value)

    def wait_file(name, value=None):
        deadline = time.monotonic() + 15
        path = root / name
        while time.monotonic() < deadline:
            check_crashes()
            if path.exists() and (value is None or path.read_text() == value): return
            time.sleep(.05)
        raise AssertionError(f"Expected fixture {name}={value}\n{screen()}")

    def launch(label, path):
        command = ["env", "-u", "HERDR_ENV", "-u", "HERDR_SOCKET_PATH", "-u", "HERDR_PANE_ID", f"PI_CODING_AGENT_DIR={tmp}", "PI_TELEMETRY=0", f"DASHBOARD_TEST_INSTANCE={label}",
                   "pi", "--offline", "--session", str(path), "--tui-mode", "fullscreen",
                   "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes", "--no-approve",
                   "--theme", str(repo / "agent/themes/build.json"), "--use-theme", "build",
                   "--model", "dashboard-test/stream", "-e", str(repo / "extensions/dashboard/index.ts"), "-e", str(fixture)]
        # The quick-action menu check needs pi-build-ui next to this package (or PI_BUILD_UI=<path to build-ui.ts>).
        build_ui = Path(os.environ.get("PI_BUILD_UI", repo.parent / "pi-build-ui" / "extensions" / "build-ui.ts"))
        if label == "main" and build_ui.exists(): command += ["-e", str(build_ui)]
        tmux("new-session", "-d", "-s", label, "-x", "100", "-y", "30", "-c", str(cwd), shlex.join(command))
        wait_file(f"{label}-session")

    def open_dashboard(pane="main"):
        (root / f"{pane}-open").touch()
        wait_for("π Dashboard", pane=pane)
        wait_for("Loading sessions", False, pane=pane)
        wait_for("Current repository", pane=pane)
        send("g", "g", pane=pane)
        wait_for("All folders", pane=pane)

    def search(query, pane="main"):
        wait_for("π Dashboard", pane=pane)
        send("/", pane=pane)
        # Wait for search mode before typing; tmux delivery does not acknowledge UI handling.
        wait_for("Filter:", False, pane=pane)
        wait_for("Search:", pane=pane)
        send("C-u", pane=pane)
        text(query, pane=pane)
        send("Enter", pane=pane)
        wait_for(f"Filter: {query}".rstrip(), pane=pane)

    def records():
        return [json.loads(path.read_text()) for path in (root / "dashboard/live").glob("*.json") if path.name not in {"stale.json", "dead.json", "broken.json"}]

    def wait_state(ident, state):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if any(record["id"] == ident and record["state"] == state for record in records()): return
            time.sleep(.05)
        raise AssertionError(f"No {ident} {state} live report: {records()}")

    originals = {path: path.read_bytes() for path in [alpha, beta]}
    try:
        launch("main", main)
        launch("worker", worker)
        wait_state("main", "idle")
        wait_state("worker", "idle")
        # Restoring away from a session with native tool renderers reproduces stale-ctx crashes.
        wait_for("OUTPUT")
        send("Home")
        wait_for("bash printf dashboard-old-tool")
        wait_for("OLDER_TOOL_RESULT", False)
        send("End")
        wait_for("OUTPUT 5/5")
        open_dashboard()
        wait_for("Worker live")
        wait_for("Dirty")
        capture_artifact("wide-100x30")
        assert "Alpha 中文🙂" not in screen(), "Inactive history must start collapsed"
        send("h")
        wait_for("Alpha 中文🙂")
        send("h")
        wait_for("Alpha 中文🙂", False)
        search("Alpha")
        wait_for("EDITED_ACTIVE_PREVIEW 中文🙂")
        assert "ABANDONED_BRANCH" not in screen()
        assert "OLD_ACTIVE_TEXT" not in screen()
        send("Up")  # Staying on the first row must keep the cached preview.
        wait_for("EDITED_ACTIVE_PREVIEW")
        for path, original in originals.items(): assert path.read_bytes() == original
        updated = json.loads(alpha.read_text().splitlines()[-2])
        updated.update(id="edit-again", parentId="name", replacement=dict(content=[dict(type="text", text="PREVIEW_UPDATED_ON_DISK")]))
        with alpha.open("a") as file: file.write(json.dumps(updated) + "\n")
        wait_for("PREVIEW_UPDATED_ON_DISK")
        alpha.write_bytes(originals[alpha])
        wait_for("EDITED_ACTIVE_PREVIEW")

        search("does-not-exist")
        wait_for("No matching sessions")
        send("Escape")
        wait_for("Filter:", False)
        send("g")
        wait_for("Current repository")
        wait_for("Worker live")
        send("g")
        wait_for("Current folder")
        wait_for("Beta archive", False)
        send("g")
        search("Archive ")
        wait_for("30 sessions")
        send("End")
        wait_for("ARCHIVE_RESPONSE_29")
        send("PageUp")
        send("Home")
        wait_for("ARCHIVE_RESPONSE_00")
        tmux("resize-window", "-t", "main", "-x", "60", "-y", "18")
        wait_for("π Dashboard")
        wait_for("ARCHIVE_RESPONSE_00")
        capture_artifact("narrow-60x18")
        tmux("resize-window", "-t", "main", "-x", "44", "-y", "10")
        wait_for("π Dashboard")
        wait_for("History")
        capture_artifact("short-44x10")
        tmux("resize-window", "-t", "main", "-x", "100", "-y", "30")
        send("Escape")

        # Runtime statuses and streaming previews come from an actual second Pi.
        (root / "worker-run").touch()
        wait_file("worker-streamed")
        wait_state("worker", "working")
        search("Worker live")
        wait_for("LIVE_STREAM_PREVIEW 中文🙂")
        wait_for("Working")
        send("w")
        wait_for("cannot fork a live external session")
        send("Enter")
        wait_for("Open in another Pi process")
        send("Tab")
        wait_for("Continue this agent in its terminal")
        text("REMOTE_REJECT 中文🙂")
        send("Enter")
        wait_for("Open in another Pi process")
        assert "Prompt → Worker live" not in screen()
        assert (root / "worker-calls").read_text() == "1"
        assert not (root / "main-calls").exists()
        send("C-u", "Tab")
        (root / "worker-block").touch()
        wait_state("worker", "needs-input")
        wait_for("Needs input")
        (root / "worker-unblock").touch()
        wait_state("worker", "working")

        open_dashboard("worker")
        search("Alpha", "worker")
        send("w", pane="worker")
        wait_for("Wait for the current run and queued messages", pane="worker")
        send("Enter", pane="worker")
        wait_for("Wait for the current run", pane="worker")
        send("Tab", pane="worker")
        text("BUSY_HISTORY_REJECT", pane="worker")
        send("Enter", pane="worker")
        wait_for("Wait for the current run", pane="worker")
        wait_for("BUSY_HISTORY_REJECT", pane="worker")
        assert (root / "worker-calls").read_text() == "1"
        send("C-u", "Tab", pane="worker")
        send("Escape", "Escape", pane="worker")
        (root / "worker-finish").touch()
        wait_state("worker", "idle")
        wait_for("Idle")
        idle = next(record for record in records() if record["id"] == "worker")
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            renewed = next(record for record in records() if record["id"] == "worker")
            if renewed["updated"] > idle["updated"]: break
            time.sleep(.05)
        else: raise AssertionError("Heartbeat did not renew the live report")
        assert renewed["activityAt"] == idle["activityAt"], "Heartbeat incorrectly changed activity order"

        # Dead, expired and malformed sidecars are ignored without breaking discovery.
        live_dir = root / "dashboard/live"
        bad = dict(records()[0], instance="stale", id="stale-test", name="STALE_MUST_NOT_APPEAR", updated=int(time.time() * 1000) - 60000)
        (live_dir / "stale.json").write_text(json.dumps(bad))
        (live_dir / "dead.json").write_text(json.dumps(dict(bad, id="dead-test", name="DEAD_MUST_NOT_APPEAR", pid=999999999, updated=int(time.time() * 1000))))
        (live_dir / "broken.json").write_text("{broken")
        send("Escape")
        send("r")
        wait_for("STALE_MUST_NOT_APPEAR", False)
        wait_for("DEAD_MUST_NOT_APPEAR", False)
        send("q")
        wait_for("π Dashboard", False)
        send("Escape")  # Return from Build UI's output selection to the native editor.

        # A programmatically opened panel preserves a draft; canceling resume also preserves it.
        wait_for("/ commands · @ files")
        text("/test-draft")
        send("Enter")
        wait_for_draft("保留草稿🙂")
        open_dashboard()
        send("q")
        wait_for_draft("保留草稿🙂")
        open_dashboard()
        search("Alpha")
        send("Enter")
        wait_for("Resume session?")
        send("Escape")
        wait_for_draft("保留草稿🙂")
        assert (root / "main-session").read_text() == "main"
        send("C-u")

        # Recover history through the native command API; no prompt or model call is generated.
        open_dashboard()
        search("Alpha")
        send("Enter")
        wait_file("main-session", "alpha")
        wait_for("ALPHA_PROMPT")
        wait_for("π Dashboard", False)
        wait_state("alpha", "idle")
        wait_for("OUTPUT")
        send("Home")
        wait_for("bash printf dashboard-old-tool")
        wait_for("OLDER_TOOL_RESULT", False)
        send("End")
        wait_for("OUTPUT 5/5")
        assert not any(record["id"] == "main" for record in records())
        assert not (root / "main-calls").exists()
        assert (root / "worker-calls").read_text() == "1"
        # Native resume may append model/thinking metadata; existing history stays intact.
        for path, original in originals.items(): assert path.read_bytes().startswith(original), f"History rewritten: {path}"

        # Build UI discovers the new command and still stages it in the editor.
        send("Escape", "M-k")
        wait_for("/dashboard")
        send("Escape")
        before_reload = next(record["instance"] for record in records() if record["id"] == "alpha")
        wait_for("/ commands · @ files")
        text("/reload")
        send("Enter")
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if any(record["id"] == "alpha" and record["instance"] != before_reload for record in records()): break
            time.sleep(.05)
        else: raise AssertionError("Reload did not replace the live reporter")
        assert not (live_dir / f"{before_reload}.json").exists()
        open_dashboard()
        search("Alpha")
        send("Enter")
        wait_for("π Dashboard", False)
        launch("custom", custom)
        open_dashboard("custom")
        search("Custom storage", "custom")
        wait_for("CUSTOM_RESPONSE", pane="custom")
        send("Enter", pane="custom")
        wait_for("π Dashboard", False, pane="custom")
        subprocess.check_call(["tmux", "-S", socket, "kill-session", "-t", "custom"])

        # Closing another Pi removes its live status, while its saved history remains resumable.
        subprocess.check_call(["tmux", "-S", socket, "kill-session", "-t", "worker"])
        open_dashboard()
        search("Worker live")
        wait_for("Inactive")
        send("Enter")
        wait_file("main-session", "worker")
        wait_for("LIVE_STREAM_PREVIEW")
        assert not (root / "main-calls").exists()

        # Native editor text and per-recipient dashboard drafts stay separate.
        send("Escape")
        wait_for("/ commands · @ files")
        text("/test-draft")
        send("Enter")
        wait_for_draft("保留草稿🙂")
        open_dashboard()
        search("Worker live")
        # Text can enter composition directly; terminal replies and key releases cannot.
        for report in ["\x1b[I", "\x1b[<35;1;1M", "\x1b[20013;1:3u"]:
            text(report)
        wait_for("Tab to write")
        text("中文直接输入🙂")
        wait_for("Enter send")
        wait_for("中文直接输入🙂")
        send("Escape")
        search("Beta archive")
        send("Tab")
        wait_for("Enter send")
        text("OTHER_RECIPIENT_DRAFT")
        wait_for("OTHER_RECIPIENT_DRAFT")
        send("Escape")
        search("Worker live")
        wait_for("中文直接输入🙂")
        wait_for("OTHER_RECIPIENT_DRAFT", False)
        send("q")
        wait_for_draft("保留草稿🙂")
        open_dashboard()
        search("Worker live")
        wait_for("中文直接输入🙂")
        send("Tab", "C-u", "Enter")
        wait_for("Type a prompt before sending")
        assert not (root / "main-calls").exists()

        # A multiline paste reaches the selected current session exactly once, with the panel open.
        current_prompt = "CURRENT_SENT 中文🙂\n第二行"
        paste(current_prompt)
        wait_for("第二行")
        tmux("resize-window", "-t", "main", "-x", "60", "-y", "18")
        wait_for("π Dashboard")
        wait_for("第二行")
        capture_artifact("composer-60x18")
        tmux("resize-window", "-t", "main", "-x", "100", "-y", "30")
        send("Enter")
        wait_file("main-calls", "1")
        wait_file("main-request-1")
        actual = json.loads((root / "main-request-1").read_text())
        assert actual == dict(session="worker", prompt=current_prompt), actual
        wait_state("worker", "working")
        wait_for("π Dashboard")
        wait_for("LIVE_STREAM_PREVIEW")

        # Busy current sessions queue follow-ups; a slash in a prompt stays literal.
        queued_prompt = "/dashboard QUEUED_PROMPT 中文"
        text(queued_prompt)
        send("Enter")
        wait_for("Follow-up queued")
        assert (root / "main-calls").read_text() == "1"
        (root / "main-finish").touch()
        wait_file("main-calls", "2")
        wait_file("main-request-2")
        actual = json.loads((root / "main-request-2").read_text())
        assert actual == dict(session="worker", prompt=queued_prompt), actual
        (root / "main-finish").touch()
        wait_state("worker", "idle")
        send("Escape", "q")
        wait_for_draft("保留草稿🙂")

        # Canceling the native draft confirmation sends nothing and keeps both drafts.
        open_dashboard()
        search("Beta archive")
        wait_for("OTHER_RECIPIENT_DRAFT")
        send("Tab", "C-u")
        history_prompt = "HISTORY_SENT 中文🙂"
        text(history_prompt)
        send("Enter")
        wait_for("Resume session?")
        send("Escape")
        wait_for_draft("保留草稿🙂")
        assert (root / "main-session").read_text() == "worker"
        assert (root / "main-calls").read_text() == "2"
        send("C-u")
        open_dashboard()
        search("Beta archive")
        wait_for(history_prompt)
        before_send = set((root / "sessions").rglob("*.jsonl"))
        send("Tab", "Enter")
        wait_file("main-session", "beta")
        wait_file("main-calls", "3")
        wait_file("main-request-3")
        actual = json.loads((root / "main-request-3").read_text())
        assert actual == dict(session="beta", prompt=history_prompt), actual
        wait_state("beta", "working")
        wait_for("π Dashboard")
        wait_for("Prompt → Beta archive")
        wait_for("Prompt: HISTORY_SENT")
        assert set((root / "sessions").rglob("*.jsonl")) == before_send, "Sending created another session"
        assert history_prompt not in worker.read_text(), "Prompt was sent to the previous session"

        # The replacement dashboard remains interactive while the restored session streams.
        send("Tab")
        history_followup = "HISTORY_FOLLOWUP 中文🙂"
        text(history_followup)
        send("Enter")
        wait_for("Follow-up queued")
        assert (root / "main-calls").read_text() == "3"
        (root / "main-finish").touch()
        wait_file("main-calls", "4")
        wait_file("main-request-4")
        actual = json.loads((root / "main-request-4").read_text())
        assert actual == dict(session="beta", prompt=history_followup), actual
        wait_for("π Dashboard")
        (root / "main-finish").touch()
        wait_state("beta", "idle")
        send("Escape")

        # Enter in list mode restores without sending and brings that recipient's draft to the editor.
        open_dashboard()
        search("Alpha")
        send("Tab")
        text("STAGED_HISTORY_DRAFT 中文🙂")
        send("Escape")
        wait_for("Tab to write")
        send("Enter")
        wait_file("main-session", "alpha")
        wait_for("STAGED_HISTORY_DRAFT 中文🙂")
        assert (root / "main-calls").read_text() == "4"
        # Continue the idle current session in a clean worktree; canceling choices has no side effects.
        source_history = alpha.read_bytes()
        source_status = subprocess.check_output(["git", "-C", str(cwd), "status", "--porcelain", "-z"])
        before_worktrees = subprocess.check_output(["git", "-C", str(cwd), "worktree", "list", "--porcelain"])
        open_dashboard()
        search("Alpha")
        send("w")
        wait_for("New worktree · code start")
        send("Escape")
        wait_for("New worktree · code start", False)
        assert (root / "main-session").read_text() == "alpha"
        assert subprocess.check_output(["git", "-C", str(cwd), "worktree", "list", "--porcelain"]) == before_worktrees
        open_dashboard()
        search("Alpha")
        send("Tab")
        wait_for("Enter send")
        send("C-u")
        wait_for("STAGED_HISTORY_DRAFT", False)
        text("WORKTREE_RECIPIENT_DRAFT 中文🙂")
        send("Escape")
        wait_for("Tab to write")
        send("w")
        wait_for("New worktree · code start")
        send("Enter")
        wait_for("Uncommitted changes in the source worktree")
        send("Enter")
        wait_for("Create isolated Pi session?")
        capture_artifact("worktree-confirm")
        send("Enter")
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            current_context = json.loads((root / "main-context").read_text())
            if current_context["id"] != "alpha": break
            time.sleep(.05)
        else: raise AssertionError(f"Worktree switch did not happen\n{screen()}")
        child_path = Path(current_context["path"])
        child_cwd = Path(current_context["cwd"])
        child_id = current_context["id"]
        header = json.loads(child_path.read_text().splitlines()[0])
        assert header["cwd"] == str(child_cwd) and header["parentSession"] == str(alpha)
        assert child_id != "alpha" and child_cwd != cwd
        assert alpha.read_bytes() == source_history, "Worktree continuation changed parent history"
        assert subprocess.check_output(["git", "-C", str(cwd), "status", "--porcelain", "-z"]) == source_status
        assert subprocess.check_output(["git", "-C", str(child_cwd), "status", "--porcelain"]) == b""
        wait_for("π Dashboard")
        wait_for("WORKTREE_RECIPIENT_DRAFT 中文🙂")
        wait_for("Current repository")
        wait_for("Current + worktrees · 2")
        wait_for("History · 33")
        wait_for("Clean")
        assert screen().count("[Pi]") >= 2, "Parent must stay beside the new worktree with history folded"
        assert "STAGED_HISTORY_DRAFT" not in screen(), "Native and dashboard drafts were mixed"
        send("g")
        wait_for("Current folder")
        wait_for("Current + worktrees · 2")
        assert screen().count("[Pi]") >= 2, "Folder scope hid the parent"
        send("g")
        wait_for("All folders")
        wait_for("Other live agents")
        send("g")
        wait_for("Current repository")
        capture_artifact("worktree-dashboard")
        send("q")
        wait_for("STAGED_HISTORY_DRAFT 中文🙂")
        # Use the native bash tool after replacement; it must execute inside the new checkout.
        (root / "main-probe").touch()
        wait_file("main-probe-output")
        assert (root / "main-probe-output").read_text().splitlines() == [str(child_cwd), "initial"]
        wait_state(child_id, "idle")
        assert not (root / "crashes.json").exists() or not json.loads((root / "crashes.json").read_text())

        # A historical parent can fork with copied changes. Native switch cancellation leaves a resumable child.
        open_dashboard()
        search("Alpha")
        send("Down")
        wait_for("EDITED_ACTIVE_PREVIEW")
        send("w")
        wait_for("New worktree · code start")
        send("Enter")
        wait_for("Uncommitted changes in the source worktree")
        send("Down", "Enter")
        wait_for("Create isolated Pi session?")
        (root / "main-cancel-switch").touch()
        before_prepared = set((root / "sessions").rglob("*.jsonl"))
        send("Enter")
        wait_for("Switch canceled. Worktree and session kept")
        assert (root / "main-session").read_text() == child_id
        newly_prepared = set((root / "sessions").rglob("*.jsonl")) - before_prepared
        assert len(newly_prepared) == 1, newly_prepared
        recovered = newly_prepared.pop()
        recovered_entries = [json.loads(line) for line in recovered.read_text().splitlines()]
        recovered_header = recovered_entries[0]
        recovered_cwd = Path(recovered_header["cwd"])
        assert recovered_header["parentSession"] == str(alpha)
        assert (recovered_cwd / "untracked.txt").read_bytes() == (cwd / "untracked.txt").read_bytes()
        assert alpha.read_bytes() == source_history
        assert subprocess.check_output(["git", "-C", str(cwd), "status", "--porcelain", "-z"]) == source_status
        send("C-u")
        open_dashboard()
        branch = next(entry["details"]["branch"] for entry in recovered_entries if entry.get("customType") == "dashboard-worktree")
        search(branch)
        wait_for("Inactive")
        send("Enter")
        wait_file("main-session", recovered_header["id"])
        assert json.loads((root / "main-context").read_text())["cwd"] == str(recovered_cwd)
        wait_for("WORKTREE_RECIPIENT_DRAFT 中文🙂")
        assert child_cwd.is_dir() and recovered_cwd.is_dir(), "Closing a session removed a worktree"
        # An externally removed checkout remains previewable, but native resume must fail before switching.
        child_branch = next(entry["details"]["branch"] for entry in map(json.loads, child_path.read_text().splitlines()) if entry.get("customType") == "dashboard-worktree")
        unavailable = child_cwd.with_name(child_cwd.name + ".unavailable")
        child_cwd.rename(unavailable)
        try:
            send("C-u")
            open_dashboard()
            search(child_branch)
            wait_for("Inactive")
            wait_for("WORKTREE_NATIVE_PROBE")
            send("Enter")
            wait_for("Session directory unavailable")
            assert (root / "main-session").read_text() == recovered_header["id"]
        finally:
            unavailable.rename(child_cwd)
        check_crashes()
        print("PASS: live states/previews, branch/context edits, navigation/resize, native resume with folded tools, lifecycle, direct Unicode/multiline prompts, recipient drafts, busy follow-ups, historical prompt delivery, remote/busy protections, isolated worktree/native cwd, parent/draft preservation, copied changes, canceled-switch recovery and unavailable-directory protection")
    finally:
        subprocess.run(["tmux", "-S", socket, "kill-server"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

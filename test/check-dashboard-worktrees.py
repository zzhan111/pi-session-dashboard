#!/usr/bin/env python3
"""Verify real Git changes and native Pi session storage for isolated worktree continuations."""
import os
from pathlib import Path
import subprocess
import tempfile

repo = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix="pi-dashboard-worktrees-") as tmp:
    root = Path(tmp)
    fixture = root / "check.ts"
    fixture.write_text(r'''
import assert from "node:assert/strict";
import { watch, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile, symlink, readlink, lstat, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { git, resolveWorkspace } from "WORKSPACE";
import { messageText } from "STATE";
import { planWorktree, prepareWorktree } from "WORKTREE";
export default async function() {
 try {
  const base=process.env.PI_CODING_AGENT_DIR, project=join(base,'source 中文 "space');await mkdir(project);
  await git(project,["init","-q","-b","main"]);await writeFile(join(project,"tracked"),"original\n");await writeFile(join(project,"binary"),Buffer.from([0,1,2]));await writeFile(join(project,".gitignore"),"ignored\n");
  await mkdir(join(project,"nested"));await writeFile(join(project,"nested","package.txt"),"nested\n");await git(project,["add","."]);await git(project,["-c","user.name=Test","-c","user.email=test@example.invalid","commit","-qm","first"]);
  const first=(await git(project,["rev-parse","HEAD"])).trim();await writeFile(join(project,"tracked"),"second\n");await git(project,["add","tracked"]);await git(project,["-c","user.name=Test","-c","user.email=test@example.invalid","commit","-qm","second"]);
  const head=(await git(project,["rev-parse","HEAD"])).trim();
  const sourceManager=SessionManager.create(project);const user=sourceManager.appendMessage({role:"user",content:"ORIGINAL_PROMPT 中文🙂",timestamp:Date.now()});
  const source={path:sourceManager.getSessionFile(),cwd:project,id:sourceManager.getSessionId(),name:"Original 中文🙂",leaf:user};
  const sourceBytes=await readFile(source.path);
  await writeFile(join(project,"tracked"),"staged\n");await git(project,["add","tracked"]);await writeFile(join(project,"tracked"),"unstaged\n");
  await writeFile(join(project,"binary"),Buffer.from([0,9,8,7]));await git(project,["add","binary"]);
  await mkdir(join(project,"untracked folder"));await writeFile(join(project,"untracked folder","file 中文"),"untracked\n",{mode:0o755});
  await symlink("tracked",join(project,"untracked-link"));await writeFile(join(project,"ignored"),"excluded\n");
  const staged=await git(project,["diff","--binary","--cached","HEAD"]),unstaged=await git(project,["diff","--binary"]),status=await git(project,["status","--porcelain","-z"]);
  const hookOutput=join(base,"HOOK_MUST_NOT_RUN");await writeFile(join(project,".git","hooks","post-checkout"),`#!/bin/sh\nprintf unexpected > '${hookOutput}'\n`,{mode:0o755});
  const cleanPlan=await planWorktree(project,source.name,first,false);const clean=await prepareWorktree(cleanPlan,source);
  assert.equal((await git(clean.cwd,["rev-parse","HEAD"])).trim(),first);assert.equal((await readFile(join(clean.cwd,"tracked"),"utf8")),"original\n");assert.equal(await git(clean.cwd,["status","--porcelain"]),"");
  assert(!(await lstat(hookOutput).catch(()=>undefined)),"worktree creation must not execute checkout hooks");
  const carryPlan=await planWorktree(project,source.name,head,true);const copied=await prepareWorktree(carryPlan,source);
  assert.notEqual(copied.id,source.id);assert.equal(SessionManager.open(copied.path).getHeader().cwd,copied.cwd);assert.equal(SessionManager.open(copied.path).getHeader().parentSession,source.path);
  assert.equal((await readFile(join(copied.cwd,"tracked"),"utf8")),"unstaged\n");assert.deepEqual(await readFile(join(copied.cwd,"binary")),Buffer.from([0,9,8,7]));
  assert.equal(await git(copied.cwd,["diff","--binary","--cached","HEAD"]),staged);assert.equal(await git(copied.cwd,["diff","--binary"]),unstaged);
  assert.equal(await git(copied.cwd,["status","--porcelain","-z"]),status);assert.equal(await readlink(join(copied.cwd,"untracked-link")),"tracked");
  assert.equal((await lstat(join(copied.cwd,"untracked folder","file 中文"))).mode&0o777,0o755);assert(!(await lstat(join(copied.cwd,"ignored")).catch(()=>undefined)));
  assert.equal(await git(project,["status","--porcelain","-z"]),status);assert.deepEqual(await readFile(source.path),sourceBytes,"source history untouched");
  const child=SessionManager.open(copied.path);assert(child.buildSessionProjection().messages.some(m=>m.role==="custom"&&messageText(m).includes(copied.cwd)));assert(child.buildSessionProjection().messages.some(m=>m.role==="user"&&messageText(m).includes("ORIGINAL_PROMPT")));
  assert.equal((await resolveWorkspace(copied.cwd)).repo,(await resolveWorkspace(project)).repo);assert.equal((await git(copied.cwd,["symbolic-ref","--short","HEAD"])).trim(),carryPlan.branch);
  await assert.rejects(prepareWorktree({...carryPlan,path:join(base,"wrong-base"),base:first},source),/requires.*HEAD/);
  await assert.rejects(prepareWorktree(carryPlan,source),/already exists/);assert.equal(await git(copied.cwd,["status","--porcelain","-z"]),status,"collision never cleans existing work");
  const badPlan=await planWorktree(project,"invalid-source");await assert.rejects(prepareWorktree(badPlan,{...source,id:"incorrect"}),/identity changed/);assert(!(await lstat(badPlan.path).catch(()=>undefined)),"invalid source rejected before mutation");
  const unsafePlan={...await planWorktree(project,"unsafe"),path:join(project,"nested", "child")};await assert.rejects(prepareWorktree(unsafePlan,source),/outside the source/);
  const unsaved=SessionManager.create(project);const unsavedSource={cwd:project,id:unsaved.getSessionId(),name:"Unsaved",path:unsaved.getSessionFile(),header:unsaved.getHeader(),entries:unsaved.getEntries(),leaf:unsaved.getLeafId(),sessionDir:unsaved.getSessionDir()};
  const empty=await prepareWorktree(await planWorktree(project,"unsaved"),unsavedSource);assert.notEqual(empty.parent,unsavedSource.path);assert.notEqual(SessionManager.open(empty.parent).getSessionId(),unsavedSource.id,"checkpoint IDs never duplicate the live source");
  unsaved.appendMessage({role:"user",content:"LATER_ORIGINAL_PROMPT",timestamp:Date.now()});assert((await readFile(unsavedSource.path,"utf8")).includes("LATER_ORIGINAL_PROMPT"),"checkpoint does not break the original runtime's first persistence");
  const active=SessionManager.open(source.path);active.appendMessage({role:"user",content:"ABANDONED_FUTURE",timestamp:Date.now()});active.branch(user);
  const branchChild=await prepareWorktree(await planWorktree(project,"active-leaf"),{...source,leaf:user});assert(!SessionManager.open(branchChild.path).buildSessionProjection().messages.some(m=>messageText(m).includes("ABANDONED_FUTURE")),"current active leaf is preserved");
  assert.equal(await git(project,["status","--porcelain","-z"]),status);assert.equal((await git(project,["rev-parse","HEAD"])).trim(),head);
  await writeFile(join(project,"too-large"),Buffer.alloc(33*1024*1024));const oversized=await planWorktree(project,"oversized","HEAD",true);
  await assert.rejects(prepareWorktree(oversized,source),/32 MiB/);assert(!(await lstat(oversized.path).catch(()=>undefined)),"oversized carry rejected before worktree mutation");await unlink(join(project,"too-large"));
  const unterminated=join(base,"unterminated.jsonl");await writeFile(unterminated,sourceBytes.subarray(0,sourceBytes.length-1));
  await prepareWorktree(await planWorktree(project,"unterminated"),{...source,path:unterminated});assert.deepEqual(await readFile(unterminated),sourceBytes.subarray(0,sourceBytes.length-1),"fork does not repair the parent file");
  const legacy=join(base,"legacy.jsonl");const oldEntries=[{type:"session",version:1,id:"legacy",cwd:project,timestamp:new Date().toISOString()},{type:"message",message:{role:"user",content:"LEGACY_CONTEXT",timestamp:Date.now()}}];
  const legacyBytes=oldEntries.map(e=>JSON.stringify(e)).join("\n");await writeFile(legacy,legacyBytes);const modern=await prepareWorktree(await planWorktree(project,"legacy"),{path:legacy,cwd:project,id:"legacy",name:"Legacy"});
  assert.equal(await readFile(legacy,"utf8"),legacyBytes);assert(SessionManager.open(modern.path).buildSessionProjection().messages.some(m=>messageText(m).includes("LEGACY_CONTEXT")),"child migrates legacy history without touching parent");
  const copyingRace=await planWorktree(project,"copy-race","HEAD",true);let changed=false;
  const changesWatch=watch(join(copyingRace.path,".."),(_event,name)=>{if(!changed&&name===copyingRace.path.split("/").at(-1)){changed=true;writeFileSync(join(project,"untracked folder","file 中文"),"changed during copy\n");}});
  try {await assert.rejects(prepareWorktree(copyingRace,source),/Source changed during copying[\s\S]*Prepared worktree kept/);assert(changed);}finally{changesWatch.close();await writeFile(join(project,"untracked folder","file 中文"),"untracked\n");}
  const historyRace=await planWorktree(project,"history-race");const historySnapshot=await readFile(source.path);let historyChanged=false;
  const historyWatch=watch(join(historyRace.path,".."),(_event,name)=>{if(!historyChanged&&name===historyRace.path.split("/").at(-1)){historyChanged=true;writeFileSync(source.path,Buffer.concat([historySnapshot,Buffer.from(JSON.stringify({type:"session_info",id:"raced",parentId:user,timestamp:new Date().toISOString(),name:"raced"})+"\n")]));}});
  try {await assert.rejects(prepareWorktree(historyRace,source),/Source history changed during preparation[\s\S]*Session:/);assert(historyChanged);}finally{historyWatch.close();await writeFile(source.path,historySnapshot);}
  const nestedManager=SessionManager.create(join(project,"nested"));nestedManager.appendMessage({role:"user",content:"nested context",timestamp:Date.now()});
  const nestedSource={path:nestedManager.getSessionFile(),cwd:join(project,"nested"),id:nestedManager.getSessionId(),name:"Nested"};
  const nestedPlan=await planWorktree(nestedSource.cwd,"nested");const nestedChild=await prepareWorktree(nestedPlan,nestedSource);
  assert.equal(nestedChild.cwd,join(nestedPlan.path,"nested"));assert.equal(SessionManager.open(nestedChild.path).getHeader().cwd,nestedChild.cwd);assert.equal(await readFile(join(nestedChild.cwd,"package.txt"),"utf8"),"nested\n");
  console.log("PASS dashboard worktrees: clean/base, binary staged+unstaged, untracked+mode+symlink, ignored exclusion, parent identity/history, active leaf, nested cwd, checkpoint, collision, immutable legacy/unterminated history, copy/history races and recovery");process.exit(0);
 }catch(error){console.error(error);process.exit(1);}
}
'''.replace("WORKSPACE", str(repo / "extensions/dashboard/workspace.ts")).replace("WORKTREE", str(repo / "extensions/dashboard/worktree.ts")).replace("STATE", str(repo / "extensions/dashboard/state.ts")))
    env = dict(os.environ, PI_CODING_AGENT_DIR=tmp, PI_TELEMETRY="0")
    result = subprocess.run(["pi", "--offline", "--mode", "json", "--no-session", "--no-extensions", "--no-skills", "--no-context-files", "-e", str(fixture)],
                            env=env, capture_output=True, text=True, timeout=40)
    # The npm build of pi sends extension console output to stderr (the compiled binary to stdout).
    output = result.stdout + result.stderr
    print(output, end="")
    if result.returncode or "PASS dashboard worktrees" not in output:
        raise SystemExit(result.stderr or result.stdout or f"Pi exited {result.returncode}")

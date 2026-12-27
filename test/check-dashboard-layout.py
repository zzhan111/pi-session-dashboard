#!/usr/bin/env python3
"""Check Git scope identity and dashboard layout/recipient invariants in Pi's interpreter."""
from pathlib import Path
import subprocess
import tempfile

repo = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix="pi-dashboard-layout-") as tmp:
    root = Path(tmp)
    fixture = root / "check.ts"
    fixture.write_text(r'''
import assert from "node:assert/strict";
import { mkdir, writeFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";
import { git, resolveWorkspace, inspectWorkspace, WorkspaceIndex } from "WORKSPACE";
import { DashboardView } from "VIEW";
import { draftKey, mergeRows, relatedSessionKeys } from "STATE";
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export default async function() {
 try {
  const base=process.env.PI_CODING_AGENT_DIR, project=join(base,'project 中文 "space'), child=join(project,"nested"), linked=join(base,"linked"), alias=join(base,"alias"), outside=join(base,"outside");
  await mkdir(project);await mkdir(child);await mkdir(outside);
  await git(project,["init","-q","-b","main"]);await writeFile(join(project,"tracked"),"initial\n");await git(project,["add","tracked"]);
  await git(project,["-c","user.name=Test","-c","user.email=test@example.invalid","commit","-qm","fixture"]);
  await git(project,["worktree","add","-q","--detach",linked]);await symlink(child,alias);
  const root=await resolveWorkspace(project), nested=await resolveWorkspace(child), worktree=await resolveWorkspace(linked), symbolic=await resolveWorkspace(alias);
  assert.equal(root.repo,nested.repo);assert.equal(root.repo,worktree.repo);assert.equal(root.repo,symbolic.repo);assert.equal(symbolic.cwd,child);
  assert.notEqual(root.root,worktree.root);assert.equal((await inspectWorkspace(worktree)).branch,"Detached HEAD");
  assert.equal((await inspectWorkspace(root)).dirty,false);await writeFile(join(project,"untracked"),"dirty");assert.equal((await inspectWorkspace(root)).dirty,true);
  assert.equal((await resolveWorkspace(outside)).repo,undefined);assert.equal((await resolveWorkspace(join(base,"missing"))).error,"Directory unavailable");
  const controller=new AbortController();let changes=0;const cache=new WorkspaceIndex(controller.signal,()=>changes++);
  for(let i=0;i<100;i++) {cache.get(project);cache.get(child);cache.get(linked);}
  for(let i=0;i<200&&changes<3;i++) await wait(10);assert.equal(changes,3);assert.equal(cache.get(project).repo,root.repo);controller.abort();
  const tui={terminal:{rows:30,columns:100},requestRender(){}};
  const theme={fg(_style,text){return `\x1b[38;5;39m${text}\x1b[0m`},bg(_style,text){return `\x1b[48;5;236m${text}\x1b[0m`}};
  const current={key:"current",id:"current",cwd:project,directory:project,repo:root.repo,name:"Current 中文🙂",state:"idle",current:true,owners:[],agent:"pi",herdr:[],modified:1};
  const saved={...current,key:"saved",id:"saved",cwd:linked,directory:linked,name:"Saved history",current:false,state:"inactive"};
  const external={...current,key:"external",id:"external",cwd:child,directory:child,name:"Codex terminal",agent:"codex",current:false,herdr:[{}]};
  const unrelated={...saved,key:"outside",id:"outside",cwd:outside,directory:outside,repo:undefined,name:"Outside repo"};
  const parent={...current,key:"/sessions/parent",path:"/sessions/parent",id:"parent",current:false,state:"inactive",name:"Original parent"};
  const fork={...current,key:"/sessions/fork",path:"/sessions/fork",parentSessionPath:parent.path,id:"fork",cwd:linked,directory:linked,name:"Fork current"};
  const sibling={...fork,key:"/sessions/sibling",path:"/sessions/sibling",id:"sibling",current:false,state:"inactive",name:"Sibling worktree"};
  const codex={...external,cwd:linked,directory:linked,name:"Codex terminal",state:"needs-input"};
  const grok={...codex,key:"grok",id:"grok",agent:"grok",name:"Grok terminal"};
  const claude={...codex,key:"claude",id:"claude",agent:"claude-code",name:"Claude terminal"};
  const familyRows=[codex,grok,claude,parent,saved,fork,sibling,unrelated];
  const family=new DashboardView(tui,theme,linked,()=>true,()=>{},()=>{},()=>{},new Map());family.setScopeRoot(worktree);family.update(familyRows);
  let familyOutput=family.render(100).join("\n");
  assert(familyOutput.includes("Current + worktrees · 3"));assert(familyOutput.includes("Other live agents · 3"));assert(familyOutput.includes("History · 1"));
  assert(familyOutput.indexOf("Fork current")<familyOutput.indexOf("Original parent"));assert(familyOutput.indexOf("Sibling worktree")<familyOutput.indexOf("Other live agents"));
  for(const label of ["[Pi]","[Codex]","[Grok]","[Claude]"]) assert(familyOutput.includes(label),`missing ${label}`);
  assert(!familyOutput.includes("Saved history"),"only unrelated history is folded");
  family.handleInput("g");familyOutput=family.render(100).join("\n");assert(familyOutput.includes("Current folder"));assert(familyOutput.includes("Original parent"),"folder scope keeps the original parent");assert(familyOutput.includes("Current + worktrees · 3"));
  family.handleInput("g");familyOutput=family.render(100).join("\n");assert(familyOutput.includes("All folders"));assert(familyOutput.includes("Other live agents · 3"));assert(familyOutput.includes("History · 2"));
  family.handleInput("h");assert(family.render(100).join("\n").includes("Saved history"));family.handleInput("h");
  family.handleInput("/");family.handleInput("Original parent");family.handleInput("\r");assert.equal(family.selection.key,parent.key);assert(family.render(100).join("\n").includes("Current + worktrees · 1"));
  const orphanParent={...fork,parentSessionPath:"/sessions/missing"},orphanSibling={...sibling,parentSessionPath:"/sessions/missing"};
  assert(relatedSessionKeys([orphanParent,orphanSibling]).has(sibling.key),"siblings remain related when the parent file is missing");
  assert(relatedSessionKeys([{...parent,parentSessionPath:fork.path},fork]).has(parent.key),"cyclic metadata terminates");
  const heartbeat={instance:"native",pid:process.pid,id:fork.id,path:fork.path,cwd:linked,parentSessionPath:parent.path,state:"idle",updated:Date.now(),activityAt:1,prompt:"",activity:"",text:""};
  const merged=mergeRows([parent],[],heartbeat);assert(relatedSessionKeys(merged).has(parent.key),"current header metadata works before child history discovery");
  const manyHistory=Array.from({length:40},(_,i)=>({...saved,key:`archive-${i}`,id:`archive-${i}`,name:`Long history ${i}`}));
  family.handleInput("\x1b");family.update([...familyRows,...manyHistory]);family.handleInput("h");family.handleInput("end");
  assert(family.render(100).join("\n").includes(family.selection.name),"section headings must not scroll selection off screen");
  const drafts=new Map();let chosen=[];const view=new DashboardView(tui,theme,project,(row,prompt)=>{chosen.push([row.key,prompt]);return true},()=>{},()=>{},()=>{},drafts);
  view.focused=true;view.setScopeRoot(root);view.update([current,saved,external,unrelated]);
  let output=view.render(100).join("\n");assert(output.includes("Codex terminal"));assert(!output.includes("Saved history"));assert(!output.includes("Outside repo"));
  view.handleInput("h");assert(view.render(100).join("\n").includes("Saved history"));view.handleInput("h");
  view.handleInput("g");assert(!view.render(100).join("\n").includes("Codex terminal"));view.handleInput("g");
  view.handleInput("gg");assert(view.render(100).join("\n").includes("Current folder"));view.handleInput("g");
  view.handleInput("/");view.handleInput("Saved");view.handleInput("\r");assert.equal(view.selection.key,"saved","search finds folded history");
  view.handleInput("\t");view.handleInput("中文草稿🙂");assert.equal(drafts.get(draftKey(saved)),"中文草稿🙂");
  view.update([external,saved,current,unrelated]);assert.equal(view.selection.key,"saved","reorder preserves recipient");
  assert(view.render(100).join("\n").includes("Enter send"));
  view.update([current,external,unrelated]);assert(!view.render(100).join("\n").includes("Enter send"),"disappearing recipient leaves composition");
  assert.equal(drafts.get(draftKey(saved)),"中文草稿🙂");assert.equal(chosen.length,0);
  view.handleInput("\x1b");view.update([current,saved,external,unrelated]);
  view.handleInput("/");view.handleInput("Codex");view.handleInput("\r");view.handleInput("\t");view.handleInput("MUST_NOT_SEND");view.handleInput("\r");
  assert(!view.render(100).join("\n").includes("Prompt → Codex"));assert.equal(chosen.at(-1)[1],undefined,"external typing never submits a prompt");
  view.handleInput("\x1b");view.handleInput("/");view.handleInput("Current");view.handleInput("\r");view.handleInput("\t");
  view.handleInput("\x1b[200~"+Array.from({length:40},(_,i)=>`line ${i} 中文🙂`).join("\n")+"\x1b[201~");
  for(const height of [1,3,6,10,18,30]) for(const width of [1,9,24,44,60,96,100,140]) {
   tui.terminal.rows=height;tui.terminal.columns=width;const lines=view.render(width);
   assert(lines.length<=height);assert(lines.every(line=>visibleWidth(line)<=width),`overflow ${width}x${height}`);
   if(height>=6) assert(lines.some(line=>line.includes(CURSOR_MARKER)),`long draft loses cursor ${width}x${height}`);
  }
  console.log("PASS dashboard layout: Git/worktree identity, related family and three tiers in every scope, agent labels, section scrolling, history, stable recipient, readonly agents, 48 sizes, long-draft cursor");process.exit(0);
 }catch(error){console.error(error);process.exit(1);}
}
'''.replace("WORKSPACE", str(repo / "extensions/dashboard/workspace.ts")).replace("VIEW", str(repo / "extensions/dashboard/view.ts")).replace("STATE", str(repo / "extensions/dashboard/state.ts")))
    env = dict(__import__("os").environ, PI_CODING_AGENT_DIR=tmp, PI_TELEMETRY="0")
    result = subprocess.run(["pi", "--offline", "--mode", "json", "--no-session", "--no-extensions", "--no-skills", "--no-context-files", "-e", str(fixture)],
                            env=env, capture_output=True, text=True, timeout=30)
    # The npm build of pi sends extension console output to stderr (the compiled binary to stdout).
    output = result.stdout + result.stderr
    print(output, end="")
    if result.returncode or "PASS dashboard layout" not in output:
        raise SystemExit(result.stderr or result.stdout or f"Pi exited {result.returncode}")

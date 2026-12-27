#!/usr/bin/env python3
"""Exercise dashboard identity and Herdr wire protocol inside the installed Pi runtime."""
import os
from pathlib import Path
import subprocess
import tempfile

repo = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix="pi-dashboard-sources-") as tmp:
    root = Path(tmp)
    fixture = root / "check.ts"
    fixture.write_text(r'''
import assert from "node:assert/strict";
import net from "node:net";
import { join } from "node:path";
import { mergeRows } from "STATE";
import { herdrRequest, readHerdrAgents, HerdrSource } from "HERDR";
const wait = (ms=20) => new Promise(resolve=>setTimeout(resolve,ms));
async function until(predicate) { const end=Date.now()+6000; while(!predicate()) { assert(Date.now()<end,"state transition timed out"); await wait(); } }
const endpoint=join(process.env.PI_CODING_AGENT_DIR,"herdr.sock");
const live=(id,path,pid=process.pid)=>({id,path,pid,instance:id,cwd:"/project",state:"idle",updated:Date.now(),activityAt:10,prompt:"",activity:"",text:""});
const agent=(terminal,props={})=>({endpoint,terminal,pane:terminal,agent:"pi",name:terminal,cwd:"/project",state:"working",available:true,modified:20,revision:1,sequence:1,pids:[],...props});
const info=(terminal,status="working",ref)=>({terminal_id:terminal,pane_id:terminal,agent:"pi",agent_status:status,foreground_cwd:"/project",revision:1,state_change_seq:1,agent_session:ref});
export default async function() {
 const sockets=new Set(), watches=new Set(); const methods=[];
 let metadata=[info("first","working",{agent:"pi",kind:"path",value:"/sessions/a"}),info("second","done")];
 let mode="normal", snapshots=0, subscriptions=0, delayed;
 const server=net.createServer(socket=> {
  sockets.add(socket); socket.on("close",()=>{sockets.delete(socket);watches.delete(socket)}); socket.on("error",()=>{});
  let buffer=""; socket.setEncoding("utf8"); socket.on("data",chunk=>{
   buffer+=chunk; let end; while((end=buffer.indexOf("\n"))>=0) {
    const request=JSON.parse(buffer.slice(0,end)); buffer=buffer.slice(end+1); methods.push(request.method);
    const reply=result=>socket.write(JSON.stringify({id:request.id,result})+"\n");
    if(request.method==="events.subscribe") {subscriptions++;watches.add(socket);reply({type:"subscription_started"});}
    else if(request.method==="session.snapshot") {
     snapshots++;
     if(mode==="delay") {mode="normal";delayed=()=>reply({type:"session_snapshot",snapshot:{agents:[info("first","idle")]}});}
     else if(mode==="malformed") socket.write("{broken\n");
     else if(mode==="closed") socket.end();
     else if(mode==="large") socket.write("x".repeat(1024*1024+1));
     else if(mode==="silent") {}
     else if(mode==="error") socket.write(JSON.stringify({id:request.id,error:{code:"denied",message:"no"}})+"\n");
     else {
      socket.write(JSON.stringify({id:"wrong-id",result:{type:"wrong"}})+"\n");
      const message=JSON.stringify({id:request.id,result:{type:"session_snapshot",snapshot:{agents:metadata}}})+"\n";
      socket.write(message.slice(0,12));setTimeout(()=>socket.write(message.slice(12)),2);
     }
    } else if(request.method==="pane.process_info") reply({process_info:{foreground_processes:[{pid:process.pid},{pid:-1}]}});
    else throw new Error("Unexpected method "+request.method);
   }
  });
 });
 try {
  const current=live("current","/sessions/current"), historical=live("a","/sessions/a",12345);
  const history=[{key:"/sessions/a",id:"a",path:"/sessions/a",cwd:"/project",name:"Saved",modified:5,state:"inactive",current:false,owners:[],agent:"pi",herdr:[]}];
  let rows=mergeRows(history,[historical],current,[agent("first",{path:"/sessions/a"}),agent("second",{pids:[process.pid]})]);
  assert.equal(rows.length,2); assert.equal(rows.find(r=>r.current).herdr.length,1); assert.equal(rows.find(r=>r.id==="a").owners.length,1);
  assert.equal(rows.find(r=>r.current).state,"idle","native current state wins");
  assert.equal(rows.find(r=>r.id==="a").state,"idle","valid native heartbeat wins");
  rows=mergeRows(history,[],current,[agent("first",{id:"a",state:"done"}),agent("external",{agent:"codex",id:"a"})]);
  assert.equal(rows.length,3);assert.equal(rows.find(r=>r.id==="a"&&r.agent==="pi").state,"done");
  assert.equal(mergeRows(history,[],current,[agent("missing")]).length,3,"cwd does not identify a session");
  assert.equal(mergeRows(history,[],current,[agent("same"),agent("same",{endpoint:"/other/socket"})]).length,4,"server namespaces are distinct");
  current.herdrEndpoint=endpoint;current.herdrPane="current-pane";
  rows=mergeRows(history,[],current,[agent("stable",{pane:"current-pane",path:"/sessions/old"})]);
  assert.equal(rows.length,2,"local session switch wins over stale terminal ref");
  const duplicates=[...history,{...history[0],key:"/copy/a",path:"/copy/a"}];
  assert.equal(mergeRows(duplicates,[],current,[agent("ambiguous",{id:"a"})]).length,4,"ambiguous ID is not joined");
  await new Promise(resolve=>server.listen(endpoint,resolve));
  let parsed=await readHerdrAgents(endpoint);
  assert.equal(parsed[0].path,"/sessions/a");assert.equal(parsed[1].state,"done");assert.deepEqual(parsed[1].pids,[process.pid]);
  const modified=parsed[0].modified; await wait(30);
  assert.equal((await readHerdrAgents(endpoint,undefined,parsed))[0].modified,modified,"polls do not reorder activity");
  metadata=[info("first","blocked")];parsed=await readHerdrAgents(endpoint);assert.equal(parsed[0].state,"needs-input");
  for(const failure of ["error","malformed","closed","large"]) {mode=failure;await assert.rejects(herdrRequest(endpoint,"session.snapshot"));}
  mode="silent";const abort=new AbortController();const canceled=herdrRequest(endpoint,"session.snapshot",{},abort.signal);abort.abort();await assert.rejects(canceled,/canceled/);
  await assert.rejects(herdrRequest("/missing/herdr.sock","session.snapshot",{},abort.signal),/canceled/);
  const start=Date.now();await assert.rejects(herdrRequest(endpoint,"session.snapshot"),/timed out/);assert(Date.now()-start<2600);mode="normal";
  metadata=[info("first","working")];const observed=[];
  const source=new HerdrSource(endpoint,()=>observed.push(source.available?source.agents[0]?.state:"disconnected"));source.start();
  await until(()=>source.available&&source.agents.length===1&&subscriptions>=2);
  await wait(100);assert(subscriptions<5,"subscriptions converge");
  metadata=[info("first","idle")];mode="delay";source.refresh();await until(()=>delayed);
  metadata=[info("first","blocked")];for(const watch of watches) watch.write(JSON.stringify({event:{type:"pane.agent_status_changed"}})+"\n");
  delayed();delayed=undefined;await until(()=>source.agents[0]?.state==="needs-input");
  const before=subscriptions;for(const watch of watches) watch.write(JSON.stringify({error:{code:"events_lost"}})+"\n");
  await until(()=>observed.includes("disconnected"));assert.equal(source.agents[0].state,"unknown");
  metadata=[info("replacement","done")];await until(()=>source.available&&source.agents[0]?.terminal==="replacement"&&subscriptions>before);
  assert.equal(source.agents[0].state,"done");
  mode="delay";source.refresh();await until(()=>delayed);source.stop();delayed();await wait(80);assert(!watches.size,"stop closes subscriptions");
  assert(methods.every(method=>["events.subscribe","session.snapshot","pane.process_info"].includes(method)),"observation performs no prompt/focus mutations");
  console.log("PASS dashboard sources: identity, authority, protocol, race, reconnect, cancellation");
 } catch(error) {console.error(error);process.exitCode=1;}
 finally {for(const socket of sockets) socket.destroy();server.close();setTimeout(()=>process.exit(process.exitCode??0),30);}
}
'''.replace("STATE", str(repo / "extensions/dashboard/state.ts")).replace("HERDR", str(repo / "extensions/dashboard/herdr.ts")))
    env = {key: value for key, value in os.environ.items() if not key.startswith("HERDR_")}
    env.update(PI_CODING_AGENT_DIR=tmp, PI_TELEMETRY="0")
    result = subprocess.run(["pi", "--offline", "--mode", "json", "--no-session", "--no-extensions", "--no-skills", "--no-context-files", "-e", str(fixture)],
                            env=env, capture_output=True, text=True, timeout=30)
    # The npm build of pi sends extension console output to stderr (the compiled binary to stdout).
    output = result.stdout + result.stderr
    print(output, end="")
    if result.returncode or "PASS dashboard sources" not in output:
        raise SystemExit(result.stderr or result.stdout or f"Pi exited {result.returncode}")

import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { request as forward } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPool } from "@project-management/core-server/database";
import { ownerFixture, organization, projectId, clientId } from "../../../../packages/core-server/test/owner-fixture.ts";
import { ownerHttp } from "../../../../packages/core-server/test/owner-http.mjs";

// Supply the fixture apphost and an empty, disposable PostgreSQL database on loopback.
test("published desktop exchanges time, materials and a draft with the server", {timeout:120000}, async t=>{
  const [binary,adminUrl,live]=process.argv.slice(2);
  assert.ok(live===undefined || ["claude","codex"].includes(live));
  const url=new URL(adminUrl);
  assert.equal(url.hostname,"127.0.0.1");
  const admin=createPool({connectionString:adminUrl});
  const dbName="agent_fixture_"+crypto.randomUUID().replaceAll("-","");
  await admin.query('CREATE DATABASE "'+dbName+'" TEMPLATE template0');
  url.pathname="/"+dbName;const database=url.href;
  const pool=createPool({connectionString:database});
  t.after(()=>pool.end());
  process.once("beforeExit",async()=>{try{await admin.query('DROP DATABASE "'+dbName+'" WITH (FORCE)')}finally{await admin.end()}});
  const migrations=["extensions/001_client_extensions.sql","extensions/002_running_jobs.sql","projects/001_project_history.sql","contracts/001_monthly_contracts.sql","sync/001_device_events.sql","sync/002_candidate_scope.sql","sync/003_device_pairing.sql","reports/001_report_drafts.sql","reports/002_report_revisions.sql","reports/003_report_generation.sql","reports/004_report_finishing.sql","mail/001_owner_mail.sql"];
  for(const migration of migrations)await pool.query(await readFile(new URL("../../../../packages/core-server/"+migration,import.meta.url),"utf8"));
  const fixture=await ownerFixture(t);fixture.upstream.entries=[];
  const config={...fixture.env,CONTRACT_DATABASE_URL:database,PORT:"0"};
  async function startServer(args) {
    const child=spawn(process.execPath,args,{windowsHide:true,env:{...process.env,...config,NODE_EXTRA_CA_CERTS:fixture.certFile},stdio:["ignore","pipe","inherit"]});
    const exited=once(child,"exit");
    t.after(async()=>{if(child.exitCode==null && child.signalCode==null)child.kill();await exited;});
    const [line]=await Promise.race([once(child.stdout,"data"),exited.then(()=>{throw Error("Server exited during startup")})]);
    return Number(new URL(line.toString().trim()).port);
  }
  let port=await startServer(["apps/server/dist/main.js"]);
  fixture.web.on("request",(req,res)=>{
    const upstream=forward({hostname:"127.0.0.1",port,path:req.url,method:req.method,headers:req.headers},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res)});
    upstream.on("error",()=>res.writeHead(502).end());req.pipe(upstream);
  });
  const {login,request}=ownerHttp(fixture.origin);await login();
  async function api(path,method="GET",body,headers={},status=200){
    const r=await request(path,method,body,headers);assert.equal(r.status,status,method+" "+path);return r;
  }
  await api("/v1/settings","PUT",{organizationId:organization});
  const dir=await mkdtemp(join(tmpdir(),"agent-server-"));
  const env={...process.env,CLAUDE_CONFIG_DIR:join(dir,"claude"),CODEX_HOME:join(dir,"codex")};
  async function app(phase,input=""){
    const child=spawn(binary,["--fixture-v2",dir,String(port),phase],{env,windowsHide:true,stdio:["pipe","ignore","ignore"]});
    const done=once(child,"exit");child.stdin.end(input);assert.equal((await done)[0],0,phase);
  }
  t.after(async()=>{try{await app("server-clean")}finally{await rm(dir,{recursive:true,force:true})}});
  const pair=async(body={})=>(await (await api("/v1/devices/pairings","POST",body,{},201)).json()).code;
  await app("server-register",await pair());
  const time=new Date(Math.floor(Date.now()/3600000)*3600000-3600000);
  const day=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Tokyo"}).format(time);
  const claude=join(env.CLAUDE_CONFIG_DIR,"projects","example");
  const codex=join(env.CODEX_HOME,"sessions",day);
  const first=join(dir,"example-place"),second=join(dir,"example-second");
  await Promise.all([claude,codex,first,second].map(folder=>mkdir(folder,{recursive:true})));
  const stamp=seconds=>new Date(+time+seconds*1000).toISOString();
  const lines=records=>records.map(record=>JSON.stringify(record)).join("\n")+"\n";
  await writeFile(join(claude,"sample.jsonl"),lines([
    {type:"user",uuid:"ask",sessionId:"example",cwd:first,timestamp:stamp(0),message:{role:"user",content:"Review the example"}},
    {type:"assistant",uuid:"reply",sessionId:"example",cwd:first,timestamp:stamp(45),message:{role:"assistant",content:"Example review finished"}}
  ]));
  await writeFile(join(codex,"rollout-example.jsonl"),lines([
    {type:"session_meta",timestamp:stamp(100),payload:{id:"example",cwd:second}},
    {type:"event_msg",timestamp:stamp(101),payload:{type:"item_completed",item:{type:"UserMessage",id:"ask",content:[{type:"text",text:"Draw the example diagram"}]}}},
    {type:"event_msg",timestamp:stamp(150),payload:{type:"item_completed",item:{type:"AgentMessage",id:"reply",phase:"final_answer",content:[{type:"Text",text:"Example diagram completed"}]}}}
  ]));
  await app("server-discover");
  assert.equal((await pool.query("SELECT count(*) AS n FROM device_events")).rows[0].n,"0");
  assert.equal((await pool.query("SELECT count(*) AS n FROM report_materials")).rows[0].n,"0");
  await app("server-lose");await app("server-send");
  assert.deepEqual((await pool.query("SELECT workspace,kind,text FROM report_materials ORDER BY workspace,kind")).rows,[
    {workspace:"example-place",kind:"reply",text:"Example review finished"},
    {workspace:"example-place",kind:"request",text:"Review the example"},
    {workspace:"example-second",kind:"reply",text:"Example diagram completed"},
    {workspace:"example-second",kind:"request",text:"Draw the example diagram"}
  ]);
  assert.deepEqual((await pool.query(
    "SELECT workspace, extract(epoch FROM ended_at::timestamptz-captured_at::timestamptz)::int AS seconds FROM device_events ORDER BY workspace"
  )).rows,[{workspace:"example-place",seconds:46},{workspace:"example-second",seconds:51}]);
  const candidates=await (await api("/v1/candidates")).json();
  for(const place of ["example-place","example-second"])assert.ok(JSON.stringify(candidates).includes(place));
  const [device]=(await (await api("/v1/devices")).json()).devices;
  await app("server-register",await pair({deviceId:device.deviceId}));
  assert.equal((await (await api("/v1/devices")).json()).devices[0].number,device.number);
  const secondProject="00000000-0000-4000-8000-000000000009";
  fixture.upstream.extraProjects.push({id:secondProject,name:"Example diagram",is_archived:false,is_billable:true,client_id:null});
  const {scope}=await (await api("/v1/projects")).json();
  await api("/v1/projects","PUT",{scope,projectId,from:"2020-01-01",clientId,version:0},{},204);
  await api("/v1/workspaces","PUT",{workspace:"example-place",projectId,excluded:false,version:0});
  await api("/v1/projects","PUT",{scope,projectId:secondProject,from:"2020-01-01",clientId,version:0},{},204);
  await api("/v1/workspaces","PUT",{workspace:"example-second",projectId:secondProject,excluded:false,version:0});
  // Reports require an installed extension. Compose the same server with a synthetic report extension.
  const id="example-report";
  port=await startServer(["apps/agent/Desktop/tests/report-server-fixture.mjs",id,day.slice(0,7)]);
  await login();
  const view=()=>api("/v1/extensions?clientId="+clientId);
  let v=await view();await api("/v1/extensions/"+clientId+"/"+id,"PUT",{enabled:true,version:(await v.json()).extensions[0].version},{"Extension-View-Scope":v.headers.get("Extension-View-Scope")},204);
  v=await view();const headers={"Extension-View-Scope":v.headers.get("Extension-View-Scope")},version=(await v.json()).extensions[0].version;
  const path="/v1/reports/"+clientId+"/"+id+"/"+day;
  const submit = async () => {
    const job=crypto.randomUUID();
    await api(path,"POST",{id:job,settingVersion:version,method:"ai"},headers,202);
    return job;
  };
  const history=async job=>(await (await api(path+"?id="+job,"GET",undefined,headers)).json()).jobs[0];
  const waiting=await submit();
  if (!live) {
    const {rows:[row]}=await pool.query("UPDATE report_jobs SET reason='sourceUnavailable',attempts=1,next_attempt_at=clock_timestamp()+interval '1 hour' WHERE id=$1 RETURNING next_attempt_at",[waiting]);
    assert.deepEqual((await history(waiting)).retry,{reason:"sourceUnavailable",at:row.next_attempt_at.toISOString()});
  }
  const due=live?waiting:await submit();
  async function complete(job) {
    let draft;
    for(let n=0;n<20;n++) {
      await app(live?"server-"+live:"server-generate"); draft=await history(job);
      if(draft.state==="completed"||draft.state==="failed")break;
      await new Promise(r=>setTimeout(r,150));
    }
    assert.equal(draft?.state,"completed",draft?.generation?.reason);
    assert.ok(draft.original.body.includes("## Example diagram") && draft.original.body.includes("## Example project"));
  }
  await complete(due);
  if (!live) {
    assert.equal((await history(waiting)).state,"pending");
    await pool.query("UPDATE report_jobs SET next_attempt_at=clock_timestamp() WHERE id=$1",[waiting]);
    await complete(waiting);
  }
  await api("/v1/devices/"+device.deviceId+"/revoke","POST",{},{},204);await app("server-revoked");
});

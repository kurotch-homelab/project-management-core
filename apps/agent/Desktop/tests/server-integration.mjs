import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createServer, request as forward } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Pool } from "pg";
import { getRequestListener } from "@hono/node-server";
import { createApp } from "@project-management/core-server";
import { ownerFixture, organization, projectId, clientId } from "../../../../packages/core-server/test/owner-fixture.ts";
import { ownerHttp } from "../../../../packages/core-server/test/owner-http.mjs";

// Supply the fixture apphost and an empty, disposable PostgreSQL database on loopback.
test("published desktop exchanges time, materials and a draft with the server", {timeout:120000}, async t=>{
  const [binary,adminUrl]=process.argv.slice(2);
  const url=new URL(adminUrl);
  assert.equal(url.hostname,"127.0.0.1");
  const admin=new Pool({connectionString:adminUrl});
  const dbName="agent_fixture_"+crypto.randomUUID().replaceAll("-","");
  await admin.query('CREATE DATABASE "'+dbName+'" TEMPLATE template0');
  url.pathname="/"+dbName;const database=url.href;
  const pool=new Pool({connectionString:database});
  t.after(()=>pool.end());
  process.once("beforeExit",async()=>{try{await admin.query('DROP DATABASE "'+dbName+'"')}finally{await admin.end()}});
  const migrations=["extensions/001_client_extensions.sql","extensions/002_running_jobs.sql","projects/001_project_history.sql","contracts/001_monthly_contracts.sql","sync/001_device_events.sql","sync/002_candidate_scope.sql","sync/003_device_pairing.sql","reports/001_report_drafts.sql","reports/002_report_revisions.sql","reports/003_report_generation.sql","mail/001_owner_mail.sql"];
  for(const migration of migrations)await pool.query(await readFile(new URL("../../../../packages/core-server/"+migration,import.meta.url),"utf8"));
  const fixture=await ownerFixture(t);fixture.upstream.entries=[];
  const config={...fixture.env,CONTRACT_DATABASE_URL:database,PORT:"0"};
  const backend=spawn(process.execPath,["apps/server/dist/main.js"],{windowsHide:true,env:{...process.env,...config,NODE_EXTRA_CA_CERTS:fixture.certFile},stdio:["ignore","pipe","inherit"]});
  t.after(()=>backend.kill());
  const [line]=await Promise.race([once(backend.stdout,"data"),once(backend,"exit").then(()=>{throw Error("apps/server exited during startup")})]);
  const primary=new URL(line.toString().trim());let port=Number(primary.port);
  fixture.web.on("request",(req,res)=>{
    const upstream=forward({hostname:"127.0.0.1",port,path:req.url,method:req.method,headers:req.headers},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res)});
    upstream.on("error",()=>res.writeHead(502).end());req.pipe(upstream);
  });
  const {login,request}=ownerHttp(fixture.origin);await login();
  async function api(path,method="GET",body,headers={},status=200){
    const r=await request(path,method,body,headers);assert.equal(r.status,status,method+" "+path);return r;
  }
  await api("/v1/settings","PUT",{organizationId:organization});
  const dir=await mkdtemp(join(tmpdir(),"agent-server-"));const logs=join(dir,"logs");await mkdir(logs);
  async function app(phase,input=""){
    const child=spawn(binary,["--fixture-v2",dir,String(port),phase],{windowsHide:true,stdio:["pipe","ignore","ignore"]});
    const done=once(child,"exit");child.stdin.end(input);assert.equal((await done)[0],0,phase);
  }
  t.after(async()=>{try{await app("server-clean")}finally{await rm(dir,{recursive:true,force:true})}});
  const pair=async(body={})=>(await (await api("/v1/devices/pairings","POST",body,{},201)).json()).code;
  await app("server-register",await pair());
  const time=new Date(Date.now()-3600000);
  const day=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Tokyo"}).format(time);
  const log=[0,45].map((delta,i)=>JSON.stringify({type:"user",uuid:"sample-"+i,sessionId:"sample",cwd:dir,timestamp:new Date(+time+delta*1000).toISOString(),
    message:{role:"user",content:"Example review finished "+i}})).join("\n")+"\n";
  await writeFile(join(logs,"sample.jsonl"),log);
  await app("server-lose");await app("server-send");
  assert.equal((await pool.query("SELECT count(*) AS n FROM report_materials")).rows[0].n,"2");
  const candidates=await (await api("/v1/candidates")).json();
  assert.ok(JSON.stringify(candidates).includes("example-place"),"Candidate contains desktop workspace");
  const [device]=(await (await api("/v1/devices")).json()).devices;
  await app("server-register",await pair({deviceId:device.deviceId}));
  assert.equal((await (await api("/v1/devices")).json()).devices[0].number,device.number);
  const {scope}=await (await api("/v1/projects")).json();
  await api("/v1/projects","PUT",{scope,projectId,from:"2020-01-01",clientId,version:0},{},204);
  await api("/v1/workspaces","PUT",{workspace:"example-place",projectId,excluded:false,version:0});
  // Reports require an installed extension. Compose the same server with a synthetic report extension.
  const id="example-report", stopped=new AbortController();t.after(()=>stopped.abort());
  const configured=createApp(config,undefined,{installed:[{name:"Example",reports:{months:()=>[day.slice(0,7)]},grants:()=>[],extension:{id,apiVersion:1,handlers:{}}}],readMonth:()=>undefined},undefined,undefined,{tickMs:3600000,signal:stopped.signal});
  const server=createServer(getRequestListener(req=>configured.fetch(req)));server.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(()=>server.close());port=server.address().port;await login();
  const view=()=>api("/v1/extensions?clientId="+clientId);
  let v=await view();await api("/v1/extensions/"+clientId+"/"+id,"PUT",{enabled:true,version:(await v.json()).extensions[0].version},{"Extension-View-Scope":v.headers.get("Extension-View-Scope")},204);
  v=await view();const headers={"Extension-View-Scope":v.headers.get("Extension-View-Scope")},version=(await v.json()).extensions[0].version;
  const path="/v1/reports/"+clientId+"/"+id+"/"+day;
  await api(path,"POST",{id:crypto.randomUUID(),settingVersion:version,method:"ai"},headers,202);
  let draft;
  for(let n=0;n<20;n++){await app("server-generate");draft=(await (await api(path,"GET",undefined,headers)).json()).jobs[0];if(draft?.state==="completed")break;await new Promise(r=>setTimeout(r,150));}
  assert.equal(draft?.original?.body,"Example review finished.");
  await api("/v1/devices/"+device.deviceId+"/revoke","POST",{},{},204);await app("server-revoked");
});

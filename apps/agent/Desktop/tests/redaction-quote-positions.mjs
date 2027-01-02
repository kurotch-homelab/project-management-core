import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {quoteCases} from "./redaction-cases.mjs";
import {protectedText} from "./redaction-unicode.mjs";

const [command,...args]=process.argv.slice(2);
let batch=[],count=0;
function check() {
  for(const mode of ["--redact-fixtures","--material-fixtures"]) {
    const run=spawnSync(command,[...args,mode],{encoding:"utf8",input:JSON.stringify(batch.map(row=>row.input)),maxBuffer:32*1024*1024});
    assert.equal(run.status,0,run.stderr);
    const results=JSON.parse(run.stdout);
    assert.equal(results.length,batch.length);
    for(const [i,result] of results.entries()) {
      const {input:source,expected}=batch[i];
      assert.equal(result,expected,source);
      assert.equal(protectedText(result.replaceAll("[伏せ字]","")),protectedText(source),source);
    }
  }
  count+=batch.length;
  batch=[];
}
for(const row of quoteCases()) {
  batch.push(row);
  if(batch.length===16384) check();
}
if(batch.length) check();
assert.equal(count,262144);
console.log(count+" quote placements match the reference and preserve every protected character in both outputs.");

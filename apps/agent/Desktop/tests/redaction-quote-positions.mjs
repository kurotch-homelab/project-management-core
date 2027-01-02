import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {quoteCases} from "./redaction-cases.mjs";
import {protectedText} from "./redaction-unicode.mjs";

const [command,...args]=process.argv.slice(2);
let batch=[],count=0;
const retained={emptyPassword:0,emptyUser:0,interruptedType:0}, balanced={...retained};
function check() {
  for(const mode of ["--redact-fixtures","--material-fixtures"]) {
    const run=spawnSync(command,[...args,mode],{encoding:"utf8",input:JSON.stringify(batch.map(row=>row.input)),maxBuffer:32*1024*1024});
    assert.equal(run.status,0,run.stderr);
    const results=JSON.parse(run.stdout);
    assert.equal(results.length,batch.length);
    for(const [i,result] of results.entries()) {
      const {input:source,expected}=batch[i];
      assert.equal(result,expected,source);
      const row=batch[i];
      if(mode==="--redact-fixtures" && row.sample && result.includes(row.sample)) {
        const [,afterName,beforeValue]=row.quotes;
        let reason;
        if(row.name==="password: str" && afterName) reason="interruptedType";
        if(afterName && afterName===beforeValue) {
          if(row.name==="mysql -p") reason="emptyPassword";
          if(row.name==="curl -u app:") reason="emptyUser";
        }
        assert.ok(reason,"Unclassified retained sample: "+source);
        retained[reason]++;
        if(row.balanced) balanced[reason]++;
      }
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
assert.deepEqual(retained,{emptyPassword:3072,emptyUser:3072,interruptedType:12288});
assert.deepEqual(balanced,{emptyPassword:192,emptyUser:48,interruptedType:192});
console.log(count+" quote placements match the reference and preserve every protected character in both outputs.");

import {spawnSync} from "node:child_process";
import assert from "node:assert/strict";
import {handChecked,checkedCase,referenceCases,nestedCases,sequenceCases,reviewCases,entryCases,typedMarkupCases,complexTypeCases,adjacentFieldCases,quoteCases} from "./redaction-cases.mjs";

// Pass a previous fixture executable with --compare to print every difference group.
const [mode,command,...args]=process.argv.slice(2);
assert.ok(["--check","--compare"].includes(mode) && command);
const rows=[...handChecked.map(checkedCase),...referenceCases(),...nestedCases(),...sequenceCases(),...reviewCases(),...entryCases(),...typedMarkupCases(),...complexTypeCases(),...adjacentFieldCases(),...(mode==="--compare"?quoteCases():[])];
const groups=new Map();
let differences=0;
for(let offset=0;offset<rows.length;offset+=8192) {
  const batch=rows.slice(offset,offset+8192);
  const run=spawnSync(command,args,{encoding:"utf8",input:JSON.stringify(batch.map(r=>r.input)),maxBuffer:32*1024*1024});
  assert.equal(run.status,0,run.stderr);
  const values=JSON.parse(run.stdout);
  assert.equal(values.length,batch.length);
  for(const [i,{input,expected,rule,family}] of batch.entries()) {
    const previous=values[i];
    if(previous===expected) continue;
    differences++;
    const mask="[伏せ字]";
    const change=!expected.includes(mask)?"removed":previous.includes(mask)?"range":"added";
    const start=expected.indexOf(mask), end=input.length-(expected.length-expected.lastIndexOf(mask)-mask.length);
    const prose=change==="added" && /^(?:[a-z]+)$|[a-z]+\s+[a-z]+/i.test(input.slice(start,end));
    const key=[change,family??rule,prose?"possible prose":""].join(" ");
    if(!groups.has(key)) groups.set(key,{count:0,input,previous,expected});
    groups.get(key).count++;
  }
}
for(const [group,summary] of groups) console.log(group,JSON.stringify(summary));
console.log(JSON.stringify({cases:rows.length,differences}));
if(mode==="--check" && differences) process.exitCode=1;

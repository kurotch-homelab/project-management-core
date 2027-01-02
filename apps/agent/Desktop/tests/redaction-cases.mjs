import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { referenceExample, referenceArgument } from "./redaction-reference.mjs";

export const handChecked = JSON.parse(readFileSync(new URL("./redaction-decisions.json",import.meta.url),"utf8"));
export function checkedCase([input, expected]) {
  const name=input.match(/password|authorization|api-key|secrets?|tokens?/i);
  const end=name.index+name[0].length;
  const result=referenceExample(input,end);
  assert.equal(result.expected,expected,input);
  return {input,...result};
}

export function* referenceCases() {
  for (const name of ["password","API_KEY","パスワード","accessToken"])
  for (const [op,cl] of [["",""],['"','"'],["'","'"],["\x60","\x60"],["(",")"],["「","」"],["[","]"]])
  for (const style of ["","*","**","_","~~"])
  for (const gap of [""," ",": ","="," は "," が "," is "," → ","、","; ","<b>"," := "])
  for (const v of ["A","Demo42","A B7","#Demo7","123","false","none","abc=","str=Demo42","str = 123","日本語",""])
  for (const [before, after] of [["",""],["説明 "," を確認"],["next ",". done"]]) {
    const lhs=before+style+name;
    const input=lhs+style+gap+op+v+cl+after;
    yield {input,...referenceExample(input,lhs.length)};
  }
}

export function* nestedCases() {
  for(const name of ["password","authorization","token"])
  for(const [outer,end] of [["",""],["[","]"],["(",")"],["「","」"]])
  for(const [inner,last] of [["",""],['"','"'],["{","}"],["(","）"]])
  for(const prefix of ["","Basic ","bEaReR ","Digest ","word ","str="])
  for(const val of ["X7","123","false","Demo",""])
  for(const tail of [""," 後"]) {
    const input=name+": "+outer+inner+prefix+val+last+end+tail;
    yield {input,...referenceExample(input,name.length)};
  }
}

export function* sequenceCases() {
  for(const size of [1,2,3])
  for(const [open,close] of [["[","]"],["{","}"],["[{","}]"]])
  for(const keyed of ["","key",'"key"','"key-2"'])
  for(const ending of [close,""])
  for(const after of [""," を追加",". next"])
  for(const shape of ["bare","quoted","number"]) {
    const elements=Array.from({length:size},(_,i)=>(keyed?keyed+": ":"")+(shape==="number"?String(i+1):shape==="quoted"?'"Demo'+i+'"':"Demo"+i));
    const input="tokens: "+open+elements.join(", ")+ending+after;
    yield {input,...referenceExample(input,"tokens".length)};
  }
}

export function* quoteCases() {
  const openings=["password=","password: ","パスワードは ","--api-key ","mysql -p","curl -u app:","token is ","password: str = "];
  const separators=["=",": ","は "," ","",""," is "," = "];
  const prose=[[" を確認し、","結果"," です。"],[" and ","user"," field."],["、","次","。"],[" で ","v1.2"," に"]];
  const quote=["","'","\"","\x60"];
  for(const [i,opening] of openings.entries()) {
    const separator=separators[i], name=opening.slice(0,opening.length-separator.length);
    for(const [before,word,after] of prose)
      for(let code=0;code<4096;code++) {
        const q=Array.from({length:6},(_,k)=>quote[(code>>(k*2))&3]);
        for(const value of ["","Example42"]) {
          const input="検証 "+q[0]+name+q[1]+separator+q[2]+value+q[3]+before+q[4]+word+q[5]+after;
          const found=input.match(/password|パスワード|--api-key|token/);
          const result=found?referenceExample(input,found.index+found[0].length):{expected:referenceArgument(input),rule:opening.startsWith("mysql")?"attached-argument":"user-argument"};
          const balanced=(q[0]===q[1] || name==="mysql -p") && q[2]===q[3] && q[4]===q[5];
          yield {input,...result,name,quotes:q,balanced,sample:value};
        }
      }
  }
}

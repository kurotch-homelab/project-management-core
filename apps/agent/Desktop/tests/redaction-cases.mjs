import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { referenceExample, referenceArgument } from "./redaction-reference.mjs";

export const handChecked = JSON.parse(readFileSync(new URL("./redaction-decisions.json",import.meta.url),"utf8"));
export function checkedCase([input, expected]) {
  const name=input.match(/Secret Access Key|API キー|パスワード|トークン|tokenCount|token_expires_in|password|authorization|api-key|secrets?|tokens?/i);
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

export function* reviewCases() {
  function row(family,name,before,after) {
    const input=before+name+after;
    return {family,input,...referenceExample(input,before.length+name.length)};
  }
  for(const [name,scheme] of [["password","Basic"],["token","bEaReR"],["Authorization","Bearer"],["Authorization","Digest"]])
    for(const gap of [" ", "   ", ": ", "= ", ", ", "; ", "、", "* ", " : ", " = ", "、 "])
      for(const credential of ["Example42","_Example42","-Example42","**Example42**","$Example42","#Example42",'"Example42"',"(Example42)","str=X7","true","123"])
        yield row("scheme credential",name,"",": "+scheme+gap+credential);
  for(const name of ["password","token","api-key"])
    for(const body of [" ","<b>","<value>","**","<![CDATA["," <b>**"])
      for(const v of ["Demo42","true","1234","str=X7"])
        yield row("tag body",name,"<",' data-id="1">'+body+v+(body.includes("CDATA")?"]]":body.includes("*")?"**":"")+"</"+name+">");
  for(const name of ["password","--api-key","_tokens_"])
    for(const open of ["","(","\x22","「"])
      for(const type of ["str","*str*","Basic","*Bearer*"])
        for(const gap of [" = ",": "," ","; ","、"])
          for(const tail of [""," 次の項目"])
            yield row("type or scheme",name,"",": "+open+type+gap+"X7"+tail);
  for(const name of ["パスワード","password"])
    for(const note of ["（管理者）"," (admin 用)","（変更2）"," (default: X7、変更可)","（仮設定"," (memo)"])
      for(const gap of [" ",": "," は "])
        yield row("annotation",name,"",note+gap+"X7");
  for(const stem of ["api","access","secret","private","account","signing","encryption","client","master","auth","API","アクセス","秘密","認証","シークレット","Secret Access"])
    for(const space of [""," ","-","_"]) for(const key of ["key","KEY","キー","鍵"])
      for(const after of [": X7"," = true"," は A7"])
        yield row("key name",stem+space+key,"",after);
  for(const name of ["トークン","tokenCount","token_expires_in","_tokens_","accessToken","XMLTokenCount","password_TOKENIZER","password"])
    for(const v of ["12","1200","120,000","X1200"]) yield row("token count",name,"",": "+v);
}

export const valueEntries=[
  ["named","password: ",""],["weak","password は ",""],["option","--api-key=",""],
  ["attribute",'<field password=',">"],["body","<password>","</password>"],
  ["typed","password: str = ",""],["sequence","secrets: [","]"],
  ["scheme","token: Basic ",""],["standalone","Bearer ",""],
  ["attached","mysql -p",""],["user","curl -u app:",""]
];

export function* entryCases() {
  for(const [entry,prefix,suffix] of valueEntries)
    for(const [left,right] of [["",""],["  ",""],['"','"'],["**","**"],["<b>","</b>"],["<![CDATA[","]]>"],["#",""]]) {
      const secret="Example42";
      const input=prefix+left+secret+right+suffix;
      // A space after -p selects the separate-argument form.
      const expected=entry==="attached" && left==="  "?input:input.replace(secret,"[伏せ字]");
      let reference;
      if(entry==="user" || entry==="attached") reference=referenceArgument(input);
      else if(entry==="standalone") {
        // The synthetic credential meets the standalone Basic/Bearer selection rule.
        reference=prefix+referenceExample("token="+left+secret+right,5).expected.slice(6);
      } else {
        const name=input.match(/password|--api-key|secrets|token/)[0];
        reference=referenceExample(input,input.indexOf(name)+name.length).expected;
      }
      assert.equal(reference,expected,input);
      yield {family:"value entry",rule:entry,input,expected};

    }
}

export function* typedMarkupCases() {
  for(const [name,word] of [["password","Basic"],["token","bEaReR"],["Authorization","Bearer"],["Authorization","Digest"]])
    for(const quote of ["","*",'"'])
      for(const separator of [": ","= "])
        for(const [open,close] of [["<![CDATA[","]]>"],["<b>","</b>"]])
          for(const length of [5,12,22,43]) {
            const secret="Ex4mPle72".repeat(6).slice(0,length);
            const input=name+": "+quote+word+quote+separator+open+secret+close;
            let expected=input.replace(secret,"[伏せ字]");
            if(!quote && separator==="= ") expected=expected.replace(word+"=","[伏せ字]");
            assert.equal(referenceExample(input,name.length).expected,expected,input);
            yield {family:"typed markup",rule:"typed-value",input,expected};
          }
}

export function* complexTypeCases() {
  for(const name of ["password","api-key"])
    for(const [type,expectedType] of [
      ["String?","String?"],["string | null","[伏せ字] | null"],["_ | user","[伏せ字] | user"],["ns.Name & user","[伏せ字] & user"],["hunterpass&user","[伏せ字]&user"],["hunterpass | user","[伏せ字] | user"],["String? | null","String? | null"],["Optional[str]&user","Optional[str]&user"],["Optional[str]","Optional[str]"],
      ["Dict[str, str]","Dict[str, str]"],["Map<string, Item[]>","Map<string, Item[]>"],
      ["ns.Type_A! & B*","ns.Type_A! & B*"],["Demo42 (retry)","[伏せ字] (retry)"],
      ["Demo42, next","[伏せ字], next"],["int32","[伏せ字]"]
    ])
      for(const space of [""," "]) for(const quote of ['"', "'", "\x60"])
        for(const text of ["Example42","another phrase"]) {
          const input=name+": "+type+space+"="+space+quote+text+quote;
          const expected=name+": "+expectedType+space+"="+space+quote+(type.startsWith("Demo42")?text:"[伏せ字]")+quote;
          assert.equal(referenceExample(input,name.length).expected,expected,input);
          yield {family:"complex type",rule:"complex-type",input,expected};
        }
}

export function* adjacentFieldCases(){
  for(const name of ["DB_PASSWORD","password","API_KEY"])
    for(const gap of ["=",": ","： "])
      for(const secret of ["hunterpass","Example42","Example#pass"])
        for(const between of [" DB_HOST",", host"," (retry)","; next"," | user"," & user"])
          for(const quote of ['"',"'"]) {
            const input=name+gap+secret+between+"="+quote+"db1"+quote;
            let expected=input.replace(secret,"[伏せ字]");
            if(gap!=="=" && /^[a-z][a-z0-9]*$/i.test(secret) && /^ [|&]/.test(between))
              expected=expected.replace("db1","[伏せ字]");
            assert.equal(referenceExample(input,name.length).expected,expected,input);
            yield {family:"adjacent field",input,expected,secret};
          }
}

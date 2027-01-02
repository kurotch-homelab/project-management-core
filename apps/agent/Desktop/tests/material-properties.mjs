import assert from "node:assert/strict";
import {protectedText} from "./redaction-unicode.mjs";
import {referenceExample} from "./redaction-reference.mjs";
import {spawnSync} from "node:child_process";
import {readFileSync} from "node:fs";

const [command,...args] = process.argv.slice(2).filter(arg => arg !== "--bench");
function device(mode, inputs) {
  const run = spawnSync(command,[...args,mode],{input:JSON.stringify(inputs),encoding:"utf8",maxBuffer:100*1024*1024});
  assert.equal(run.status,0,run.stderr);
  const results=JSON.parse(run.stdout);
  if (mode==="--redact-fixtures" || mode==="--material-fixtures") {
    for(const [i,result] of results.entries()) {
      let source=inputs[i];
      if(mode==="--material-fixtures" && result.includes(" 行を省略）")) {
        const lines=source.replace(/\r\n?/g,"\n").split("\n"); let at=0;
        source=result.split("\n").map(line=>{
          const omitted=/^（コード・ログ (\d+) 行を省略）$/.exec(line);
          if(omitted) {at+=Number(omitted[1]);return "";}
          // A masked key may cover multiple physical lines. Only omit lines
          // when the input actually contains a code block in these fixtures.
          return lines[at++]??"";
        }).join("\n");
      }
      const japanese=t=>protectedText(t.replaceAll("[伏せ字]","").replaceAll("作業場所","").replace(/（コード・ログ \d+ 行を省略）/g,""));
      assert.equal(japanese(result),japanese(source),"Japanese characters must remain in order");
    }
  }
  return results;
}
const reviewed=JSON.parse(readFileSync(new URL("./material-language.json",import.meta.url)));
const inputs=[], expected=[];
function example(input, output=input) { inputs.push(input); expected.push(output.replace(/[^\S\n]/gu," ")); }
let state=71821;
function random(n) { state=(Math.imul(state,1664525)+1013904223)>>>0;return Math.floor(state/4294967296*n); }
function word(chars,n) { return Array.from({length:n},()=>chars[random(chars.length)]).join(""); }
const letters="abcdefghijklmnopqrstuvwxyz", digits="0123456789", mark="[伏せ字]";
for(let i=0;i<6000;i++) {
  const stem=word(letters,3)+"a"+word(letters,3)+"e", suffix=["password","Token","API_KEY","credentials","_PASS"][i%5];
  const name=stem+suffix+random(10), mixed=word(letters,7)+word(digits,6)+word(letters,6);
  const secret=["ghp_"+mixed,Buffer.from(mixed).toString("base64"),word("abcde",6)+word("abcdef0123456789",29),mixed, mixed+"!/"+word(digits,8)][i%5];
  const [before,after]=[["依頼 ", " を確認。"],["Review "," after testing."],["| "," |"],["- ",""],["", ""]][random(5)];
  const g=random(9), sep=["=",": "," := "," == "," != "," => "," は "," is "," が "][g];
  if(i%11===0) example(before+"<"+name+">"+secret+"</"+name+">"+after,before+"<"+name+">"+mark+"</"+name+">"+after);
  else if(i%13===0) example(before+'<add key="'+name+'" value="'+secret+'"/>'+after,before+'<add key="'+name+'" value="'+mark+'"/>'+after);
  else example(before+name+sep+secret+after,before+name+sep+mark+after);
  example("- 画面: "+stem+" の説明を更新しました。");
  example("Summary: update "+stem+"Widget"+random(10)+" in /"+stem+"/reports/v2.");
  example("release-v"+random(60)+"."+random(60)+"."+random(60)+" on 2026-01-02");
  const count=String(random(99999));
  example(name+"="+count+"に変更",name+"="+(count.length>3 && suffix!=="Token"?mark:count)+"に変更");
  example("記録 "+mixed+" の確認","記録 "+mark+" の確認");
  example("記録 "+mixed+"!/"+word(digits,8)+" の確認","記録 "+mark+" の確認");
}
for(const line of ["The token is stored in the vault.","getReportMaterialSelectionSummary","src/components/ReportTable2.test.tsx","docs/2026-01-02-release-notes.md","feature-report-materials-v2-fix","claude-opus-4-5-20251101","Basic auth","Basic Settings","Bearer Guide","docker run -p 8080:80","- 画面: 表示しました。","fix: 集計を直す","Summary: all checks passed.","トークンを更新する処理を追加しました。","APIキーはサーバーに置きません。","class names were unified.","import the CSV feature was finished"]) example(line);
for(const n of ["apikey","PGPASSWORD","dbpassword","password1","x-apikey","secretkey","アクセスキー","認証キー"])
  example(n+": demo-2736",n+": "+mark);
example("/tmp/a was removed and then docs/readme was updated","作業場所 was removed and then docs/readme was updated");
example("token: \"abc の形を直しました。\n結論は合格です。","token: \""+mark+" の形を直しました。\n結論は合格です。");
example("\ufeffSummary\r\nnext\u0000","Summary\nnext");
const pairs=[["(",")"],["[","]"],["{","}"],["'", "'"],['"', '"'],["\x60","\x60"],["（","）"],["［","］"],["｛","｝"],["「","」"],["『","』"],["【","】"],["〈","〉"],["《","》"],["〔","〕"],["“","”"],["‘","’"],["«","»"],["‹","›"]];
const symbols=[];
for(let cp=33;cp<0x10000;cp++) if(/[\p{S}\p{P}]/u.test(String.fromCodePoint(cp))) symbols.push(String.fromCodePoint(cp));
for(let i=0;i<4096;i++){
  const [open,close]=pairs[i%pairs.length], name=["APIキー","暗証番号","SECRET_KEY_BASE","dbPassword2"][i%4];
  const sep=symbols[random(symbols.length)], decoration=["**","_","\x60","|"][random(4)];
  const prefix="説明 "+decoration+name+decoration+sep+open, value="d9"+word(letters,8)+" extra";
  const input=prefix+value+close+" 結論";
  example(input,referenceExample(input,input.indexOf(name)+name.length).expected);
}
example("注記 > -----BEGIN PRIVATE KEY-----\n> YWFhYQ==\n> -----END PRIVATE KEY-----\n完了","注記 > "+mark+"\n完了");
example("Bearer EXAMPLE0123","Bearer "+mark);
example("postgres://example:abc#/part@host.test/help?q=one","postgres://host.test/help");
example("https://example.test:8080/@scope/path?part=one#two","https://example.test:8080/@scope/path");
example("https://example.test/reset/a1b2c3d4e5f6a7b8c9d0#fragment","https://example.test/reset/"+mark);
for (const name of ["password","トークン","APIキー"]) {
  for (const punctuation of ["、","。","・",", ","; "]) example(name+punctuation+"GitHub");
  for (const before of ["結果: https://example.test/a、", "[手順](https://example.test/a)を開き、"]) {
    example(before+name+"</b>: demo-739", before+name+"</b>: "+mark);
    example(before+name+" が Done",before+name+" が Done");
  }
  example(name+": string = 'demo-739'",name+": string = '"+mark+"'");
}
example("12: -----BEGIN PRIVATE KEY-----\n| sample | 0123456789 |\n+ -----END PRIVATE KEY-----\n結論","12: "+mark+"\n結論");
example("秘密鍵 -----BEGIN PRIVATE KEY----- の行を API で検査","秘密鍵 "+mark+" の行を API で検査");
for (const name of ["passwords","API_KEYS","clientSecrets","passphrases","SMTP_PASS"]) {
  for (const left of [""," ","\t"]) for (const right of [""," ","\t"]) {
    const lhs=name+": str"+left+"="+right;
    example(lhs+'"sample-42"',name+": "+(left==="" && right!==""?mark:"str"+left+"=")+right+'"'+mark+'"');
  }
}
example('<token id="1" password="sample-42">sample-43</token>','<token id="1" password="'+mark+'">'+mark+'</token>');
for(const end of [" を起動して ","後に","。","！"," ; "," | "," & ",", ",". "])
  example("mysql"+end+"mkdir -p src/app");
const beginKey="-----BEGIN PRIVATE KEY-----", endKey="-----END PRIVATE KEY-----";
for(let i=0;i<480;i++) {
  const japanese=()=>word("前後項目完了未検証",4);
  const a=japanese(), b=japanese(), c=japanese(), body="Example42".repeat(7);
  const one=beginKey+"\n"+body+"\n"+endKey;
  example(a+endKey+b+one+one+c,a+endKey+b+mark+mark+c);
  example(a+beginKey+"\n"+["資料：","key.pem:17:","| 値 | ","日本語"][i%4]+body+"\n"+c,a+mark+["資料："+mark,"","値"+mark,"日本語"+mark][i%4]+"\n"+c);
}
for (const space of [" ","\t","\u00a0","\u2002","\u2009","\u3000"]) {
  example("password:"+space+"str="+space+"Example7","password:"+space+mark+space+mark);
  example("password:"+space+"str"+space+":="+space+"Example7","password:"+space+"str"+space+":="+space+mark);
  for(const cmd of ["mysqladmin","mysqldump","mysql"])
    example(cmd+space+'-e "a; 日本語 | z" git, café -p Example7');
}
for(const opt of ["--user","--proxy-user"])
  example("curl -d 'text ; & 日本語' "+opt+"=Example7");
example('<ns:Password type="text">Example7</ns:Password>','<ns:Password type="text">'+mark+'</ns:Password>');
// Run the documentation table as examples with the production redactor.
const guide=readFileSync(new URL("../../../../packages/protocol/REPORT-TEXT.md",import.meta.url),"utf8");
const guideRows=[...guide.matchAll(/^\| \x60([^\x60]+)\x60 \| \x60([^\x60]+)\x60 \|\r?$/gm)];
assert.ok(guideRows.length>0);
for(const [,input,output] of guideRows) example(input.replaceAll("\\|","|"),output.replaceAll("\\|","|"));
for(const [input,output=input] of [
  ["other -pAb42","other -p"+mark], ["other -pabcd!7","other -p"+mark],
  ["other -pabc"], ["other -p2222:3456"], ["other -psrc/App2"], ["other -pC:\\demo2"],
  ["other -u user:demo","other -u user:"+mark], ["other --user='name:demo'","other --user='name:"+mark+"'"],
  ["other --proxy-user=user:demo","other --proxy-user=user:"+mark],
  ["other -u 123:456"], ["other -u src/App"], ["other -p word"], ["other -a word"],
  ["other --password=demo","other --password="+mark],
]) {
  for(const [left,right] of [["",""],["\x60","\x60"],['"','"'],["'","'"],["(",")"],["「","」"],["説明（","）です。"]])
    for(const tail of ["",",",".","!","。"]) example("前文 "+left+input+tail+right+" next 後文","前文 "+left+output+tail+right+" next 後文");
}
example("[curl -u a:demo](https://example.test/help) を開いた","[curl -u a:"+mark+"](https://example.test/help) を開いた");
example("**demo -pAb42**、完了","**demo -p"+mark+"**、完了");
example("| \x60redis-cli -a word\x60 | 接続できた |");
example("\x60curl -u\x60 オプションを説明しました。\x60-p\x60 も同じです。");
const valueEntries = [
  ["password=", "", "password="], ["password: str=", "", "password: str="],
  ['<token password=', '>done</token>', '<token password='],
  ["demo -p", "", "demo -p"], ["demo -u example:", "", "demo -u example:"],
  ["demo --user=example:", "", "demo --user=example:"],
  ["demo --proxy-user example:", "", "demo --proxy-user example:"],
];
for (const [prefix,suffix,savedPrefix] of valueEntries) {
  for (const quote of ["", "'", '"', '\\"']) {
    const value=quote?"sample 42":"sample42";
    for (const decoration of ["","*","**","_","__","~","~~","\x60"]) {
      for (const [before,after] of [["",""],["説明（","）、完了"],["before ",". next"],["(",")"],["[","]"],["{","}"],["「","」"],["【","】"]]) {
        example(before+decoration+prefix+quote+value+quote+suffix+decoration+after,
                before+decoration+savedPrefix+quote+mark+quote+suffix.replace("done",mark)+decoration+after);
      }
    }
  }
}
for(const q of ["'",'"','\\"']) {
  for(const value of ["X","1234","a b"]) example("demo -p"+q+value+q,"demo -p"+q+mark+q);
  for(const v of ["src/App","12:34"]) example("demo -p"+q+v+q,"demo -p"+q+mark+q);
  example("demo -p"+q+"123"+q);
  example("demo -u "+q+"app:前半 後半"+q);
  example("demo -p"+q+"甲 乙"+q);
}
example("demo -pSecret!","demo -p"+mark+"!");
example("demo -pSecret!!","demo -p"+mark+"!");
example("demo -pAb!cd を確認","demo -p"+mark+" を確認");
example('demo -u \'app:left"right\' 後','demo -u \'app:'+mark+'\' 後');
example('demo -p"a\\"b" 後','demo -p"'+mark+'\\"b" 後');
example("password: str=\x60sample42\x60","password: str=\x60"+mark+"\x60");
example("password=(\\\"Demo42) 後","password=(\\\""+mark+") 後");
for(const q of ["'",'"','\\"']) {
  for(const name of ["password","--password","-p","-u"]) {
    for(const prose of [" を実行し、次に "," field and ","。次は "]) {
      const field=q+name+q;
      for(const tail of ["README",q+"README"+q,q+"README", "README"+q])
        example(field+prose+tail+" を確認",field+(name==="--password"?prose.replace(" field "," "+mark+" "):prose)+tail+" を確認");
    }
  }
  for(const prefix of ["password=","--password=","password: str=","demo -p","demo -u app:"]) {
    const typed=prefix==="password: str=";
    const lhs=typed?"password: str=":prefix;
    example(prefix+q+q+" and "+q+"README"+q,(typed?"password: "+mark:prefix)+q+q+" and "+q+"README"+q);
    example(prefix+q+"my pass phrase"+q+" を確認",lhs+q+mark+q+" を確認");
  }
}
example('password=, next="demo"');
example('password="" user="demo"');
example('"password": "", "user": "demo"');
example('Rename "password" to "passphrase" everywhere');
example('"demo -p" を実行し、次に "README.md" を確認');
example('token="Ab42 日本語 other" を確認','token="'+mark+' 日本語 other" を確認');
for (const q of ["'",'"','\\"']) {
  for (const [prefix,saved] of [["password=","password="],["--password=","--password="],
    ["-p","-p"],["-u app:","-u app:"],["password: str=","password: str="]]) {
    for (const [before,after] of [["",""],["確認（","）完了"],["before "," after"]]) {
      for (const [input,output] of [
        [q+"Demo42"+q,q+mark+q], [q+"Demo42",q+mark], ["Demo42"+q,mark+q],
        [q+"one two"+q,q+mark+q], [q+"Demo42 日本語 "+q,q+mark+" 日本語 "+q],
        [q+(q==="'"?'demo"inner"':"demo'inner'")+q,q+mark+q],
      ]) example(before+prefix+input+after,before+saved+output+after);
    }
  }
  example("password"+q+"Demo42"+q+" next","password"+q+mark+q+" next");
}
example('password="" token="Demo42"', 'password="" token="'+mark+'"');
example("password=; following");
example('password="🍀日本語の説明"');
example('password="漢字"');
for(const ch of ["𠀀","𛀀","ㇰ","㋐","𱁬"]) example("demo -p'"+ch+"の説明'");
const longSequence=Array(4096).fill('{"field":"Demo42"}').join(",");
const list="tokens: ["+longSequence+"] を追加";
assert.deepEqual(device("--redact-fixtures",[list]),[list.replaceAll("Demo42",mark)]);
for (const [before,after] of [["-p",""],["-u app:",""],["password: str=",""],
  ["secrets: [","]"],["<password>","</password>"],["token: Bearer ",""],["Bearer ",""]]) {
  const nested="\x60\x27Example42\x27\x60", empty="\x27\x27Example42";
  example(before+nested+after,before+nested.replace("Example42",mark)+after);
  example(before+empty+after,(before==="password: str="?"password: "+mark:before)+empty+after);
}
example("-u app:1234","-u app:"+mark);
example("Bearer X7");
example('Bearer "Example42 guide"');
example("-u 1000:abcd");
example("-p\x27false\x27");
const actual=device("--redact-fixtures",inputs);
for(const [i,result] of actual.entries()) {
  assert.equal(result,expected[i],inputs[i]);

}
const historic=device("--redact-fixtures",reviewed.map(r=>r[1]));
for(const [i,[policy,input,,result]] of reviewed.entries()) {
  if(policy==="keep") assert.equal(historic[i],input,input);
  else if(policy==="shape") assert.equal(historic[i],result,input);
  else {assert.notEqual(historic[i],input,input);assert.doesNotMatch(historic[i],/SYNTH|1SYN/,input);}
}
const fence="\x60\x60\x60", omitted=n=>"（コード・ログ "+n+" 行を省略）";
const materials=[
  ["依頼\n"+fence+"js\n日本語\n"+fence+"\n結論","依頼\n"+omitted(3)+"\n結論"],
  [fence+"js\n結論は合格",omitted(1)+"\n結論は合格"],
  [fence+"npm test"+fence+" が通りました。\n結論",""+fence+"npm test"+fence+" が通りました。\n結論"],
  ["+++ a\n--- b\n@@ c\n- 表示を直しました",omitted(3)+"\n- 表示を直しました"],
  ["+++ a\n--- b\n# 結論","+++ a\n--- b\n# 結論"],
  ["{ で始まる行を直しました。\n- **結論**: 合格です。","{ で始まる行を直しました。\n- **結論**: 合格です。"],
  ["-----BEGIN PRIVATE KEY-----\nYWFhYQ==\n結論",mark+"\nYWFhYQ==\n結論"]
];
const samples=[...materials.map(([input])=>input),...inputs];
const filtered=device("--material-fixtures",samples);
for(const [i,value] of filtered.entries()) assert.equal(value,i<materials.length?materials[i][1]:expected[i-materials.length],samples[i]);
console.log(inputs.length+" chunk checks, "+reviewed.length+" review cases and "+samples.length+" material checks passed.");
if(process.argv.includes("--bench")) {
  const units=new Set(["token:token:", "basic ("]);
  while(units.size<220) units.add(["token:", "パスワード", "https://", "key=", "Bearer ", "（", "opaque_", "/", " is "][random(9)]+word("aP9:+()[]",8));
  const group=[...units]; const repeated=n=>group.map(unit=>unit.repeat(Math.ceil(n/unit.length)).slice(0,n)).join("\n");
  const times=device("--material-times",[repeated(512),...Array.from({length:3},()=>[repeated(11000),repeated(22000)]).flat()]);
  const median=a=>a.sort((x,y)=>x-y)[1]; const small=median([times[1],times[3],times[5]]), large=median([times[2],times[4],times[6]]);
  console.log(group.length+" random repetition units: "+small+" / "+large+" ms");assert.ok(large<=small*2.7+40);
  for(const unit of ["basic (","依頼と結論を確認しました。\n","Ab3c94z!719 |\n"]) {
    const sample=n=>unit.repeat(Math.ceil(n/unit.length)).slice(0,n);
    const times=device("--material-times",[sample(120000),...Array.from({length:3},()=>[sample(2500000),sample(5000000)]).flat()]);
    const med=a=>a.sort((x,y)=>x-y)[1];
    const small=med([times[1],times[3],times[5]]),large=med([times[2],times[4],times[6]]);
    console.log("2500000 / 5000000 UTF-16 units: "+small+" / "+large+" ms");
    assert.ok(large<=small*2.7+40,"Doubling input should take roughly twice as long");
  }
}

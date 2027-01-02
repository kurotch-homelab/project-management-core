// Independent oracle for the text after an already recognized credential name.
// Offsets are UTF-16 indices into a single normalized line.
const pairs = new Map(Array.from("\"'\x60「『“‘（([{【〈《［｛〔«‹", (c, i) =>
  [c, Array.from("\"'\x60」』”’）)]}】〉》］｝〕»›")[i]]));
import {protectedText} from "./redaction-unicode.mjs";
const japanese = {test: text => protectedText(text).length > 0};
const assign = /^(?:!=|:=|=>|==|[=:：])/u;
const alpha = /^[a-z]+$/i;
const cut = /^[。．、，・]|^[.,;](?=\s)/u;
const nameClose = /^["'\x60」』”）)\]}>*_~]*/u;
function afterNameClosings(line, end) {
  return end + line.slice(end).match(nameClose)[0].length;
}
const literal = /^(?:\d+(?:,\d{3})*(?:\.\d+)?|true|false|null|none)$/i;
const mask = "[伏せ字]";

function enclosure(line, at) {
  const close = pairs.get(line[at]);
  if (!close || !line[at + 1] || /\s/u.test(line[at + 1]) || japanese.test(String.fromCodePoint(line.codePointAt(at+1)))) return undefined;
  return close;
}

function value(line, start, close) {
  while(close && pairs.has(line[start])) {
    if(line[start]===close) return undefined;
    close=enclosure(line,start++);
    if(!close) return undefined;
  }
  const closing = close && line.indexOf(close, start);
  let text;
  if (closing !== undefined && closing >= start && !japanese.test(line.slice(start, closing))) {
    text = line.slice(start, closing);
  } else {
    text = (line.slice(start).match(/^[\x21-\x7e]+/u)?.[0] ?? "")
      .split(/[<>"'\x60]/u)[0].replace(/[)\]}.,!?:;|*_~]+$/u, "");
  }
  return /[a-z0-9]/i.test(text) ? { start, end: start + text.length, text } : undefined;
}

function sequence(line, open, name) {
  const spans=[];
  let depth=1, start=open+1, pos=start;
  function element(end) {
    const raw=line.slice(start,end);
    const key=raw.match(/^\s*(?:"[^"]*"|\x27[^\x27]*\x27|\x60[^\x60]*\x60)\s*[:=]\s*/u);
    const leading=key?key[0].length:raw.length-raw.trimStart().length;
    const text=raw.slice(leading);
    if(!text) return;
    const result=decision(name+"="+text,name.length,true);
    for(const part of [result.span,result.extra].filter(Boolean)) {
      const shift=start+leading-name.length-1;
      spans.push({start:shift+part.start,end:shift+part.end});
    }
  }
  let quote;
  for(;pos<line.length;pos++) {
    const c=line[pos];
    if(japanese.test(String.fromCodePoint(line.codePointAt(pos)))) break;
    if(quote) {if(c===quote) quote=undefined;continue;}
    if(/["'\x60]/u.test(c)) {quote=c;continue;}
    if(c==="[" || c==="{") {depth++;start=pos+1;continue;}
    if(c==="," || c==="]" || c==="}") {
      element(pos);
      if(c!=="," && --depth===0) break;
      start=pos+1;
    }
  }
  if(depth>0) element(pos);
  return {rule:"sequence",spans};
}

function decision(line, nameEnd, element=false, select=()=>true) {
  let at = afterNameClosings(line,nameEnd), gap = line.slice(nameEnd,at), close;
  const tagName=/<(?:[\w.-]+:)?[\w.-]+$/u.test(line.slice(0,nameEnd));
  const tagEnd=tagName ? line.indexOf(">",nameEnd) : -1;
  if(tagEnd>=0){at=tagEnd+1;gap="=";}
  const note=line.slice(at).match(/^ *(?:\(([^)]*)\)|（([^）]*)）)/u);
  const annotation=!tagName && note && japanese.test(note[1]??note[2]) && !/[0-9=:：]/u.test(note[0]);
  if(annotation) {at+=note[0].length;gap="";}
  const name=line.slice(0,nameEnd).match(/[\w-]+$|トークン$/u)?.[0]??"";
  const countName=name==="トークン" || (name.replace(/([A-Z])([A-Z][a-z])/g,"$1 $2").match(/[A-Z][a-z]+|[a-z]+|[A-Z]+/g)??[]).some(w=>/^tokens?$/i.test(w));
  const isLiteral=text=>/^(?:true|false|null|none)$/i.test(text) || literal.test(text) && (text.replace(/\D/g,"").length<=3 || countName);
  if(element) {at=nameEnd+1;gap="=";}
  function findStart() {
    close=undefined;
    while (at < line.length) {
      const rest = line.slice(at);
      if(rest.startsWith("<![CDATA[")) {gap+="<![CDATA[";at+=9;continue;}
      if(/[=:：]/.test(gap) && /^[\[{]/.test(rest)) return sequence(line,at,line.slice(0,nameEnd));
      if (cut.test(rest) || (pairs.has(line[at]) && pairs.get(line[at]) === line[at+1])) return { rule:"boundary" };
      const tag = rest.match(/^<\/?[a-z][^<>\n]*>/iu);
      const particle = rest.match(/^(?:の値は|[はがをに]|is\b)/u);
      if (!tag && !particle) {
        close = enclosure(line, at);
        if (close && !pairs.has(line[at+1])) { gap += line[at++]; break; }
        if (/^[\p{L}\p{N}]/u.test(rest) || japanese.test(String.fromCodePoint(rest.codePointAt(0)))) break;
      }
      close=undefined;
      const part = tag?.[0] ?? particle?.[0] ?? line[at];
      gap += part; at += part.length;
    }
  }
  const early=findStart();
  if(early) return early;
  const flag=/--[a-z][\w-]*$/i.test(line.slice(0,nameEnd));
  if(flag && /^\s+-/u.test(line.slice(nameEnd))) return {rule:"no-value"};
  if ((!flag || annotation) && !gap.trim()) return {rule:"space-only"};
  let assigned = flag || /[=:：]/u.test(gap);
  let candidate = value(line, at, close);
  if (!candidate || !select(candidate,close)) return {rule:"no-value"};
  function complex(ambiguousOnly) {
    const initial=line.slice(afterNameClosings(line,nameEnd)).match(/^ *[:：] */u);
    if(assigned && initial) {
      const type=/[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)*/iy;
      const start=afterNameClosings(line,nameEnd)+initial[0].length;
      let index=start,bareEnd=-1;
      const spaces=()=>{while(line[index]===" ")index++;};
      function expression(){
        const first=index===start;
        type.lastIndex=index;
        if(!type.exec(line))return false;
        const nameEnd=index=type.lastIndex;
        while("[<(".includes(line[index]??" ")) {
          const close=({"[":"]","<":">","(":")"})[line[index++]];
          spaces();
          if(close!=="]" || line[index]!==close) {
            if(!expression())return false;
            spaces();
            while(line[index]===","){index++;spaces();if(!expression())return false;spaces();}
          }
          if(line[index++]!==close)return false;
        }
        while(/[?!*]/.test(line[index]??" "))index++;
        const end=index;spaces();
        if(line[index]==="|" || line[index]==="&") {
          const suffix=line[index]==="&" && end===index;
          index++;const after=index;spaces();
          if(/[a-z_]/i.test(line[index]??" ")) {
            if(first && nameEnd===end)bareEnd=nameEnd;
            return expression();
          }
          if(!suffix)return false;
          index=after;
        }
        return true;
      }
      if(expression()) {
        index=afterNameClosings(line,index);spaces();
        const equals=index;
        const single=line[index++]==="=" && !/[=>]/.test(line[index]??" ");
        spaces();
        const rhs=index, close=single && enclosure(line,rhs);
        if(close && /["'\x60「『“‘«‹]/u.test(line[rhs])) {
          const right=value(line,rhs+1,close);
          if(right && bareEnd>=0) return {rule:"ambiguous-type",span:{start,end:bareEnd},extra:right};
          if(right && !ambiguousOnly) {
            const firstEnd=Math.min(candidate.end,equals);
            const first=line.slice(candidate.start,firstEnd);
            return {rule:"complex-type",span:/[0-9 ]/u.test(first) && !isLiteral(first)?{start:candidate.start,end:firstEnd}:undefined,
              extra:isLiteral(right.text)?undefined:right};
          }
        }
      }
    }
  }
  const ambiguous=complex(true);
  if(ambiguous)return ambiguous;
  const scheme=/^(?:Basic|Bearer)$/i.test(candidate.text) || /(?:^|[^\w])authorization$/i.test(line.slice(0,nameEnd)) && alpha.test(candidate.text);
  const afterScheme=scheme?afterNameClosings(line,candidate.end):candidate.end;
  if(scheme && line[afterScheme]===" ") {
    at=afterScheme+line.slice(afterScheme).match(/^ +/)[0].length;
    if(assign.test(line.slice(at))) return {rule:"scheme"};
    gap="=";
    const stop=findStart();
    if(stop) return stop;
    candidate=value(line,at,close);
    if(!candidate) return {rule:"scheme"};
    assigned=true;
  }
  const paired=Boolean(close && line[candidate.end]===close);
  const tail=candidate.end+(paired?1:0);
  if (!paired || alpha.test(candidate.text)) {
    const word=line.slice(at).match(/^[a-z]+/i);
    const typeEnd=paired?tail:at+(word?.[0].length??0);
    const rest=afterNameClosings(line,typeEnd);
    const operatorAt=rest+line.slice(rest).match(/^\s*/)[0].length;
    const op=typeEnd>at && line.slice(operatorAt).match(assign);
    if (op) {
      const rhs = operatorAt+op[0].length;
      const first = rhs + (line.slice(rhs).match(/^\s*/u))[0].length;
      const typeStart=at;
      at=first;
      gap="=";
      const stop=findStart();
      if(stop?.rule==="sequence") return stop;
      const second=stop?undefined:value(line,at,close);
      if (second) {
        if (/^[a-z]+={1,2}\s/i.test(line.slice(typeStart))) {
          const span={start:typeStart,end:rhs,text:line.slice(typeStart,rhs)};
          const extra=alpha.test(second.text)||isLiteral(second.text)?undefined:second;
          return {rule:extra?"padding-and-value":"padding",span,extra};
        }
        return isLiteral(second.text) ? {rule:"literal"} : {rule:"typed-value", span:second};
      }
    }
  }
  const typed=complex(false);
  if(typed)return typed;
  if (isLiteral(candidate.text)) return {rule:"literal"};
  if (!assigned && alpha.test(candidate.text)) return {rule:"weak-word"};
  return {rule:"value",span:candidate};
}

export function referenceExample(source, nameEnd) {
  const symbols = [...source.matchAll(/\\["']|[\s\S]/g)];
  const line=symbols.map(m=>m[0].at(-1)).join("");
  const end=symbols.filter(m=>m.index<nameEnd).length;
  const {rule,span,extra,spans:items=[]} = decision(line,end);
  let expected=source;
  const spans=[span,extra,...items].filter(Boolean);
  if (/<(?:[\w.-]+:)?[\w.-]+$/u.test(line.slice(0,end))) {
    const tag=line.slice(end,line.indexOf(">",end));
    for(const attr of tag.matchAll(/(?:^|\s)(password|token|api[-_]key)(?=\s*=)/gi)) {
      const field=decision(line,end+attr.index+attr[0].length);
      spans.push(...[field.span,field.extra].filter(Boolean));
    }
  }
  for (const part of spans.sort((a,b)=>b.start-a.start)) {
    if(part) expected=expected.slice(0,symbols[part.start].index)+mask+expected.slice(symbols[part.end]?.index??source.length);
  }
  return {rule,expected};
}

// Independent argument oracle for the quote-position table.
export function referenceArgument(source) {
  const flag=source.includes("mysql -p")?"mysql -p":"curl -u app";
  let at=source.indexOf(flag)+flag.length;
  if(flag==="curl -u app" && source[at++]!==":") return source;
  const attached=flag==="mysql -p";
  const rest=source.slice(at);
  if(attached && (!rest || /^[\s/\\]/u.test(rest)) || pairs.has(rest[0]) && !enclosure(source,at)) return source;
  const result=decision("="+rest,0,true,(field,close)=>{
    const val=field.text;
    return !attached || close || !(/[\\/]/.test(val) || /^\d+(?::\d+)?$/.test(val) ||
      val.length<4 || alpha.test(val) && !/[.,!?:;]/.test(rest[field.end-1]??""));
  });
  let expected=source;
  for(const span of [result.span,result.extra].filter(Boolean).reverse())
    expected=expected.slice(0,at+span.start-1)+mask+expected.slice(at+span.end-1);
  return expected;
}

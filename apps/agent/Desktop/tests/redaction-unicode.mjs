import {readFileSync} from "node:fs";

const source=readFileSync(new URL("../../Sync/ReportRedactor.cs",import.meta.url),"utf8");
const [,categories]=source.match(/const string ProtectedUnicodeCategories = "([A-Za-z ]+)";/);
const protectedCharacter=new RegExp(categories.split(" ").map(name=>"\\p{"+name+"}").join("|"),"u");
export function protectedText(text) {
  return [...text].filter(c=>c.codePointAt(0)>127 && protectedCharacter.test(c)).join("");
}

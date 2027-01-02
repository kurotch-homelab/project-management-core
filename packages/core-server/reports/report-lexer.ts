import grammar from "./redaction-grammar.json" with { type: "json" };
const Mask = "[伏せ字]";
const tables = new Map(Object.entries(grammar).map(([name, words]) => [name, new Set(words)]));
const InTable = (k: string, v: string) => tables.get(k)?.has(v) ?? false;
const Len = (s: string) => s.length;
const At = (s: string, i: number) => s[i] ?? "";
const Starts = (s: string, i: number, v: string) => s.startsWith(v, i);
const Part = (s: string, i: number, j: number) => s.slice(i, j);
const One = (c: string, chars: string) => c !== "" && chars.includes(c);
const InRange = (c: string, a: string, b: string) => c >= a && c <= b;
const Has = (s: string, v: string) => s.includes(v);
const Find = (s: string, v: string, i: number) => s.indexOf(v, i);
const Lower = (s: string) => s.toLowerCase();
const Min = Math.min;
const NewBuffer = (): string[] => [];
const Append = (b: string[], s: string) => b.push(s);
const Finish = (b: string[]) => b.join("");
const patterns = new Map<string, RegExp>();
function Matches(s: string, pattern: string) {
    if (!patterns.has(pattern))
        patterns.set(pattern, new RegExp(pattern));
    return patterns.get(pattern)!.test(s);
}
const KnownPrefix = (s: string) => grammar.prefixes.some(p => s.startsWith(p) && s.length >= p.length + 8);
const JapaneseName = (s: string, i: number) => grammar.japanese.find(n => s.startsWith(n, i)) ?? "";
const Trim = (s: string) => s.trim();
const CodeStart = (s: string) => grammar.proseCodes.some(v => s.startsWith(v));
const RepeatedWord = (s: string) => { const words = s.trim().split(/\s+/); return words.length > 10 && words.every(w => w === words[0]); };
const FindIgnoreCase = (s: string, v: string, i: number) => { for (; i < s.length; i++)
    if (s[i] === "<" && s.slice(i, i + v.length).toLowerCase() === v)
        return i; return -1; };
const Max = Math.max;
const DistinctChars = (s: string) => new Set(s).size;
function SecretName(s: string): boolean {
    let key = false;
    let qualifier = false;
    let i = 0;
    while (i < Len(s)) {
        let start = i;
        while (i < Len(s) && (Alpha(At(s, i)) || Digit(At(s, i)))) {
            let c = At(s, i);
            if (i > start && InRange(c, "A", "Z") && (InRange(At(s, i - 1), "a", "z") ||
                Digit(At(s, i - 1)) || InRange(At(s, i + 1), "a", "z")))
                break;
            i++;
        }
        if (i == start) {
            i++;
            continue;
        }
        let part = Lower(Part(s, start, i));
        if (InTable("names", part))
            return true;
        if (!InTable("keyNames", part) && Len(part) > 1 && At(part, Len(part) - 1) == "s")
            part = Part(part, 0, Len(part) - 1);
        if (InTable("names", part))
            return true;
        if (part == "key")
            key = true;
        if (InTable("keyNames", part))
            qualifier = true;
    }
    return key && qualifier;
}
function Word(c: string): boolean { return Alpha(c) || Digit(c) || One(c, "_.-"); }
function Alpha(c: string): boolean { return InRange(c, "a", "z") || InRange(c, "A", "Z"); }
function Digit(c: string): boolean { return InRange(c, "0", "9"); }
function Space(c: string): boolean { return One(c, " \t　\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u202f\u205f\ufeff"); }
function White(c: string): boolean { return Space(c) || One(c, "\r\n\v\f\u2028\u2029"); }
function Japanese(c: string): boolean { return InRange(c, "ぁ", "ヿ") || InRange(c, "㐀", "鿿") || c == "々"; }
function PemHeader(s: string, i: number): boolean {
    let line = Part(s, i, Min(Len(s), i + 90));
    let tail = Find(line, "-----", 11);
    return tail >= 0 && Has(Part(line, 11, tail), "PRIVATE KEY");
}
function PemEnd(s: string, i: number): number {
    let labelEnd = Find(s, "-----", i + 11);
    let footer = "-----END " + Part(s, i + 11, labelEnd) + "-----";
    let end = Find(s, footer, labelEnd + 5);
    return end < 0 ? Len(s) : end + Len(footer);
}
function LineEnd(s: string, i: number): number {
    while (i < Len(s) && !One(At(s, i), "\n\r"))
        i++;
    return i;
}
function TypeAt(s: string, i: number): boolean {
    let j = i;
    while (Alpha(At(s, j)) && j - i < 16)
        j++;
    return InTable("types", Lower(Part(s, i, j)));
}
function PathStart(s: string, i: number): boolean {
    if (Starts(s, i, "\\\\") || Starts(s, i, "~/"))
        return true;
    if (At(s, i) != "/" || At(s, i + 1) == "/" || White(At(s, i + 1)) || At(s, i + 1) == "")
        return false;
    if (At(s, i - 1) == "<" || Word(At(s, i - 1)) || At(s, i - 1) == "/")
        return false;
    if (Japanese(At(s, i - 1))) {
        let root = Part(s, i + 1, WordEnd(s, i + 1));
        return InTable("roots", root);
    }
    return true;
}
function HidePath(path: string, method: string): boolean {
    if (Starts(path, 0, "\\\\") || Starts(path, 0, "~/"))
        return true;
    let first = WordEnd(path, 1);
    let root = Part(path, 1, first);
    if (Len(root) == 1 && (Starts(path, first, "/Users/") || Starts(path, first, "/home/")))
        return true;
    if (InTable("roots", root) && !InTable("httpRoots", root))
        return true;
    if (InTable("methods", method) || InTable("routes", root) || Matches(root, "^v[0-9]+$"))
        return false;
    return InTable("roots", root) || Matches(path, "^/[^/]+/[^/]+/") || Matches(path, "[.][a-zA-Z0-9_]{1,12}$");
}
function SafeValue(s: string, i: number, end: number): boolean {
    let value = Lower(Part(s, i, end));
    if (value == "" || value == Mask || InTable("allowed", value))
        return true;
    if (value == "not" && (Starts(s, i, "not set") || Starts(s, i, "not needed")) || value == "string" && Starts(s, i, "string 型"))
        return true;
    return Matches(value, "^[0-9]+(,[0-9]{3})*([.][0-9]+)?[km]?$");
}
function AuthValue(value: string, kind: string): boolean {
    if (value == "" || InTable("authDescriptions", Lower(value)) || value == Mask || Japanese(At(value, 0)))
        return false;
    return kind == "bearer" || Matches(value, "^[A-Za-z0-9+/]+={0,2}$");
}
function Opaque(value: string): boolean {
    if (KnownPrefix(value) || (Starts(value, 0, "eyJ") && Has(value, ".")))
        return true;
    if (Len(value) < 24)
        return false;
    // UUIDs and digests can identify private work. Hide them even when publicly documented.
    let lower = false;
    let upper = false;
    let digit = false;
    let symbol = false;
    for (let i = 0; i < Len(value); i++) {
        let c = At(value, i);
        lower = lower || InRange(c, "a", "z");
        upper = upper || InRange(c, "A", "Z");
        digit = digit || Digit(c);
        symbol = symbol || One(c, "_.-+/=");
    }
    return (Len(value) >= 48 && DistinctChars(value) >= 12) || (digit && (lower || upper) && (symbol || upper && lower || Len(value) >= 32)) ||
        (lower && upper && Len(value) >= 32) || (digit && Matches(value, "^[a-fA-F0-9]{32,}$"));
}
function IndentedEnd(s: string, i: number): number {
    let row = i;
    while (row > 0 && !One(At(s, row - 1), "\r\n"))
        row--;
    let indent = Spaces(s, row) - row;
    let end = LineEnd(s, i);
    let next = end;
    while (next < Len(s)) {
        if (At(s, next) == "\r")
            next++;
        if (At(s, next) == "\n")
            next++;
        if (next == Len(s))
            break;
        let body = Spaces(s, next);
        if (body - next <= indent && !One(At(s, body), "\r\n"))
            break;
        end = LineEnd(s, body);
        next = end;
    }
    return end;
}
function MethodBefore(s: string, i: number): string {
    let j = i;
    while (j > 0 && Space(At(s, j - 1)))
        j--;
    if (j == i)
        return "";
    let end = j;
    while (j > 0 && end - j < 8 && Alpha(At(s, j - 1)))
        j--;
    return Part(s, j, end);
}
function Footer(s: string, i: number): boolean {
    let head = Part(s, i, Min(Len(s), i + 90));
    let end = Find(head, "-----", 9);
    return end >= 0 && Has(Part(head, 9, end), "PRIVATE KEY");
}
function Spaces(s: string, i: number): number {
    while (Space(At(s, i)))
        i++;
    return i;
}
function WordEnd(s: string, i: number): number {
    while (Word(At(s, i)))
        i++;
    return i;
}
function AtomEnd(s: string, i: number): number {
    let first = At(s, i);
    let escaped = Starts(s, i, "\\\"");
    if (escaped || first == "\"" || first == "'" || first == "「") {
        let close = first == "「" ? "」" : escaped ? "\\\"" : first;
        i += escaped ? 2 : 1;
        while (i < Len(s)) {
            if (escaped && At(s, i) == "\\") {
                let begin = i;
                while (At(s, i) == "\\")
                    i++;
                if (At(s, i) == "\"") {
                    if ((i - begin) % 4 == 1)
                        return i + 1;
                    i++;
                }
                continue;
            }
            if (Starts(s, i, close))
                return i + Len(close);
            if (At(s, i) == "\\" && i + 1 < Len(s))
                i++;
            i++;
        }
        return i;
    }
    if (first == "[" || first == "{" || first == "(") {
        let depth = 1;
        i++;
        while (i < Len(s) && depth > 0) {
            let c = At(s, i);
            if (c == "\"" || c == "'" || Starts(s, i, "\\\"")) {
                i = AtomEnd(s, i);
                continue;
            }
            if (c == "[" || c == "{" || c == "(")
                depth++;
            if (c == "]" || c == "}" || c == ")")
                depth--;
            i++;
        }
        return i;
    }
    let jp = Japanese(first);
    while (i < Len(s) && !White(At(s, i)) && !One(At(s, i), "([{;&)）」』】。、「\"'<>}]`") && (jp || !Japanese(At(s, i))))
        i++;
    return i;
}
function ValueEnd(s: string, i: number): number {
    if (Starts(s, i, "!!binary"))
        i = Spaces(s, i + 8);
    if (One(At(s, i), "|>\r\n"))
        return IndentedEnd(s, i);
    if (Starts(s, i, "Basic ") || Starts(s, i, "Bearer ") || Starts(s, i, "new ") || Starts(s, i, "await "))
        i = Spaces(s, WordEnd(s, i));
    let end = AtomEnd(s, i);
    if (At(s, end - 1) == "," && White(At(s, end)))
        end--;
    while (end < Len(s)) {
        let op = Spaces(s, end);
        if (One(At(s, op), "([{")) {
            end = AtomEnd(s, op);
            continue;
        }
        if (!One(At(s, op), "+|,=:?&*-") || At(s, op) == "," && White(At(s, op + 1)))
            break;
        let next = op + 1;
        while (One(At(s, next), "=><&|"))
            next++;
        next = Spaces(s, next);
        let after = AtomEnd(s, next);
        if (after == next)
            break;
        end = after;
    }
    return end;
}
function AfterOperator(s: string, i: number): number {
    if (Starts(s, i, "\\\""))
        i += 2;
    else if (One(At(s, i), "\"'"))
        i++;
    if (At(s, i) == "?")
        i++;
    i = Spaces(s, i);
    if (Starts(s, i, "!="))
        return Spaces(s, i + 2);
    if (!One(At(s, i), ":：="))
        return -1;
    let colon = At(s, i) == ":";
    i++;
    while (One(At(s, i), "=>"))
        i++;
    i = Spaces(s, i);
    // Only an explicit, bounded type annotation can precede another assignment.
    if (colon && TypeAt(s, i)) {
        let j = i;
        while (j < Len(s) && j - i < 96 && (Word(At(s, j)) || One(At(s, j), " \t|[]?<>,")))
            j++;
        if (At(s, j) == "=") {
            let value = Spaces(s, j + 1);
            if (One(At(s, value), "\"'") || Starts(s, value, "\\\"") || Starts(s, value, Mask))
                return value;
        }
    }
    return i;
}
function PathEnd(s: string, i: number): number {
    let j = i;
    while (j < Len(s)) {
        let c = At(s, j);
        if (One(c, "\r\n\t\"'<>|;,、。）」』】)`") || White(c) && c != " ")
            break;
        if (c == " ") {
            // A following slash belongs to a spaced component until a prose boundary.
            let k = j + 1;
            while (k < Len(s) && (Alpha(At(s, k)) || Digit(At(s, k)) || One(At(s, k), "._-")))
                k++;
            if (k == j + 1)
                break;
            while (At(s, k) == " " && Alpha(At(s, k + 1))) {
                k++;
                while (Alpha(At(s, k)) || Digit(At(s, k)) || One(At(s, k), "._-"))
                    k++;
            }
            if (!One(At(s, k), "/\\"))
                break;
            j = k;
        }
        j++;
    }
    return j;
}
function scan(s: string, place: string, keepLines: boolean): string {
    let output = NewBuffer();
    let i = 0;
    let copy = 0;
    let cmd = "";
    let inspected = 0;
    while (i < Len(s)) {
        let start = i;
        let c = At(s, i);
        let replacement = "";
        let end = i;
        if (Starts(s, i, "-----BEGIN ") && PemHeader(s, i)) {
            end = PemEnd(s, i);
            replacement = Mask;
        }
        else if (Starts(s, i, "-----END ") && Footer(s, i)) {
            end = i + 9;
            while (end < Len(s) && !Starts(s, end, "-----"))
                end++;
            end = Min(Len(s), end + 5);
            while (i > copy && One(At(s, i - 1), "\r\n")) {
                let stop = i;
                while (stop > copy && One(At(s, stop - 1), "\r\n"))
                    stop--;
                let begin = stop;
                while (begin > copy && !One(At(s, begin - 1), "\r\n"))
                    begin--;
                if (!Matches(Part(s, begin, stop), "^[A-Za-z0-9+/=]{8,}$"))
                    break;
                i = begin;
            }
            replacement = Mask;
        }
        else if (c == "<" && Lower(Part(s, i, Min(Len(s), i + 10))) == "<password>") {
            let close = FindIgnoreCase(s, "</password>", i + 10);
            i += 10;
            end = close < 0 ? Len(s) : close;
            if (end == i)
                continue;
            replacement = Mask;
        }
        else if (Starts(s, i, Mask)) {
            i += Len(Mask);
            continue;
        }
        else if (One(c, "/\\~") && PathStart(s, i)) {
            end = PathEnd(s, i);
            let path = Part(s, i, end);
            if (HidePath(path, MethodBefore(s, i)))
                replacement = place;
            else {
                i = end;
                continue;
            }
        }
        else if (Word(c) && !Starts(s, i, "APIキー")) {
            let j = WordEnd(s, i);
            let name = Part(s, i, j);
            let lower = Lower(name);
            if ((Len(name) == 1 && Starts(s, j, ":") && One(At(s, j + 1), "/\\")) || Starts(s, i, "file://") || Starts(s, i, "cursor://file/") || Starts(s, i, "vscode://file/")) {
                end = PathEnd(s, i);
                replacement = place;
            }
            else if (Starts(s, j, "://") || Starts(s, j, "+srv://")) {
                let authority = j + (Starts(s, j, "://") ? 3 : 7);
                let stop = authority;
                let at = -1;
                while (stop < Len(s) && !White(At(s, stop)) && !One(At(s, stop), "/?#,;\"'<>、。）")) {
                    if (At(s, stop) == "@")
                        at = stop;
                    stop++;
                }
                if (at >= authority) {
                    i = authority;
                    end = at;
                    replacement = Mask;
                }
                else {
                    i = stop;
                }
                // Consume the remote path, then scan query names and values normally.
                let tail = stop;
                while (tail < Len(s) && !White(At(s, tail)) && !One(At(s, tail), "?&#,;\"'<>、。）"))
                    tail++;
                if (Lower(Part(s, authority, stop)) == "hooks.slack.com" && (Starts(s, stop, "/services/") || Starts(s, stop, "/workflows/"))) {
                    i = stop + (Starts(s, stop, "/services/") ? 10 : 11);
                    end = tail;
                    replacement = Mask;
                }
                if (replacement != "") {
                    Append(output, Part(s, copy, i));
                    Append(output, replacement);
                    copy = end;
                }
                i = tail;
                continue;
            }
            else if (InTable("headers", lower) && AfterOperator(s, j) >= 0) {
                i = AfterOperator(s, j);
                end = LineEnd(s, i);
                replacement = Mask;
                if (At(s, i - 1) != " ")
                    replacement = " " + Mask;
            }
            else if (InTable("commands", lower)) {
                cmd = lower;
                i = j;
                continue;
            }
            else if ((cmd == "curl" && (lower == "-u" || lower == "--user")) ||
                ((cmd == "mysql" || cmd == "mysqldump" || cmd == "sshpass" || cmd == "docker") && Starts(s, i, "-p"))) {
                i = cmd == "curl" ? j : i + 2;
                if (At(s, i) == "=")
                    i++;
                i = Spaces(s, i);
                if (InTable("commandDescriptions", Part(s, i, AtomEnd(s, i))) || i == Len(s)) {
                    i = j;
                    continue;
                }
                end = ValueEnd(s, i);
                replacement = Mask;
            }
            else if (KnownPrefix(name) || Starts(name, 0, "eyJ") && Has(name, ".")) {
                end = j;
                while (Word(At(s, end)) || One(At(s, end), "/+="))
                    end++;
                replacement = Mask;
            }
            else if (SecretName(name)) {
                let val = AfterOperator(s, j);
                if (val < 0 && Starts(s, i, "--"))
                    val = Spaces(s, j);
                if (val < 0 && Starts(s, Spaces(s, j), "is "))
                    val = Spaces(s, Spaces(s, j) + 3);
                if (val >= 0 && val < Len(s) && (!White(At(s, val)) || One(At(s, val), "\r\n"))) {
                    i = val;
                    end = ValueEnd(s, i);
                    if (SafeValue(s, i, end)) {
                        i = end;
                        continue;
                    }
                    replacement = Mask;
                }
                else if (Opaque(name)) {
                    end = j;
                    while (One(At(s, end), "/+=") || Word(At(s, end)))
                        end++;
                    replacement = Mask;
                }
                else {
                    i = j;
                    continue;
                }
            }
            else if (lower == "basic" || lower == "bearer") {
                let val = Spaces(s, j);
                let stop = AtomEnd(s, val);
                if (val > j && stop > val && AuthValue(Part(s, val, stop), lower)) {
                    i = j;
                    end = stop;
                    replacement = " " + Mask;
                }
                else {
                    i = j;
                    continue;
                }
            }
            else {
                let tail = j;
                if (i >= inspected && (At(s, j) == "/" || At(s, j) == "+")) {
                    while (Word(At(s, tail)) || One(At(s, tail), "/+"))
                        tail++;
                }
                inspected = Max(inspected, tail);
                let blob = Part(s, i, tail);
                if (Opaque(blob)) {
                    while (At(s, tail) == "=")
                        tail++;
                    end = tail;
                    replacement = Mask;
                }
                else {
                    i = j;
                    continue;
                }
            }
        }
        else if (Japanese(c) || Starts(s, i, "APIキー")) {
            let name = JapaneseName(s, i);
            if (name != "") {
                let j = i + Len(name);
                if (Starts(s, j, "「")) {
                    let close = Find(s, "」", j + 1);
                    i = j + 1;
                    end = close < 0 ? Len(s) : close;
                    replacement = Mask;
                }
                else {
                    if (One(At(s, j), "はを：:＝=")) {
                        i = Spaces(s, j + 1);
                        end = ValueEnd(s, i);
                        if (SafeValue(s, i, end)) {
                            i = end;
                            continue;
                        }
                        replacement = Mask;
                    }
                    else {
                        i = j;
                        continue;
                    }
                }
            }
        }
        if (replacement != "") {
            Append(output, Part(s, copy, i));
            Append(output, replacement);
            if (keepLines) {
                for (let pos = i; pos < end; pos++)
                    if (At(s, pos) == "\n" || At(s, pos) == "\r")
                        Append(output, At(s, pos));
            }
            copy = end;
            i = end;
        }
        if (i <= start)
            i = start + 1;
        if (One(c, "\r\n;|")) {
            cmd = "";
        }
    }
    Append(output, Part(s, copy, Len(s)));
    return Finish(output);
}
function BraceChange(s: string): number {
    let depth = 0;
    let quote = "";
    for (let i = 0; i < Len(s); i++) {
        let c = At(s, i);
        if (quote != "") {
            if (c == "\\")
                i++;
            else if (c == quote)
                quote = "";
        }
        else if (One(c, "\"'"))
            quote = c;
        else if (c == "{")
            depth++;
        else if (c == "}")
            depth--;
    }
    return depth;
}
function filterMaterial(s: string, clean: string): string {
    let output = NewBuffer();
    let lines = 0;
    let i = 0;
    let cleanStart = 0;
    let singleRun = 0;
    let fence = "";
    let diff = false;
    let codeDepth = 0;
    let indentBlock = false;
    while (i < Len(s)) {
        let end = LineEnd(s, i);
        let raw = Part(s, i, end);
        let trimmed = Trim(raw);
        let cleanEnd = LineEnd(clean, cleanStart);
        let cleanNext = cleanEnd;
        if (At(clean, cleanNext) == "\r")
            cleanNext++;
        if (At(clean, cleanNext) == "\n")
            cleanNext++;
        if (singleRun == 0 && SingleItem(trimmed)) {
            let pos = i;
            let count = 0;
            while (pos < Len(s)) {
                let last = LineEnd(s, pos);
                if (!SingleItem(Trim(Part(s, pos, last))))
                    break;
                count++;
                pos = last;
                if (At(s, pos) == "\r")
                    pos++;
                if (At(s, pos) == "\n")
                    pos++;
            }
            singleRun = count >= 3 ? count : -count;
        }
        let marker = Starts(trimmed, 0, "~~~") ? "~~~" : Starts(trimmed, 0, "```") ? "```" : "";
        let omit = false;
        if (fence != "") {
            omit = true;
            if (marker == fence)
                fence = "";
        }
        else if (marker != "") {
            fence = marker;
            omit = true;
        }
        else if (codeDepth > 0) {
            omit = true;
            codeDepth = Max(0, codeDepth + BraceChange(raw));
        }
        else if (indentBlock && (trimmed == "" || Space(At(raw, 0))))
            omit = true;
        else if (Starts(trimmed, 0, "diff --git ") || Starts(trimmed, 0, "--- a/") || Starts(trimmed, 0, "+++ b/") || Starts(trimmed, 0, "@@ ")) {
            diff = true;
            omit = true;
        }
        else if (diff && (Starts(raw, 0, " ") || Starts(raw, 0, "+") || Starts(raw, 0, "-") || Starts(raw, 0, "index ")))
            omit = true;
        else {
            diff = false;
            omit = singleRun > 0 || MachineLine(trimmed) || (cleanStart == cleanEnd && Len(trimmed) > 0);
            indentBlock = omit && At(trimmed, Len(trimmed) - 1) == ":";
            if (omit && (CodeStart(trimmed) || At(trimmed, 0) == "{"))
                codeDepth = Max(0, BraceChange(raw));
        }
        if (singleRun > 0)
            singleRun--;
        else if (singleRun < 0)
            singleRun++;
        let next = end;
        if (At(s, next) == "\r")
            next++;
        if (At(s, next) == "\n")
            next++;
        if (omit)
            lines++;
        else {
            if (lines > 0) {
                Append(output, "（コード・ログ " + lines + " 行を省略）\n");
                lines = 0;
            }
            Append(output, Part(clean, cleanStart, cleanNext));
        }
        i = next;
        cleanStart = cleanNext;
    }
    if (lines > 0)
        Append(output, "（コード・ログ " + lines + " 行を省略）");
    return Finish(output);
}
function SingleItem(line: string): boolean { return Matches(line, "^[A-Za-z0-9_./+=:-]+$"); }
function MachineLine(line: string): boolean {
    if (Len(line) == 0 || Starts(line, 0, "（コード・ログ "))
        return false;
    if (CodeStart(line) || Matches(line, "^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ]") ||
        Matches(line, "^[A-Za-z_][A-Za-z0-9_.-]*[ \t]*[:=]") ||
        Starts(line, 0, "{") || Starts(line, 0, "[\"") || Starts(line, 0, "- ") && Has(line, ": "))
        return true;
    let letters = 0;
    let ascii = 0;
    let marks = 0;
    let words = 0;
    let run = 0;
    for (let i = 0; i < Len(line); i++) {
        let c = At(line, i);
        if (Alpha(c)) {
            if (run == 0)
                words++;
            run++;
            letters++;
        }
        else
            run = 0;
        if (Alpha(c) || Digit(c) || White(c))
            ascii++;
        else if (InRange(c, "!", "~"))
            marks++;
    }
    return (Len(line) > 48 && words <= 1 && ascii + marks == Len(line)) ||
        (Len(line) >= 24 && marks >= 4 && marks * 5 >= Len(line) && ascii + marks == Len(line)) ||
        (Len(line) > 400 && ascii + marks == Len(line) && (letters * 2 < Len(line) || RepeatedWord(line)));
}
/** Keeps line breaks and tabs. Drops other control characters, text direction overrides and broken characters. */
export function plain(text: string) {
    return text.replace(/\r\n?/g, "\n").replace(/[\p{Cs}\u202a-\u202e\u2066-\u2069]|(?![\n\t])\p{Cc}/gu, "");
}
export function redact(s: string, place: string) { return scan(plain(s), place, false); }
export function reportMaterial(s: string, place: string) { const text = plain(s); return filterMaterial(text, scan(text, place, true)); }

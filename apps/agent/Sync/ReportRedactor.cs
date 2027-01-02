using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace ProjectManagement.Agent.Sync;

public static class ReportRedactor
{
    const string Mask = "[伏せ字]";
    static readonly Dictionary<string, string[]> Tables = Load();
    static Dictionary<string, string[]> Load()
    {
        using var stream = typeof(ReportRedactor).Assembly.GetManifestResourceStream("ReportRedactionGrammar")!;
        return JsonSerializer.Deserialize<Dictionary<string, string[]>>(stream)!;
    }
    static bool InTable(string key, string value) => Array.IndexOf(Tables[key], value) >= 0;
    static int Len(string s) => s.Length;
    static string At(string s, int i) => (uint)i < (uint)s.Length ? (s[i] < 128 ? Ascii[s[i]] : s[i].ToString()) : "";
    static readonly string[] Ascii = Enumerable.Range(0, 128).Select(n => ((char)n).ToString()).ToArray();
    static bool Starts(string s, int i, string v) => s.AsSpan(i).StartsWith(v, StringComparison.Ordinal);
    static string Part(string s, int i, int j) => s[i..j];
    static bool One(string c, string chars) => c.Length != 0 && chars.Contains(c, StringComparison.Ordinal);
    static bool InRange(string c, string a, string b) => c.Length != 0 && c[0] >= a[0] && c[0] <= b[0];
    static bool Has(string s, string v) => s.Contains(v, StringComparison.Ordinal);
    static int Find(string s, string v, int i) => s.IndexOf(v, i, StringComparison.Ordinal);
    static string Lower(string s) => s.ToLowerInvariant();
    static int Min(int a, int b) => Math.Min(a, b);
    static StringBuilder NewBuffer() => new();
    static void Append(StringBuilder b, string s) => b.Append(s);
    static string Finish(StringBuilder b) => b.ToString();
    static bool Matches(string s, string pattern) => Regex.IsMatch(s, pattern, RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);
    static bool KnownPrefix(string s) => Tables["prefixes"].Any(p => s.StartsWith(p, StringComparison.Ordinal) && s.Length >= p.Length + 8);
    static string JapaneseName(string s, int i) => Tables["japanese"].FirstOrDefault(n => Starts(s, i, n)) ?? "";
    static string Trim(string s) => s.Trim();
    static bool CodeStart(string s) => Tables["proseCodes"].Any(v => s.StartsWith(v, StringComparison.Ordinal));
    static bool RepeatedWord(string s) { var words = s.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries); return words.Length > 10 && words.All(w => w == words[0]); }
    static int FindIgnoreCase(string s, string v, int i) => s.IndexOf(v, i, StringComparison.OrdinalIgnoreCase);
    static int Max(int a, int b) => Math.Max(a, b);
    static int DistinctChars(string s) => s.Distinct().Count();
    static bool SecretName(string s)
    {
        var key = false; var qualifier = false;
        var i = 0;
        while (i < Len(s))
        {
            var start = i;
            while (i < Len(s) && (Alpha(At(s, i)) || Digit(At(s, i))))
            {
                var c = At(s, i);
                if (i > start && InRange(c, "A", "Z") && (InRange(At(s, i - 1), "a", "z") ||
                    Digit(At(s, i - 1)) || InRange(At(s, i + 1), "a", "z"))) break;
                i++;
            }
            if (i == start) { i++; continue; }
            var part = Lower(Part(s, start, i));
            if (InTable("names", part)) return true;
            if (!InTable("keyNames", part) && Len(part) > 1 && At(part, Len(part) - 1) == "s") part = Part(part, 0, Len(part) - 1);
            if (InTable("names", part)) return true;
            if (part == "key") key = true;
            if (InTable("keyNames", part)) qualifier = true;
        }
        return key && qualifier;
    }
    static bool Word(string c) { return Alpha(c) || Digit(c) || One(c, "_.-"); }
    static bool Alpha(string c) { return InRange(c, "a", "z") || InRange(c, "A", "Z"); }
    static bool Digit(string c) { return InRange(c, "0", "9"); }
    static bool Space(string c) { return One(c, " \t　\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u202f\u205f\ufeff"); }
    static bool White(string c) { return Space(c) || One(c, "\r\n\v\f\u2028\u2029"); }
    static bool Japanese(string c) { return InRange(c, "ぁ", "ヿ") || InRange(c, "㐀", "鿿") || c == "々"; }
    static bool PemHeader(string s, int i)
    {
        var line = Part(s, i, Min(Len(s), i + 90));
        var tail = Find(line, "-----", 11);
        return tail >= 0 && Has(Part(line, 11, tail), "PRIVATE KEY");
    }
    static int PemEnd(string s, int i)
    {
        var labelEnd = Find(s, "-----", i + 11);
        var footer = "-----END " + Part(s, i + 11, labelEnd) + "-----";
        var end = Find(s, footer, labelEnd + 5);
        return end < 0 ? Len(s) : end + Len(footer);
    }
    static int LineEnd(string s, int i)
    {
        while (i < Len(s) && !One(At(s, i), "\n\r")) i++;
        return i;
    }
    static bool TypeAt(string s, int i)
    {
        var j = i;
        while (Alpha(At(s, j)) && j - i < 16) j++;
        return InTable("types", Lower(Part(s, i, j)));
    }
    static bool PathStart(string s, int i)
    {
        if (Starts(s, i, "\\\\") || Starts(s, i, "~/")) return true;
        if (At(s, i) != "/" || At(s, i + 1) == "/" || White(At(s, i + 1)) || At(s, i + 1) == "") return false;
        if (At(s, i - 1) == "<" || Word(At(s, i - 1)) || At(s, i - 1) == "/") return false;
        if (Japanese(At(s, i - 1)))
        {
            var root = Part(s, i + 1, WordEnd(s, i + 1));
            return InTable("roots", root);
        }
        return true;
    }
    static bool HidePath(string path, string method)
    {
        if (Starts(path, 0, "\\\\") || Starts(path, 0, "~/")) return true;
        var first = WordEnd(path, 1);
        var root = Part(path, 1, first);
        if (Len(root) == 1 && (Starts(path, first, "/Users/") || Starts(path, first, "/home/"))) return true;
        if (InTable("roots", root) && !InTable("httpRoots", root)) return true;
        if (InTable("methods", method) || InTable("routes", root) || Matches(root, "^v[0-9]+$")) return false;
        return InTable("roots", root) || Matches(path, "^/[^/]+/[^/]+/") || Matches(path, "[.][a-zA-Z0-9_]{1,12}$");
    }
    static bool SafeValue(string s, int i, int end)
    {
        var value = Lower(Part(s, i, end));
        if (value == "" || value == Mask || InTable("allowed", value)) return true;
        if (value == "not" && (Starts(s, i, "not set") || Starts(s, i, "not needed")) || value == "string" && Starts(s, i, "string 型")) return true;
        return Matches(value, "^[0-9]+(,[0-9]{3})*([.][0-9]+)?[km]?$");
    }
    static bool AuthValue(string value, string kind)
    {
        if (value == "" || InTable("authDescriptions", Lower(value)) || value == Mask || Japanese(At(value, 0))) return false;
        return kind == "bearer" || Matches(value, "^[A-Za-z0-9+/]+={0,2}$");
    }
    static bool Opaque(string value)
    {
        if (KnownPrefix(value) || (Starts(value, 0, "eyJ") && Has(value, "."))) return true;
        if (Len(value) < 24) return false;
        // UUIDs and digests can identify private work. Hide them even when publicly documented.
        var lower = false; var upper = false; var digit = false; var symbol = false;
        for (var i = 0; i < Len(value); i++)
        {
            var c = At(value, i);
            lower = lower || InRange(c, "a", "z"); upper = upper || InRange(c, "A", "Z");
            digit = digit || Digit(c); symbol = symbol || One(c, "_.-+/=");
        }
        return (Len(value) >= 48 && DistinctChars(value) >= 12) || (digit && (lower || upper) && (symbol || upper && lower || Len(value) >= 32)) ||
            (lower && upper && Len(value) >= 32) || (digit && Matches(value, "^[a-fA-F0-9]{32,}$"));
    }
    static int IndentedEnd(string s, int i)
    {
        var row = i;
        while (row > 0 && !One(At(s, row - 1), "\r\n")) row--;
        var indent = Spaces(s, row) - row;
        var end = LineEnd(s, i);
        var next = end;
        while (next < Len(s))
        {
            if (At(s, next) == "\r") next++;
            if (At(s, next) == "\n") next++;
            if (next == Len(s)) break;
            var body = Spaces(s, next);
            if (body - next <= indent && !One(At(s, body), "\r\n")) break;
            end = LineEnd(s, body); next = end;
        }
        return end;
    }
    static string MethodBefore(string s, int i)
    {
        var j = i;
        while (j > 0 && Space(At(s, j - 1))) j--;
        if (j == i) return "";
        var end = j;
        while (j > 0 && end - j < 8 && Alpha(At(s, j - 1))) j--;
        return Part(s, j, end);
    }
    static bool Footer(string s, int i)
    {
        var head = Part(s, i, Min(Len(s), i + 90));
        var end = Find(head, "-----", 9);
        return end >= 0 && Has(Part(head, 9, end), "PRIVATE KEY");
    }
    static int Spaces(string s, int i)
    {
        while (Space(At(s, i))) i++;
        return i;
    }
    static int WordEnd(string s, int i)
    {
        while (Word(At(s, i))) i++;
        return i;
    }
    static int AtomEnd(string s, int i)
    {
        var first = At(s, i);
        var escaped = Starts(s, i, "\\\"");
        if (escaped || first == "\"" || first == "'" || first == "「")
        {
            var close = first == "「" ? "」" : escaped ? "\\\"" : first;
            i += escaped ? 2 : 1;
            while (i < Len(s))
            {
                if (escaped && At(s, i) == "\\")
                {
                    var begin = i;
                    while (At(s, i) == "\\") i++;
                    if (At(s, i) == "\"")
                    {
                        if ((i - begin) % 4 == 1) return i + 1;
                        i++;
                    }
                    continue;
                }
                if (Starts(s, i, close)) return i + Len(close);
                if (At(s, i) == "\\" && i + 1 < Len(s)) i++;
                i++;
            }
            return i;
        }
        if (first == "[" || first == "{" || first == "(")
        {
            var depth = 1;
            i++;
            while (i < Len(s) && depth > 0)
            {
                var c = At(s, i);
                if (c == "\"" || c == "'" || Starts(s, i, "\\\"")) { i = AtomEnd(s, i); continue; }
                if (c == "[" || c == "{" || c == "(") depth++;
                if (c == "]" || c == "}" || c == ")") depth--;
                i++;
            }
            return i;
        }
        var jp = Japanese(first);
        while (i < Len(s) && !White(At(s, i)) && !One(At(s, i), "([{;&)）」』】。、「\"'<>}]`") && (jp || !Japanese(At(s, i)))) i++;
        return i;
    }
    static int ValueEnd(string s, int i)
    {
        if (Starts(s, i, "!!binary")) i = Spaces(s, i + 8);
        if (One(At(s, i), "|>\r\n")) return IndentedEnd(s, i);
        if (Starts(s, i, "Basic ") || Starts(s, i, "Bearer ") || Starts(s, i, "new ") || Starts(s, i, "await ")) i = Spaces(s, WordEnd(s, i));
        var end = AtomEnd(s, i);
        if (At(s, end - 1) == "," && White(At(s, end))) end--;
        while (end < Len(s))
        {
            var op = Spaces(s, end);
            if (One(At(s, op), "([{")) { end = AtomEnd(s, op); continue; }
            if (!One(At(s, op), "+|,=:?&*-") || At(s, op) == "," && White(At(s, op + 1))) break;
            var next = op + 1;
            while (One(At(s, next), "=><&|")) next++;
            next = Spaces(s, next);
            var after = AtomEnd(s, next);
            if (after == next) break;
            end = after;
        }
        return end;
    }
    static int AfterOperator(string s, int i)
    {
        if (Starts(s, i, "\\\"")) i += 2;
        else if (One(At(s, i), "\"'")) i++;
        if (At(s, i) == "?") i++;
        i = Spaces(s, i);
        if (Starts(s, i, "!=")) return Spaces(s, i + 2);
        if (!One(At(s, i), ":：=")) return -1;
        var colon = At(s, i) == ":";
        i++;
        while (One(At(s, i), "=>")) i++;
        i = Spaces(s, i);
        // Only an explicit, bounded type annotation can precede another assignment.
        if (colon && TypeAt(s, i))
        {
            var j = i;
            while (j < Len(s) && j - i < 96 && (Word(At(s, j)) || One(At(s, j), " \t|[]?<>,"))) j++;
            if (At(s, j) == "=")
            {
                var value = Spaces(s, j + 1);
                if (One(At(s, value), "\"'") || Starts(s, value, "\\\"") || Starts(s, value, Mask)) return value;
            }
        }
        return i;
    }
    static int PathEnd(string s, int i)
    {
        var j = i;
        while (j < Len(s))
        {
            var c = At(s, j);
            if (One(c, "\r\n\t\"'<>|;,、。）」』】)`") || White(c) && c != " ") break;
            if (c == " ")
            {
                // A following slash belongs to a spaced component until a prose boundary.
                var k = j + 1;
                while (k < Len(s) && (Alpha(At(s, k)) || Digit(At(s, k)) || One(At(s, k), "._-"))) k++;
                if (k == j + 1) break;
                while (At(s, k) == " " && Alpha(At(s, k + 1))) { k++; while (Alpha(At(s, k)) || Digit(At(s, k)) || One(At(s, k), "._-")) k++; }
                if (!One(At(s, k), "/\\")) break;
                j = k;
            }
            j++;
        }
        return j;
    }
    static string Scan(string s, string place, bool keepLines)
    {
        var output = NewBuffer();
        var i = 0;
        var copy = 0;
        var cmd = "";
        var inspected = 0;
        while (i < Len(s))
        {
            var start = i;
            var c = At(s, i);
            var replacement = "";
            var end = i;
            if (Starts(s, i, "-----BEGIN ") && PemHeader(s, i))
            {
                end = PemEnd(s, i); replacement = Mask;
            }
            else if (Starts(s, i, "-----END ") && Footer(s, i))
            {
                end = i + 9; while (end < Len(s) && !Starts(s, end, "-----")) end++; end = Min(Len(s), end + 5);
                while (i > copy && One(At(s, i - 1), "\r\n"))
                {
                    var stop = i; while (stop > copy && One(At(s, stop - 1), "\r\n")) stop--;
                    var begin = stop; while (begin > copy && !One(At(s, begin - 1), "\r\n")) begin--;
                    if (!Matches(Part(s, begin, stop), "^[A-Za-z0-9+/=]{8,}$")) break;
                    i = begin;
                }
                replacement = Mask;
            }
            else if (c == "<" && Lower(Part(s, i, Min(Len(s), i + 10))) == "<password>")
            {
                var close = FindIgnoreCase(s, "</password>", i + 10);
                i += 10; end = close < 0 ? Len(s) : close; if (end == i) continue; replacement = Mask;
            }
            else if (Starts(s, i, Mask)) { i += Len(Mask); continue; }
            else if (One(c, "/\\~") && PathStart(s, i))
            {
                end = PathEnd(s, i);
                var path = Part(s, i, end);
                if (HidePath(path, MethodBefore(s, i))) replacement = place; else { i = end; continue; }
            }
            else if (Word(c) && !Starts(s, i, "APIキー"))
            {
                var j = WordEnd(s, i);
                var name = Part(s, i, j);
                var lower = Lower(name);
                if ((Len(name) == 1 && Starts(s, j, ":") && One(At(s, j + 1), "/\\")) || Starts(s, i, "file://") || Starts(s, i, "cursor://file/") || Starts(s, i, "vscode://file/"))
                {
                    end = PathEnd(s, i); replacement = place;
                }
                else if (Starts(s, j, "://") || Starts(s, j, "+srv://"))
                {
                    var authority = j + (Starts(s, j, "://") ? 3 : 7);
                    var stop = authority;
                    var at = -1;
                    while (stop < Len(s) && !White(At(s, stop)) && !One(At(s, stop), "/?#,;\"'<>、。）"))
                    {
                        if (At(s, stop) == "@") at = stop;
                        stop++;
                    }
                    if (at >= authority) { i = authority; end = at; replacement = Mask; }
                    else { i = stop; }
                    // Consume the remote path, then scan query names and values normally.
                    var tail = stop;
                    while (tail < Len(s) && !White(At(s, tail)) && !One(At(s, tail), "?&#,;\"'<>、。）")) tail++;
                    if (Lower(Part(s, authority, stop)) == "hooks.slack.com" && (Starts(s, stop, "/services/") || Starts(s, stop, "/workflows/")))
                    {
                        i = stop + (Starts(s, stop, "/services/") ? 10 : 11); end = tail; replacement = Mask;
                    }
                    if (replacement != "") { Append(output, Part(s, copy, i)); Append(output, replacement); copy = end; }
                    i = tail; continue;
                }
                else if (InTable("headers", lower) && AfterOperator(s, j) >= 0)
                {
                    i = AfterOperator(s, j); end = LineEnd(s, i); replacement = Mask;
                    if (At(s, i - 1) != " ") replacement = " " + Mask;
                }
                else if (InTable("commands", lower)) { cmd = lower; i = j; continue; }
                else if ((cmd == "curl" && (lower == "-u" || lower == "--user")) ||
                         ((cmd == "mysql" || cmd == "mysqldump" || cmd == "sshpass" || cmd == "docker") && Starts(s, i, "-p")))
                {
                    i = cmd == "curl" ? j : i + 2;
                    if (At(s, i) == "=") i++;
                    i = Spaces(s, i);
                    if (InTable("commandDescriptions", Part(s, i, AtomEnd(s, i))) || i == Len(s)) { i = j; continue; }
                    end = ValueEnd(s, i); replacement = Mask;
                }
                else if (KnownPrefix(name) || Starts(name, 0, "eyJ") && Has(name, "."))
                {
                    end = j; while (Word(At(s, end)) || One(At(s, end), "/+=")) end++; replacement = Mask;
                }
                else if (SecretName(name))
                {
                    var val = AfterOperator(s, j);
                    if (val < 0 && Starts(s, i, "--")) val = Spaces(s, j);
                    if (val < 0 && Starts(s, Spaces(s, j), "is ")) val = Spaces(s, Spaces(s, j) + 3);
                    if (val >= 0 && val < Len(s) && (!White(At(s, val)) || One(At(s, val), "\r\n")))
                    {
                        i = val; end = ValueEnd(s, i);
                        if (SafeValue(s, i, end)) { i = end; continue; }
                        replacement = Mask;
                    }
                    else if (Opaque(name)) { end = j; while (One(At(s, end), "/+=") || Word(At(s, end))) end++; replacement = Mask; }
                    else { i = j; continue; }
                }
                else if (lower == "basic" || lower == "bearer")
                {
                    var val = Spaces(s, j);
                    var stop = AtomEnd(s, val);
                    if (val > j && stop > val && AuthValue(Part(s, val, stop), lower))
                    {
                        i = j; end = stop; replacement = " " + Mask;
                    }
                    else { i = j; continue; }
                }
                else
                {
                    var tail = j;
                    if (i >= inspected && (At(s, j) == "/" || At(s, j) == "+"))
                    {
                        while (Word(At(s, tail)) || One(At(s, tail), "/+")) tail++;
                    }
                    inspected = Max(inspected, tail);
                    var blob = Part(s, i, tail);
                    if (Opaque(blob)) { while (At(s, tail) == "=") tail++; end = tail; replacement = Mask; }
                    else { i = j; continue; }
                }
            }
            else if (Japanese(c) || Starts(s, i, "APIキー"))
            {
                var name = JapaneseName(s, i);
                if (name != "")
                {
                    var j = i + Len(name);
                    if (Starts(s, j, "「"))
                    {
                        var close = Find(s, "」", j + 1);
                        i = j + 1; end = close < 0 ? Len(s) : close; replacement = Mask;
                    }
                    else
                    {
                        if (One(At(s, j), "はを：:＝="))
                        {
                            i = Spaces(s, j + 1); end = ValueEnd(s, i);
                            if (SafeValue(s, i, end)) { i = end; continue; }
                            replacement = Mask;
                        }
                        else { i = j; continue; }
                    }
                }
            }
            if (replacement != "")
            {
                Append(output, Part(s, copy, i)); Append(output, replacement);
                if (keepLines) { for (var pos = i; pos < end; pos++) if (At(s, pos) == "\n" || At(s, pos) == "\r") Append(output, At(s, pos)); }
                copy = end; i = end;
            }
            if (i <= start) i = start + 1;
            if (One(c, "\r\n;|")) { cmd = ""; }
        }
        Append(output, Part(s, copy, Len(s))); return Finish(output);
    }
    static int BraceChange(string s)
    {
        var depth = 0; var quote = "";
        for (var i = 0; i < Len(s); i++)
        {
            var c = At(s, i);
            if (quote != "") { if (c == "\\") i++; else if (c == quote) quote = ""; }
            else if (One(c, "\"'")) quote = c;
            else if (c == "{") depth++;
            else if (c == "}") depth--;
        }
        return depth;
    }
    static string FilterMaterial(string s, string clean)
    {
        var output = NewBuffer();
        var lines = 0;
        var i = 0;
        var cleanStart = 0;
        var singleRun = 0;
        var fence = "";
        var diff = false;
        var codeDepth = 0;
        var indentBlock = false;
        while (i < Len(s))
        {
            var end = LineEnd(s, i);
            var raw = Part(s, i, end);
            var trimmed = Trim(raw);
            var cleanEnd = LineEnd(clean, cleanStart);
            var cleanNext = cleanEnd;
            if (At(clean, cleanNext) == "\r") cleanNext++;
            if (At(clean, cleanNext) == "\n") cleanNext++;
            if (singleRun == 0 && SingleItem(trimmed))
            {
                var pos = i; var count = 0;
                while (pos < Len(s))
                {
                    var last = LineEnd(s, pos);
                    if (!SingleItem(Trim(Part(s, pos, last)))) break;
                    count++; pos = last;
                    if (At(s, pos) == "\r") pos++;
                    if (At(s, pos) == "\n") pos++;
                }
                singleRun = count >= 3 ? count : -count;
            }
            var marker = Starts(trimmed, 0, "~~~") ? "~~~" : Starts(trimmed, 0, "```") ? "```" : "";
            var omit = false;
            if (fence != "") { omit = true; if (marker == fence) fence = ""; }
            else if (marker != "") { fence = marker; omit = true; }
            else if (codeDepth > 0) { omit = true; codeDepth = Max(0, codeDepth + BraceChange(raw)); }
            else if (indentBlock && (trimmed == "" || Space(At(raw, 0)))) omit = true;
            else if (Starts(trimmed, 0, "diff --git ") || Starts(trimmed, 0, "--- a/") || Starts(trimmed, 0, "+++ b/") || Starts(trimmed, 0, "@@ ")) { diff = true; omit = true; }
            else if (diff && (Starts(raw, 0, " ") || Starts(raw, 0, "+") || Starts(raw, 0, "-") || Starts(raw, 0, "index "))) omit = true;
            else
            {
                diff = false; omit = singleRun > 0 || MachineLine(trimmed) || (cleanStart == cleanEnd && Len(trimmed) > 0);
                indentBlock = omit && At(trimmed, Len(trimmed) - 1) == ":";
                if (omit && (CodeStart(trimmed) || At(trimmed, 0) == "{")) codeDepth = Max(0, BraceChange(raw));
            }
            if (singleRun > 0) singleRun--; else if (singleRun < 0) singleRun++;
            var next = end;
            if (At(s, next) == "\r") next++;
            if (At(s, next) == "\n") next++;
            if (omit) lines++;
            else
            {
                if (lines > 0) { Append(output, "（コード・ログ " + lines + " 行を省略）\n"); lines = 0; }
                Append(output, Part(clean, cleanStart, cleanNext));
            }
            i = next;
            cleanStart = cleanNext;
        }
        if (lines > 0) Append(output, "（コード・ログ " + lines + " 行を省略）");
        return Finish(output);
    }
    static bool SingleItem(string line) { return Matches(line, "^[A-Za-z0-9_./+=:-]+$"); }
    static bool MachineLine(string line)
    {
        if (Len(line) == 0 || Starts(line, 0, "（コード・ログ ")) return false;
        if (CodeStart(line) || Matches(line, "^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ]") ||
            Matches(line, "^[A-Za-z_][A-Za-z0-9_.-]*[ \t]*[:=]") ||
            Starts(line, 0, "{") || Starts(line, 0, "[\"") || Starts(line, 0, "- ") && Has(line, ": ")) return true;
        var letters = 0; var ascii = 0; var marks = 0; var words = 0; var run = 0;
        for (var i = 0; i < Len(line); i++)
        {
            var c = At(line, i);
            if (Alpha(c)) { if (run == 0) words++; run++; letters++; }
            else run = 0;
            if (Alpha(c) || Digit(c) || White(c)) ascii++;
            else if (InRange(c, "!", "~")) marks++;
        }
        return (Len(line) > 48 && words <= 1 && ascii + marks == Len(line)) ||
            (Len(line) >= 24 && marks >= 4 && marks * 5 >= Len(line) && ascii + marks == Len(line)) ||
            (Len(line) > 400 && ascii + marks == Len(line) && (letters * 2 < Len(line) || RepeatedWord(line)));
    }

    // Normalize before searching for names so removing a control cannot join two unchecked pieces.
    static string Plain(string text)
    {
        var clean = new StringBuilder(text.Length);
        for (var i = 0; i < text.Length; i++)
        {
            char c = text[i];
            if (c == '\r') { clean.Append('\n'); if (i + 1 < text.Length && text[i + 1] == '\n') i++; }
            else if (char.IsHighSurrogate(c) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1]))
                clean.Append(c).Append(text[++i]);
            else if (!char.IsSurrogate(c) && !(c is >= '\u202a' and <= '\u202e' or >= '\u2066' and <= '\u2069') &&
                (!char.IsControl(c) || c is '\t' or '\n')) clean.Append(c);
        }
        return clean.ToString();
    }
    public static string Inline(string s, string place) => Scan(Plain(s), place, false);
    public static string Material(string s, string place) { var text = Plain(s); return FilterMaterial(text, Scan(text, place, true)); }
}

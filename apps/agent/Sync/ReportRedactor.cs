using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace ProjectManagement.Agent.Sync;

public static class ReportRedactor
{
    const string Mask = "[伏せ字]";
    static Regex Pattern(string pattern) => new(pattern, RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);
    static readonly Regex Controls = Pattern(@"[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufeff\u202a-\u202e\u2066-\u2069]");
    // The reference and property tests read this same category list.
    const string ProtectedUnicodeCategories = "Letter Number Mark";
    static readonly HashSet<UnicodeCategory> ProtectedCategories = Enum.GetValues<UnicodeCategory>()
        .Where(category => ProtectedUnicodeCategories.Split().Any(group => category.ToString().EndsWith(group,StringComparison.Ordinal))).ToHashSet();
    const string KeyName=@"(?i:(?:(?:api|access|secret|private|account|signing|encryption|client|master|auth|アクセス|秘密|認証|シークレット)[ _-]*)+(?:keys?|キー|鍵))";
    static readonly Regex KeySuffix=Pattern(KeyName+@"[0-9_]*$");
    const string JapaneseNames="パスワード|暗証番号|トークン|シークレット";
    static readonly Regex JapaneseName=Pattern("^(?:"+JapaneseNames+")$");
    static readonly Regex Token = Pattern(@"(?:[a-zA-Z][a-zA-Z0-9+.-]*://|[a-zA-Z]:[/\\]|\\\\|~/)|_*"+KeyName+@"[a-zA-Z0-9_./+\-]*|"+JapaneseNames+@"|[a-zA-Z0-9_./+\-]+");
    static readonly string[] Suffixes = "password passwd passphrase pwd secret token subscriptionkey credential authorization cookie signature".Split();
    static readonly string[] Prefixes = "ghp_ gho_ ghs_ ghu_ ghr_ github_pat_ glpat- xoxb- xoxa- xoxp- xoxs- xapp- AKIA ASIA AIza ya29. sk- sk_live_ sk_test_ rk_live_ pk_live_ npm_ hf_ pypi- whsec_ SG. dop_v1_ doo_v1_ dor_v1_".Split();
    static readonly HashSet<string> Roots = new("Users home etc var tmp opt usr mnt srv root private Volumes Applications Library".Split());
    static readonly Regex Quantity = Pattern(@"^[0-9]+(,[0-9]{3})*(\.[0-9]+)?$");
    static readonly Regex Machine = Pattern(@"^(diff --git |@@ |[+]{3} |--- |[+-]\S|at \S+\(|File ""|[0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:|\[[0-9]{2}:[0-9]{2})");
    static readonly Regex Bullet = Pattern(@"^(#{1,6}\s|[-+*]\s|[0-9]+[.)]\s)");
    static readonly Regex Pem = Pattern(@"-----BEGIN ([A-Z0-9 ]*PRIVATE KEY( BLOCK)?)-----");
    static readonly Regex Base64Line = Pattern(@"^[A-Za-z0-9+/]+={0,2}$");

    static readonly Regex Words = Pattern(@"[A-Z][a-z]+|[a-z]+|[A-Z]+");
    static bool HasTokenWord(string name) {
        if(name.Contains("トークン",StringComparison.Ordinal)) return true;
        bool BoundaryAt(int at) {
            char prev=At(name,at-1), current=At(name,at);
            return !char.IsAsciiLetter(prev) || !char.IsAsciiLetter(current) ||
                char.IsAsciiLetterUpper(current) && (char.IsAsciiLetterLower(prev) || char.IsAsciiLetterLower(At(name,at+1)));
        }
        for(int at=0;(at=name.IndexOf("token",at,StringComparison.OrdinalIgnoreCase))>=0;at+=5) {
            if(BoundaryAt(at) && (BoundaryAt(at+5) || (At(name,at+5) is 's' or 'S') && BoundaryAt(at+6))) return true;
        }
        return false;
    }
    static bool Secret(string word)
    {
        if (KeySuffix.IsMatch(word) || HasTokenWord(word)) return true;
        if (word.Any(c => c > 127)) return JapaneseName.IsMatch(word);
        var name = string.Concat(word.Where(char.IsAsciiLetter)).ToLowerInvariant();
        var singular=name.EndsWith('s') ? name[..^1] : name;
        return (name.Contains("secret") || name.Contains("password") || name.Contains("token") || name.Contains("credential")) &&
            Words.Matches(word).Any(p=>CoreName(p.Value.ToLowerInvariant())) || name == "pass" || word.TrimEnd("0123456789".ToCharArray()).EndsWith("_pass", StringComparison.OrdinalIgnoreCase)
            || Suffixes.Any(suffix => name.EndsWith(suffix, StringComparison.Ordinal) || singular.EndsWith(suffix,StringComparison.Ordinal));
    }

    static bool CoreName(string word) {
        if(word.EndsWith('s')) word=word[..^1];
        return word is "secret" or "password" or "token" or "credential";
    }

    static bool Opaque(string word)
    {
        if (Prefixes.Any(prefix => word.StartsWith(prefix, StringComparison.Ordinal) && word.Length >= prefix.Length + 8)
            || word.StartsWith("eyJ", StringComparison.Ordinal) && word.Count(c => c == '.') == 2) return true;
        if (word.Length < 16) return false;
        if (word.Length >= 20 && word.All(char.IsAsciiHexDigit) && word.Any(char.IsAsciiLetter)) return true;
        int mixed = 0; bool letter = false, digit = false;
        for (int i = 0; i < word.Length;)
        {
            int start = i; bool alpha = false, number = false, vowel = false;
            while (i < word.Length && char.IsAsciiLetterOrDigit(word[i]))
            {
                char c = word[i];
                if (i > start && char.IsAsciiLetterLower(word[i-1]) && char.IsAsciiLetterUpper(c)) break;
                alpha |= char.IsAsciiLetter(c); number |= char.IsAsciiDigit(c); vowel |= "aeiouAEIOU".Contains(c); i++;
            }
            if (i == start) { i++; continue; }
            int suffix=i; while(suffix>start && char.IsAsciiDigit(word[suffix-1])) suffix--;
            if(suffix<i && i-suffix<=4 && suffix>start && word.AsSpan(start,suffix-start).IndexOfAnyInRange('0','9')<0) continue;
            if (i-start <= 3 || !alpha || !number && vowel) continue;
            mixed += i-start; letter |= alpha; digit |= number;
        }
        return mixed >= 10 && letter && digit;
    }

    static char At(string s, int i) => (uint)i < (uint)s.Length ? s[i] : '\0';
    static bool Ascii(char c) => c is >= '!' and <= '~';
    static int Space(string s, int i) { while (At(s,i) == ' ') i++; return i; }
    static bool Starts(string s, int i, string value) => s.AsSpan(i).StartsWith(value, StringComparison.Ordinal);
    static bool Quote(char c) => c is '"' or '\'' or '\x60';
    static int ChunkEnd(string s, int i, out int next)
    {
        int start = i;
        while (!Starts(s,i,Mask) && !((At(s,i)=='\\') && At(s,i+1) is ('\x22' or '\'')) && !Starts(s,i,"](") && Ascii(At(s,i)) && !"<>\"'\x60".Contains(At(s,i))) i++;
        next=i;
        bool punctuation=false;
        while (i > start) {
            if (")]}|*_~".Contains(s[i-1])) { i--; continue; }
            if (punctuation || !".,!?:;".Contains(s[i-1])) break;
            punctuation=true; i--;
        }
        return i;
    }

    static string Hidden(string value, string substitute)
    {
        if (value.All(c => c < 128)) return substitute;
        // Retain every non-ASCII character, including Japanese embedded in quoted values.
        var output = new StringBuilder(); bool masked = false;
        foreach (char c in value)
        {
            if (c >= 128) { output.Append(c); masked = false; }
            else if (!masked) { output.Append(substitute); masked = true; }
        }
        return output.ToString();
    }

    static string PathParts(string path) => string.Join('/', path.Split('/').Select(part => Opaque(part) ? KeepMarkers(part,p=>Hidden(p,Mask)) : part));
    static string Url(string value)
    {
        int begin=value.IndexOf("://",StringComparison.Ordinal)+3;
        var rest=value[begin..]; int authority=rest.IndexOfAny(['/','?','#']);
        bool web=value.StartsWith("https://",StringComparison.OrdinalIgnoreCase)||value.StartsWith("http://",StringComparison.OrdinalIgnoreCase);
        int at=(web && authority>=0 ? rest.AsSpan(0,authority) : rest.AsSpan()).LastIndexOf('@');
        string surrounding="";
        if(at>=0 && (rest.AsSpan(0,at).Contains(':') || rest.AsSpan(0,at).IndexOfAny('/','?','#')<0)) { surrounding=KeepMarkers(rest[..at],p=>Hidden(p,"")); rest=rest[(at+1)..]; }
        int suffix=rest.IndexOfAny(['?','#']); string prose=suffix<0 ? "" : KeepMarkers(rest[suffix..],p=>Hidden(p,""));
        if(suffix>=0) rest=rest[..suffix];
        int slash=rest.IndexOf('/');
        return surrounding+value[..begin]+(slash<0?rest:rest[..slash]+PathParts(rest[slash..]))+prose;
    }
    const string Open="([{\"'\x60（［｛「『【〈《〔“‘«‹";
    const string Close=")]}\"'\x60）］｝」』】〉》〕”’»›";
    static int Particle(string s,int i) => Starts(s,i,"の値は")?3:"はがをに".Contains(At(s,i))?1:Starts(s,i,"is ")&&i>0&&char.IsWhiteSpace(s[i-1])?2:0;
    static readonly Regex Markers = Pattern(@"\[伏せ字\]|（コード・ログ [0-9]+ 行を省略）");
    static string KeepMarkers(string text, Func<string,string> transform)
    {
        if(!text.Contains(Mask,StringComparison.Ordinal) && !text.Contains("（コード・ログ ",StringComparison.Ordinal)) return transform(text);
        var output=new StringBuilder(); int pos=0;
        foreach(Match m in Markers.Matches(text)) {output.Append(transform(text[pos..m.Index])).Append(m.Value); pos=m.Index+m.Length;}
        return output.Append(transform(text[pos..])).ToString();
    }
    enum Opening { None, Empty, Nested, Separator, Value }
    enum ValueSource { Named, AttachedPassword, UserPassword, StandaloneScheme }
    static bool TagChar(char c) => char.IsLetterOrDigit(c) || c is '_' or '-' or ':' or '.';
    static readonly Regex EndKey = Pattern(@"-----END ([A-Z0-9 ]*PRIVATE KEY( BLOCK)?)-----");
    static readonly Regex Chunks = Pattern(@"[!-~-[|>`\x22':]]+");
    static bool KeyBody(string line) {
        if(line.Length<40) return false;
        string longest="";
        foreach(Match part in Chunks.Matches(line)) {
            var word=part.Value.TrimStart('-');
            if(word.Length>longest.Length) longest=word;
        }
        return longest.Length>=40 && Base64Line.IsMatch(longest);
    }
    static bool Assignment(char c) => c is '=' or ':' or '＝' or '：';
    static bool Boundary(string s,int i) => "。．、，・".Contains(s[i]) || (s[i] is '.' or ',' or ';') && char.IsWhiteSpace(At(s,i+1));
    static int UrlEnd(string s,int i) {
        int parens=0, brackets=0;
        for(; i<s.Length; i++) {
            char c=s[i];
            if (!char.IsAsciiLetterOrDigit(c) && !"-._~:/?#[]@!$&()*+,;=%".Contains(c)) break;
            if(c=='(') parens++; else if(c==')' && --parens<0) break;
            if(c=='[') brackets++; else if(c==']' && --brackets<0) break;
        }
        return i;
    }
    static int JapaneseAt(ReadOnlySpan<char> text) {
        int index=0;
        foreach(var rune in text.EnumerateRunes()) {
            if(!rune.IsAscii && ProtectedCategories.Contains(Rune.GetUnicodeCategory(rune))) return index;
            index+=rune.Utf16SequenceLength;
        }
        return -1;
    }

    static int AppendRedaction(StringBuilder output,string source,int start,int end,Func<string,string>? transform=null) {
        int offset=JapaneseAt(source.AsSpan(start,end-start));
        if(offset>=0) end=start+offset;
        if(end>start) output.Append(transform==null?Mask:transform(source[start..end]));
        return end;
    }

    static string Line(string s,string place,string? assignedTo=null)
    {
        var output=new StringBuilder(); int copy=0,pos=0;
        Dictionary<char,int>? lastClose=null;
        void Replace(int start,int end,Func<string,string>? transform=null) {
            output.Append(s.AsSpan(copy,start-copy));
            copy=pos=AppendRedaction(output,s,start,end,transform);
        }
        int Width(int i) => At(s,i)=='\\' && At(s,i+1) is '"' or '\''?2:1;
        char Symbol(int i) => At(s,i+Width(i)-1);
        bool JapaneseHere(int i) => i<s.Length && s[i]>=128 && JapaneseAt(s.AsSpan(i,Math.Min(2,s.Length-i)))==0;
        int SkipNameClosings(int at) {
            while(at<s.Length && "\"'\x60」』”）)]}>*_~".Contains(Symbol(at))) at+=Width(at);
            return at;
        }
        Opening OpeningAt(int at) {
            int pair=Open.IndexOf(Symbol(at));
            if(pair<0) return Opening.None;
            int next=at+Width(at);
            if(Symbol(next)==Close[pair]) return Opening.Empty;
            if(Open.Contains(Symbol(next))) return Opening.Nested;
            return next>=s.Length || char.IsWhiteSpace(s[next]) || JapaneseHere(next)?Opening.Separator:Opening.Value;
        }
        int ValueStart(int at) {
            while(OpeningAt(at)==Opening.Nested) at+=Width(at);
            return OpeningAt(at) is Opening.Empty or Opening.Separator?-1:at;
        }
        (int Start,int End,int Next,bool Quoted) ReadValue(int at,int enclosingEnd=-1) {
            int start=ValueStart(at);
            if(start<0) return (at,at,at,false);
            return ValueExtent(start,enclosingEnd);
        }
        (int Start,int End,int Next,bool Quoted) ValueExtent(int at,int enclosingEnd=-1) {
            int pair=Open.IndexOf(Symbol(at));
            if(pair>=0) {
                int first=at+Width(at);
                int end=Closing(Close[pair],first);
                int stop=end>first && Width(end-1)==2?end-1:end;
                if(end>=0 && JapaneseAt(s.AsSpan(first,stop-first))<0) return (first,stop,end+1,true);
                at=first;
            }
            if(enclosingEnd>=at) return (at,enclosingEnd,enclosingEnd,true);
            int bare=ChunkEnd(s,at,out int next);
            return (at,bare,next,false);
        }
        bool Literal(string name,string value) =>
            value.ToLowerInvariant() is "true" or "false" or "none" or "null" ||
            Quantity.IsMatch(value) && (value.Count(char.IsAsciiDigit)<=3 || HasTokenWord(name));
        int OperatorWidth(int i) {
            if(Starts(s,i,"!=") || Starts(s,i,"=>") || Starts(s,i,":=") || Starts(s,i,"==")) return 2;
            return At(s,i) is '=' or ':' or '：'?1:0;
        }
        void Sequence(string name,int open) {
            int depth=1, start=open+1, cursor=start;
            char closingQuote='\0';
            void Element(int end) {
                int first=Space(s,start);
                if(first>=end) return;
                if(Quote(Symbol(first))) {
                    int keyEnd=first+Width(first);
                    while(keyEnd<end && Symbol(keyEnd)!=Symbol(first)) keyEnd+=Width(keyEnd);
                    if(keyEnd<end) {
                        int op=Space(s,keyEnd+Width(keyEnd));
                        if(op<end && At(s,op) is (':' or '=')) first=Math.Min(end,Space(s,op+1));
                    }
                }
                string source=s[first..end];
                string result=Line(source,place,name);
                if(source!=result) {
                    output.Append(s.AsSpan(copy,first-copy)).Append(result);
                    copy=end;
                }
            }
            while(cursor<s.Length && depth>0 && !JapaneseHere(cursor)) {
                char c=Symbol(cursor);
                int width=Width(cursor);
                if(Starts(s,cursor,Mask)) {cursor+=Mask.Length;continue;}
                if(closingQuote!='\0') {
                    if(c==closingQuote) closingQuote='\0';
                } else if(Quote(c)) {
                    closingQuote=c;
                } else if(c is '[' or '{') {
                    // A nested container may follow a property name or type annotation.
                    start=cursor+1;
                    depth++;
                } else if(c is ']' or '}' or ',') {
                    Element(cursor);
                    if(c!=',') depth--;
                    start=cursor+1;
                }
                cursor+=width;
            }
            if(depth>0) Element(cursor);
            pos=Math.Max(pos,cursor);
        }
        void NamedValue(string name,int at,bool body=false) {
            bool option=name.StartsWith("--",StringComparison.Ordinal);
            bool assigned=body || option, separated=body || option;
            if(!body) {
                int afterName=SkipNameClosings(at);
                separated|=afterName>at;
                at=afterName;
                bool annotation=false;
                int note=Space(s,at);
                if(At(s,note) is ('(' or '（')) {
                    int stop=Closing(s[note]=='('?')':'）',note+1);
                    if(stop>note) {
                        var inside=s.AsSpan(note+1,stop-note-1);
                        if(JapaneseAt(inside)>=0 && inside.IndexOfAnyInRange('0','9')<0 && inside.IndexOfAny('=',':','：')<0) {
                            at=stop+1;
                            annotation=true;
                            separated=false;
                        }
                    }
                }
                if(option && !annotation && At(s,at)==' ') {
                    at=Space(s,at);
                    if(At(s,at)=='-') return;
                    assigned=separated=true;
                }
            }
            Decide(name,at,assigned,separated:separated);
        }
        bool FindValue(ref int at,ref bool assigned,bool separated,out bool sequence) {
            sequence=false;
            while(at<s.Length) {
                if(Starts(s,at,"<![CDATA[")) {at+=9;separated=true;continue;}
                if(Boundary(s,at) || Starts(s,at,Mask) || Starts(s,at,"（コード・ログ ")) return false;
                char c=Symbol(at); int first=at+Width(at);
                if(assigned && c is ('[' or '{') && !Starts(s,at,Mask)) { sequence=true; return false; }
                var opening=OpeningAt(at);
                if(opening==Opening.Empty) return false;
                if(opening==Opening.Value) {separated=true;break;}
                int particle=Particle(s,at);
                if(particle>0) {separated=true;at+=particle;continue;}
                if(char.IsLetterOrDigit(c) || JapaneseHere(at)) break;
                if(c=='<' && (char.IsAsciiLetter(At(s,first)) || At(s,first)=='/')) {
                    int stop=s.IndexOf('>',first);
                    if(stop>=0) {separated=true;at=stop+1;continue;}
                }
                assigned|=c is '=' or ':' or '：';
                separated|=!char.IsWhiteSpace(c);
                at=first;
            }
            return separated && at<s.Length && !Starts(s,at,Mask);
        }
        bool NextValue(ref int cursor,ref bool assignment,bool gap,out bool sequence,out (int Start,int End,int Next,bool Quoted) v,int enclosingEnd=-1) {
            v=default;
            if(!FindValue(ref cursor,ref assignment,gap,out sequence)) return false;
            v=ReadValue(cursor,enclosingEnd);
            return s[v.Start..v.End].Any(char.IsAsciiLetterOrDigit);
        }
        bool Selected(ValueSource source,string user,bool enclosed,string text,int end) {
            if(source==ValueSource.Named) return true;
            if(source==ValueSource.UserPassword) return user.Length>0 && !user.All(char.IsAsciiDigit);
            if(enclosed && source==ValueSource.AttachedPassword) return true;
            if(source==ValueSource.StandaloneScheme) {
                return text.Length>=8 && (Opaque(text) || Base64Line.IsMatch(text) &&
                    (text.Any(char.IsAsciiDigit) || text.AsSpan().IndexOfAny('+','/','=')>=0 || text.Skip(1).Any(char.IsAsciiLetterUpper) && text.Any(char.IsAsciiLetterLower)));
            }
            bool punctuation=".,!?:;".Contains(At(s,end));
            if(text.Length<4 || text.Contains('/') || text.Contains('\\') || text.All(char.IsAsciiDigit) || !punctuation && text.All(char.IsAsciiLetter)) return false;
            int colon=text.IndexOf(':');
            return !(colon>0 && colon<text.Length-1 && text[..colon].All(char.IsAsciiDigit) && text[(colon+1)..].All(char.IsAsciiDigit));
        }
        int QuotedTypeAssignment(int at,out int bareNameEnd) {
            bareNameEnd=-1;
            int firstNameEnd=-1;
            static bool NameStart(char c) => char.IsAsciiLetter(c) || c=='_';
            var closes=new Stack<char>();
            while(NameStart(At(s,at))) {
                do {
                    at++;
                    while(NameStart(At(s,at)) || char.IsAsciiDigit(At(s,at))) at++;
                    if(At(s,at)!='.' || !NameStart(At(s,at+1))) break;
                    at++;
                }while(true);
                if(firstNameEnd<0) firstNameEnd=at;
                bool next=false;
                while(!next) {
                    char c=At(s,at);
                    if(c is '[' or '<' or '(') {
                        char close=c=='['?']':c=='<'?'>':')';
                        at=Space(s,at+1);
                        if(At(s,at)==close && close==']') {at++;continue;}
                        closes.Push(close);next=true;continue;
                    }
                    while(At(s,at) is '?' or '!' or '*') at++;
                    int stop=at;
                    at=Space(s,at);
                    if(At(s,at) is '|' or '&') {
                        int operand=Space(s,at+1);
                        if(NameStart(At(s,operand))) {
                            if(stop==firstNameEnd) bareNameEnd=stop;
                            at=operand;next=true;continue;
                        }
                        if(s[at]=='&' && at==stop) {at++;continue;}
                        return -1;
                    }
                    if(closes.Count==0) {
                        at=Space(s,SkipNameClosings(at));
                        if(At(s,at)!='=' || At(s,at+1) is '=' or '>') return -1;
                        int rhs=Space(s,at+1);
                        return (Quote(Symbol(rhs)) || "「『“‘«‹".Contains(Symbol(rhs))) && OpeningAt(rhs)==Opening.Value ? at : -1;
                    }
                    if(At(s,at)==',') {at=Space(s,at+1);next=true;continue;}
                    if(At(s,at)!=closes.Pop()) return -1;
                    at++;
                }
            }
            return -1;
        }
        void Decide(string name,int at,bool assigned,ValueSource source=ValueSource.Named,string user="",int enclosingEnd=-1,bool separated=true) {
            if(source==ValueSource.AttachedPassword && (at>=s.Length || char.IsWhiteSpace(s[at]) || Symbol(at) is '/' or '\\')) return;
            if(source==ValueSource.StandaloneScheme && OperatorWidth(at)>0) return;
            if(source!=ValueSource.Named && OpeningAt(at)==Opening.Separator) return;
            int colon=Space(s,at);
            int typeStart=At(s,colon) is ':' or '：'?Space(s,colon+1):-1;
            bool terminal=false, readScheme=false;
            if(!NextValue(ref at,ref assigned,separated,out bool sequence,out var v,enclosingEnd)) {
                if(sequence) {
                    var enclosed=ReadValue(at);
                    if(Selected(source,user,true,s[enclosed.Start..enclosed.End],enclosed.End)) Sequence(name,at);
                }
                return;
            }
            if(!Selected(source,user,OpeningAt(at)==Opening.Value,s[v.Start..v.End],v.End)) return;
            int bareEnd=-1;
            int equals=assigned && typeStart>=0?QuotedTypeAssignment(typeStart,out bareEnd):-1;
            bool ambiguous=equals>=0 && bareEnd>=0;
            while(true) {
                string value=s[v.Start..v.End];
                bool scheme=value.Equals("Basic",StringComparison.OrdinalIgnoreCase) || value.Equals("Bearer",StringComparison.OrdinalIgnoreCase) || name.TrimStart('-').Equals("authorization",StringComparison.OrdinalIgnoreCase) && value.All(char.IsAsciiLetter);
                int afterScheme=scheme?SkipNameClosings(v.End):v.End;
                if(!terminal && !ambiguous && !readScheme && scheme && At(s,afterScheme)==' ') {
                    at=Space(s,afterScheme);
                    assigned=true;
                    if(at>=s.Length || OperatorWidth(at)>0) return;
                    if(!NextValue(ref at,ref assigned,true,out sequence,out v)) {
                        if(sequence) Sequence(name,at);
                        return;
                    }
                    readScheme=true;
                    continue;
                }
                if(!terminal && !ambiguous && (!v.Quoted || value.All(char.IsAsciiLetter))) {
                    int type=v.Quoted?v.Next:v.Start;
                    if(!v.Quoted) while(char.IsAsciiLetter(At(s,type))) type++;
                    int op=Space(s,SkipNameClosings(type)),width=OperatorWidth(op);
                    if(type>v.Start && width>0) {
                        int after=op+width, rhs=Space(s,after);
                        bool rightAssigned=true;
                        bool padding=!v.Quoted && op==type && rhs>after && s[op..after] is "=" or "==";
                        if(NextValue(ref rhs,ref rightAssigned,true,out sequence,out var second)) {
                            if(padding) Replace(v.Start,after);
                            v=second;
                            at=rhs;
                            assigned=!padding;
                            terminal=true;
                            continue;
                        }
                        if(sequence) { Sequence(name,rhs); return; }
                    }
                }
                if(!terminal && !readScheme && equals>=0) {
                    int rhs=Space(s,equals+1);
                    if(NextValue(ref rhs,ref assigned,true,out sequence,out var right)) {
                        int firstEnd=ambiguous?bareEnd:Math.Min(v.End,equals);
                        if(ambiguous) Replace(typeStart,bareEnd);
                        else {
                            string first=s[v.Start..firstEnd];
                            if(!Literal(name,first) && (first.Any(char.IsAsciiDigit) || first.Contains(' ') || Opaque(first)))
                                Replace(v.Start,firstEnd);
                        }
                        // Preserve independent redactions between the type's first word and its assignment.
                        string middle=s[firstEnd..equals];
                        if(middle.Length>0) {
                            string cleaned=Line(middle,place);
                            if(cleaned!=middle) Replace(firstEnd,equals,_=>cleaned);
                        }
                        if(ambiguous) {Replace(right.Start,right.End);return;}
                        v=right;
                        terminal=true;
                        continue;
                    }
                }
                if(!Literal(name,value) && (assigned || !value.All(char.IsAsciiLetter))) Replace(v.Start,v.End);
                return;
            }
        }
        int Closing(char c,int i)
        {
            if(lastClose==null) {lastClose=[]; for(int k=0;k<s.Length;k++) {if(Starts(s,k,Mask)) k+=Mask.Length-1; else if(Close.Contains(s[k])) lastClose[s[k]]=k;}}
            if(lastClose.GetValueOrDefault(c,-1)<i) return -1;
            int end=s.IndexOf(c,i);
            while(c==']' && end>=Mask.Length-1 && Starts(s,end-Mask.Length+1,Mask)) end=s.IndexOf(c,end+1);
            return end;
        }
        if(assignedTo!=null) {
            NamedValue(assignedTo,0,true);
            return output.Append(s.AsSpan(copy)).ToString();
        }
        while(Token.Match(s,pos) is {Success:true} match)
        {
            int i=match.Index,end=i+match.Length; string word=match.Value; pos=end;
            if (word.StartsWith("-p", StringComparison.Ordinal)) {
                Decide("",i+2,true,ValueSource.AttachedPassword);
                if(copy>i) continue;
            }
            if (word is "-u" or "--user" or "--proxy-user" && At(s,end) is ' ' or '=') {
                var argument=ReadValue(Space(s,end+1));
                int colon=s.IndexOf(':',argument.Start,argument.End-argument.Start);
                if(colon<0 && At(s,argument.End)==':') colon=argument.End;
                if(colon>argument.Start) {
                    Decide("",colon+1,true,ValueSource.UserPassword,s[argument.Start..colon],argument.Quoted?argument.End:-1);
                    if(copy>i) continue;
                }
            }
            if(At(s,i-1)=='<' && word.StartsWith('/')) continue;
            if(At(s,i-1)=='<') {
                int tagNameEnd=i; while(TagChar(At(s,tagNameEnd))) tagNameEnd++;
                string name=s[i..tagNameEnd].Split(':')[^1];
                int tagEnd=s.IndexOf('>',tagNameEnd);
                if(tagEnd>=0 && Secret(name)) {
                    for(var field=Token.Match(s,tagNameEnd);field.Success && field.Index<tagEnd;field=Token.Match(s,Math.Max(field.Index+field.Length,pos))) {
                        if(Secret(field.Value)) NamedValue(field.Value,field.Index+field.Length);
                    }
                    pos=Math.Max(pos,tagEnd+1);
                    NamedValue(name,pos,true);
                    continue;
                }
            }
            bool url=word.EndsWith("://",StringComparison.Ordinal);
            bool local=word.StartsWith('/') && Roots.Contains(word.Split('/',3).ElementAtOrDefault(1)??"")
                || word=="\\\\" || word=="~/" || word.Length==3 && word[1]==':' || word.Equals("file://",StringComparison.OrdinalIgnoreCase);
            if(url || local)
            {
                int stop=url && !local ? UrlEnd(s,end) : end;
                if(local) while(stop<s.Length && !Starts(s,stop,Mask) && Ascii(s[stop]) && !"<>\"'\x60|".Contains(s[stop])) stop++;
                while(stop>end && (local ? ".,)]}" : ".,").Contains(s[stop-1])) stop--;
                if(local && Quote(At(s,i-1)) && Closing(s[i-1],i) is var close && close>=0) stop=close;
                Replace(i,stop,local ? part=>KeepMarkers(part,v=>Hidden(v,place)) : Url); continue;
            }
            bool auth=word.Equals("basic",StringComparison.OrdinalIgnoreCase)||word.Equals("bearer",StringComparison.OrdinalIgnoreCase);
            if(auth) {
                Decide("",Space(s,end),true,ValueSource.StandaloneScheme);
                continue;
            }
            if(word.StartsWith('_') && !word.EndsWith('_')) {
                int close=word.LastIndexOf('_');
                if(close>1 && Secret(word[1..close])) {
                    NamedValue(word[1..close],i+close);
                    continue;
                }
            }
            if(Secret(word)) {
                if(Opaque(word)) { Replace(i,end); continue; }
                NamedValue(word,i+word.TrimEnd('_','.').Length);
                continue;
            }
            if(!word.StartsWith('/') && Opaque(word)) {end=Math.Max(end,ReadValue(i).End); Replace(i,end);}
            else if(word.Contains('/')) {var path=PathParts(word);if(path!=word) Replace(i,end,PathParts);}
        }
        return output.Append(s.AsSpan(copy)).ToString();
    }
    static string RemoveKeys(string text)
    {
        var begin=Pem.Match(text);
        if(!begin.Success) return text;
        var ends=new Dictionary<string,Queue<Match>>();
        foreach(Match end in EndKey.Matches(text)) {
            string key=end.Groups[1].Value;
            if(!ends.TryGetValue(key,out var queue)) ends[key]=queue=new();
            queue.Enqueue(end);
        }
        var result=new StringBuilder(); int pos=0;
        void MaskKey(int start,int end) {
            while(start<end) {
                start=AppendRedaction(result,text,start,end);
                int kept=start;
                while(start<end && text[start]>=128) start++;
                result.Append(text.AsSpan(kept,start-kept));
            }
        }
        while(begin.Success) {
            result.Append(text.AsSpan(pos,begin.Index-pos));
            pos=begin.Index+begin.Length;
            if(ends.TryGetValue(begin.Groups[1].Value,out var queue)) {
                while(queue.Count>0 && queue.Peek().Index<pos) queue.Dequeue();
                if(queue.TryDequeue(out var end)) {
                    pos=end.Index+end.Length; MaskKey(begin.Index,pos); begin=Pem.Match(text,pos); continue;
                }
            }
            int maskStart=begin.Index;
            begin=Pem.Match(text,pos);
            int limit=begin.Success?begin.Index:text.Length;
            int newline=text.IndexOf('\n',pos,limit-pos);
            int headEnd=newline<0?limit:newline;
            if(headEnd>pos && !KeyBody(text[pos..headEnd])) {
                MaskKey(maskStart,pos); result.Append(text.AsSpan(pos,headEnd-pos)); maskStart=headEnd;
            }
            pos=headEnd;
            while(pos<limit && text[pos]=='\n') {
                int next=text.IndexOf('\n',pos+1,limit-pos-1);
                if(next<0) next=limit;
                if(!KeyBody(text[(pos+1)..next])) break;
                pos=next;
            }
            MaskKey(maskStart,pos);
        }
        return result.Append(text.AsSpan(pos)).ToString();
    }
    static string Process(string input,string place,bool select)
    {
        var chars=input.ReplaceLineEndings("\n").ToCharArray();
        for(int i=0;i<chars.Length;i++) if(chars[i]!='\n' && char.IsWhiteSpace(chars[i])) chars[i]=' ';
        var lines=RemoveKeys(Controls.Replace(new string(chars),"")).Split('\n');
        var omitted=new bool[lines.Length]; var next=new Dictionary<string,int>();
        var closes=new int[lines.Length]; Array.Fill(closes,-1);
        for(int i=lines.Length-1;i>=0;i--)
        {
            var trimmed=lines[i].Trim();
            if(!select || trimmed.Length<3 || trimmed[0] is not ('~' or '\x60')) continue;
            int n=1; while(n<trimmed.Length && trimmed[n]==trimmed[0]) n++;
            if(n<3 || trimmed.AsSpan(n).Contains(trimmed[0])) continue;
            string fence=trimmed[..n]; closes[i]=next.GetValueOrDefault(fence,-1); omitted[i]=true;
            if(n==trimmed.Length) next[fence]=i;
        }
        var output=new List<string>(); int run=0;
        void Flush() { if(run>0) output.Add($"（コード・ログ {run} 行を省略）"); run=0; }
        for(int i=0;i<lines.Length;)
        {
            if(omitted[i]) { int end=Math.Max(i,closes[i]); run+=end-i+1; i=end+1; continue; }
            int start=i;
            if(select) while(i<lines.Length && !omitted[i] && !lines[i].Contains(Mask,StringComparison.Ordinal) && MachineLine(lines[i])) i++;
            if(i-start>=3) {run+=i-start;continue;}
            Flush();
            if(i>start) {while(start<i) output.Add(Line(lines[start++],place));continue;}
            output.Add(Line(lines[i++],place));
        }
        Flush(); return string.Join('\n',output);
    }

    static bool MachineLine(string line)
    {
        var text=line.Trim();
        if(text.StartsWith("https://",StringComparison.OrdinalIgnoreCase) || text.StartsWith("http://",StringComparison.OrdinalIgnoreCase)) return false;
        return text.Length>0 && JapaneseAt(text)<0 && !Bullet.IsMatch(text) && (Machine.IsMatch(text)
            || text.Count(c=>Ascii(c) && !char.IsAsciiLetterOrDigit(c))*4 >= text.Length);
    }

    public static string Inline(string text,string place) => Process(text,place,false);
    public static string Material(string text,string place) => Process(text,place,true);
}

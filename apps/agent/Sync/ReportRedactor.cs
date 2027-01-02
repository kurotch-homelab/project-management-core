using System.Text;
using System.Text.RegularExpressions;

namespace ProjectManagement.Agent.Sync;

public static class ReportRedactor
{
    const string Mask = "[伏せ字]";
    static Regex Pattern(string pattern) => new(pattern, RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);
    static readonly Regex Controls = Pattern(@"[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufeff\u202a-\u202e\u2066-\u2069]");
    static readonly Regex Japanese = Pattern(@"[\p{IsHiragana}\p{IsKatakana}\p{IsCJKUnifiedIdeographs}\u3400-\u4dbf\uf900-\ufaff\uff66-\uff9f\u2e80-\u2fd5\u3021-\u3029\u3038-\u303b\u31f0-\u31ff\u32d0-\u32fe\u3300-\u3357々〆〇]|\ud81b[\udfe2-\udff6]|\ud82b[\udff0-\udffe]|\ud82c[\udc00-\udd67]|\ud83c\ude00|[\ud840-\ud88d][\udc00-\udfff]");
    const string JapaneseNames="_*APIキー|パスワード|暗証番号|秘密鍵|トークン|シークレット|アクセスキー|認証キー";
    static readonly Regex JapaneseName=Pattern("^(?:"+JapaneseNames+")$");
    static readonly Regex Token = Pattern(@"(?:[a-zA-Z][a-zA-Z0-9+.-]*://|[a-zA-Z]:[/\\]|\\\\|~/)|"+JapaneseNames+@"|[a-zA-Z0-9_./+\-]+");
    static readonly string[] Suffixes = "password passwd passphrase pwd secret token apikey accesskey secretkey privatekey accountkey signingkey subscriptionkey encryptionkey credential authorization cookie signature".Split();
    static readonly string[] Prefixes = "ghp_ gho_ ghs_ ghu_ ghr_ github_pat_ glpat- xoxb- xoxa- xoxp- xoxs- xapp- AKIA ASIA AIza ya29. sk- sk_live_ sk_test_ rk_live_ pk_live_ npm_ hf_ pypi- whsec_ SG. dop_v1_ doo_v1_ dor_v1_".Split();
    static readonly HashSet<string> Roots = new("Users home etc var tmp opt usr mnt srv root private Volumes Applications Library".Split());
    static readonly Regex Quantity = Pattern(@"^[0-9]+(,[0-9]{3})*(\.[0-9]+)?$");
    static readonly Regex Machine = Pattern(@"^(diff --git |@@ |[+]{3} |--- |[+-]\S|at \S+\(|File ""|[0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:|\[[0-9]{2}:[0-9]{2})");
    static readonly Regex Bullet = Pattern(@"^(#{1,6}\s|[-+*]\s|[0-9]+[.)]\s)");
    static readonly Regex Pem = Pattern(@"-----BEGIN ([A-Z0-9 ]*PRIVATE KEY( BLOCK)?)-----");
    static readonly Regex Base64Line = Pattern(@"^[A-Za-z0-9+/]+={0,2}$");

    static readonly Regex Words = Pattern(@"[A-Z][a-z]+|[a-z]+|[A-Z]+");
    static bool Secret(string word)
    {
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
        while (!Starts(s,i,Mask) && !Starts(s,i,"\\\"") && !Starts(s,i,"](") && Ascii(At(s,i)) && !"<>\"'\x60".Contains(At(s,i))) i++;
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
    static bool AttachedPassword(string value, bool quoted, bool punctuation)
    {
        if (value.Length == 0 || value.Contains('/')) return false;
        for (int i=value.IndexOf('\\'); i>=0; i=value.IndexOf('\\',i+1))
            if (!quoted || At(value,i+1) is not ('"' or '\'')) return false;
        if (!quoted && (value.Length<4 || value.All(char.IsAsciiDigit) || !punctuation && value.All(char.IsAsciiLetter))) return false;
        int colon = value.IndexOf(':');
        return !(colon > 0 && colon < value.Length-1 &&
            value[..colon].All(char.IsAsciiDigit) && value[(colon+1)..].All(char.IsAsciiDigit));
    }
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
        foreach (var match in Japanese.EnumerateMatches(text)) return match.Index;
        return -1;
    }

    static int AppendRedaction(StringBuilder output,string source,int start,int end,Func<string,string>? transform=null) {
        int offset=JapaneseAt(source.AsSpan(start,end-start));
        if(offset>=0) end=start+offset;
        if(end>start) output.Append(transform==null?Mask:transform(source[start..end]));
        return end;
    }

    static string Line(string s,string place)
    {
        var output=new StringBuilder(); int copy=0,pos=0;
        Dictionary<char,int>? lastClose=null;
        void Replace(int start,int end,Func<string,string>? transform=null) {
            output.Append(s.AsSpan(copy,start-copy));
            copy=pos=AppendRedaction(output,s,start,end,transform);
        }
        (int Start,int End,int Next,bool Quoted) ReadValue(int at,char closing='\0',int searchFrom=0,bool attached=false) {
            while (closing=='\0' && At(s,at)=='\x60') at++;
            bool escaped=closing=='\0' && Starts(s,at,"\\\"");
            if (closing=='\0' && (escaped || At(s,at) is '\'' or '"')) {
                closing=escaped?'"':s[at]; at+=escaped?2:1;
            } else if (closing=='"' && at>=2) escaped=Starts(s,at-2,"\\\"");
            if (closing is '"' or '\'') {
                int open=at-(escaped?2:1);
                char first=At(s,at);
                if ((!attached && char.IsLetterOrDigit(At(s,open-1))) || first=='\0' || char.IsWhiteSpace(first)
                    || char.IsPunctuation(first) || Quote(first) || JapaneseAt(s.AsSpan(at,Math.Min(2,s.Length-at)))==0)
                    return (at,at,at,false);
            }
            if (closing!='\0') {
                int stop=Closing(closing,Math.Max(at,searchFrom));
                if(closing is '"' or '\'') {
                    while(stop>=0) {
                        int slash=stop;
                        while(slash>at && s[slash-1]=='\\') slash--;
                        if(((stop-slash)%2!=0)==escaped) break;
                        stop=Closing(closing,stop+1);
                    }
                }
                if(stop>=at && JapaneseAt(s.AsSpan(at,stop-at))<0) return (at,escaped?Math.Max(at,stop-1):stop,stop+1,true);
            }
            int end=ChunkEnd(s,at,out int next);
            return (at,end,next,false);
        }
        int ReadTag(int at,bool named) {
            int p=at+1; bool closing=At(s,p)=='/'; if(closing) p++;
            int name=p; while(TagChar(At(s,p))) p++;
            if(p==name) return at;
            string local=s[name..p].Split(':')[^1];
            if(named ? closing || !Secret(local) : !closing && local.Length>2 && local.Any(char.IsAsciiDigit)) return at;
            var values=new List<(int From,int To)>();
            while(p<s.Length) {
                p=Space(s,p);
                if(At(s,p)=='/') p++;
                if(At(s,p)=='>') {
                    foreach(var v in values) Replace(v.From,v.To,part=>Hidden(part,Mask));
                    return p+1;
                }
                int attr=p; while(TagChar(At(s,p))) p++;
                if(attr==p) break;
                bool secret=Secret(s[attr..p].Split(':')[^1]);
                p=Space(s,p); if(At(s,p)!='=') continue;
                var field=ReadValue(Space(s,p+1));
                int stop=field.End;
                if(!field.Quoted && At(s,stop)=='>' && At(s,stop-1)=='/') stop--;
                if(secret && stop>field.Start && !Quantity.IsMatch(s[field.Start..stop]) && s[field.Start..stop].ToLowerInvariant() is not ("true" or "false" or "none" or "null")) values.Add((field.Start,stop));
                p=field.Next;
            }
            return at;
        }
        int Closing(char c,int i)
        {
            if(lastClose==null) {lastClose=[]; for(int k=0;k<s.Length;k++) {if(Starts(s,k,Mask)) k+=Mask.Length-1; else if(Close.Contains(s[k])) lastClose[s[k]]=k;}}
            if(lastClose.GetValueOrDefault(c,-1)<i) return -1;
            int end=s.IndexOf(c,i);
            while(c==']' && end>=Mask.Length-1 && Starts(s,end-Mask.Length+1,Mask)) end=s.IndexOf(c,end+1);
            return end;
        }
        while(Token.Match(s,pos) is {Success:true} match)
        {
            int i=match.Index,end=i+match.Length; string word=match.Value; pos=end;
            if (word.StartsWith("-p", StringComparison.Ordinal)) {
                var value=ReadValue(i+2,attached:true);
                bool punctuation=".,!?:;".Contains(At(s,value.End));
                if (AttachedPassword(s[value.Start..value.End],value.Quoted,punctuation)) { Replace(value.Start,value.End); continue; }
            }
            if (word is "-u" or "--user" or "--proxy-user" && At(s,end) is ' ' or '=') {
                var argument=ReadValue(Space(s,end+1));
                int colon=s.IndexOf(':',argument.Start,argument.End-argument.Start);
                if(colon<0 && At(s,argument.End)==':') colon=argument.End;
                if(colon>argument.Start) {
                    var value=argument.Quoted ? argument with { Start=colon+1 } : ReadValue(colon+1);
                    if(value.End>value.Start && !s[value.Start..value.End].All(char.IsAsciiDigit)) {
                        Replace(value.Start,value.End); continue;
                    }
                }
            }
            if(At(s,i-1)=='<' && word.StartsWith('/')) continue;
            int tagEnd=At(s,i-1)=='<' ? ReadTag(i-1,true) : i-1;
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
            if(auth || tagEnd>=end || Secret(word))
            {
                bool separated=word.StartsWith("--",StringComparison.Ordinal), assignment=separated;
                int j=end; char closing='\0'; List<(char Close,int Start)>? pairs=null;
                (int Start,int End,int Next,bool Quoted)? direct=null;
                if(tagEnd>=end) {j=tagEnd;separated=true;}
                while(j<s.Length)
                {
                    if(Starts(s,j,Mask) || Starts(s,j,"（コード・ログ ")) break;
                    char c=s[j]; int particle=Particle(s,j);
                    if(Boundary(s,j)) break;
                    if(c=='<' && ReadTag(j,false) is var after && after>j) {separated=true; closing='\0'; pairs?.Clear(); j=after; continue;}
                    // A quoted field name may be followed by an assignment. Its closing
                    // quote otherwise ends the name, even when more prose follows.
                    bool escapedQuote=Starts(s,j,"\\\"");
                    if(escapedQuote || Quote(c)) {
                        int afterQuote=j+(escapedQuote?2:1);
                        if(j==end && (char.IsLetterOrDigit(At(s,j-1)) || Quote(At(s,i-1)))) {
                            int separator=Space(s,afterQuote);
                            if(Assignment(At(s,separator)) || Starts(s,separator,"value=")) {j=separator;separated=true;continue;}
                            if(c!='\x60' || afterQuote==s.Length || char.IsWhiteSpace(At(s,afterQuote))) {j=-1;break;}
                        }
                        if(assignment && pairs is not {Count:>0} && c!='\x60') {
                            var quoted=ReadValue(j);
                            if(quoted.End==quoted.Start) {j=-1;break;}
                            direct=quoted;
                            j=quoted.Start; separated=true; break;
                        }
                    }
                    bool decoration=c is '*' or '_' or '~';
                    if((Close.Contains(c) && !Open.Contains(c)) || decoration || c=='\x60') {
                        int following=j+1;
                        while(At(s,following)==c) following++;
                        if(following==s.Length || char.IsWhiteSpace(At(s,following))) {j=-1;break;}
                    }
                    if(word.StartsWith("--",StringComparison.Ordinal) && particle>0 && JapaneseAt(s.AsSpan(j,1))==0) {j=-1;break;}
                    if(assignment && (c is ',' or ';' or '|' or ')' or ']' or '}' ||
                        char.IsPunctuation(c) && !Open.Contains(c) && !Assignment(c) && At(s,j+1) is ' ' or '\0')) {j=-1;break;}
                    assignment |= Assignment(c);
                    if(particle>0) { separated=true;j+=particle;continue;}
                    if(char.IsWhiteSpace(c)) {j++;continue;}
                    if(char.IsLetterOrDigit(c) || char.IsHighSurrogate(c) && Rune.TryGetRuneAt(s,j,out var rune) && Rune.IsLetterOrDigit(rune)) break;
                    separated=true;int pair=Open.IndexOf(c);if(pair<0) {closing='\0';pairs?.Clear();} else {closing=Close[pair]; pairs??=[]; if(!pairs.Any(p=>p.Close==closing)) pairs.Add((closing,j+1));} j++;
                }
                if(j<0) continue;
                if(j<s.Length && Boundary(s,j)) {pos=j+1;continue;}
                if(Starts(s,j,Mask)) {pos=j+Mask.Length;continue;}
                if(!separated && !auth || j>=s.Length || !Ascii(s[j])) {if(Opaque(word)) Replace(i,end); pos=j;continue;}
                if(Starts(s,j,"value=")&&Quote(At(s,i-1))) {j+=6;pairs?.Clear();closing=Quote(At(s,j))?s[j++]:'\0';}
                if(!auth && (Starts(s,j,"Bearer ") || Starts(s,j,"Basic "))) j=Space(s,j+(Starts(s,j,"Basic ")?5:6));
                var span=direct??ReadValue(j,pairs is {Count:>0}?'\0':closing);
                if(pairs!=null) foreach(var pair in pairs) {var enclosed=ReadValue(pair.Start,pair.Close,j); if(enclosed.Quoted) {span=enclosed;break;}}
                j=span.Start; int stop=span.End;
                if(stop<=j) {pos=j;continue;}
                string value=s[j..stop];
                if(assignment && !span.Quoted) {
                    int typeEnd=j; while(char.IsAsciiLetter(At(s,typeEnd))) typeEnd++;
                    int next=Space(s,typeEnd);
                    if(typeEnd>j && Assignment(At(s,next)) && !(At(s,next)=='=' && At(s,next+1)=='=')) {
                        do next++; while(Assignment(At(s,next)));
                        int valueAt=Space(s,next);
                        var typed=ReadValue(valueAt); next=typed.Start; int tail=typed.End;
                        if(tail>next) {
                            // A type followed by '=' can also be a padded secret.
                            Replace(j,typeEnd);
                            Replace(next,tail,part=>Hidden(part,Mask));
                            continue;
                        }
                        if(Starts(s,valueAt,"\"\"") || Starts(s,valueAt,"''") || Starts(s,valueAt,"\\\"\\\"") || At(s,valueAt) is ',' or ';' or '|' or ')' or ']' or '}') {pos=Math.Max(typeEnd,typed.Next);continue;}
                    }
                }
                bool keep=Quantity.IsMatch(value)||value.ToLowerInvariant() is "true" or "false" or "none" or "null"
                    || !assignment && !auth && value.All(char.IsAsciiLetter)
                    || auth && (value.Length<8 || !(Opaque(value)||Base64Line.IsMatch(value) && (value.Any(char.IsAsciiDigit) || value.AsSpan().IndexOfAny('+','/','=')>=0 || value.Skip(1).Any(char.IsAsciiLetterUpper) && value.Any(char.IsAsciiLetterLower))));
                if(keep) pos=stop; else Replace(j,stop,part=>KeepMarkers(part,v=>Hidden(v,Mask)));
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
        return text.Length>0 && !Japanese.IsMatch(text) && !Bullet.IsMatch(text) && (Machine.IsMatch(text)
            || text.Count(c=>Ascii(c) && !char.IsAsciiLetterOrDigit(c))*4 >= text.Length);
    }

    public static string Inline(string text,string place) => Process(text,place,false);
    public static string Material(string text,string place) => Process(text,place,true);
}

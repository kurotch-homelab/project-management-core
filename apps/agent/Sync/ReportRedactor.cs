using System.Text;
using System.Text.RegularExpressions;

namespace ProjectManagement.Agent.Sync;

public static class ReportRedactor
{
    const string Mask = "[伏せ字]";
    static Regex Pattern(string pattern) => new(pattern, RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);
    static readonly Regex Controls = Pattern(@"[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufeff\u202a-\u202e\u2066-\u2069]");
    static readonly Regex Japanese = Pattern(@"[\p{IsHiragana}\p{IsKatakana}\p{IsCJKUnifiedIdeographs}々]");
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
    static int ChunkEnd(string s, int i)
    {
        int start = i;
        while (!Starts(s,i,Mask) && Ascii(At(s,i)) && !"<>\"'\x60".Contains(At(s,i))) i++;
        while (i > start && ".,!?:)]}|;".Contains(s[i-1])) i--;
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
    static readonly Dictionary<string,string[]> Commands=new() {
        ["mysql"]=["-p"], ["mysqldump"]=["-p"], ["mysqladmin"]=["-p"], ["sshpass"]=["-p"],
        ["docker"]=["-p"], ["redis-cli"]=["-a"], ["curl"]=["-u","--user","--proxy-user"]
    };
    static bool CommandBreak(char c) => c is ';' or '|' or '&' || c is '々' or >= 'ぁ' and <= 'ヿ' or >= '㐀' and <= '鿿';
    static int ArgumentEnd(string s,int at) {
        char quote='\0';
        while(at<s.Length) {
            char c=s[at];
            if(quote=='\0' && (c==' ' || CommandBreak(c))) break;
            if(c=='\\' && at+1<s.Length) at++;
            else if(quote==c) quote='\0'; else if(quote=='\0' && Quote(c)) quote=c;
            at++;
        }
        return at;
    }
    static string CommandArguments(string s) {
        int copy=0; var output=new StringBuilder();
        for(int i=0;i<s.Length;) {
            var match=Token.Match(s,i); if(!match.Success) break;
            i=match.Index+match.Length;
            if(!Commands.TryGetValue(match.Value.TrimEnd('.'),out var options)) continue;
            i=Space(s,i);
            if(match.Value=="docker" && !Starts(s,i,"login ")) continue;
            while(i<s.Length && !CommandBreak(s[i])) {
                int end=ArgumentEnd(s,i);
                if(end<=i) {i++;continue;}
                string? option=options.FirstOrDefault(o=>Starts(s,i,o) &&
                    (o.Length==2 || i+o.Length==end || At(s,i+o.Length)=='='));
                if(option!=null) {
                    int start=i+option.Length;
                    if(At(s,start)=='=') start++;
                    start=Space(s,start); end=ArgumentEnd(s,start);
                    int stop=end;
                    if(Quote(At(s,start))) {char q=s[start++]; if(stop>start && s[stop-1]==q) stop--;}
                    if(stop>start) {output.Append(s.AsSpan(copy,start-copy)).Append(Mask);copy=stop;}
                }
                i=Space(s,end);
            }
        }
        return copy==0?s:output.Append(s.AsSpan(copy)).ToString();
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
    static string Line(string s,string place)
    {
        s=CommandArguments(s);
        var output=new StringBuilder(); int copy=0,pos=0;
        Dictionary<char,int>? lastClose=null;
        void Replace(int start,int end,string value) {output.Append(s.AsSpan(copy,start-copy)).Append(value); copy=pos=end;}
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
                    foreach(var v in values) Replace(v.From,v.To,Hidden(s[v.From..v.To],Mask));
                    return p+1;
                }
                int attr=p; while(TagChar(At(s,p))) p++;
                if(attr==p) break;
                bool secret=Secret(s[attr..p].Split(':')[^1]);
                p=Space(s,p); if(At(s,p)!='=') continue;
                p=Space(s,p+1); char q=At(s,p); bool quoted=Quote(q); if(quoted) p++;
                int from=p;
                while(p<s.Length && s[p]!='<' && (quoted?s[p]!=q:s[p]!=' ' && s[p]!='>')) p++;
                if(secret && p>from && !Quantity.IsMatch(s[from..p]) && s[from..p].ToLowerInvariant() is not ("true" or "false" or "none" or "null")) values.Add((from,p));
                if(quoted) {if(At(s,p)!=q) break; p++;}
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
                Replace(i,stop,local?KeepMarkers(s[i..stop],part=>Hidden(part,place)):Url(s[i..stop])); continue;
            }
            bool auth=word.Equals("basic",StringComparison.OrdinalIgnoreCase)||word.Equals("bearer",StringComparison.OrdinalIgnoreCase);
            if(auth || tagEnd>=end || Secret(word))
            {
                bool separated=word.StartsWith("--",StringComparison.Ordinal), assignment=separated;
                int j=end; char closing='\0'; List<(char Close,int Start)>? pairs=null;
                if(tagEnd>=end) {j=tagEnd;separated=true;}
                while(j<s.Length)
                {
                    if(Starts(s,j,Mask) || Starts(s,j,"（コード・ログ ")) break;
                    char c=s[j]; int particle=Particle(s,j);
                    if(Boundary(s,j)) break;
                    if(c=='<' && ReadTag(j,false) is var after && after>j) {separated=true; closing='\0'; pairs?.Clear(); j=after; continue;}
                    assignment |= Assignment(c);
                    if(particle>0) { separated=true;j+=particle;continue;}
                    if(char.IsWhiteSpace(c)) {j++;continue;}
                    if(char.IsLetterOrDigit(c) || char.IsHighSurrogate(c) && Rune.TryGetRuneAt(s,j,out var rune) && Rune.IsLetterOrDigit(rune)) break;
                    separated=true;int pair=Open.IndexOf(c);if(pair<0) {closing='\0';pairs?.Clear();} else {closing=Close[pair]; pairs??=[]; if(!pairs.Any(p=>p.Close==closing)) pairs.Add((closing,j+1));} j++;
                }
                if(j<s.Length && Boundary(s,j)) {pos=j+1;continue;}
                if(Starts(s,j,Mask)) {pos=j+Mask.Length;continue;}
                if(!separated && !auth || j>=s.Length || !Ascii(s[j])) {if(Opaque(word)) Replace(i,end,Mask); pos=j;continue;}
                if(Starts(s,j,"value=")&&Quote(At(s,i-1))) {j+=6;pairs?.Clear();closing=Quote(At(s,j))?s[j++]:'\0';}
                if(!auth && (Starts(s,j,"Bearer ") || Starts(s,j,"Basic "))) j=Space(s,j+(Starts(s,j,"Basic ")?5:6));
                int close=closing=='\0' || pairs is { Count: >0 } ? -1 : Closing(closing,j);
                if(pairs!=null) foreach(var pair in pairs) {int candidate=Closing(pair.Close,j); if(candidate>=0) {close=candidate;j=pair.Start;break;}}
                int stop=close>=0?close:ChunkEnd(s,j);
                if(stop<=j) {pos=j;continue;}
                if(close>=0 && At(s,stop-1)=='\\') stop--;
                string value=s[j..stop];
                if(assignment && close<0) {
                    int typeEnd=j; while(char.IsAsciiLetter(At(s,typeEnd))) typeEnd++;
                    int next=Space(s,typeEnd);
                    if(typeEnd>j && Assignment(At(s,next)) && !(At(s,next)=='=' && At(s,next+1)=='=')) {
                        do next++; while(Assignment(At(s,next)));
                        next=Space(s,next); char q=At(s,next);
                        int tail=Quote(q)?Closing(q,++next):ChunkEnd(s,next);
                        if(tail>next) {
                            // A type followed by '=' can also be a padded secret.
                            Replace(j,typeEnd,Mask);
                            Replace(next,tail,Hidden(s[next..tail],Mask));
                            continue;
                        }
                    }
                }
                bool keep=Quantity.IsMatch(value)||value.ToLowerInvariant() is "true" or "false" or "none" or "null"
                    || !assignment && !auth && value.All(char.IsAsciiLetter)
                    || auth && (value.Length<8 || !(Opaque(value)||Base64Line.IsMatch(value) && (value.Any(char.IsAsciiDigit) || value.AsSpan().IndexOfAny('+','/','=')>=0 || value.Skip(1).Any(char.IsAsciiLetterUpper) && value.Any(char.IsAsciiLetterLower))));
                if(keep) pos=stop; else Replace(j,stop,KeepMarkers(value,part=>Hidden(part,Mask)));
                continue;
            }
            if(!word.StartsWith('/') && Opaque(word)) {end=Math.Max(end,ChunkEnd(s,i)); Replace(i,end,Mask);}
            else if(word.Contains('/')) {var path=PathParts(word);if(path!=word) Replace(i,end,path);}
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
        while(begin.Success) {
            result.Append(text.AsSpan(pos,begin.Index-pos)).Append(Mask);
            pos=begin.Index+begin.Length;
            if(ends.TryGetValue(begin.Groups[1].Value,out var queue)) {
                while(queue.Count>0 && queue.Peek().Index<pos) queue.Dequeue();
                if(queue.TryDequeue(out var end)) {
                    pos=end.Index+end.Length; begin=Pem.Match(text,pos); continue;
                }
            }
            begin=Pem.Match(text,pos);
            int limit=begin.Success?begin.Index:text.Length;
            int newline=text.IndexOf('\n',pos,limit-pos);
            int headEnd=newline<0?limit:newline;
            if(!KeyBody(text[pos..headEnd])) result.Append(text.AsSpan(pos,headEnd-pos));
            pos=headEnd;
            while(pos<limit && text[pos]=='\n') {
                int next=text.IndexOf('\n',pos+1,limit-pos-1);
                if(next<0) next=limit;
                if(!KeyBody(text[(pos+1)..next])) break;
                pos=next;
            }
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

using System.Text;
using System.Text.RegularExpressions;

namespace ProjectManagement.Agent.Sync;

public static class ReportRedactor
{
    const string Mask = "[伏せ字]";
    static Regex Pattern(string pattern) => new(pattern, RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);
    static readonly Regex Controls = Pattern(@"[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufeff\u202a-\u202e\u2066-\u2069]");
    static readonly Regex Japanese = Pattern(@"[\p{IsHiragana}\p{IsKatakana}\p{IsCJKUnifiedIdeographs}々]");
    static readonly Regex Token = Pattern(@"(?:[a-zA-Z][a-zA-Z0-9+.-]*://|[a-zA-Z]:[/\\]|\\\\|~/)|_*APIキー|パスワード|暗証番号|秘密鍵|トークン|シークレット|アクセスキー|認証キー|[a-zA-Z0-9_./+\-]+");
    static readonly string[] Suffixes = "password passwd passphrase pwd secret token tokens apikey accesskey secretkey privatekey accountkey signingkey subscriptionkey encryptionkey credential credentials authorization cookie signature".Split();
    static readonly string[] Prefixes = "ghp_ gho_ ghs_ ghu_ ghr_ github_pat_ glpat- xoxb- xoxa- xoxp- xoxs- xapp- AKIA ASIA AIza ya29. sk- sk_live_ sk_test_ rk_live_ pk_live_ npm_ hf_ pypi- whsec_ SG. dop_v1_ doo_v1_ dor_v1_".Split();
    static readonly HashSet<string> Roots = new("Users home etc var tmp opt usr mnt srv root private Volumes Applications Library".Split());
    static readonly Regex Quantity = Pattern(@"^[0-9]+(,[0-9]{3})*(\.[0-9]+)?$");
    static readonly Regex Machine = Pattern(@"^(diff --git |@@ |[+]{3} |--- |[+-]\S|at \S+\(|File ""|[0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:|\[[0-9]{2}:[0-9]{2})");
    static readonly Regex Bullet = Pattern(@"^(#{1,6}\s|[-+*]\s|[0-9]+[.)]\s)");
    static readonly Regex Pem = Pattern(@"-----BEGIN ([A-Z0-9 ]*PRIVATE KEY( BLOCK)?)-----");
    static readonly Regex Base64Line = Pattern(@"^[A-Za-z0-9+/]+=*$");

    static readonly Regex Words = Pattern(@"[A-Z][a-z]+|[a-z]+|[A-Z]+");
    static bool Secret(string word)
    {
        if (word.Any(c => c > 127)) return true; // Token only matches the listed Japanese names.
        var name = string.Concat(word.Where(char.IsAsciiLetter)).ToLowerInvariant();
        return Words.Matches(word).Any(p=>p.Value.ToLowerInvariant() is "secret" or "password" or "token" or "credential") || name == "pass" || word.TrimEnd("0123456789".ToCharArray()).EndsWith("_pass", StringComparison.OrdinalIgnoreCase)
            || Suffixes.Any(suffix => name.EndsWith(suffix, StringComparison.Ordinal));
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
    static int Space(string s, int i) { while (At(s,i) is ' ' or '\t' or '　') i++; return i; }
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
        var rest=value[begin..]; int at=rest.LastIndexOf('@');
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
    static string Line(string s,string place)
    {
        var output=new StringBuilder(); int copy=0,pos=0;
        Dictionary<char,int>? lastClose=null;
        void Replace(int start,int end,string value) {output.Append(s.AsSpan(copy,start-copy)).Append(value); copy=pos=end;}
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
            bool url=word.EndsWith("://",StringComparison.Ordinal);
            bool local=word.StartsWith('/') && Roots.Contains(word.Split('/',3).ElementAtOrDefault(1)??"")
                || word=="\\\\" || word=="~/" || word.Length==3 && word[1]==':' || word.Equals("file://",StringComparison.OrdinalIgnoreCase);
            if(url || local)
            {
                int stop=end;
                while(stop<s.Length && (url && !local ? !char.IsWhiteSpace(s[stop]) && !Quote(s[stop]) && !"「」『』“”‘’".Contains(s[stop]) : !Starts(s,stop,Mask) && Ascii(s[stop]) && !"<>\"'\x60|".Contains(s[stop]))) stop++;
                while(stop>end && ".,)]}".Contains(s[stop-1]) && !s.AsSpan(i,stop-i).EndsWith(Mask,StringComparison.Ordinal)) stop--;
                if(local && Quote(At(s,i-1)) && Closing(s[i-1],i) is var close && close>=0) stop=close;
                Replace(i,stop,local?KeepMarkers(s[i..stop],part=>Hidden(part,place)):Url(s[i..stop])); continue;
            }
            bool auth=word.Equals("basic",StringComparison.OrdinalIgnoreCase)||word.Equals("bearer",StringComparison.OrdinalIgnoreCase);
            if(auth || Secret(word))
            {
                bool separated=word.StartsWith("--",StringComparison.Ordinal), grammatical=false;
                int j=end; char closing='\0'; List<(char Close,int Start)>? pairs=null;
                while(j<s.Length)
                {
                    if(Starts(s,j,Mask) || Starts(s,j,"（コード・ログ ")) break;
                    char c=s[j]; int particle=Particle(s,j);
                    if(particle>0) {grammatical=true; separated=true;j+=particle;continue;}
                    if(char.IsWhiteSpace(c)) {j++;continue;}
                    if(char.IsLetterOrDigit(c) || char.IsHighSurrogate(c) && Rune.TryGetRuneAt(s,j,out var rune) && Rune.IsLetterOrDigit(rune)) break;
                    separated=true;int pair=Open.IndexOf(c);if(pair<0) {closing='\0';pairs?.Clear();} else {closing=Close[pair]; pairs??=[]; if(!pairs.Any(p=>p.Close==closing)) pairs.Add((closing,j+1));} j++;
                }
                if(j>=2 && s.AsSpan(end,j-end).Contains("</",StringComparison.Ordinal)) {pos=j;continue;}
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
                bool keep=Quantity.IsMatch(value)||value.ToLowerInvariant() is "true" or "false" or "none" or "null"
                    || grammatical && value.All(char.IsAsciiLetterLower)
                    || auth && (value.Length<8 || !(Opaque(value)||Base64Line.IsMatch(value) && (value.Any(char.IsAsciiDigit) || value.AsSpan().IndexOfAny('+','/','=')>=0 || value.Skip(1).Any(char.IsAsciiLetterUpper) && value.Any(char.IsAsciiLetterLower))));
                if(keep) pos=stop; else Replace(j,stop,KeepMarkers(value,part=>Hidden(part,Mask)));
                continue;
            }
            if(!word.StartsWith('/') && Opaque(word)) {end=Math.Max(end,ChunkEnd(s,i)); Replace(i,end,Mask);}
            else if(word.Contains('/')) {var path=PathParts(word);if(path!=word) Replace(i,end,path);}
        }
        return output.Append(s.AsSpan(copy)).ToString();
    }
    static string Process(string input,string place,bool select)
    {
        var lines=Controls.Replace(input.ReplaceLineEndings("\n"),"").Split('\n');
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
            if(select) while(i<lines.Length && !omitted[i] && !Pem.IsMatch(lines[i].Trim()) && MachineLine(lines[i])) i++;
            if(i-start>=3) {run+=i-start;continue;}
            Flush();
            if(i>start) {while(start<i) output.Add(Line(lines[start++],place));continue;}
            var header=Pem.Match(lines[i].Trim());
            if(header.Success)
            {
                var line=lines[i++]; var marker=Pem.Match(line);
                var tail=line[(marker.Index+marker.Length)..];
                output.Add(Line(line[..marker.Index],place)+Mask+KeepMarkers(tail, part=>Hidden(part,"")));
                while(i<lines.Length && Base64Line.IsMatch(lines[i].Trim(' ','\t','>','"', '\''))) i++;
                string footer="-----END "+header.Groups[1].Value+"-----";
                if(i<lines.Length && lines[i].IndexOf(footer,StringComparison.Ordinal) is var at && at>=0) { var rest=KeepMarkers(lines[i][..at],part=>Hidden(part,""))+lines[i][(at+footer.Length)..]; if(rest.Length>0) output.Add(Line(rest,place)); i++; }
                continue;
            }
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

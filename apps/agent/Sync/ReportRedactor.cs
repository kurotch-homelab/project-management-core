using System.Text;
using System.Text.RegularExpressions;

namespace ProjectManagement.Agent.Sync;

public static class ReportRedactor
{
    const string Mask = "[伏せ字]";
    static Regex Pattern(string pattern) => new(pattern, RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);
    static readonly Regex Controls = Pattern(@"[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufeff\u202a-\u202e\u2066-\u2069]");
    static readonly Regex Japanese = Pattern(@"[\p{IsHiragana}\p{IsKatakana}\p{IsCJKUnifiedIdeographs}々]");
    static readonly Regex Token = Pattern(@"(?:[a-zA-Z][a-zA-Z0-9+.-]*://|[a-zA-Z]:[/\\]|\\\\|~/)|APIキー|パスワード|暗証番号|秘密鍵|トークン|シークレット|アクセスキー|認証キー|[a-zA-Z0-9_./+\-]+");
    static readonly string[] Suffixes = "password passwd passphrase pwd secret token tokens apikey accesskey secretkey privatekey accountkey signingkey subscriptionkey encryptionkey credential credentials authorization cookie signature".Split();
    static readonly string[] Prefixes = "ghp_ gho_ ghs_ ghu_ ghr_ github_pat_ glpat- xoxb- xoxa- xoxp- xoxs- xapp- AKIA ASIA AIza ya29. sk- sk_live_ sk_test_ rk_live_ pk_live_ npm_ hf_ pypi- whsec_ SG. dop_v1_ doo_v1_ dor_v1_".Split();
    static readonly HashSet<string> Roots = new("Users home etc var tmp opt usr mnt srv root private Volumes Applications Library".Split());
    static readonly Regex Quantity = Pattern(@"^[0-9]+(,[0-9]{3})*(\.[0-9]+)?$");
    static readonly Regex Machine = Pattern(@"^(diff --git |@@ |[+]{3} |--- |[+-]\S|at \S+\(|File ""|[0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:|\[[0-9]{2}:[0-9]{2})");
    static readonly Regex Bullet = Pattern(@"^(#{1,6}\s|[-+*]\s|[0-9]+[.)]\s)");
    static readonly Regex Pem = Pattern(@"^-----BEGIN ([A-Z0-9 ]*PRIVATE KEY( BLOCK)?)-----$");
    static readonly Regex Base64Line = Pattern(@"^[A-Za-z0-9+/]+=*$");

    static bool Secret(string word)
    {
        if (word.Any(c => c > 127)) return true; // Token only matches the listed Japanese names.
        var name = string.Concat(word.Where(char.IsAsciiLetter)).ToLowerInvariant();
        return name == "pass" || word.TrimEnd("0123456789".ToCharArray()).EndsWith("_pass", StringComparison.OrdinalIgnoreCase)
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
        while (Ascii(At(s,i)) && !"<>\"'\x60".Contains(At(s,i))) i++;
        while (i > start && ".,!?:)]}|;".Contains(s[i-1])) i--;
        return i;
    }

    static string Hidden(string value, string substitute)
    {
        if (value.Contains(Mask,StringComparison.Ordinal)) return string.Join(Mask,value.Split(Mask).Select(part => part.Length==0 ? "" : Hidden(part,substitute)));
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

    static string Url(string value)
    {
        int authority = value.IndexOf("://", StringComparison.Ordinal) + 3;
        int path = value.IndexOfAny(['/', '?', '#'], authority);
        if (path < 0) path = value.Length;
        int at = value.AsSpan(authority, path-authority).LastIndexOf('@');
        if (at >= 0) value = value[..authority] + value[(authority+at+1)..];
        int query = value.IndexOf('?');
        if (query < 0) return value;
        int hash = value.IndexOf('#', query);
        var parts = value[(query+1)..(hash < 0 ? value.Length : hash)].Split('&');
        return value[..(query+1)] + string.Join('&', parts.Select(p => p.IndexOf('=') is var eq && eq >= 0 ? p[..(eq+1)] : p))
            + (hash < 0 ? "" : value[hash..]);
    }

    static string Line(string s, string place)
    {
        var output = new StringBuilder(); int copy = 0, pos = 0; bool passwordCommand=false;
        void Replace(int start, int end, string value) { output.Append(s.AsSpan(copy,start-copy)).Append(value); copy=pos=end; }
        while (Token.Match(s,pos) is { Success: true } match)
        {
            int i=match.Index, end=i+match.Length; string word=match.Value;
            pos=end;
            if (At(s,i-1)=='<' && word.StartsWith('/')) continue;
            bool url = word.EndsWith("://", StringComparison.Ordinal);
            bool local = word.StartsWith('/') && Roots.Contains(word.Split('/',3).ElementAtOrDefault(1) ?? "")
                || word == "\\\\" || word == "~/" || word.Length==3 && word[1]==':' || word.Equals("file://",StringComparison.OrdinalIgnoreCase);
            if (url || local)
            {
                int stop=end;
                while (!Starts(s,stop,",/") && Ascii(At(s,stop)) && !"<>\"'\x60|".Contains(At(s,stop))) stop++;
                while(stop>end && ".,)]}".Contains(s[stop-1])) stop--;
                if (local && Quote(At(s,i-1)) && s.IndexOf(s[i-1],i) is var close && close>=0) stop=close;
                Replace(i,stop,local ? Hidden(s[i..stop],place) : Url(s[i..stop])); continue;
            }
            bool auth = word.Equals("Bearer",StringComparison.OrdinalIgnoreCase) || word.Equals("Basic",StringComparison.OrdinalIgnoreCase);
            if (word is "mysql" or "mysqldump" or "sshpass") passwordCommand=true;
            bool attached = passwordCommand && word.StartsWith("-p",StringComparison.Ordinal) && word.Length>2;
            bool option = attached || word is "-p" or "-a" or "-u" or "--user" || word.StartsWith("--",StringComparison.Ordinal) && Secret(word);
            if (Secret(word) || auth || option)
            {
                int j=end;
                if (Starts(s,j,"\\\"")) j+=2;
                if (Quote(At(s,j)) && At(s,i-1)==s[j]) j++;
                j=Space(s,j); char sep=At(s,j);
                if (attached) { j=i+2; sep='='; }
                else if (Starts(s,j,"value=")) { j+=6; sep='='; }
                else if (sep is '=' or ':' or '：' or '!' or 'は' or 'を' or 'が' or '>' or '「')
                { j++; while (At(s,j) is '=' or '>') j++; }
                else if (Starts(s,j,"is ")) j+=3;
                else if (!(j>end && (auth || option || word.Any(c=>c>127)))) j=-1;
                if(j>=0)
                {
                    j=Space(s,j);
                    while (At(s,j) is '[' or '(' or '{' && !Starts(s,j,Mask)) j++;
                    if (Starts(s,j,"\\\"")) j++;
                    if (Starts(s,j,Mask)) { pos=j+Mask.Length; continue; }
                    char quote=At(s,j); bool quoted=Quote(quote);
                    if(quoted) j++;
                    int close=quoted ? s.IndexOf(quote,j) : -1;
                    if (close<0 && Starts(s,j,Mask)) { pos=j+Mask.Length; continue; }
                    int stop=close<0 ? ChunkEnd(s,j) : close;
                    if (close>j && s[close-1]=='\\') stop--;
                    if(stop>j)
                    {
                        string value=s[j..stop];
                        if (value.Equals("Bearer",StringComparison.OrdinalIgnoreCase) || value.Equals("Basic",StringComparison.OrdinalIgnoreCase) || Secret(value) && Space(s,stop)<s.Length && At(s,Space(s,stop)) is ':' or '=') { pos=j; continue; }
                        bool keep=auth && (!value.Any(char.IsAsciiLetterOrDigit) || word.Equals("basic",StringComparison.OrdinalIgnoreCase) && !Base64Line.IsMatch(value)) || Quantity.IsMatch(value) || value.ToLowerInvariant() is "true" or "false" or "null" or "none"
                            || sep is not ('=' or ':' or '：') && value.All(char.IsAsciiLetterLower)
                            || word=="-p" && value.Split(':') is [var a,var b] && a.All(char.IsAsciiDigit) && b.All(char.IsAsciiDigit);
                        if (!keep) Replace(j,stop,Hidden(value,Mask));
                        else pos=stop;
                        continue;
                    }
                }
            }
            if (!word.StartsWith('/') && !Ascii(At(s,i-1)))
            {
                int tail=ChunkEnd(s,i);
                if(tail>end && !s.AsSpan(i,tail-i).ContainsAny(':','=') && Opaque(s[i..tail])) { Replace(i,tail,Mask); continue; }
            }
            if (!word.StartsWith('/') && Opaque(word))
            {
                while(At(s,end)=='=') end++;
                Replace(i,end,Mask);
            }
        }
        return output.Append(s.AsSpan(copy)).ToString();
    }

    static string Process(string input,string place,bool select)
    {
        var lines=Controls.Replace(input.ReplaceLineEndings("\n"),"").Split('\n');
        var omitted=new bool[lines.Length]; var next=new Dictionary<string,int>();
        var closes=new int[lines.Length]; Array.Fill(closes,-1);
        var pemEnds=new Dictionary<string,int>(); var keyEnd=new Dictionary<int,int>();
        for(int i=lines.Length-1;i>=0;i--)
        {
            var trimmed=lines[i].Trim();
            if(trimmed.StartsWith("-----END ",StringComparison.Ordinal)) pemEnds[trimmed]=i;
            else if(Pem.Match(trimmed) is {Success:true} header && pemEnds.TryGetValue("-----END "+header.Groups[1].Value+"-----",out int last)) keyEnd[i]=last;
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
                if(keyEnd.TryGetValue(i,out int last)) { output.Add(Mask); while(++i<last) if(Japanese.IsMatch(lines[i])) output.Add(Hidden(lines[i],Mask)); i++; continue; }
                string footer="-----END "+header.Groups[1].Value+"-----"; i++;
                while(i<lines.Length && Base64Line.IsMatch(lines[i].Trim())) i++;
                if(i<lines.Length && lines[i].Trim()==footer) i++;
                output.Add(Mask); continue;
            }
            output.Add(Line(lines[i++],place));
        }
        Flush(); return string.Join('\n',output);
    }

    static bool MachineLine(string line)
    {
        var text=line.Trim();
        return text.Length>0 && !Japanese.IsMatch(text) && !Bullet.IsMatch(text) && (Machine.IsMatch(text)
            || text.Count(c=>Ascii(c) && !char.IsAsciiLetterOrDigit(c))*4 >= text.Length);
    }

    public static string Inline(string text,string place) => Process(text,place,false);
    public static string Material(string text,string place) => Process(text,place,true);
}

using System.Text.Json;
using System.Text.RegularExpressions;
using ProjectManagement.Agent.Sync;

namespace DesktopChecks;

internal static partial class Program
{
    // An opt-in local check. Only aggregate counts leave memory.
    static void CountJapaneseLines()
    {
        var japan = new Regex(@"[\p{IsHiragana}\p{IsKatakana}\p{IsCJKUnifiedIdeographs}々]", RegexOptions.NonBacktracking);
        var fence = new Regex(@"^\s*([\x60]{3,}|~{3,})([^\x60~]*)$", RegexOptions.NonBacktracking);
        foreach (string source in new[] { "claude", "codex" })
        {
            int count=0, lines=0, lost=0;
            var seen=new HashSet<string>();
            string root=ActivityCollector.Root(source);
            var cutoff=DateTime.UtcNow.AddDays(-30);
            if (Directory.Exists(root)) foreach (string path in Directory.EnumerateFiles(root, "*.jsonl", new EnumerationOptions {
                RecurseSubdirectories=true, IgnoreInaccessible=true, AttributesToSkip=FileAttributes.ReparsePoint }))
            {
                if(File.GetLastWriteTimeUtc(path)<cutoff) continue;
                using var stream=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete);
                using var reader=new StreamReader(stream);
                while(reader.ReadLine() is {} line)
                {
                    try
                    {
                        using var doc=JsonDocument.Parse(line);
                        var record=doc.RootElement;
                        if(record.ValueKind!=JsonValueKind.Object || !record.TryGetProperty("timestamp",out var stamp) ||
                            !stamp.TryGetDateTimeOffset(out var at) || at.UtcDateTime<cutoff ||
                            ReportMaterials.Extract(source,record) is not {} item || !seen.Add(item.Id)) continue;
                        count++;
                        var input=item.Text.ReplaceLineEndings("\n").Split('\n');
                        var output=ReportRedactor.Material(item.Text,"場所").Split('\n'); int pos=0;
                        for(int i=0;i<input.Length;i++)
                        {
                            var mark=fence.Match(input[i]);
                            if(mark.Success)
                            {
                                int close=Array.FindIndex(input,i+1,x=>x.Trim()==mark.Groups[1].Value);
                                if(close>=0) i=close;
                                continue;
                            }
                            var letters=string.Concat(japan.Matches(input[i]).Select(m=>m.Value));
                            if(letters.Length==0) continue;
                            lines++;
                            int match=Array.FindIndex(output,pos,x=>{
                                int j=0;foreach(char c in x) if(c==letters[j] && ++j==letters.Length)return true;
                                return false;
                            });
                            if(match<0) lost++; else pos=match+1;
                        }
                    }
                    catch(JsonException) { }
                }
            }
            Console.WriteLine($"{source} materials={count} JapaneseLines={lines} missing={lost}");
            if(lost>0) Environment.ExitCode=1;
        }
    }
}

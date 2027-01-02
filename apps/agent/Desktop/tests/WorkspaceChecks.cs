using ProjectManagement.Agent.Sync;
using ProjectManagement.Agent.Platform;
using System.Diagnostics;
using System.Text.Json;

namespace DesktopChecks;

internal static partial class Program
{
    sealed class CommitHub : HttpMessageHandler
    {
        public int Batches;
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            using var doc = JsonDocument.Parse(await request.Content!.ReadAsStreamAsync(token));
            var entry = doc.RootElement.GetProperty("items").EnumerateArray().Single();
            Check(entry.GetProperty("kind").GetString() == "commit" && entry.GetProperty("text").GetString() == "Synthetic work",
                "Use only the configured author's subject");
            Batches++;
            return new(System.Net.HttpStatusCode.OK)
            {
                Content = System.Net.Http.Json.JsonContent.Create(new
                {
                    protocolVersion = 2,
                    deviceId = "fixture",
                    accepted = new[] { entry.GetProperty("materialId").GetString() }
                })
            };
        }
    }
    static async Task WorkspaceChecks()
    {
        var temp = Directory.CreateTempSubdirectory("agent-repository-");
        try
        {
            var cwd = Directory.CreateDirectory(Path.Combine(temp.FullName, "repo")).FullName;
            void Git(params string[] args)
            {
                var start = new ProcessStartInfo("git") { WorkingDirectory = cwd, UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true, RedirectStandardOutput = true };
                start.Environment["GIT_CONFIG_NOSYSTEM"] = "1";
                start.Environment["GIT_CONFIG_GLOBAL"] = Path.Combine(temp.FullName, "no-global");
                foreach (var a in args) start.ArgumentList.Add(a);
                using var p = Process.Start(start)!; p.WaitForExit(); Check(p.ExitCode == 0, "Synthetic repository setup");
            }
            Git("init", "-q"); Git("config", "user.name", "Example"); Git("config", "user.email", "example@example.test");
            Check(ActivityCollector.WorkspaceName(cwd) == "repo", "Git repository with no remote uses folder name");
            Git("remote", "add", "origin", "C:/Users/example/local.git");
            Check(ActivityCollector.WorkspaceName(cwd) == "repo", "Local remote never exposes its path");
            Git("remote", "set-url", "origin", "git@example.test:group/project.git");
            Check(ActivityCollector.WorkspaceName(cwd) == "example.test/group/project", "SSH shorthand is recognized");
            Git("remote", "set-url", "origin", "https://example-user:example-secret@EXAMPLE.test/Group/Project.git");
            Git("commit", "--allow-empty", "-qm", "Synthetic work"); var linked = Path.Combine(temp.FullName, "linked");
            Git("worktree", "add", "-q", "--detach", linked);
            Git("commit", "--allow-empty", "--author=Other <other@example.test>", "-qm", "Other work");
            Check(ActivityCollector.WorkspaceName(cwd) == "example.test/group/project" &&
                ActivityCollector.WorkspaceName(linked) == "example.test/group/project", "Worktrees resolve to the origin without credentials");
            var log = Directory.CreateDirectory(Path.Combine(temp.FullName, "codex")).FullName;
            var file = Path.Combine(log, "rollout-example.jsonl");
            string Record(int at, string type, object payload) => JsonSerializer.Serialize(new { timestamp = DateTimeOffset.UnixEpoch.AddSeconds(at), type, payload });
            File.WriteAllLines(file, [
                Record(10,"session_meta",new{id="s",cwd}),
                Record(200,"response_item",new{type="function_call",call_id="active",name="example"}),
                Record(700,"response_item",new{type="function_call_output",call_id="active",output="example-private-text"}),
                Record(800,"response_item",new{type="function_call",call_id="human",name="functions.request_user_input"}),
                Record(1000,"response_item",new{type="function_call_output",call_id="human"}),
                Record(1200,"response_item",new{type="function_call",call_id="unfinished",name="example"}),
                Record(2000,"event_msg",new{type="user_message"})]);
            using var hub = new CommitHub(); using var http = new HttpClient(hub); var vault = new FakePlatform();
            await vault.SaveAsync("fixture", "example-secret", default);
            using var p = new DeviceProfile(temp.FullName, new Uri("https://example.test"), http, vault);
            p.Set("device", "fixture"); p.Set("vault", "fixture");
            var c = new ActivityCollector(p, FileIdentity.FromHandle); c.Collect("codex", log, 100, 1500, default);
            var spans = p.Rows("SELECT s,e FROM spans ORDER BY s");
            Check(spans.Count == 4 && spans[0].SequenceEqual(new[] { "200", "701" }) &&
                spans[1].SequenceEqual(new[] { "800", "801" }) && spans[2].SequenceEqual(new[] { "1000", "1001" })
                && spans[3].SequenceEqual(new[] { "1200", "1201" }), "Completed tool time, human wait, unfinished start, future timestamp");
            File.WriteAllText(file, "invalid\n" + Record(300, "session_meta", new { id = "s", cwd }) + "\n");
            c.Collect("codex", log, 100, 1500, default); Check(p.Rows("SELECT 1 FROM seen WHERE t=300").Count == 1, "Truncated file is reconsidered");
            var materials = new ReportMaterials(p, c, FileIdentity.FromHandle);
            await materials.Commits(0, default); Check(hub.Batches == 0, "Unapproved commit subjects stay local");
            p.Run("UPDATE places SET enabled=2"); await materials.Commits(0, default); await materials.Commits(0, default);
            Check(hub.Batches == 1, "A commit is acknowledged once");
        }
        finally
        {
            foreach (var file in temp.EnumerateFiles("*", SearchOption.AllDirectories)) file.IsReadOnly = false;
            temp.Delete(true);
        }
    }
}

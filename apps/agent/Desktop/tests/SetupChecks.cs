using Avalonia;
using Avalonia.Controls;
using Avalonia.Headless;
using Avalonia.Styling;
using Avalonia.VisualTree;
using ProjectManagement.Agent.Desktop;
using ProjectManagement.Agent.Sync;
using System.Text.Json;

namespace DesktopChecks;

internal static partial class Program
{
    static async Task SetupChecks(string output, string state, bool dark)
    {
        Directory.CreateDirectory(output);
        using var session = HeadlessUnitTestSession.StartNew(typeof(TestApp));
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(40));
        await session.Dispatch(async () =>
        {
            {
                var temp = Directory.CreateTempSubdirectory("agent-setup-");
                try
                {
                    var origin = new Uri("https://example.test"); File.WriteAllText(Path.Combine(temp.FullName, "origin"), origin.AbsoluteUri);
                    using var http = new HttpClient();
                    using (var p = new DeviceProfile(temp.FullName, origin, http, new FakePlatform()))
                    {
                        if (state != "registration")
                        {
                            p.Set("device", "example-device"); p.Set("name", "作業端末"); p.Set("claude", "on"); p.Set("since", "2026-02-01");
                            p.Set("lastSync", "2026-02-16 10:15");
                            for (int i = 1; i <= 100; i++)
                            {
                                var label = "作業場所 " + i.ToString("D3"); p.Run("INSERT INTO places VALUES($p0,$p1,$p2)", label, label, i % 3 == 0 ? 1 : 0);
                                p.Run("INSERT INTO seen VALUES($p0,'claude',$p0,1771200000)", label);
                            }
                            if (state != "workspaces") p.Set("placesReviewed", "1");
                            if (state == "problem") p.Set("expired", "1");
                        }
                    }
                    var w = new DeviceWindow(temp.FullName, new FakePlatform(), _ => Task.FromResult(new[] { new CliState("claude", true, true, ""), new CliState("codex", true, false, "") }))
                    {
                        Width = 580,
                        Height = 900,
                        RequestedThemeVariant = dark ? ThemeVariant.Dark : ThemeVariant.Light
                    };
                    try
                    {
                        w.Show(); var all = w.GetVisualDescendants().OfType<TextBox>().ToList();
                        if (state == "registration") Check(!all.Any(b => b.Watermark == "作業場所を検索" && b.IsEffectivelyVisible), "Registration gates later fields");
                        using var image = w.CaptureRenderedFrame() ?? throw new IOException();
                        image.Save(Path.Combine(output, state + (dark ? "-dark" : "-light") + ".png"));
                        if (state == "workspaces")
                        {
                            w.Width=340;
                            var limits=w.GetVisualDescendants().OfType<Expander>().Single(e=>e.Header?.ToString()=="伏せ字の対象と限界");
                            var toggle=limits.GetVisualDescendants().OfType<Avalonia.Controls.Primitives.ToggleButton>().First();
                            toggle.Focus(); Press(w,Avalonia.Input.PhysicalKey.Space);
                            Check(limits.IsExpanded && limits.Content is TextBlock { Text: { } guide } && guide.Contains("Token: Done") && guide.Contains(ProjectManagement.Agent.Contracts.DeviceLabels.Label("time")) && guide.Contains(ProjectManagement.Agent.Contracts.DeviceLabels.Label("removeMaterials")), "Workspace shows the shared redaction limits from the keyboard");
                            Press(w,Avalonia.Input.PhysicalKey.Space);
                            var search = all.Single(b => b.Watermark == "作業場所を検索"); search.Text = "100";
                            await Until(() => w.GetVisualDescendants().OfType<TextBox>().Any(x => x.Text == "作業場所 100"));
                        }
                    }
                    finally { await w.Finish(); }
                }
                finally { temp.Delete(true); }
            }
            return true;
        }, limit.Token);
    }
    static void OutputChecks()
    {
        var allowed = new ReportCommand.Output("claude");
        allowed.Accept("""{"type":"system","subtype":"init","tools":[],"mcp_servers":[],"plugins":["example"],"agents":["example"]}""");
        allowed.Accept("""{"type":"result","subtype":"success","is_error":false,"result":"<REPORT>"}""");
        Check(allowed.Result() == "<REPORT>", "Validated Claude result");
        foreach (var json in new[]{"""{"type":"system","subtype":"init","tools":["example"],"mcp_servers":[]}""",
            """{"type":"system","subtype":"init","tools":[],"mcp_servers":["example"]}""", """{"type":"result","subtype":"success"}"""})
        {
            try { new ReportCommand.Output("claude").Accept(json); throw new Exception("Unexpected init accepted"); } catch (InvalidDataException) { }
        }
        foreach (var k in new[] { "command_execution", "mcp_tool_call", "file_change", "future_kind" })
        {
            var c = new ReportCommand.Output("codex");
            try { c.Accept(JsonSerializer.Serialize(new { type = "item.started", item = new { type = k } })); throw new Exception("Unexpected item accepted"); } catch (InvalidDataException) { }
        }
        foreach (var (message, expected) in new[] { ("unauthorized", "notSignedIn"), ("usage limit reached", "limitReached"), ("invalid option", "failed") })
        {
            try
            {
                new ReportCommand.Output("codex").Accept(JsonSerializer.Serialize(new { type = "turn.failed", error = new { message } }));
                throw new Exception("Unexpected successful result");
            }
            catch (ReportError error) { Check(error.Code == expected, "Provider failure classification"); }
        }
        var ok = new ReportCommand.Output("codex");
        foreach (var kind in new[] { "reasoning", "error", "agent_message" }) ok.Accept(JsonSerializer.Serialize(new { type = "item.completed", item = new { type = kind, text = "<REPORT>" } }));
        ok.Accept("""{"type":"turn.completed"}"""); Check(ok.Result() == "<REPORT>", "Validated Codex result");
    }
}

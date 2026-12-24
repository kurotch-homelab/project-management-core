using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Controls.Primitives;
using Avalonia.Input;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Platform.Storage;
using ProjectManagement.Agent.Contracts;

namespace ProjectManagement.Agent.Desktop;

internal sealed class SettingsWindow : Window
{
    private readonly Resident host;
    private readonly TextBlock status = Text(), message = Text(), input = Text();
    private readonly Dictionary<AgentCommand, Button> actions = [];
    private readonly Button clear, login;
    private bool exiting;

    private static TextBlock Text() => new() { TextWrapping = TextWrapping.Wrap };
    private static Button ActionButton(string label, Func<Task> action)
    {
        var button = new Button { Content = label, HorizontalAlignment = HorizontalAlignment.Stretch };
        button.Click += async (_, _) => await action();
        return button;
    }

    internal SettingsWindow(Resident host, bool demo, Func<Task> quit)
    {
        this.host = host;
        Title = demo ? "同期設定（ローカル試験）" : "同期設定";
        Width = 420;
        Height = 620;
        MinWidth = 250;
        MinHeight = 200;
        var panel = new StackPanel { Spacing = 8, Margin = new Thickness(16) };
        panel.Children.Add(status);
        AutomationProperties.SetName(status, "同期状態");
        panel.Children.Add(message);
        foreach (var action in AgentMenu.Actions(host.Snapshot))
        {
            if (action.Command == AgentCommand.ShowStatus) continue;
            var button = ActionButton(action.Label, () => host.CommandAsync(action.Command));
            actions.Add(action.Command, button);
            panel.Children.Add(button);
        }
        panel.Children.Add(input);
        var choose = ActionButton("入力ファイルを選ぶ", PickAsync);
        clear = ActionButton("入力元の許可を解除", () => host.SelectAsync(null));
        login = ActionButton("", () => host.SetLoginAsync(!host.LoginEnabled));
        panel.Children.Add(choose);
        panel.Children.Add(clear);
        panel.Children.Add(login);
        panel.Children.Add(ActionButton("設定を閉じる", () => { Close(); return Task.CompletedTask; }));
        panel.Children.Add(ActionButton("終了", quit));
        Content = new ScrollViewer { Content = panel, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled };
        Closing += (_, args) =>
        {
            if (exiting) return;
            args.Cancel = true;
            Hide();
        };
        KeyDown += (_, args) =>
        {
            if (args.Key == Key.Escape) { Close(); args.Handled = true; }
        };
        host.Changed += Refresh;
        Refresh();
    }

    private async Task PickAsync()
    {
        try
        {
            var picked = await StorageProvider.OpenFilePickerAsync(new FilePickerOpenOptions
            {
                Title = "許可する入力ファイルを選択",
                AllowMultiple = false,
                FileTypeFilter = [new FilePickerFileType("作業記録") { Patterns = ["*.activity"] }]
            });
            if (picked.Count == 0) return;
            using var file = picked[0];
            var path = file.TryGetLocalPath();
            if (path != null) await host.SelectAsync(path);
            else message.Text = "この端末上のファイルを選んでください。";
        }
        catch (Exception) { message.Text = "入力ファイルを選択できませんでした。"; }
    }

    internal void Finish()
    {
        exiting = true;
        host.Changed -= Refresh;
        Close();
    }

    private void Refresh()
    {
        status.Text = AgentMenu.StatusText(host.Snapshot);
        message.Text = host.Message;
        message.IsVisible = host.Message.Length > 0;
        input.Text = host.Selected ? "入力元を1件許可済み" : "入力元は未選択";
        clear.IsEnabled = host.Selected;
        login.Content = host.LoginEnabled ? "ログイン時起動を無効にする" : "ログイン時起動を有効にする";
        foreach (var action in AgentMenu.Actions(host.Snapshot))
            if (actions.TryGetValue(action.Command, out var button))
            {
                button.Content = action.Label;
                button.IsEnabled = action.Enabled;
            }
    }
}

using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Controls.Primitives;
using Avalonia.Input;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Platform.Storage;
using ProjectManagement.Agent.Contracts;
using ProjectManagement.Agent.Platform;

namespace ProjectManagement.Agent.Desktop;

internal sealed class SettingsWindow : Window
{
    private readonly Resident host;
    private readonly TextBlock status = Text(), message = Text(), input = Text();
    private readonly Dictionary<AgentCommand, Button> actions = [];
    private readonly Button choose, clear, login;
    private readonly TextBlock loginStatus = Text();
    private readonly LoginMode mode;
    private readonly Func<FilePickerOpenOptions, Task<IReadOnlyList<IStorageFile>>> openPicker;
    private readonly TextBlock pickerWarning = Text();
    private bool exiting;

    private static TextBlock Text() => new() { TextWrapping = TextWrapping.Wrap };
    private static Button ActionButton(string label, Func<Task> action)
    {
        var button = new Button { Content = label, HorizontalAlignment = HorizontalAlignment.Stretch };
        button.Click += async (_, _) => await action();
        return button;
    }

    internal SettingsWindow(Resident host, bool demo, Func<Task> quit,
        Func<FilePickerOpenOptions, Task<IReadOnlyList<IStorageFile>>>? openPicker = null, Func<Task>? removeLocal = null)
    {
        this.host = host;
        mode = demo ? LoginMode.Demo : LoginMode.Normal;
        this.openPicker = openPicker ?? (options => StorageProvider.OpenFilePickerAsync(options));
        Title = demo ? "案件管理（ローカル試験）" : "案件管理";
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
        choose = ActionButton("入力ファイルを選ぶ", PickAsync);
        clear = ActionButton("入力元の許可を解除", () => host.SelectAsync(null));
        login = ActionButton("", () => host.NextLogin == null ? host.RefreshLoginAsync() : host.SetLoginAsync(host.NextLogin != mode));
        pickerWarning.IsVisible = false;
        pickerWarning.Focusable = true;
        panel.Children.Add(pickerWarning);
        panel.Children.Add(choose);
        panel.Children.Add(clear);
        panel.Children.Add(loginStatus);
        panel.Children.Add(login);
        panel.Children.Add(ActionButton("設定を閉じる", () => { Close(); return Task.CompletedTask; }));
        panel.Children.Add(ActionButton("終了", quit));
        if (removeLocal != null) panel.Children.Add(new RemovalPrompt(removeLocal));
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
            var picked = await openPicker(new FilePickerOpenOptions
            {
                Title = "許可する入力ファイルを選択",
                AllowMultiple = false,
                FileTypeFilter = [new FilePickerFileType("作業記録") { Patterns = ["*.activity"] }]
            });
            if (picked.Count == 0) return;
            using var file = picked[0];
            var path = file.TryGetLocalPath();
            if (path == null) ShowPickerWarning("この端末上のファイルを選んでください。");
            else
            {
                pickerWarning.IsVisible = false;
                await host.SelectAsync(path);
            }
        }
        catch (Exception) { ShowPickerWarning("入力ファイルを選択できませんでした。"); }
    }

    private void ShowPickerWarning(string text)
    {
        pickerWarning.Text = text;
        pickerWarning.IsVisible = true;
        pickerWarning.Focus();
        Avalonia.Threading.Dispatcher.UIThread.Post(() => pickerWarning.BringIntoView(),
            Avalonia.Threading.DispatcherPriority.Loaded);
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
        message.IsVisible = message.Text.Length > 0;
        input.Text = host.Removing ? "入力を停止し、許可を削除中" :
            host.RemovalPending ? "入力は停止中・許可解除が未完了" :
            host.Selected ? "入力元を1件許可済み" : "入力元は未選択";
        choose.IsEnabled = !host.RemovalPending;
        clear.Content = host.RemovalPending ? "許可の削除を再試行" : "入力元の許可を解除";
        clear.IsEnabled = host.CanRemove && !host.Removing;
        loginStatus.Text = host.NextLogin switch
        {
            LoginMode.Off => "次回ログイン時は起動しません",
            LoginMode.Normal => "次回ログイン時は通常モードで起動",
            LoginMode.Demo => "次回ログイン時は試験モードで起動",
            LoginMode.Conflict => "起動設定が重複しています。使用するモードで設定してください。",
            LoginMode.Invalid => "保存済みの起動設定を確認できません。使用するモードで設定してください。",
            _ => "次回ログイン時の起動設定を取得できません"
        };
        login.IsEnabled = !host.ChangingLogin;
        login.Content = host.NextLogin switch
        {
            null => "ログイン時起動を再確認",
            var next when next == mode => "ログイン時起動を無効にする",
            _ => mode == LoginMode.Demo ? "試験モードで起動する" : "通常モードで起動する"
        };
        foreach (var action in AgentMenu.Actions(host.Snapshot))
            if (actions.TryGetValue(action.Command, out var button))
            {
                button.Content = action.Label;
                button.IsEnabled = action.Enabled;
            }
    }
}

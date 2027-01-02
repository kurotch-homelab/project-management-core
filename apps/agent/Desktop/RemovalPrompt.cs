using Avalonia.Controls;

namespace ProjectManagement.Agent.Desktop;

internal sealed class RemovalPrompt : StackPanel
{
    internal RemovalPrompt(Func<Task> removeLocal)
    {
        var confirm = new StackPanel { Spacing = 6, IsVisible = false };
        var remove = new Button { Content = "この端末の登録と記録を消す" };
        remove.Click += (_, _) => confirm.IsVisible = true;
        confirm.Children.Add(new TextBlock { TextWrapping = Avalonia.Media.TextWrapping.Wrap,
            Text = "未送信の記録、資格情報、ログイン時起動の設定をこのPCから消して終了します。Web の「端末」でもこの端末を取り消してください。" });
        var accept = new Button { Content = "消して終了" };
        accept.Click += async (_, _) => { accept.IsEnabled = false; await removeLocal(); };
        var cancel = new Button { Content = "キャンセル" };
        cancel.Click += (_, _) => confirm.IsVisible = false;
        confirm.Children.Add(accept); confirm.Children.Add(cancel);
        Children.Add(remove); Children.Add(confirm);
    }
}

using Avalonia.Controls;
using ProjectManagement.Agent.Contracts;

namespace ProjectManagement.Agent.Desktop;

internal sealed class ResidentMenu : NativeMenu
{
    private readonly Dictionary<AgentCommand, NativeMenuItem> items = [];

    internal ResidentMenu(Resident host, Action show, Func<Task> quit)
    {
        foreach (var action in AgentMenu.Actions(host.Snapshot))
        {
            var item = new NativeMenuItem(action.Label);
            item.Click += async (_, _) =>
            {
                if (action.Command == AgentCommand.ShowStatus) show();
                else
                {
                    await host.CommandAsync(action.Command);
                    if (host.Message.Length != 0) show();
                }
            };
            items.Add(action.Command, item);
            Items.Add(item);
        }
        Items.Add(new NativeMenuItemSeparator());
        var open = new NativeMenuItem("設定を開く");
        open.Click += (_, _) => show();
        var exit = new NativeMenuItem("終了");
        exit.Click += async (_, _) => await quit();
        Items.Add(open);
        Items.Add(exit);
        Refresh(host.Snapshot);
    }

    internal void Refresh(SyncSnapshot state)
    {
        foreach (var action in AgentMenu.Actions(state))
        {
            items[action.Command].Header = action.Label;
            items[action.Command].IsEnabled = action.Enabled;
        }
    }
}

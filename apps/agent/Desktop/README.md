# 端末の常駐メニュー

.NET 10 の共通アプリを macOS のメニューバーと Windows の通知領域から操作する。設定はキーボードからも操作できる。設定を閉じるか Esc を押すとウィンドウを隠し、「終了」で通信を取り消してファイルを解放する。

[同期 v1](../../../packages/protocol/README.md) の登録済み端末用 API を使う。通常起動では登録方式が未設定であることを表示する。「Web を開く」はローカルの本体（ポート 3000）を開く。試験モードは専用の保管領域と固定の架空端末を使い、登録操作で試験用資格情報を OS の保管先へ保存する。試験用 hub は IPv4 ループバックのポート 43127 で動作する。いずれも送信時のプロキシとリダイレクトを無効にする。

## 入力と保存

入力元は初期状態で空。ファイル選択で許可した追記型の `.activity` ファイルを、実行中のタイマーが5秒ごとに確認する。この入力形式は合成データの動作確認用で、1行は UTC 秒のタイムスタンプ20文字と LF の21バイト。未完の末尾行は次回に回す。1回の読み取りは128件まで。読み取り時に同じハンドルでファイルの識別子を照合し、差し替えられていたら再選択を求める。許可解除後は入力元を開かない。既にキューにある未送信イベントは保持する。

Windows は Credential Manager の汎用資格情報、macOS はログインユーザーの Keychain を使用する。入力元のパスと選択時の識別子は、端末資格情報とは別の保管項目に置く。キューには既存の同期処理がイベントと読み取り位置を記録する。登録中に鍵の保存に失敗した場合は、保管先を利用できる状態に戻してから再登録する。ログイン時起動は明示操作で設定し、Windows は現在のユーザーの Run 値、macOS はユーザーの LaunchAgent を使う。

## Linux で再現する

.NET 10 SDK と、同期仕様の検証用にルート指定の Node.js・npm を用意し、ルートで実行する。

```sh
sh packages/protocol/verify.sh
dotnet build apps/agent/Contracts/tests/MenuChecks.csproj -c Release --warnaserror
dotnet run --project apps/agent/Contracts/tests/MenuChecks.csproj -c Release --no-build
dotnet build apps/agent/Sync/tests/SyncChecks.csproj -c Release --warnaserror
dotnet run --project apps/agent/Sync/tests/SyncChecks.csproj -c Release --no-build
dotnet build apps/agent/Desktop/tests/DesktopChecks.csproj -c Release --warnaserror
dotnet run --project apps/agent/Desktop/tests/DesktopChecks.csproj -c Release --no-build
dotnet publish apps/agent/Desktop/Agent.Desktop.csproj -c Release -r osx-arm64 --self-contained false
dotnet publish apps/agent/Desktop/Agent.Desktop.csproj -c Release -r osx-x64 --self-contained false
dotnet publish apps/agent/Desktop/Agent.Desktop.csproj -c Release -r win-x64 --self-contained false
```

DesktopChecks は OS 境界をメモリー上の実装に置き換え、一時ディレクトリとランダムなループバックポートを使う。鍵の保存失敗、未許可入力、2件受領後の切断・再起動、停止中の再送、ファイルの差し替えと再選択、許可解除、二重起動、ログイン時起動とブラウザーの呼び出しを検証する。Avalonia Headless で幅280の設定を開き、キーボード操作、非表示中の同期、送信中の終了を確認する。Contracts と Sync の試験は UI をロードせず実行できる。

## macOS・Windows の実機で再現する

対象アーキテクチャの .NET 10 ランタイムと、使い捨ての試験用 OS アカウントを用意する。次の手順は、ネイティブの保管先、メニュー、ブラウザー、ログイン時起動を実機で検証するためのもの。

1. 上記の publish 出力を固定の試験用フォルダーに置く。SDK のある端末上で `dotnet run --project apps/agent/Desktop/tests/DesktopChecks.csproj -c Release -- --hub` を起動する。この hub は同じ端末で動かし、試験中は起動を維持する。受領内容はプロセス内に保持する。
2. publish 出力の `Agent.Desktop`（Windows は `Agent.Desktop.exe`）を `--demo` 付きで起動する。常駐メニューの「同期状態を確認」から設定を開く。「端末を登録」で停止中になり、未送信0件であることを確認する。
3. 架空の `sample.activity` を UTF-8（BOM なし）、LF で作り、`2025-12-01T01:00:00Z` と末尾の改行を書き込む。これを選択して「同期を開始」。最終同期を確認し、設定を閉じてもアイコンが残ることを確認する。「Web を開く」でローカル試験ページが開く。
4. 同じ引数で再起動を試み、2つ目が同期を開始しないことを確認する。元のアプリで停止し、同じパスに新しいファイルを置く。停止中は再送できず、再開しても新しいファイルは再選択するまで取り込まれない。スリープ直前に架空の記録を追加し、復帰後に差分だけが反映されることも確認する。
5. 試験用ファイルの読み取り許可を取り消す。パスを含まないエラーが出て、許可を戻すと同じ位置から読めることを確認する。切断と重複排除は、上記 DesktopChecks のローカル hub で再現できる。設定を開き直し、Tab、Space、Esc と狭い幅で操作する。
6. 試験アカウントでログイン時起動を有効にしてログインし直し、設定を開かず常駐が始まることを確認する。無効に戻し、「終了」でアイコンが消えることを確認する。試験後に hub を終了し、使い捨てアカウントを破棄する。

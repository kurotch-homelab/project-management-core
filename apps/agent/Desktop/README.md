# 端末の常駐メニュー

.NET 10 の共通アプリを macOS のメニューバーと Windows の通知領域から操作する。設定はキーボードからも操作できる。設定を閉じるか Esc を押すとウィンドウを隠し、「終了」で通信を取り消してファイルを解放する。

接続先の HTTPS オリジン、端末名、Web で発行した登録コードを入力する。接続先の初期値はビルド時に `-p:AgentHubOrigin=https://example.test` で指定できる。資格情報は Windows の資格情報マネージャーまたは macOS のキーチェーンに保存される。登録コードは再入力でき、同じコードの再試行は同じ資格情報を使う。証明書は OS の信頼設定で検証する。接続先ごとに許可・読み取り位置・未送信区間を分ける。

Claude Code と Codex のログは種類ごとに選ぶ。開始日の初期値は今月1日。同じ作業場所の60秒以内の観測をつなぎ、ツールは開始と結果がそろった区間を加える。通常は30秒ごとに確認する。ネットワークエラー時は送信間隔を最大15分まで延ばす。OSの通知やスリープ復帰後に再試行する。時刻同期が送る内容は UTC の開始・終了、承認した作業場所名と同期用識別子。作業場所は初期状態ではすべて送信対象外となる。

「時間と報告書の素材」では、許可した場所の依頼、報告、本人のコミット件名を伏せ字処理後に別の API へ送る。「時間だけ」では文章を送らない。素材の本文を端末のキューに複製せず、元のログを再読して受領位置を復元する。送信済みの素材は Web から削除できる。CLI の検出・ログイン状態は設定画面で確認できる。生成は初期状態でオフ。ログイン済みの Claude Code または Codex を選び、必要ならモデルを指定する。起動ごとに対応するオプションを確認し、生成時の JSONL を検査する。Claude Code は初期化時のツール・MCP サーバーが空であることを確認する（管理対象フックは組織の設定に従う）。Codex は文章・推論・警告以外の項目を検出すると停止する。検査を通った文章だけを下書きに使う。

Windows は Velopack でインストールした配布物に HTTPS の `AgentUpdateFeed` が指定されたときに更新を確認する。macOS はアプリバンドルの `Contents/Frameworks/Sparkle.framework`、Info.plist の `SUFeedURL`、署名検証用の配布設定を用意する。どちらも配布設定が空のときは更新操作を表示しない。

送信許可を変更すると進行中の同期を止め、サーバーの受領位置を確認してから許可された区間に番号を付け直す。時間と素材は独立して送る。素材の一部が拒否された場合は原因の項目を分け、その件数を表示する。再試行の日時を指定された場合はその日時まで待つ。

## 実サーバーとの結合試験

リポジトリのルートで `npm run pretypecheck` と `npx tsc -b apps/server` を実行する。`dotnet publish apps/agent/Desktop -c Release -r win-x64 -p:AgentFixtureMode=true -o <試験版の出力先>` で試験版を作る。ループバックの一時 PostgreSQL にデータベースを作成できる接続 URL を用意し、`node apps/agent/Desktop/tests/server-integration.mjs <試験版の実行ファイル> <接続URL>` を実行する。登録から候補の確認、素材の再送、生成結果の下書き保存、取り消しまでを架空のデータで確認する。既定は模擬 CLI を使う。実際の CLI で確認するときは最後の引数に `claude` または `codex` を指定する。架空の二案件についてサーバーが作った指示文を送り、案件ごとの下書きが保存されたことを照合する。

## v1 の模擬入力

`--demo` は専用の保管領域と架空端末を使う既存の試験モード。試験用 hub は IPv4 ループバックのポート 43127 で動作する。以下はこのモードの手順。

## 入力と保存

入力元は初期状態で空。ファイル選択で許可した追記型の `.activity` ファイルを、実行中のタイマーが5秒ごとに確認する。この入力形式は合成データの動作確認用で、1行は UTC 秒のタイムスタンプ20文字と LF の21バイト。未完の末尾行は次回に回す。1回の読み取りは128件まで。読み取り時に同じハンドルでファイルの識別子を照合し、差し替えられていたら再選択を求める。許可解除が完了した入力元は、再選択まで開かない。既にキューにある未送信イベントは保持する。

許可解除を押すと、読み取り中の処理を取り消し、新たな入力を停止する。使用中の許可には、パスや識別子を含まない空のマーカーを端末状態ディレクトリに置く。マーカーの作成に失敗しても、OS の保管先から入力許可を削除する。削除に成功すれば、再起動後も明示的に選び直すまで入力元を開かない。

保管先の削除に失敗してもマーカーが残れば、次回起動時も入力を停止する。保管先の削除後にマーカーの消去だけが失敗した場合も、設定に「許可の削除を再試行」と表示する。**マーカーを作成できず、保管先からも許可を削除できない場合**、今回のセッションでは停止するが、終了すると以前の許可が復元される場合がある。画面にこの状態が出たら、終了前に保管先か状態ディレクトリを復旧して削除を再試行する。許可を使用中にアプリが強制終了した場合は削除途中との区別がつかないため、画面から削除を完了して再選択する。通常の「終了」は、受け付けた解除処理が終わるまで待つ。解除を要求していない場合は、次回の起動で既存の許可を復元する。マーカーがなく、保管先の削除が終わる前にプロセスが強制終了した場合は、以前の許可が残る場合がある。

Windows はハンドルから取得したボリューム番号、128ビットのファイルIDと作成時刻を照合する。識別できない入力は保留する。旧版の64ビット識別子から新しいファイルや読み取り位置を推測できないため、旧Windows入力を復元した際は警告を表示する。既にキューにある分は送信できる。再選択した新識別子は先頭から読むため、移行時は未収集の行だけを新しい入力元に用意する。

Windows は Credential Manager の汎用資格情報、macOS はログインユーザーの Keychain を使用する。入力元のパスと選択時の識別子は、端末資格情報とは別の保管項目に置く。キューには既存の同期処理がイベントと読み取り位置を記録する。登録中に鍵の保存に失敗した場合は、保管先を利用できる状態に戻してから再登録する。ログイン時起動は明示操作で設定し、Windows は現在のユーザーの Run 値、macOS 13 以降はアプリ本体をログイン項目として登録し、それ以前はユーザーの LaunchAgent を使う。両モードが同じ起動枠を使い、設定に次回のモードを表示する。旧版の登録が1つならその枠を再利用する。2つある場合は重複を表示するので、次回使うモードから有効化して1つにまとめる。設定の読み出しに失敗した場合は「再確認」で取得し直せる。

## Linux x64 で再現する

.NET 10 SDK と、同期仕様の検証用にルート指定の Node.js・npm を用意し、ルートで実行する。

```sh
sh packages/protocol/verify.sh
dotnet build apps/agent/Contracts/tests/MenuChecks.csproj -c Release --warnaserror
dotnet run --project apps/agent/Contracts/tests/MenuChecks.csproj -c Release --no-build
dotnet build apps/agent/Sync/tests/SyncChecks.csproj -c Release --warnaserror
dotnet run --project apps/agent/Sync/tests/SyncChecks.csproj -c Release --no-build
dotnet build apps/agent/Desktop/tests/DesktopChecks.csproj -c Release -r linux-x64 --warnaserror
dotnet run --project apps/agent/Desktop/tests/DesktopChecks.csproj -c Release -r linux-x64 --no-build
dotnet publish apps/agent/Desktop/Agent.Desktop.csproj -c Release -r osx-arm64 --self-contained false
dotnet publish apps/agent/Desktop/Agent.Desktop.csproj -c Release -r osx-x64 --self-contained false
dotnet publish apps/agent/Desktop/Agent.Desktop.csproj -c Release -r win-x64 --self-contained false
```

DesktopChecks は OS 境界をメモリー上の実装に置き換え、一時ディレクトリとランダムなループバックポートを使う。鍵の保存失敗、未許可入力、2件受領後の切断・再起動、停止中の再送、ファイルの差し替えと再選択、許可解除、二重起動、ログイン時起動とブラウザーの呼び出しを検証する。Avalonia Headless で幅280の設定を開き、キーボード操作、非表示中の同期、送信中の終了を確認する。Contracts と Sync の試験は UI をロードせず実行できる。

## macOS・Windows の PR 試験

[Desktop PR checks](../../../.github/workflows/desktop-checks.yml) は、端末、同期仕様、またはこのワークフローを変更する main 向け PR を対象とする。GitHub-hosted の macOS（Apple Silicon）と Windows（x64）で、同じ PR の統合コミットを検査する。

.NET 10 SDK を使い、リポジトリのルートで次を実行する（macOS のシェルまたは Windows の Git Bash）。`rid` は実行する端末に合わせて指定する。

```sh
(
  rid=osx-arm64  # Windows x64 では rid=win-x64
  for project in Contracts/tests/MenuChecks Sync/tests/SyncChecks; do
    dotnet build "apps/agent/$project.csproj" -c Release --warnaserror || exit "$?"
    dotnet run --project "apps/agent/$project.csproj" -c Release --no-build || exit "$?"
  done
  project=apps/agent/Desktop/tests/DesktopChecks.csproj
  dotnet build "$project" -c Release -r "$rid" --warnaserror || exit "$?"
  dotnet run --project "$project" -c Release -r "$rid" --no-build -- --native-file-identity "$rid" || exit "$?"
  dotnet publish apps/agent/Desktop/Agent.Desktop.csproj -c Release -r "$rid" --self-contained false
)
```

`--native-file-identity` は一時ファイルの実ハンドルを使う。追記・再オープンで識別子が同じまま、同じパスを同内容の別ファイルに差し替えると変わることを確認し、一時ディレクトリを削除する。対象外のランタイムではこの検査は失敗する。続いて Avalonia Headless とループバック hub で設定操作と同期を検査する。CI は publish 先でアプリ本体、起動ファイル、依存情報、ランタイム設定が生成されたことも確認する。

画面の試験では端末登録・資格保管・ログイン時起動設定・ブラウザーの呼び出しに模擬実装を使う。ライフサイクル試験は架空の名前で実際の資格保管、Run または LaunchAgents、保存フォルダの前後を比較する。実際のトレイ表示、Keychain・Credential Manager、既定ブラウザー、スリープ復帰、再ログイン時の起動・受領は次の実機手順で確認する。

## macOS・Windows の実機で再現する

publish 済みのアプリの実行には、対象アーキテクチャの .NET 10 ランタイムと、使い捨ての試験用 OS アカウントを用意する。試験用 hub は同じ端末でソースから起動するため、.NET 10 SDK、このアプリと同じ版のリポジトリ一式、プロジェクトの NuGet 依存を復元できる環境も必要になる。次の手順は、ネイティブの保管先、メニュー、ブラウザー、ログイン時起動を実機で検証するためのもの。

1. publish 出力を固定の試験用フォルダーに置く。対象端末でリポジトリのルート（`apps/` を含むディレクトリ）に移動して次のコマンドを実行し、同じ hub プロセスを試験中ずっと維持する。新しい試験アカウントと空のキューで始める。デモの「Web を開く」で表示される JSON を再読み込みし、3つの整数を確認する。

   ```sh
   dotnet run --project apps/agent/Desktop/tests/DesktopChecks.csproj -c Release -- --hub --drop-after-two
   ```

   `uniqueEvents` は初めて受領した位置の件数、`receivedThrough` は1から連続して受領した最後の位置、`duplicates` は内容が同じイベントを同じ位置で再受領した延べ件数。開始時はすべて0。表示はこの3項目だけ。

2. `Agent.Desktop`（Windows は `Agent.Desktop.exe`）を `--demo` 付きで起動する。「端末を登録」で停止中、未送信0件を確認する。架空の `sample.activity` を UTF-8（BOM なし）、LF で作成する。次の各行の末尾に改行を付け、ファイルを選択して同期を開始する。

   ```text
   2025-12-01T01:00:00Z
   2025-12-01T02:00:00Z
   2025-12-01T03:00:00Z
   ```

   | 操作後 | uniqueEvents | receivedThrough | duplicates | 端末での期待値 |
   |---|---:|---:|---:|---|
   | hub が2件を保存して初回応答を切断 | 2 | 2 | 0 | 再送待ち・未送信3件 |
   | 「未送信を再送」を1回実行 | 3 | 3 | 2 | 未送信0件・最終同期を表示 |

3. 設定を閉じてアイコンが残ること、同じ引数の2つ目が同期を開始しないことを確認する。既存のファイルを読み取れない状態にし、同じファイルに新しい架空の1行を末尾追記する。読取警告が出て hub の値が変わらないこと、権限を戻すと再選択せずに件数と位置が1ずつ進み、読取警告が消えることを確認する。追記にはファイルを置換しない方法を使う。

   次に同期を停止し、同じパスのファイルを新しい架空の1行のファイルに差し替える。停止中は再送できず、再開後も再選択するまで3値が `4 / 4 / 2` のままであることを確認する。設定を狭くして Tab、Space で差し替えたファイルを明示的に選び直す。追加の1件を受領して `uniqueEvents / receivedThrough / duplicates` が `5 / 5 / 2`、アプリの未送信が0件になったことを確認してから、Esc で設定を閉じて手順4へ進む。

4. **スリープ復帰**では、設定を開き、同期中かつ未送信0件の状態で hub の3値を控える。試験用ファイルの読み取りだけを一時的に拒否し、同じファイルに1行追記する。読取警告と3値が一定であることを確認してから、設定を閉じてスリープさせる。復帰後も同じ hub が動いていることを確認し、読み取り許可を戻す。再選択をせず、件数と位置がそれぞれ1だけ増え、重複数が一定で未送信0件になることを確認する。さらに2回のタイマー周期を待って3値が動かないことを確認する。この比較で測れるのは未読の1行が復帰後に処理されたことまでで、スリープ中のタイマー実行時刻は測定しない。

5. **再ログイン**では、試験モードでログイン時起動を有効にし、「次回ログイン時は試験モードで起動」を確認する。未送信0件で3値を控え、アプリを「終了」して同じファイルに1行追記してからログアウトする。受領まで測る場合は、最初から同一端末の別のログイン中の試験アカウントで hub を実行し、そのアカウントとプロセスがクライアントのログアウトをまたいで維持される環境を使う。再ログイン後にアプリがバックグラウンドで1つ起動し、件数と位置が各1増え、重複数が一定となることを確認する。hub はメモリー内に履歴を持つため、hub も終了した場合は前後の位置を比較できない。その環境での判定は自動起動、モード、常駐数までとし、受領の継続は未検証と記録する。

6. 通常モードへ切り替える確認では、いったん試験モードを終了し、通常モードを開いてログイン時起動を有効にする。「次回ログイン時は通常モードで起動」の表示と再ログイン後の実際のモードが一致することを確認する。最後にログイン時起動を無効にして終了し、アイコンが消えたことを確認する。hub と使い捨ての試験環境を片付ける。

## 配布版の番号

端末の版はルートの package.json から取得する。配布時は `-p:AgentVersion=0.9.1` のように上書きできる。Windows では Velopack の vpk を PATH に置き、リポジトリのルートで `dotnet publish apps/agent/Desktop/Agent.Desktop.csproj -c Release -r win-x64 --self-contained true -p:BuildAgentInstaller=true` を実行する。macOS のバンドルには publish 出力の Info.plist を使う。版情報がない開発ビルドの画面には「開発版」と表示する。

## 端末を取り除くとき

Windows のアンインストール時には常駐アプリを終了してから、この利用者の登録を消します。更新時には引き継ぎます。macOS ではアプリをゴミ箱に入れる前に、設定の「この端末の登録と記録を消す」を選んでください。Windows でも同じ操作ができます。未送信の記録は復元できません。Web の「端末」でも、この端末を取り消してください。

| 責任を持つ処理 | 作成する項目 | 取り除く処理 |
|---|---|---|
| LoginStartup | Windows の利用者別 Run 値、旧版のデモ用の値 | このアプリの2つの値を削除 |
| MacLogin | macOS 13 以降の SMAppService.mainAppService、デモ選択ファイル | ログイン項目を解除し、選択ファイルを削除。旧 LaunchAgent の plist は移行した時点で削除 |
| CredentialStore | Windows のアプリ専用ターゲット接頭辞、Keychain の専用サービス。登録中の資格情報、作業場所と入力元の許可を含む | アプリの名前空間で削除。データベースがない場合も対象 |
| AgentStorage | 利用者別の device・demo ディレクトリ（SQLite、読み取り位置、キュー、入力マーカー、接続先）、生成と確認に使う scratch、常駐ロック | プロファイルを閉じてディレクトリを削除。ロックは最後のハンドルを閉じると消える |
| OS と配布ツール | アプリ本体、更新パッケージ、ショートカット、OS のログイン項目管理 | 配布ツールまたは OS が管理 |

起動中だけ使う名前付きパイプ、Windows ジョブ、プロセスグループは終了時に解放します。ブラウザーは OS の URL ハンドラーで開きます。SSH の別名は設定ファイルを読み、外部コマンドを起動しません。入力元のログと Git リポジトリは読み取り専用です。

# MCP連携

本人用Webの「接続設定」から「MCP連携」を開きます。本人認証と読み取り先を設定済みの通常起動で使えます。MCPは初期状態で無効です。契約・案件所属のテーブルを用意した本体のPostgreSQLに、同じDB利用者で一度だけ追加のテーブルを作成します。

```sh
psql -X -v ON_ERROR_STOP=1 -1 -f packages/core-server/mcp/001_permissions.sql
```

1. 連携を有効にして「接続を追加」を選びます。アプリ名を入力し、許可する取引先を選び、それぞれ実名を含まない一意の別名を指定します。
2. 「渡す内容を確認」で別名と集計項目を確認し「この範囲で許可」を選びます。新しく追加された取引先には個別の許可が必要です。
3. 接続先アプリの Streamable HTTP 設定に、本体と同じオリジンの `/mcp` と接続トークンを設定します。Bearer 認証ヘッダーに対応したクライアントを使用してください。トークンの表示は作成時の一度だけです。紛失したら許可を取り消し、新しい接続を作成します。
4. 一覧から許可の変更・取消ができます。取り消すと次の読み取りから拒否されます。連携全体を無効にすると、表示中の本人・組織・接続先の許可をすべて取り消します。取得済みの情報は接続先に残る場合があります。

## 読み取り

[MCP Streamable HTTP（2025-06-18）](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports) の単一POSTとJSON応答を使用します。通知の応答は202です。各要求で `Authorization: Bearer <接続トークン>` と `Accept: application/json, text/event-stream` を送ります。`initialize` の後に `notifications/initialized`、`tools/list`、`tools/call` を送ります。初期化後は `MCP-Protocol-Version: 2025-06-18` が必要です。

| ツール | 引数 | 応答 |
|---|---|---|
| `get_work_summary` | `period` に `today`、`week`、`month` のいずれか | 許可した全取引先の別名、集計時刻・期間、請求実績、候補の取得状況、基準時間、稼働率 |
| `get_client_forecast` | `alias` に一覧で提示された別名 | 選んだ1社の別名、集計時刻・対象月、実績、契約の上下限、必要時間・残り時間、月末見込みと判定 |

実績は記録日の所属が一意に確定した案件だけを整数秒で集計します。取引先別の予測は、その取引先の履歴と有効な案件を使います。基準時間は期間の暦日数×9時間です。設定一覧の「集計を確認」で、同じ範囲の期間別実績・基準・稼働率と当月見込み、集計時刻を確認できます。現在の候補区間には取引先の帰属情報がないため、範囲指定時の候補秒数は `null` です。正常に取得しても取引先別に集計できない場合は `unattributed` を返します。本人全体の候補の有無によってこの状態は変わりません。端末未接続は `unconnected`、必要なデータの取得失敗は `unavailable` です。読み取り先の本人・組織・所属を毎回確認し、取得できない情報をゼロに置き換えません。

同じ条件は本人Webの `GET /v1/time-summary?clientId=…` と `GET /v1/monthly-contracts?month=YYYY-MM&clientId=…` で確認できます。複数社の期間合計は `clientId` を繰り返して指定します。接続先アプリには別名と集計結果だけを返します。[公開スキーマ](../../../spec/v1/mcp.schema.json)と[架空の応答](../../../spec/v1/examples/mcp/)を参照してください。

## ローカルでの検証

ビルド後、PostgreSQLツール、日本語フォント、Chromium、OpenSSL、GNU timeout がある Linux 環境で実行します。各ケースはループバックの模擬認証・読み取り先、空の一時DBを使用します。

```sh
sh e2e/mcp.sh
```

# 拡張 API v1

本体に組み込む拡張は `@project-management/extension-api` の `ExtensionV1` を実装し、`apiVersion` に `EXTENSION_API_VERSION`（数値の `1`）を指定します。登録時に完全一致を確認します。

| 操作 | 呼び出し側 | 架空例の戻り値 |
| --- | --- | --- |
| `screen` | 画面向けの表示テキストを作る | `実績 100800 秒` |
| `api` | API 向けのテキストを作る | `{"actualSeconds":100800}` |
| `job` | 対象月の処理を行い結果を返す | `a 2025-12 の確認完了` |

いずれも省略でき、ハンドラーは文字列またはその Promise を返します。操作名は本体内の呼び出し先です。HTTP のルート、画面、スケジュールの登録は呼び出し側が担当します。

## 登録と呼び出し

1. 本体は信頼する拡張の定義と、会社・年月ごとの許可項目を `host.register(extension, grants)` に渡します。許可は拡張 ID ごとに保持し、同じ ID の再登録と同じ会社・月の重複指定はエラーになります。
2. 本体は認可済みの利用者に対応するデータ源を選び、`host.invoke(id, surface, { clientId, month }, read)` を呼びます。登録済みの操作と対象の許可を確認した後、`read(scope, fields)` から一致する月別の行を取得します。行がない場合や会社・月が違う場合はハンドラーの手前で失敗します。
3. ハンドラーが受け取るのは `{ clientId, month, data }` です。`data` には許可されたフィールドだけをコピーします。`actualSeconds` は本人の登録済み請求実績（取得不可は `null`）、`maximumSeconds` は月間契約上限（未設定は `null`）です。秒は非負の安全な整数で、0 秒も有効です。空の許可項目ではデータ源を呼ばず、空の `data` を渡します。

本体は `invoke` の第5引数に現在の認証範囲を再確認する関数を渡せます。月別の読み取りを待っている間にログアウトや組織変更が起きた場合、この関数が例外を送出し、ハンドラーの呼び出しを中止します。

この境界で絞り込む対象は本体から渡すデータです。同じ JavaScript プロセスで動くため、組み込むコード自体は本体と同じ信頼が必要です。

報告書の書式は `reports.prompt`、保存する本文の組み立ては `reports.finish`、本人が書く部分の区別は `reports.split` と `reports.write` で渡します。どれもこの API とは別に、本体へ登録する項目です。[書き方](https://github.com/kurotch-homelab/project-management-core/blob/main/packages/core-server/reports/README.md#書式を差し替える) 端末を使わない下書きは `reports.generate` で作り、`{ clientId, period, materials, projects }` を受け取ります。登録時間は、どの作り方でも同じ `projects` から取ります。拡張を直したら `reports.version` を変えます。誤りで止まった下書きは、版が変わったときに再開します。

自前のテーブルを持つ拡張は、DB のプールを `@project-management/core-server/database` の `createPool` で作ります。接続が切れてもサーバーを止めません。[接続の扱い](../core-server/database/README.md)

## 合成データで試す

リポジトリのルートで次を実行します。

```sh
npm ci
npm run build
npm start -- --extension-example
```

この例は A 社の 2025 年 12 月について `actualSeconds` のみを許可します。上の表の結果を順に端末へ出力してからサーバーを起動します。Ctrl+C で終了できます。[本体での登録例](https://github.com/kurotch-homelab/project-management-core/blob/b16f3c57ef4748e0752392beee963ff44c790c5f/apps/server/src/extension-example.ts)・[架空の拡張の実装](https://github.com/kurotch-homelab/project-management-core/blob/b16f3c57ef4748e0752392beee963ff44c790c5f/apps/server/src/examples/monthly-extension.ts)

`npm start` は拡張 0 件で起動します。`npm test` で、他社・他月への呼び出し、データ源の行の取り違え、未対応版の拒否も確認できます。

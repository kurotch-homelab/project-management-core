# クライアント別の拡張機能

本人の「接続設定」から「クライアント別の拡張機能」を開く。会社を選ぶと導入済みの機能が並ぶ。新しい会社・機能は版 0、有効状態はオフ。有効にした機能に画面ハンドラーと月の許可があると、該当月のボタンが現れる。

通常の `createApp` の登録は 0 件。設定画面と空の一覧は DB や接続先を用意する前にも使える。組み込み時は本体コードから第3引数に `ExtensionConfiguration` を渡す。各登録は表示名、v1 の実装、認証済みの範囲から月と項目の許可を返す関数を持つ。本体が同じ範囲に結び付けた月別の読み取り元を渡す。外部の登録用 HTTP API やモジュールの自動探索は提供しない。[架空の登録例](../test/extension-fixture.mjs)

保存先は `CONTRACT_DATABASE_URL` の PostgreSQL。[追加テーブル](001_client_extensions.sql)を作成し、[ジョブ開始状態の移行](002_running_jobs.sql)を適用する。既存の設定・予約・履歴を引き継ぐ。設定と履歴のキーには OIDC の issuer・subject、接続先、組織、ユーザー、メンバー、クライアント、拡張が含まれる。本人認証とオリジン検証の後、未導入 ID は接続先のカタログを取得する前に 404 を返す。導入済みの機能では取得した会社の一覧と範囲をリクエストごとに確認する。

設定の保存では読み取った版と `Extension-View-Scope` を照合する。画面の「開く」も、表示した拡張の版を `Extension-Setting-Version` で送る。他の操作で版が変わった場合はデータの読み取り前に 409 を返し、画面が最新の設定を取得する。

ジョブの予約には設定版を記録する。開始要求を受け付けると、予約済みの履歴を「開始済み」にしてコミットする。同じ予約の再開始は 409。続いて設定行をロックし、有効状態と版を確認してから対象拡張の月・項目の許可を取得する。画面・API の直接実行も設定行の取得後に許可を確認する。許可の取得は各操作で1回であり、同じ許可で利用可否の判定・月別データの読み取り・ハンドラーへの引き渡しを行う。無効化後に再び有効にしても、以前の予約は拒否する。月別データの取得後、ハンドラーに渡す直前にも本人・接続を再確認する。

履歴は予約時の会社に保存し、画面には選択した会社の直近 50 件を表示する。ハンドラーが完了または失敗したら、その状態を保存してから応答の権限を確認する。接続の変更やログアウト後は結果を返さない。開始受付後にプロセスが停止して結果を記録できなかった場合、履歴は「開始済み」にとどまる。[公開 API と応答例](../../../spec/v1/openapi.yaml)

## 合成データでの検証

リポジトリの指定版の Node.js と npm、PostgreSQL のサーバー・クライアントツール、OpenSSL を使う。Linux のブラウザー試験は Playwright に対応する Chromium と日本語フォントを使う。

```sh
npm ci
npm run typecheck
npm test
npm run build
sh spec/v1/verify.sh
sh packages/core-server/summary/with-demo-db.sh node --test packages/core-server/extensions/postgres.test.mjs
npx --no-install playwright-core install --only-shell chromium
sh packages/core-server/summary/with-demo-db.sh node --test tests/client-extensions.test.mjs
```

PR の既存の PostgreSQL 試験が拡張の HTTP 試験を収集し、`npm run test:browser` が拡張画面の試験を実行する。後者は使い捨て DB、ループバック上の模擬本人認証と架空の会社を使用し、375px・1280px のライトとダークでキーボード操作、会社間の切り替え、競合、再取得を確認する。

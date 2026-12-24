# クライアント別の拡張機能

本人の「接続設定」から「クライアント別の拡張機能」を開く。会社を選ぶと導入済みの機能が並ぶ。新しい会社・機能は版 0、有効状態はオフ。有効にした機能に画面ハンドラーと月の許可があると、該当月のボタンが現れる。

通常の `createApp` の登録は 0 件。設定画面と空の一覧は DB や接続先を用意する前にも使える。組み込み時は本体コードから第3引数に `ExtensionConfiguration` を渡す。各登録は表示名、v1 の実装、認証済みの範囲から月と項目の許可を返す関数を持つ。本体が同じ範囲に結び付けた月別の読み取り元を渡す。外部の登録用 HTTP API やモジュールの自動探索は提供しない。[架空の登録例](../test/extension-fixture.mjs)

保存先は `CONTRACT_DATABASE_URL` の PostgreSQL。[追加テーブル](001_client_extensions.sql)を用意する。設定と履歴のキーには OIDC の issuer・subject、接続先、組織、ユーザー、メンバー、クライアント、拡張が含まれる。取得した会社の一覧と範囲をリクエストごとに確認する。

設定の保存では読み取った版と `Extension-View-Scope` を照合する。ジョブの予約には設定版を記録し、開始時に設定行をロックして現在の有効状態・版・許可を検査する。無効化後に再び有効にしても、以前の予約は拒否する。設定変更、直接実行、ジョブ開始はこの行で直列化する。二重開始は 409。履歴には対象月・操作・状態を保存し、選んだ会社の直近 50 件を表示する。ハンドラーの戻り値はそのリクエストでのみ返す。[公開 API と応答例](../../../spec/v1/openapi.yaml)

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

# 日報・月報の下書き

本人の「接続設定」→「クライアント別の拡張機能」で会社を選び、報告機能を有効にする。許可された月を選び、日報は日付も指定して「下書きを作成」を押す。受付後はブラウザーを閉じられる。同じ本人が同じ会社・期間を開くと、原本の各版と採用・除外件数を確認できる。「下書きの履歴を更新」で処理結果を取得する。

## 組み込み

通常起動は導入 0 件。報告を使う構成だけ、[拡張設定テーブル](../extensions/README.md)と[案件履歴](../projects/001_project_history.sql)の用意後に[追加の SQL](001_report_drafts.sql)を適用する。`createApp` の既存の拡張登録のうち報告を担当する項目に `reports` を渡す。[模擬読み取り元を使った登録例](../test/report-fixture.mjs)

- `months(scope, clientId)` は、認証済みの本人・接続・組織・ユーザー・メンバーと会社 ID に対し、**本文を扱える月**を返す。初期値は許可なし。月別の数値閲覧権限は独立している。
- `read(scope, period)` は、信頼済みの読み取り元が確定した出所と区間を各行に付ける。行の項目は `issuer, subject, connectionId, organizationId, userId, memberId, projectId, start, end, text`。不明な値は不明のまま返す。出所をリクエストから補わない。任意の `clientId` は確定済みの所属とも一致するときだけ受け付ける。
- 日付の基準は本人向け集計と同じ Asia/Tokyo。各素材はオフセット付き整数秒の完了区間で、開始を含み、終了を含まない。全区間が報告期間の中にあり、その全日で案件の確定所属が対象会社に一致する本文を採用する。未確定、他社、境界をまたぐ本文は分割せず、1 行につき除外 1 件と数える。対象月の素材が 0 件でも原本と件数を保存する。読み取り自体が失敗した場合は失敗を記録する。
- 任意の `generate(input)` はローカルの処理で、対象の会社 ID、期間と採用した案件 ID・区間・本文だけを受け取る。省略すると汎用の見出しと箇条書きを作る。外部への送信や提出、生成 API 用の設定は含まない。

## 受付と保存

[公開 API と例](../../../spec/v1/openapi.yaml)の POST に会社別の表示スコープ、設定版と依頼 UUID を渡す。受付済みの依頼は応答前に PostgreSQL に保存する。同じ条件・UUID の再送は同じ依頼を参照する。明示的に再作成する場合は新しい UUID で別の版を作成する。

サーバー側で処理開始時の設定版、本人の現在の接続・カタログと会社・月の許可を照合する。素材取得後にも接続・許可を照合し、確定所属を取得する。画面を閉じても処理は続く。生成直前までにログアウト・セッション失効・接続の変更を検出した依頼は拒否する。処理中は設定行の共有ロックを保持する。設定を無効化すると、未開始の旧版の依頼は再び有効にしても拒否される。

`pending` は予約から原本の保存までを含む。複数のサーバーが同じ依頼を処理してもジョブ行を確保したサーバーだけが生成する。原本は新しい版の行として挿入し、完了状態と同時にコミットする。保存前にサーバーが停止するとトランザクションが戻る。再起動後、同一条件の再送または本人が該当履歴を取得した時に未完了の依頼を再開する。ローカル生成処理は再実行でき、副作用を持たないものに限る。

取得時にも有効設定・本人・表示スコープ・会社・対象月の許可を確認する。無効化中は既存の原本を保持し、再度許可されると参照できる。履歴の一覧は期間ごとに直近 50 件、依頼 UUID を指定すればそれ以前の版も取得できる。失敗状態は素材本文や例外の詳細を含まない。

## 再現

```sh
npm ci
npm run typecheck
npm test
npm run build
sh spec/v1/verify.sh
sh packages/domain/test/verify-package.sh
sh packages/core-server/summary/with-demo-db.sh node --test packages/core-server/*/postgres.test.mjs
npx --no-install playwright-core install --only-shell chromium
npm run test:browser
sh packages/core-server/summary/with-demo-db.sh node --test e2e/report-drafts.test.mjs
```

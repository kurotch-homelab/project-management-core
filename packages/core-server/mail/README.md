# 本人向けの週次・月次サマリー

本人がメニューの「メール」で前週・前月のサマリーを個別に切り替える。初期値は両方オフ。設定は認証済みの issuer と subject の組で保存され、再ログイン後も保持される。保存先には既存の本人用 PostgreSQL と [追加テーブル](001_owner_mail.sql) を使う。

集計対象は本人が選択した接続先と組織の時間記録で、範囲は Web と同じ `SOLIDTIME_ENTRY_SCOPE` に従う。既定の `member` は接続中の本人の記録だけ、`organization` は選択した組織の全アカウントの記録を本人の稼働として数え、重なった区間もそれぞれ加算する。`organization` で組織全体を閲覧する権限がなければ取得失敗となり、メールは配信しない。[取得範囲の詳細](../solidtime/README.md)

Web と共通の取得処理で本人の所属を確認し、日本時間の月曜始まりで、前週または前月の開始日から次の期間の開始直前までを計算する。未登録候補を実績から分け、土日祝を含む暦日数 × 9時間を基準に稼働率を求める。[端末同期の移行](../sync/README.md)を適用したDBから、本人・接続・組織・メンバーが一致する端末の連続受領分を対象期間で読み取る。端末の未接続、取得失敗、確認済みの0秒を区別する。月次には各社の実績、対象月の契約上下限と確定実績による判定を記載する。上限・下限ちょうどは契約内となる。

`@project-management/core-server/mail` の `deliverOwnerSummary` はテスト内で明示的に呼び出す。本人のサーバー設定、プール、種類、集計時点、模擬受信箱の受理関数を渡す。宛先はサーバー設定の issuer と subject に固定される。既定の配送実装、スケジューラー、外部送信用の設定や HTTP 操作は持たない。組織が未選択なら配信を保留し、本人・組織を検証できない場合も模擬受信箱を呼び出さない。

設定の有効性を確かめ、本人・種類・対象期間に一意な配送予約を DB に確定してから受信箱を呼び出す。設定の取り消しは以降の予約に適用される。受信箱が明示的に拒否した場合は予約を解除して再試行できる。受理後は配送済みとなり、応答不明や処理中断なら予約を保持する。後者は重複防止のため自動再送しない。実運用の配信時刻、本人の実アドレスの確認手段、応答不明時の照合手順は公開仕様で未定。

## ループバックで再現する

リポジトリ指定の Node.js、npm、Chromium、日本語フォント、OpenSSL、PostgreSQL のツールを用意し、一般ユーザーで実行する。HTTP 試験はローカルの模擬認証・組織接続と Unix ソケットの一時 DB を使い、配送結果はテストプロセス内の受信箱で数える。

```sh
npm ci
npm run typecheck
npm test
npm run build
sh spec/v1/verify.sh
sh packages/core-server/summary/with-demo-db.sh node --test packages/core-server/mail/postgres.test.mjs
sh packages/core-server/summary/with-demo-db.sh node --test tests/mail-settings.test.mjs
```

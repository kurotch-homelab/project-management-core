# 案件管理システム

複数の取引先の稼働実績、契約上限までの残り時間、月末の見込みをWebで確認するアプリです。端末アプリによる作業記録の同期を計画しています。現在の実装では、ブラウザーから本体 API の起動状態を確認できます。

## Web と API を起動する

Node.js 24.22.3 と npm 11.19.1 を使い、リポジトリのルートで実行します。初回の `npm ci` で公開 npm レジストリから固定済みの依存を取得します。

```sh
npm ci
npm run typecheck
npm test
npm run build
npm start
```

ブラウザーで `http://127.0.0.1:3000/` を開くと「サービスの状態」の表に「本体 API」が1行表示されます。「再確認」を選ぶと現在の状態を取得できます。別の端末で次のコマンドを実行しても確認できます。

```sh
curl -i http://127.0.0.1:3000/api/health
```

応答は HTTP 200、本文は `ok` です。Web と API は同じプロセスで動作し、DB・外部サービス・拡張の設定は不要です。ポートは環境変数 `PORT` で変更できます。

本人用の接続を有効にするには、[本人認証と接続設定](packages/core-server/auth/README.md)のサーバー設定を用意してください。

通常起動では本人の「接続設定」からクライアント別の拡張設定を確認できます。導入時の DB と許可範囲、合成データによる検証方法は[クライアント別の拡張機能](packages/core-server/extensions/README.md)を参照してください。

### 拡張 API のデモ

ビルド後に `npm start -- --extension-example` を実行すると、架空の拡張が A 社の対象月について画面・API・ジョブ向けの結果を端末に出力します。この起動経路では Web とヘルスチェックを配信し、本人用の API や接続設定は読み込みません。[拡張の登録と呼び出し](packages/extension-api/README.md)

### 集計 API のデモ

ビルド後、PostgreSQL のサーバー・クライアントツール（`initdb`、`pg_ctl`、`createdb`、`psql`）を PATH に置き、一般ユーザーで次を実行します。

```sh
sh packages/core-server/summary/with-demo-db.sh
```

専用の一時 DB を作り、公開仕様の架空の時間記録と契約条件を使ってループバックでサーバーを起動します。集計時点は 2025 年 12 月 24 日 21 時（日本時間）です。別の端末で次を実行すると、ホーム用の 3 期間の実績と、独立した契約用データセットの会社別の明細を確認できます。

```sh
curl -s http://127.0.0.1:3000/v1/time-summary
curl -s 'http://127.0.0.1:3000/v1/monthly-contracts?month=2025-12'
curl -i -X PUT -H 'Content-Type: application/json' \
  --data-binary @spec/v1/examples/contracts/update.json http://127.0.0.1:3000/v1/monthly-contracts
curl -s 'http://127.0.0.1:3000/v1/monthly-contracts?month=2025-12'
```

保存後は A 社の版が 2、見込みの判定が `within` になります。同じ更新を再送すると 409 を返します。デモを Ctrl+C で終了すると、一時 DB は削除されます。通常の `npm start` は DB の設定なしで起動します。

実際の HTTP・DB 結合試験は次のコマンドで実行できます。

```sh
sh packages/core-server/summary/with-demo-db.sh node --test packages/core-server/summary/postgres.test.mjs
```

### 稼働一覧のデモ

「稼働デモを開く」→「稼働一覧を開く」で公開仕様の架空データを表示します。「要調整」で絞り、会社名を選ぶと、その月の案件・日別の請求実績と「月別契約を編集」が開きます。2025年12月のA社は、下限を40hから37hに変えると契約内になります。2025年11月のB社では未設定からの作成を試せます。

デモ契約は同じブラウザーに保存します。保存には Web Locks が使える localhost または HTTPS が必要です。2つのタブで同じ契約の編集を開き、一方を保存してから他方を保存すると、競合と最新版の読み直しを確認できます。

ホームと通常の稼働一覧は保存した契約を共有します。「予測準備中・取得失敗のデモ」は専用の保存先を使います。この例で「要調整」を選ぶと、判定不能の件数と各社の理由が表示され、内訳から再試行できます。

### 案件の所属を試す

`PROJECTS_DEMO=1 npm start` で起動し、「案件の所属を開く」を選びます。単独利用の架空デモには、取込時点の所属と確認済みの所属が異なる「開発（dev）」があります。適用日と変更先を選び、変更前後を確認して保存すると、画面を再読み込みしても履歴が残ります。このデモはプロセスを終了すると初期状態に戻ります。集計 API のデモは専用の一時 DB と公開例を使います。案件画面のデモと集計 API を両方試すには `PROJECTS_DEMO=1 sh packages/core-server/summary/with-demo-db.sh` で起動します。それぞれのデモは独立した架空データを使います。通常起動の案件 API は本人セッションを確認し、選択した組織とサーバーの DB を使います。デモプロセスでは本人用の接続設定を提供しません。[本体での履歴の保存](packages/core-server/projects/README.md)

## 開発に参加する

- [機能と集計のルール](docs/project-brief.md)で、請求対象の実働と未登録候補の扱いを確認できます。
- [画面設計](docs/project-management/DESIGN.md)にはホーム、稼働一覧、キーボード操作の例があります。
- [実装と検証](docs/project-management/DEVELOPMENT.md)にはAPIの入出力、試験データ、端末同期の確認方法があります。

個別の変更内容と完了条件は[Issues](https://github.com/kurotch-homelab/project-management-core/issues)を参照してください。実装時の注意点は[AGENTS.md](AGENTS.md)にまとめています。

## ライセンス

本体のオリジナル部分には [MIT License](LICENSE) を適用します。第三者のコード、依存パッケージ、フォントなどには、それぞれの著作権表示とライセンス条件が適用されます。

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

## 開発に参加する

- [機能と集計のルール](docs/project-brief.md)で、請求対象の実働と未登録候補の扱いを確認できます。
- [画面設計](docs/project-management/DESIGN.md)にはホーム、稼働一覧、キーボード操作の例があります。
- [実装と検証](docs/project-management/DEVELOPMENT.md)にはAPIの入出力、試験データ、端末同期の確認方法があります。

個別の変更内容と完了条件は[Issues](https://github.com/kurotch-homelab/project-management-core/issues)を参照してください。実装時の注意点は[AGENTS.md](AGENTS.md)にまとめています。

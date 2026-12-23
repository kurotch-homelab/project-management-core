# 月別契約の保存と復元

`@project-management/core-server/contracts` の `createMonthlyContractStore(pool)` に、このストア専用の `pg.Pool` を渡す。終了時は `await store.close()` でプールを閉じる。通常の Web / API 起動時にプール作成やスキーマ適用は発生しない。

`read(scope, { clientId, month })` は保存済みの契約を返し、未作成なら `null` を返す。`save(scope, contract)` の `scope` は呼び出し側が認証済みの接続先・組織・本人から組み立てる。契約にはクライアント、月、両方の限度、読み取った版を渡す。限度の単位は整数秒で、`null` は空欄、`0` は設定値。成功時は新しい版を含む契約が返る。入力不正と競合はそれぞれ `ContractStoreError.code` の `invalidInput` と `versionConflict` で判別できる。

接続先・組織・本人・クライアントの各 ID に NUL（U+0000）が含まれると、読み出し・保存ともに DB へ問い合わせる前に `invalidInput` を返す。日本語や補助文字を含む有効な ID は元の文字列のまま保存する。

版 9007199254740990 からの更新で最大版 9007199254740991 に達した契約は、同じ限度と版で読み出し・復元できる。最大版を指定した保存は次の版を表現できないため、書き込み前に `invalidInput` を返す。復元後もこの制約が適用され、更新可能な範囲の古い版で保存すると `versionConflict` が返る。

## 保存方式

Kysely の PostgreSQL 方言を採用した。複合キーを含む型付きのクエリを組み立て、版 0 の作成は主キーと `INSERT … ON CONFLICT DO NOTHING`、既存行の更新は複合キーと版が一致する `UPDATE` で競合を判定する。どちらも同じ文の `RETURNING` で結果を受け取るため、書き込み前の版照合と書き込みの間に別セッションが割り込む余地がない。スキーマは単独でも適用できる SQL にした。`bigint` は DB の制約で JavaScript の安全な整数範囲に収め、ストアで読み出すときに数値に変換する。

## 空の DB からの検証

Node.js と npm はルートの README の版を使う。専用の使い捨て Linux 環境で、同一メジャーの PostgreSQL サーバーとクライアントツールを `PATH` に置き、一般ユーザーでリポジトリ直下から実行する。

```sh
npm ci
node --test packages/core-server/contracts/postgres.test.mjs
```

試験は専用の一時ディレクトリに `initdb` し、そのディレクトリ内の Unix ソケットで接続する。TCP の待ち受けは無効。空の DB に SQL を適用し、架空の契約の読み書き、五つのキーそれぞれの分離、独立した接続からの同時作成・同時更新、勝者の永続値を確認する。最後にバックアップから復元し、クラスタを停止して一時ディレクトリを削除する。

## バックアップと復元の手順

次のコマンドは試験が専用クラスタで行う操作に対応する。作業ディレクトリはリポジトリ直下。`PGHOST` は試験専用クラスタの Unix ソケットディレクトリ、`PGUSER` はそのクラスタの作成者、`PGPORT` はそのソケットのポート番号に設定する。DB 名はすべて架空の例。

1. 空の DB に変更を加える前にカスタム形式のダンプを取得し、トランザクション内でテーブルを作成する。

   ```sh
   createdb contracts
   pg_dump -Fc -f before.dump contracts
   psql -X -v ON_ERROR_STOP=1 -1 -d contracts -f packages/core-server/contracts/001_monthly_contracts.sql
   ```

2. 保存した条件と版を復元できるよう、必要な時点でデータを含むダンプを取得する。ダンプより後の書き込みはこの復元点には含まれない。

   ```sh
   pg_dump -Fc -f updated.dump contracts
   ```

3. 契約を復元する場合は別名の空 DB に戻す。元の DB を保持したまま、対象のキーごとにストアで限度と版を読み出す。試験では復元した行への更新も確認する。

   ```sh
   createdb recovered
   pg_restore --single-transaction -d recovered updated.dump
   ```

4. スキーマ変更前に戻す場合も、新しい空 DB に変更前のダンプを復元する。今回の空 DB の例では最後の問い合わせが `t` を返す。

   ```sh
   createdb before_migration
   pg_restore --single-transaction -d before_migration before.dump
   psql -XAt -d before_migration -c "SELECT to_regclass('public.monthly_contracts') IS NULL"
   ```

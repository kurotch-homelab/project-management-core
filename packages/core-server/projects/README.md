# 案件の所属履歴

`@project-management/core-server/projects` の `createProjectRoutes(resolve)` を `/v1/projects` にマウントする。`resolve(request)` は、本人認証と接続設定が決めた `scope`（接続先・組織・ユーザー・メンバー ID）、その接続設定で `readProjectCatalog(connection)` が返した `catalog`、集計時点 `asOf`、タイムゾーン、ストアを渡す。未接続の場合は `null` を返す。HTTP 入力から読み取り元や保存先を選択しない。

保存には、空の本体 DB に [テーブル定義](001_project_history.sql)を適用し、`createProjectHistoryStore(pool)` に専用の `pg.Pool` を渡す。確定操作だけが書き込む。ストアは案件と認証済みの範囲ごとに、現地の適用日をキーにして変更先を保持する。日付順の隣り合う変更点が期間の境界となり、`null` から始まる期間は履歴不明となる。同じ日の訂正は同じキーを更新する。案件単位の版照合と変更を一つの SQL 文で行い、同時保存による上書きを防止する。終了時は `store.close()` でプールを閉じる。

集計 API の `SummarySources.readRecords` に確認済みの所属を渡すときは、認証済みの範囲と集計タイムゾーンを指定して `readScopedMemberships(session, { scope, timeZone })` を呼び、戻り値を記録とともに `projects` として返す。取込時点の所属で履歴を補完しない。

実績を配賦するときは、本人の請求対象の秒数を集計タイムゾーンの暦日で切り分けた後、`attributeScopedDays(session, { scope, timeZone, rows })` に渡す。各入力行の `date`、元の `projectId`、`seconds` から日別の内訳を作る。所属は確認済み履歴から引くため、取込後に改名・移管・終了した案件も過去の日付で帰属を追跡できる。

画面の「適用日をまとめて早める」は、最初の所属と同じ取引先を、選んだ日を適用日として案件ごとに送る。追加した期間は元の最初の適用日の前日で終わり、それ以降の所属は変わらない。`GET /v1/projects?include=unconfirmedMonths` の `firstDates` は、最初の所属より前（所属が未確定の案件はすべて）の請求実績について、過去の各月で最初の日付を返す。当月は含めない。

## 架空データでの検証

ルートの `npm test` で再取込、適用日、公開例の未割当と履歴不明、入力拒否と範囲照合を確認する。ビルド後の `npm run test:browser` で、単独利用のデモプロセスを起動して保存・取消・再読込を試す。

PostgreSQL の `initdb`、`pg_ctl`、`createdb` を PATH に置き、一般ユーザーで `node --test packages/core-server/projects/postgres.test.mjs` を実行する。試験は一時ディレクトリに空のクラスタを作成し、TCP を無効にした専用 Unix ソケットで、独立したプールと API からの再読込・同時保存・スコープの分離を確認する。

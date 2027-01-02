# solidtime の読み取り

サーバーから `@project-management/core-server/solidtime` の `readSolidtime({ apiBaseUrl, organizationId, token })` を呼ぶ。接続先はサーバーの信頼済み設定にある API v1 のベース URL（例 `https://time.example.test/api/v1/`）を渡す。HTTPS を使い、ループバック上のテスト用サーバーでは HTTP も利用できる。

成功時は `organizationId`、認証済みの `userId`、組織内の `memberId`、閲覧可能な `clients`、`projects` と設定された範囲の `entries` を返す。案件の `clientId` と `defaultBillable` は読み取った時点の値。記録には案件、実働・休憩の種別、開始・終了と記録自身の請求フラグを保持する。進行中なら `end` は `null`、請求フラグの省略・`null` は `billable: null` になる。

## 読み取った記録を計算に渡す

`entries` は上流の開始時刻降順・同時刻は ID 昇順で全記録を保持する。solidtime では開始と終了が同時刻の完了記録も有効で、この行もページの件数と ID の重複検査に含める。[上流の終了時刻の規則](https://github.com/solidtime-io/solidtime/blob/c7afc0c22bed7559b2078ad5e484cf38d946ae18/app/Http/Requests/V1/TimeEntry/TimeEntryStoreRequest.php#L76-L85)・[上流の一覧の並び順](https://github.com/solidtime-io/solidtime/blob/c7afc0c22bed7559b2078ad5e484cf38d946ae18/app/Http/Controllers/Api/V1/TimeEntryController.php#L193-L208)

実績の集計入力と未登録候補の計算には、同じ読み取り結果の `calculationEntries` を渡す。全ページの検査後、完了した 0 秒の行だけを除いた配列で、残った行の順序と全フィールドを保持する。候補から登録済みの区間を引く際には、進行中・休憩・非請求の区間も使用する。次の例の `asOf` は集計時点、`activity` は本人の端末から得た活動区間を表す。[候補計算の実装](../../domain/candidates/index.ts)

```ts
const snapshot = await readSolidtime(connection);
const candidates = findUnregisteredTime(
  { memberId: snapshot.memberId, asOf },
  activity,
  snapshot.calculationEntries,
);
```

## 確認した API

solidtime v0.25.0 の公開実装を参照した。以下のパスは `/api/v1/` からの相対パス。[ルート定義](https://github.com/solidtime-io/solidtime/blob/c7afc0c22bed7559b2078ad5e484cf38d946ae18/routes/api.php)

- `GET users/me` でユーザー ID を取得する。`GET users/me/memberships` はそのユーザーの全所属を返す。指定の `organization.id` に一致する所属がちょうど一つのとき、その `id` をメンバー ID とする。[所属一覧](https://github.com/solidtime-io/solidtime/blob/c7afc0c22bed7559b2078ad5e484cf38d946ae18/app/Http/Controllers/Api/V1/UserMembershipController.php)・[所属の応答形式](https://github.com/solidtime-io/solidtime/blob/c7afc0c22bed7559b2078ad5e484cf38d946ae18/app/Http/Resources/V1/Member/PersonalMembershipResource.php)
- `GET organizations/{id}/clients` と `GET organizations/{id}/projects` は `archived=all` で終了済みも取得する。`page` は 1 から順に増やし、応答の現在ページ、最終ページ、ページサイズ、総件数、受信件数を照合する。[クライアント一覧](https://github.com/solidtime-io/solidtime/blob/c7afc0c22bed7559b2078ad5e484cf38d946ae18/app/Http/Controllers/Api/V1/ClientController.php)・[案件一覧](https://github.com/solidtime-io/solidtime/blob/c7afc0c22bed7559b2078ad5e484cf38d946ae18/app/Http/Controllers/Api/V1/ProjectController.php)
- `GET organizations/{id}/time-entries` は既定の `member` で全要求に `member_id` を指定し、`organization` では省略する。`limit=100` と受信済み件数の `offset` を送り、`meta.total` まで取得する。各行の `organization_id` を照合し、`user_id` が UUID であることを確認する。`member` では `user_id` も本人と照合する。[時間記録一覧](https://github.com/solidtime-io/solidtime/blob/c7afc0c22bed7559b2078ad5e484cf38d946ae18/app/Http/Controllers/Api/V1/TimeEntryController.php#L117-L189)・[記録の応答形式](https://github.com/solidtime-io/solidtime/blob/c7afc0c22bed7559b2078ad5e484cf38d946ae18/app/Http/Resources/V1/TimeEntry/TimeEntryResource.php)

- 報告書では、開始時刻の範囲を指定して `start`、`end`、`limit=500` で取得する。2 ページ目からは 4 件ずつ並べて読み、総件数と ID の重複を照合する。終了時刻では絞り込めないため、期間より前に始まった長い記録は `findLongEntries` が全履歴から探す。どちらの条件も開始時刻に対するもので、`start` を含み `end` を含まない。[絞り込みの実装](https://github.com/solidtime-io/solidtime/blob/c7afc0c22bed7559b2078ad5e484cf38d946ae18/app/Service/TimeEntryFilter.php)

`SOLIDTIME_ENTRY_SCOPE=organization` では、選択した組織の全アカウントの記録を本人の `memberId` に正規化する。請求対象の実働は、異なる記録の区間が重なってもそれぞれ加算する。報告書の素材と未登録候補の照合にも同じ範囲を使う。組織全体を閲覧する権限がなく 403 が返れば取得失敗となる。確認済みの時間登録はどちらの設定でも接続中のメンバーに行い、応答の `user_id` を本人と照合する。

取得に失敗した場合、本人の所属を確定できない場合、ページ間で件数が変化した場合や ID が重複した場合は例外で終了する。全件を確認した空の一覧は空配列で返す。上流のページ間で同時更新があった場合、各ページを同一時点のスナップショットとして取得する保証はない。

`npm test` はループバックの模擬 API で本人限定・組織全体の取得、複数ページ、空の一覧、失敗、接続先と認証情報の扱いを検証する。

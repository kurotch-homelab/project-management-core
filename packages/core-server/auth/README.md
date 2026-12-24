# 本人認証と接続設定

通常の Web で「接続設定」を開く。ログイン後、許可済みの組織を選んで保存すると、サーバーが solidtime のユーザー ID と所属を確認してから選択を保存する。「未接続」を保存すると集計用の読み取りを停止する。設定画面は接続用の URL やトークンを扱わない。

## サーバーの設定

以下はアプリのサーバープロセス用の環境変数。Web のビルド時には渡さない。アプリ自体はループバックで待ち受ける。ブラウザーからは HTTPS の同一オリジンでアクセスし、プロキシは本文・Cookie・Authorization・コールバックのクエリをログに含めないようにする。

| 変数 | 値 |
| --- | --- |
| `APP_ORIGIN` | ブラウザーから見た HTTPS オリジン。例 `https://app.example.test` |
| `OIDC_ISSUER` | 許可する OpenID Provider の issuer 識別子。Discovery と ID トークンで照合する |
| `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | Authorization Code、PKCE (S256)、`client_secret_post` を使うクライアント。登録するリダイレクト URI は `APP_ORIGIN/auth/callback` |
| `OIDC_OWNER_SUBJECT` | この issuer とクライアントで本人に発行される安定した `sub` |
| `SOLIDTIME_API_BASE_URL` | サーバーが信頼する単一の HTTPS API ベース。例 `https://time.example.test/api/v1/` |
| `SOLIDTIME_TOKEN`, `SOLIDTIME_USER_ID` | 読み取り用の資格情報と、その資格情報に期待する solidtime ユーザー UUID |
| `SOLIDTIME_ORGANIZATION_IDS` | 本人に選択を許可する組織 UUID のカンマ区切りリスト |
| `CONTRACT_DATABASE_URL` | 月別契約・案件所属・端末同期のサーバー専用 PostgreSQL 接続文字列。使用する機能のテーブルを用意する |
| `SOLIDTIME_SELECTION_FILE` | 選択した組織 UUID または `null` を保存するファイルの絶対パス。Web の配信範囲外に、サーバー専用の書き込み可能な親ディレクトリを用意する |

接続設定は単一サーバー用。空の保存先では未接続で開始し、組織の選択は原子的なファイル置換で再起動後も保持する。所属確認中に別のタブで新しい選択や切断が保存されると、古い操作は 409 を返す。設定の ETag はセッションと保存版ごとに変わり、同じ版に復帰したときだけ画面の下書きを再利用する。環境変数を変更したら再起動する。OIDC のセッションはプロセス内に保持し、ID トークンの有効期限と8時間のうち短い方で失効する。ログアウト、再起動、セッション数の上限到達時の古いセッションの破棄でも失効する。

`POST /auth/login` でログインを開始し、`GET /auth/callback` でサーバー側の `openid-client` が応答を検証する。`POST /auth/logout` でこのアプリのセッションを破棄する。本人用の書き込みは設定済みのオリジンを照合する。`/v1/*` は [端末同期の POST](../sync/README.md) を除き、`createApp` で本人確認した後に実行される。集計には保存済みの組織と検証済みの solidtime ユーザーに属するメンバーの記録を渡す。応答と契約キーの `connectionId` は設定済み接続先 URL から生成した不透明な識別子。時刻は日本時間、週の開始は月曜。端末は[登録時の本人と所属の範囲](../sync/README.md#本人用-web-での確認)が一致するものだけを集計する。DB を設定すると案件一覧・所属変更と集計は同じ本人・組織・接続先の確認済み所属履歴を使用する。DB なしでは時間集計を利用でき、所属履歴がない実績はクライアント未割当となる。月別契約の取得・保存には契約 DB が必要で、未設定や接続失敗時には 503 を返す。[案件履歴テーブル](../projects/001_project_history.sql)

認証の未設定時も `/api/health` と公開の架空デモを利用できる。ブラウザー試験と HTTP 試験には OpenSSL の CLI を用意する。試験プロセス内でループバックの HTTPS 証明書、模擬 issuer、架空の solidtime API を作る。

# 本人認証と接続設定

通常の Web でメニューの「接続」を開く。固定の本人と solidtime 接続を設定した場合は、ログイン後に許可済みの組織を選んで保存すると、サーバーが solidtime のユーザー ID と所属を確認してから選択を保存する。「未接続」を保存すると集計用の読み取りを停止する。設定画面は接続用の URL やトークンを扱わない。

## サーバーの設定

以下はアプリのサーバープロセス用の環境変数。Web のビルド時には渡さない。アプリ自体はループバックで待ち受ける。ブラウザーからは HTTPS の同一オリジンでアクセスし、プロキシは本文・Cookie・Authorization・コールバックのクエリをログに含めないようにする。

| 変数 | 値 |
| --- | --- |
| `APP_ORIGIN` | ブラウザーから見た HTTPS オリジン。例 `https://app.example.test` |
| `OIDC_ISSUER` | 許可する OpenID Provider の issuer 識別子。Discovery と ID トークンで照合する |
| `OIDC_CLIENT_ID` | Authorization Code と PKCE (S256) を使うクライアント。登録するリダイレクト URI は `APP_ORIGIN/auth/callback` |
| `OIDC_CLIENT_SECRET` | `client_secret_post` 用の既存のシークレット。次の変数とどちらか一方だけを設定する |
| `OIDC_CLIENT_ASSERTION_FILE` | 短期の署名付きワークロード JWT を格納する通常ファイルの絶対パス。例 `/run/credentials/example-app/client.jwt` |
| `OIDC_ACCESS_MODE` | 省略時は `fixed-subject`。IdP がアプリへの割当を管理する場合は `provider-assigned` |
| `OIDC_OWNER_SUBJECT` | 固定方式で必須。この issuer とクライアントで本人に発行される安定した `sub`。割当方式では変数自体を設定しない |
| `SOLIDTIME_API_BASE_URL` | サーバーが信頼する単一の HTTPS API ベース。例 `https://time.example.test/api/v1/` |
| `SOLIDTIME_TOKEN`, `SOLIDTIME_USER_ID` | 読み取り用の資格情報と、その資格情報に期待する solidtime ユーザー UUID |
| `SOLIDTIME_ENTRY_SCOPE` | `member`（既定）は接続中の本人、`organization` は選択した組織の全アカウントを本人の稼働として読む。他の値（空文字列を含む）では接続設定が無効になる |
| `SOLIDTIME_ORGANIZATION_IDS` | 本人に選択を許可する組織 UUID のカンマ区切りリスト |
| `CONTRACT_DATABASE_URL` | 月別契約・案件所属・端末同期のサーバー専用 PostgreSQL 接続文字列。使用する機能のテーブルを用意する |
| `SOLIDTIME_SELECTION_FILE` | 選択した組織 UUID または `null` を保存するファイルの絶対パス。Web の配信範囲外に、サーバー専用の書き込み可能な親ディレクトリを用意する |

### 組み込み側から solidtime のトークンを渡す場合

OAuth のように更新されるトークンを使うときは、`SOLIDTIME_TOKEN` を設定せず、`createApp` の第 5 引数に、現在のトークンを返す `token` を持つオブジェクトを渡す。

```ts
createApp(env, store, extensions, registration, {
  token: async () => currentAccessToken(),
  rejected: token => renewSoon(token), // 省略可
});
```

本体は solidtime を使う操作のたびに `token` を呼ぶため、更新したトークンは再起動なしで次の操作から使われる。`null` は未接続を表し、集計などの読み取りと時間登録を行わない。`token` の例外は一時的な失敗として扱う。solidtime が 401 を返すと、使ったトークンを `rejected` に渡す。失敗した操作は再試行しないので、組み込み側は次の操作までに更新するか未接続に切り替える。取得、更新、保管は組み込み側が受け持つ。固定トークンとオブジェクトの両方を渡した場合や、どちらもない場合は未設定として扱う。接続先のユーザーと所属の照合は固定トークンと同じ。

### IdP で利用者を割り当てる場合

IdP 側で、このクライアントへの割当を必須にし、未割当の利用者には認可コードを発行しないよう設定する。サーバーには `APP_ORIGIN`、`OIDC_ISSUER`、`OIDC_CLIENT_ID`、クライアント認証情報を一方式だけ設定し、`OIDC_ACCESS_MODE=provider-assigned` を指定する。初回の確認には DB、solidtime の資格情報、拡張の導入は不要。

「接続」でログインすると、`GET /v1/settings` は未接続の設定（`organizations: []`、`organizationId: null`）を返す。拡張 0 件では `GET /v1/extensions` の一覧と履歴も空になる。アプリは検証済み ID トークンの `sub` をセッションごとにサーバー内に保持する。Cookie と設定の ETag には独立したランダム値を使う。割当の変更は次のログインに反映される。発行済みセッションの期限は下記のとおり。

既存の solidtime 資格情報と組織選択は単一の本人用。割当方式ではその保存先を開かず、接続設定の変更、集計・契約・案件・候補・登録、メール設定と配送、MCP、端末同期、導入済み拡張や報告書の利用を拒否する。固定方式に戻すには `OIDC_ACCESS_MODE=fixed-subject` と対応する `OIDC_OWNER_SUBJECT` を設定して再起動する。モードを省略した場合も固定の主体が必要。未知のモード、割当方式と固定の主体の併記（空文字列を含む）ではログインを開始できない。

### クライアント認証とセッション

ファイル方式では、認可サーバーにワークロードの署名鍵、発行者、主体、対象者と `OIDC_CLIENT_ID` の対応を登録する。配信範囲外の読み取り専用マウントなどを使い、ファイルとリンク先を含む経路全体を信頼する管理者・発行元だけが変更できるようにする。コード交換のたびに指定パスを開くため、発行元はファイルやリンクを原子的に差し替えられる。

ファイルは末尾の改行（任意）を含めて 16 KiB までの compact JWS 形式の JWT とする。`iss`、`sub`、`aud` と整数秒の `exp` が必要で、有効期限は現在から 1 時間以内。`iat` があれば発行から満了までを 1 時間以内とし、未来の `iat`・`nbf` は拒否する。認可コードの交換時にトークンエンドポイントの POST 本文で `client_id`、`client_assertion_type`、`client_assertion` を送る。ファイルの読み取りや検査の失敗時はログインを拒否する。クライアントの認証後、アプリは ID トークンの署名、issuer、audience、有効期限、nonce と主体を検証する。固定方式では主体と `OIDC_OWNER_SUBJECT` の完全一致も必要。

固定方式の接続設定は単一サーバー用。空の保存先では未接続で開始し、組織の選択は原子的なファイル置換で再起動後も保持する。所属確認中に別のタブで新しい選択や切断が保存されると、古い操作は 409 を返す。設定の ETag はセッションと保存版ごとに変わり、同じ版に復帰したときだけ画面の下書きを再利用する。環境変数を変更したら再起動する。OIDC のセッションはプロセス内に保持し、ID トークンの有効期限と8時間のうち短い方で失効する。ログアウト、再起動、セッション数の上限到達時の古いセッションの破棄でも失効する。

`POST /auth/login` でログインを開始し、`GET /auth/callback` でサーバー側の `openid-client` が応答を検証する。`POST /auth/logout` でこのアプリのセッションを破棄する。本人用の書き込みは設定済みのオリジンを照合する。`/v1/*` は [端末同期の POST](../sync/README.md) を除き、`createApp` で本人確認した後に実行される。集計には本人の所属を確認した組織から `SOLIDTIME_ENTRY_SCOPE` に従って取得した記録を渡す。応答と契約キーの `connectionId` は設定済み接続先 URL から生成した不透明な識別子。時刻は日本時間、週の開始は月曜。端末は[登録時の本人と所属の範囲](../sync/README.md#本人用-web-での確認)が一致するものだけを集計する。DB を設定すると案件一覧・所属変更と集計は同じ本人・組織・接続先の確認済み所属履歴を使用する。DB なしでは時間集計を利用でき、所属履歴がない実績はクライアント未割当となる。月別契約の取得・保存には契約 DB が必要で、未設定や接続失敗時には 503 を返す。[案件履歴テーブル](../projects/001_project_history.sql)

認証の未設定時も `/api/health` と公開の架空デモを利用できる。ブラウザー試験と HTTP 試験には OpenSSL の CLI を用意する。試験プロセス内でループバックの HTTPS 証明書、模擬 issuer、架空の solidtime API を作る。

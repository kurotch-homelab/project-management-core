# 組み込み用 core-sdk

SDK は Linux/amd64 用の OCI イメージです。イメージのルートには本体 Web・サーバーのビルド入口、`package.json`、`package-lock.json`、`sdk.json` があり、`/packages/` に core-web、core-server、domain、extension-api の npm アーカイブがあります。core-web は React コンポーネント、CSS、画面が使う公開例を含みます。core-server は JavaScript、型宣言、SQL マイグレーションを含みます。各アーカイブに MIT ライセンス全文を同梱します。

## イメージから組み込む

検査済みの OCI アーカイブから以下の手順で層を取り出せます。

```sh
image=/tmp/core-sdk.tar
layout=$(mktemp -d)
tar -xf "$image" -C "$layout"
layer=$(skopeo inspect --raw "oci:$layout:core-sdk" | python3 -c 'import json, sys; print(json.load(sys.stdin)["layers"][0]["digest"])')
mkdir consumer
tar -xzf "$layout/blobs/sha256/${layer#sha256:}" -C consumer
cd consumer
```

Node と npm の版をルートの `package.json` に合わせて実行します。

```sh
npm ci
npm run build
npm start
```

4 つの本体パッケージは lockfile が指す相対パスのアーカイブから導入されます。第三者の依存は lockfile のハッシュで固定した公開 npm パッケージです。初回の取得後は同じキャッシュで `npm ci --offline` を使えます。`http://127.0.0.1:3000/` で通常のホームを開けます。初期状態は拡張 0 件です。

IdP でこのアプリへの割当を必須にする場合は、SDK のサーバーに `OIDC_ACCESS_MODE=provider-assigned` を設定し、`OIDC_OWNER_SUBJECT` を省略します。割当済みの利用者は接続前の設定と拡張 0 件の一覧を確認できます。[認証設定と利用できる操作](../packages/core-server/auth/README.md#idp-で利用者を割り当てる場合)

## ページ・接続・お知らせを追加する

イメージの `apps/web/src/extensions.ts` だけを差し替えてビルドします。型と画面の枠は `@project-management/core-web/shell` にあります。初期状態の一覧は空です。

```ts
import type { WebExtensions } from "@project-management/core-web/shell";

export const extensions: WebExtensions = {
  pages: [{ id: "example-page", section: "reports", title: "例のページ", load: () => import("./ExamplePage") }],
  connections: [{ id: "example-service", title: "例のサービス", load: () => import("./ExampleService") }],
  banners: [{ id: "example-notice", load: () => import("./ExampleNotice") }],
  hiddenPages: ["mcp"],
  demo: false,
  deviceAppUrl: "https://example.test/device-app",
};
```

- 各ファイルは部品を `default` で公開します。ページと接続は `{ setUnsaved(dirty: boolean): void }` を受け取り、未保存の入力があるあいだ `true` を渡します。
- ページは `/?view=<id>` で開きます。`section` は `work`、`clients`、`billing`、`reports`、`settings` のどれかです。ページは `ContentLayout` と `Header variant="h1"` を描き、接続は枠と見出しを除いた中身だけを描きます。お知らせは画面の下端に出ます。何も表示しないときは `null` を返せます。後から出ても伸びても、本文は動きません。
- ページと接続は、読み込み中に `@project-management/core-web/states` の `Loading` を出します。枠はそれが消えるまで下の部分を表示しないので、見出しが後から動きません。本人が開いた部分の読み込みには `<Loading asked>` を使うと、下の部分が残ります。
- 見出しより上にあり、読み直すと長さが変わりうる部分は、`@project-management/core-web/shell` の `<Steady id="...">` で囲みます。画面に戻ったときの読み直しで見出しが動かなくなります。見出し自体は外に置き、`id` はページの中で重ならない名前にします。接続は枠が囲みます。
- `id` は英小文字で始まる 40 文字以内の英小文字・数字・ハイフンです。本体のページ、`settings`、追加したほかの項目と重複できません。不正な ID と重複は、画面に原因を表示して停止します。
- `hiddenPages` のページはメニュー、アドレス、本体内のリンクから外れます。`home` と、ログイン後に戻る `connections` は隠せません。`report-drafts` は拡張機能の有無にかかわらずメニューに出ます。報告書を使わない構成では `hiddenPages` に加えます。`demo: false` でデモのリンクとアドレスを外します。
- `deviceAppUrl` は任意です。端末アプリの配布ページを https のアドレスか `/` で始まるパスで指定すると、「端末を追加」の手順にリンクが出ます。省略すると「アプリは配布元から入れてください」と表示します。
- 同一オリジンの `/?view=...` へのリンクは、枠が再読み込みなしで開きます。`@project-management/core-web/states` の `Loading`、`EmptyState`、`SignedOut` を使うと、本体と同じ状態表示になります。

枠と画面の決まりは[画面設計](https://github.com/kurotch-homelab/project-management-core/blob/main/docs/project-management/DESIGN.md#共通の枠)を参照してください。

## 非発行の検証

一般ユーザーの使い捨て Linux 環境に Python 3.9 以降、Skopeo、OpenSSL、PostgreSQL のサーバー・クライアントツール、指定の Node・npm、Chromium とその共有ライブラリを用意します。検証するコミットのクリーンなチェックアウトで実行します。

```sh
npm ci
npx --no-install playwright-core install --only-shell chromium
sh sdk/verify.sh /tmp/core-sdk.tar
```

インストール済みブラウザーの実行パスは `CHROMIUM_PATH` に指定できます。検証はイメージの全層、OCI 記述子、パッケージ内部を公開ファイル一覧とビルド入力に照合します。ソースマップと埋め込みソースを拒否し、削除前の層やアーカイブ内に架空ファイルを置いた対照試験も行います。検査した層を空ディレクトリに展開し、ローカルパッケージの解決先を確認してから Web とサーバーをビルドします。実際のループバック HTTP とブラウザーで通常のホーム、認証前の応答、模擬ログイン後の空の拡張一覧、未定義 API、表示失敗からの再確認を試します。続けて `extensions.ts` を合成のページ、接続、お知らせに差し替えて再ビルドし、メニュー、移動、未保存の確認、非表示のページを確認します。梱包した SQL を空の一時 PostgreSQL に適用し、模擬ログイン後に合成端末からの同期、端末別の遅延、重複をまとめた候補の表示と閲覧時の書き込み 0 件も確認します。テスト用ドライバーは OCI の外で実行します。

## 正式リリース

リポジトリの正式な published リリースで `vX.Y.Z`、本体の版、リリース参照、タグのコミット、main の履歴が一致した場合に、検証済みアーカイブを発行ジョブに渡します。発行側は転送後の SHA-256 とタグの現在位置を照合し、同じ OCI ダイジェストで `ghcr.io/kurotch-homelab/project-management-core-sdk:X.Y.Z` にコピーします。イメージラベルと `/sdk.json` に版、元コミット、拡張 API 版を記録します。

発行ジョブは照合した tar の外側にある OCI ファイルだけを新しいディレクトリに書き出します。一般ユーザーの権限で `oci:<directory>:core-sdk` から manifest と圧縮済みの層を転送します。同じ版の発行は直列に実行し、レジストリのタグが同じ manifest を指していれば転送済みとして扱います。異なるダイジェストがある場合や存在確認に失敗した場合は停止します。

### v0.1.0 の検査済み配布物を再送する

リポジトリの **Actions → Core SDK → Run workflow** で `main` を選びます。対象は [v0.1.0](https://github.com/kurotch-homelab/project-management-core/releases/tag/v0.1.0) の [元の release 実行](https://github.com/kurotch-homelab/project-management-core/actions/runs/51631837454) が保存した `checked-core-sdk` に固定されています。再送時は正式リリースの現存、元コミットとタグ、main 履歴、当時の本体の版、verify の成功、artifact の出所と有効期限を確認します。転送時に元の tar と manifest の SHA-256 を照合します。artifact の期限切れや削除で照合できない場合は再送を終了します。

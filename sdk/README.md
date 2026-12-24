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

## 非発行の検証

一般ユーザーの使い捨て Linux 環境に Python 3.9 以降、Skopeo、OpenSSL、PostgreSQL のサーバー・クライアントツール、指定の Node・npm、Chromium とその共有ライブラリを用意します。検証するコミットのクリーンなチェックアウトで実行します。

```sh
npm ci
npx --no-install playwright-core install --only-shell chromium
sh sdk/verify.sh /tmp/core-sdk.tar
```

インストール済みブラウザーの実行パスは `CHROMIUM_PATH` に指定できます。検証はイメージの全層、OCI 記述子、パッケージ内部を公開ファイル一覧とビルド入力に照合します。ソースマップと埋め込みソースを拒否し、削除前の層やアーカイブ内に架空ファイルを置いた対照試験も行います。検査した層を空ディレクトリに展開し、ローカルパッケージの解決先を確認してから Web とサーバーをビルドします。実際のループバック HTTP とブラウザーで通常のホーム、認証前の応答、模擬ログイン後の空の拡張一覧、未定義 API、表示失敗からの再確認を試します。梱包した SQL を空の一時 PostgreSQL に適用し、模擬ログイン後に合成端末からの同期、端末別の遅延、重複をまとめた候補の表示と閲覧時の書き込み 0 件も確認します。テスト用ドライバーは OCI の外で実行します。

## 正式リリース

リポジトリの正式な published リリースで `vX.Y.Z`、本体の版、リリース参照、タグのコミット、main の履歴が一致した場合に、検証済みアーカイブを発行ジョブに渡します。発行側は転送後の SHA-256 とタグの現在位置を照合し、同じ OCI ダイジェストで `ghcr.io/kurotch-homelab/project-management-core-sdk:X.Y.Z` にコピーします。イメージラベルと `/sdk.json` に版、元コミット、拡張 API 版を記録します。

# 7z-wasm 同梱ファイルについて

このフォルダには、7-Zip 24.09をWebAssembly化した `7z-wasm` 1.2.0を同梱しています。

- 出典: https://github.com/use-strict/7z-wasm
- 7-Zip: https://www.7-zip.org/
- ライセンス: `License.txt` と `unRarLicense.txt` を参照してください。

## ファイル

- `7zz.es6.js`
  - npmパッケージ `7z-wasm@1.2.0` の同名ファイルを無改変で配置しています。
  - SHA-256: `f2010cb8d734cac7290a2b27278b30f2bbcd0d354f900173b4cad6b7d46a767a`
- `7zz.wasm.gz.b64`
  - npmパッケージ同梱の `7zz.wasm` をgzip圧縮し、Base64テキスト化したものです。
  - ブラウザ側で展開し、実行前にSHA-256を検証します。
  - 元の `7zz.wasm` のSHA-256: `e16c6997e2eaa89575c0dd1f305074be629c3f4d87246244d37fd19debc8a285`

GitHubのWeb API経由でバイナリを直接配置できないため、WASM本体はテキスト形式で保持しています。内容そのものは無改変です。

## 再生成方法

npmから `7z-wasm@1.2.0` を取得し、`package/7zz.wasm` に対して次と同等の処理を行います。

```python
from pathlib import Path
import base64, gzip, textwrap

data = Path("package/7zz.wasm").read_bytes()
encoded = base64.b64encode(gzip.compress(data, compresslevel=9, mtime=0)).decode("ascii")
Path("7zz.wasm.gz.b64").write_text("\n".join(textwrap.wrap(encoded, 100)) + "\n")
```

更新時は、バージョン、出典、ライセンス、SHA-256をこのファイルと `../../worker.js` の両方で更新してください。

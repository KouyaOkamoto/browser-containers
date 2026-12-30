# sucrase 3.35.1

TypeScriptとJSXを、ブラウザで動くJavaScriptに変換するために同梱しています。元のコードには変更を加えず、依存するものも含めてesbuildで1つのファイルにまとめました。

作り直すときは、別のフォルダーで次のようにします。

```sh
npm install --ignore-scripts sucrase@3.35.1 esbuild@0.28.2
echo "export { transform } from 'sucrase';" > entry.mjs
npx esbuild entry.mjs --bundle --format=esm --platform=browser --minify --legal-comments=none --outfile=sucrase.js
```

ライセンスは、含まれるパッケージごとに `LICENSE` にまとめています。

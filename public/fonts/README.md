# Self-hosted fonts

`app/fonts.css` and `public/fonts/*.woff2` include the Google Fonts CSS2 WOFF2 variable-font distributions for Inter (300–700), JetBrains Mono (400–500), Newsreader (normal and italic, 200–800), and Nunito (normal and italic, 200–1000). Their upstream Unicode subset ranges are retained. Source: https://fonts.google.com/ and https://github.com/google/fonts/tree/main/ofl (Inter v20, JetBrains Mono v24, Newsreader v26, Nunito v32). The OFL texts are alongside the assets. All font URLs are same-origin with `font-display: swap`; do not add remote font imports.

## Chinese companions

- **Zhuque Fangsong (technical preview)** v0.212: [official prerelease](https://github.com/TrionesType/zhuque/releases/tag/v0.212), `ZhuqueFangsong-Regular.ttf` from `ZhuqueFangsong-v0.212.zip` (SHA-256 `bb8b661a7643d2296a72d9d10530a00949419c4e527fb61783f73c2ba1a8c062`). Converted in full to WOFF2 with fontTools 4.68.0; no subsetting or name changes. CSS alias: `Zhuque Fangsong Preview`. License: `OFL-zhuque.txt`.
- **Source Han Sans CN VF / 思源黑体**: Adobe's [2.005R Simplified Chinese regional subset WOFF2](https://github.com/adobe-fonts/source-han-sans/blob/2.005R/Variable/WOFF2/OTF/Subset/SourceHanSansCN-VF.otf.woff2), unmodified, SHA-256 `7087698d52240614659957608d8c4ad446759aee3208409dc9f566412e7af8f4`. License: `OFL-source-han-sans.txt`. Variable weights 200–900, no separate regional fonts.

The Source Han subset is 8 MB and Zhuque 4.8 MB; matching CJK text downloads the entire corresponding file lazily. Glyphs absent from the regional subset fall back to system fonts. No font is pulled remotely at runtime.

## Scope

Hermes and DingTalk plain chat, composers, and Hermes formatted replies use Nunito + Source Han Sans CN, with 1.5 leading for 18px message bodies; composers retain their size and 1.15 leading. Plain text preserves existing newlines; adjacent Markdown blocks have one line of separation, and code remains monospace. Standalone Markdown preview bodies are 18px and use Newsreader + Zhuque: read-only Milkdown bodies (Files note/file, Read Later, task/idea, project, meeting, and knowledge previews), Hermes plan preview and Markdown in the workspace viewer. Editable Milkdown, drawer chrome, non-Markdown file previews, and separately upstream Native Chat are unchanged. The read-only Milkdown theme's body/title/code variables are overridden only within its preview wrapper.

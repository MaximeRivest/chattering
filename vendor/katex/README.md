# KaTeX 0.19.1

Pinned distribution assets (`katex.min.js`, `copy-tex.min.js`, `katex.min.css`,
and WOFF2 math fonts) from the published KaTeX npm package. MIT licensed; see
`0.19.1/LICENSE`.

Archive: https://registry.npmjs.org/katex/-/katex-0.19.1.tgz
SHA-256: `24da5a599eb2fcede2e270b99a6ff48bca816beecc95feeb84e8cccbd1bb34fd`

Reproduce with `python3 scripts/vendor-katex.py`. Loaded on demand when a
conversation transcript, note, or Markdown view renders `$...$` or `$$...$$`
LaTeX math, with `@font-face` declarations trimmed to WOFF2 so unused legacy
`.woff`/`.ttf` files are neither shipped nor requested.

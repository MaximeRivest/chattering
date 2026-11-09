# Readability 0.6.0

Unmodified files from Mozilla's published `@mozilla/readability` npm package
(the code behind Firefox's Reader View). Apache-2.0; see `0.6.0/LICENSE.md`.

Archive: https://registry.npmjs.org/@mozilla/readability/-/readability-0.6.0.tgz
SHA-256: `6d3c3cc50dad51b543925deadc66d5b58cd2262d1d585f2ae0a44975627ad919`

Used by the reading list (design/111):

- in the page (`reading-ui.js`), on a web page the server fetched for a link
  saved without its content (a link shared from a phone, a link pasted in
  Chattering): the browser's own `DOMParser` makes an inert document, and
  Readability takes the article out of it;
- on the server (`reading.js`), only when no browser is involved (the CLI),
  with the package's own `JSDOMParser`;
- in the browser extension (`browser-extension/vendor/`, the same file), on
  the page the person is looking at.

Nothing it returns is trusted: the article is cleaned again with DOMPurify
when it is shown, and shown without scripts.

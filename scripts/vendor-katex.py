#!/usr/bin/env python3
"""Reproduce the pinned KaTeX bundle (standard library only)."""
import hashlib
import io
from pathlib import Path
import re
import tarfile
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
KATEX_VERSION = '0.19.1'
KATEX_SHA256 = '24da5a599eb2fcede2e270b99a6ff48bca816beecc95feeb84e8cccbd1bb34fd'


def download(url, sha256):
    data = urllib.request.urlopen(url).read()
    if hashlib.sha256(data).hexdigest() != sha256:
        raise RuntimeError('Checksum mismatch: ' + url)
    return data


def main():
    url = f'https://registry.npmjs.org/katex/-/katex-{KATEX_VERSION}.tgz'
    data = download(url, KATEX_SHA256)
    dest = ROOT / 'vendor/katex' / KATEX_VERSION
    fonts_dest = dest / 'fonts'
    fonts_dest.mkdir(parents=True, exist_ok=True)

    with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as archive:
        for src, name in [
            ('package/LICENSE', 'LICENSE'),
            ('package/dist/katex.min.js', 'katex.min.js'),
            ('package/dist/contrib/copy-tex.min.js', 'copy-tex.min.js'),
        ]:
            (dest / name).write_bytes(archive.extractfile(src).read())

        # Keep WOFF2 font declarations only (supported by all target browsers,
        # Android WebView, and e-ink WebView) so legacy .woff/.ttf files are
        # neither shipped nor requested.
        css = archive.extractfile('package/dist/katex.min.css').read().decode('utf-8')
        css = re.sub(
            r',url\(fonts/[^)]+\.woff\)\s*format\("woff"\),url\(fonts/[^)]+\.ttf\)\s*format\("truetype"\)',
            '',
            css,
        )
        (dest / 'katex.min.css').write_text(css, encoding='utf-8')

        woff2_count = 0
        for member in archive.getmembers():
            if member.isfile() and member.name.startswith('package/dist/fonts/') and member.name.endswith('.woff2'):
                fname = Path(member.name).name
                (fonts_dest / fname).write_bytes(archive.extractfile(member).read())
                woff2_count += 1

    print(f'Vendored KaTeX {KATEX_VERSION} ({woff2_count} WOFF2 fonts)')


if __name__ == '__main__':
    main()

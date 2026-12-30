#!/usr/bin/env node
'use strict';
// scripts/build-companion.js — Native Zero-Terminal Chattering Companion Packager (design/135).
//
// Builds lightweight, self-contained, zero-prerequisite Chattering Companion
// installers reusing Chattering's release/installer conventions (scripts/build-release.js,
// scripts/build-installer.js, scripts/pe-windowed.js):
//
//   macOS   dist/Chattering-Companion-mac-<arm64|x64>.dmg
//           Chattering Companion.app (native Cocoa launcher handling
//           chattering-companion:// Apple Events, LSUIElement, frog icon,
//           bundled Node.js + companion payload) + /Applications symlink.
//   Windows dist/Chattering-Companion-win-<x64|arm64>.exe
//           Per-user Inno Setup 6 installer (zero admin rights), windowed
//           Chattering Companion.exe (no black console popup via pe-windowed.js),
//           Start Menu shortcut, optional Desktop/Autostart, HKCU
//           chattering-companion:// protocol handler.
//   Linux   dist/Chattering-Companion-linux-<x64|arm64>.tar.gz
//           Bundled Node.js + executable chattering-companion + .desktop entry
//           (MimeType=x-scheme-handler/chattering-companion;) + install-companion.sh.
//
// Usage:
//   node scripts/build-companion.js [options]
//   --dry-run                Print manifest & target info without writing files
//   --stage-only             Stage runnable bundle directory without packing installer
//   --skip-installer         Build staged bundle (+ .tar.gz on Linux) without DMG/Inno
//   --no-node                Skip copying process.execPath into runtime/node (tests only)
//   --any-node               Allow Node version other than .node-version
//   --target <macos|win|linux>
//   --arch <x64|arm64>
//   --out-dir <dir>          Output directory (default: dist/)
//   --default-hub <url>      Default Hub URL written into companion-defaults.json
//                            (default: https://chattering.rockfrog.ai)

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');

const acorn = require('../vendor/acorn/8.19.0/acorn.js');
const { DEFAULT_HOSTED_HUB_URL, normalizeHubUrl } = require('../companion/desktop-companion.js');

const ROOT = path.join(__dirname, '..');

const COMPANION_ENTRYPOINTS = Object.freeze([
  'companion/desktop-companion.js',
  'chattering-node.js',
  'v2/hands/worker.js',
  'harness/agy-ask-hook.js',
  'harness/agy-live-hook.js',
  'harness/agy-mode-hook.js',
]);

const EXPLICIT_ASSETS = Object.freeze([
  'companion/ui.html',
  'package.json',
  'LICENSE',
  'icons/icon-512.png',
  'icons/chattering.ico',
  'icons/favicon.svg',
]);

// Files that belong strictly to the Hub server and MUST NEVER bloat the companion bundle.
const FORBIDDEN_SERVER_FILES = Object.freeze([
  'server.js',
  'app.html',
  'sw.js',
]);

function normalizeTarget(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) {
    if (process.platform === 'darwin') return 'macos';
    if (process.platform === 'win32') return 'win';
    if (process.platform === 'linux') return 'linux';
    throw new Error(`Unsupported host platform: ${process.platform}`);
  }
  if (s === 'darwin' || s === 'mac' || s === 'macos') return 'macos';
  if (s === 'win32' || s === 'win' || s === 'windows') return 'win';
  if (s === 'linux') return 'linux';
  throw new Error(`Unknown --target "${raw}" (expected macos, win, or linux).`);
}

function normalizeArch(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) {
    if (process.arch === 'arm64' || process.arch === 'x64') return process.arch;
    throw new Error(`Unsupported host arch: ${process.arch}`);
  }
  if (s === 'arm64' || s === 'aarch64') return 'arm64';
  if (s === 'x64' || s === 'amd64' || s === 'x86_64') return 'x64';
  throw new Error(`Unknown --arch "${raw}" (expected x64 or arm64).`);
}

function assetNameForTarget(target, arch) {
  const t = normalizeTarget(target);
  const a = normalizeArch(arch);
  if (t === 'macos') return `Chattering-Companion-mac-${a}.dmg`;
  if (t === 'win') return `Chattering-Companion-win-${a}.exe`;
  return `Chattering-Companion-linux-${a}.tar.gz`;
}

function xmlEscape(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function renderMacInfoPlist({
  version,
  bundleId = 'ai.rockfrog.chattering.companion',
  executable = 'ChatteringCompanion',
  iconFile = 'ChatteringCompanion',
} = {}) {
  const v = xmlEscape(version || '0.1.0');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleExecutable</key><string>${xmlEscape(executable)}</string>
  <key>CFBundleIconFile</key><string>${xmlEscape(iconFile)}</string>
  <key>CFBundleIdentifier</key><string>${xmlEscape(bundleId)}</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>Chattering Companion</string>
  <key>CFBundleDisplayName</key><string>Chattering Companion</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${v}</string>
  <key>CFBundleVersion</key><string>${v}</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.productivity</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSHumanReadableCopyright</key><string>Rockfrog</string>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleTypeRole</key><string>Viewer</string>
      <key>CFBundleURLName</key><string>${xmlEscape(bundleId)}.url</string>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>chattering-companion</string>
      </array>
    </dict>
  </array>
</dict></plist>
`;
}

function renderLinuxDesktopEntry({ installDir = '$HOME/.local/share/chattering-companion' } = {}) {
  return `[Desktop Entry]
Type=Application
Name=Chattering Companion
Comment=Connect this computer to Chattering (local folders & meeting capture)
Exec="${installDir}/chattering-companion" %u
Icon=${installDir}/icons/icon-512.png
Terminal=false
Categories=Development;Utility;Network;
MimeType=x-scheme-handler/chattering-companion;
StartupNotify=true
`;
}

function renderLinuxLauncher() {
  return `#!/bin/sh
# Chattering Companion launcher (design/135).
# Uses the bundled Node.js runtime — zero system Node prerequisite.
set -eu
APP_DIR="$(cd "$(dirname "$(readlink -f "$0" 2>/dev/null || printf '%s' "$0")")" && pwd -P)"
NODE="$APP_DIR/runtime/node/bin/node"
SCRIPT="$APP_DIR/companion/desktop-companion.js"
if [ ! -x "$NODE" ]; then
  NODE="$(command -v node 2>/dev/null || true)"
fi
if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
  printf 'chattering-companion: bundled Node.js runtime not found in %s\n' "$APP_DIR/runtime/node/bin/node" >&2
  exit 1
fi
if [ -f "$APP_DIR/companion-defaults.json" ]; then
  exec "$NODE" "$SCRIPT" --open --defaults="$APP_DIR/companion-defaults.json" "$@"
fi
exec "$NODE" "$SCRIPT" --open "$@"
`;
}

function renderThirdPartyMd(nodeVersion) {
  return [
    '# Third-party software in Chattering Companion',
    '',
    `Node.js ${nodeVersion}: MIT license and its bundled components (runtime/node/LICENSE).`,
    '',
    'Acorn 8.19.0 (vendor/acorn/8.19.0/acorn.js): MIT license.',
    '',
    'Chattering Companion itself: Apache-2.0 (LICENSE).',
    '',
  ].join('\n');
}

function walkAstRequires(ast, visitor) {
  (function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (
      node.type === 'CallExpression'
      && node.callee
      && node.callee.type === 'Identifier'
      && node.callee.name === 'require'
      && node.arguments.length === 1
      && node.arguments[0].type === 'Literal'
      && typeof node.arguments[0].value === 'string'
    ) {
      visitor(node.arguments[0].value);
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      const v = node[key];
      if (Array.isArray(v)) {
        for (const item of v) walk(item);
      } else {
        walk(v);
      }
    }
  })(ast);
}

/**
 * Computes the complete, minimal, self-contained file manifest for Chattering Companion
 * by tracing the exact transitive local `require()` closure via Acorn and combining with
 * explicit runtime helper assets (HTML UI, icons, Pi .ts extensions, LICENSE).
 */
function computeCompanionManifest(root = ROOT) {
  const seen = new Set();
  const queue = [];
  const missing = [];

  for (const entry of COMPANION_ENTRYPOINTS) {
    const abs = path.join(root, entry);
    if (!fs.existsSync(abs)) {
      missing.push({ from: '(entrypoint)', req: entry });
      continue;
    }
    queue.push(entry);
  }

  while (queue.length) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const abs = path.join(root, rel);
    const src = fs.readFileSync(abs, 'utf8');
    let ast;
    try {
      ast = acorn.parse(src, {
        ecmaVersion: 'latest',
        sourceType: 'script',
        allowHashBang: true,
        allowReturnOutsideFunction: true,
      });
    } catch (err) {
      throw new Error(`Failed to parse ${rel} while computing companion manifest: ${err.message}`);
    }

    walkAstRequires(ast, spec => {
      if (!spec.startsWith('.')) return;
      const rawTarget = path.normalize(path.join(path.dirname(rel), spec));
      const candidates = [rawTarget, `${rawTarget}.js`, `${rawTarget}.cjs`, `${rawTarget}.json`, path.join(rawTarget, 'index.js')];
      let resolved = null;
      for (const cand of candidates) {
        if (cand.startsWith('..')) continue;
        const absCand = path.join(root, cand);
        if (fs.existsSync(absCand) && fs.statSync(absCand).isFile()) {
          resolved = cand.split(path.sep).join('/');
          break;
        }
      }
      if (!resolved) {
        missing.push({ from: rel, req: spec });
        return;
      }
      if (/\.(c?js)$/.test(resolved)) {
        if (!seen.has(resolved)) queue.push(resolved);
      } else {
        seen.add(resolved);
      }
    });
  }

  for (const asset of EXPLICIT_ASSETS) {
    if (fs.existsSync(path.join(root, asset))) {
      seen.add(asset);
    }
  }

  // Include lightweight top-level Pi extensions (*.ts) referenced by v2/hands/adapters/base.js.
  const extDir = path.join(root, 'extensions');
  if (fs.existsSync(extDir)) {
    for (const ent of fs.readdirSync(extDir, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.endsWith('.ts')) {
        seen.add(`extensions/${ent.name}`);
      }
    }
  }

  const files = [...seen].sort();
  const forbiddenHit = files.filter(f => FORBIDDEN_SERVER_FILES.includes(f) || f.startsWith('runtime/node_modules/') || f.startsWith('vendor/mrmd-document/'));
  if (forbiddenHit.length) {
    throw new Error(`Companion bundle accidentally pulled in Hub server files: ${forbiddenHit.join(', ')}`);
  }

  let totalBytes = 0;
  for (const f of files) {
    totalBytes += fs.statSync(path.join(root, f)).size;
  }

  return { files, missing, totalBytes };
}

function writeChecksum(filePath) {
  const sha = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  fs.writeFileSync(filePath + '.sha256', `${sha}  ${path.basename(filePath)}\n`);
  return sha;
}

function copyNodeRuntime(destDir, target) {
  const isWin = target === 'win';
  const nodeDest = isWin
    ? path.join(destDir, 'runtime', 'node', 'node.exe')
    : path.join(destDir, 'runtime', 'node', 'bin', 'node');
  fs.mkdirSync(path.dirname(nodeDest), { recursive: true });
  fs.copyFileSync(process.execPath, nodeDest);
  if (!isWin) fs.chmodSync(nodeDest, 0o755);
  const nodeLicense = [
    path.join(path.dirname(process.execPath), 'LICENSE'),
    path.join(path.dirname(process.execPath), '..', 'LICENSE'),
  ].find(f => fs.existsSync(f));
  if (nodeLicense) {
    fs.copyFileSync(nodeLicense, path.join(destDir, 'runtime', 'node', 'LICENSE'));
  }
  return nodeDest;
}

function stagePayload({ root, stageDir, manifest, version, commit, target, arch, defaultHub, includeNode }) {
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  for (const rel of manifest.files) {
    const from = path.join(root, rel);
    const to = path.join(stageDir, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    try {
      const mode = fs.statSync(from).mode & 0o777;
      if (mode & 0o111) fs.chmodSync(to, 0o755);
    } catch {}
  }

  // Write companion-defaults.json right at the bundle root so double-clicking pre-fills
  // https://chattering.rockfrog.ai (or a custom self-hosted Hub URL).
  const defaultsObj = {
    hubUrl: defaultHub,
    openBrowser: true,
  };
  fs.writeFileSync(path.join(stageDir, 'companion-defaults.json'), JSON.stringify(defaultsObj, null, 2) + '\n');

  const buildMeta = {
    product: 'chattering-companion',
    version,
    commit,
    os: target,
    arch,
    node: process.version,
    defaultHubUrl: defaultHub,
    files: manifest.files.length,
    builtAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(stageDir, 'BUILD.json'), JSON.stringify(buildMeta, null, 2) + '\n');
  fs.writeFileSync(path.join(stageDir, 'THIRD_PARTY.md'), renderThirdPartyMd(process.version));

  let nodeDest = null;
  if (includeNode) {
    nodeDest = copyNodeRuntime(stageDir, target);
  }

  if (target === 'linux') {
    const launcherPath = path.join(stageDir, 'chattering-companion');
    fs.writeFileSync(launcherPath, renderLinuxLauncher(), { mode: 0o755 });
    fs.chmodSync(launcherPath, 0o755);
    fs.writeFileSync(path.join(stageDir, 'chattering-companion.desktop'), renderLinuxDesktopEntry());
    const instSrc = path.join(root, 'install', 'linux', 'install-companion.sh');
    const instDst = path.join(stageDir, 'install-companion.sh');
    fs.copyFileSync(instSrc, instDst);
    fs.chmodSync(instDst, 0o755);
  }

  return { stageDir, nodeDest, buildMeta };
}

function packageMacDmg({ root, outDir, stageDir, version, arch }) {
  const run = (file, args, opts = {}) => execFileSync(file, args, { stdio: 'inherit', ...opts });
  const dmgStage = path.join(outDir, `companion-mac-stage-${arch}`);
  fs.rmSync(dmgStage, { recursive: true, force: true });

  const appBundle = path.join(dmgStage, 'Chattering Companion.app');
  const contents = path.join(appBundle, 'Contents');
  const macOsDir = path.join(contents, 'MacOS');
  const resDir = path.join(contents, 'Resources');
  fs.mkdirSync(macOsDir, { recursive: true });
  fs.mkdirSync(resDir, { recursive: true });

  // Compile native Cocoa launcher (handles chattering-companion:// Apple Events cleanly).
  const objcSrc = path.join(root, 'install', 'macos', 'ChatteringCompanion.m');
  const execDst = path.join(macOsDir, 'ChatteringCompanion');
  const clangCheck = spawnSync('clang', ['--version'], { stdio: 'ignore' });
  if (clangCheck.status === 0 && fs.existsSync(objcSrc)) {
    run('clang', ['-fobjc-arc', '-framework', 'Cocoa', '-O2', '-Wall', '-Wextra', '-o', execDst, objcSrc]);
  } else {
    fs.copyFileSync(path.join(root, 'install', 'macos', 'ChatteringCompanion.sh'), execDst);
  }
  fs.chmodSync(execDst, 0o755);

  // Copy staged app directly into Contents/Resources/app for instant launch & clean signing layout.
  fs.cpSync(stageDir, path.join(resDir, 'app'), { recursive: true });

  // Generate multi-resolution frog .icns icon from icons/icon-512.png.
  const iconset = path.join(outDir, `ChatteringCompanion-${arch}.iconset`);
  fs.rmSync(iconset, { recursive: true, force: true });
  fs.mkdirSync(iconset, { recursive: true });
  const master = path.join(root, 'icons', 'icon-512.png');
  for (const [label, size] of [
    ['16x16', 16], ['16x16@2x', 32],
    ['32x32', 32], ['32x32@2x', 64],
    ['128x128', 128], ['128x128@2x', 256],
    ['256x256', 256], ['256x256@2x', 512],
    ['512x512', 512], ['512x512@2x', 1024],
  ]) {
    run('sips', ['-z', String(size), String(size), master, '--out', path.join(iconset, `icon_${label}.png`)], { stdio: 'ignore' });
  }
  run('iconutil', ['-c', 'icns', iconset, '-o', path.join(resDir, 'ChatteringCompanion.icns')]);
  fs.rmSync(iconset, { recursive: true, force: true });

  fs.writeFileSync(path.join(contents, 'Info.plist'), renderMacInfoPlist({ version }));
  fs.symlinkSync('/Applications', path.join(dmgStage, 'Applications'));

  const assetName = assetNameForTarget('macos', arch);
  const dmgPath = path.join(outDir, assetName);
  fs.rmSync(dmgPath, { force: true });
  run('hdiutil', ['create', '-volname', 'Chattering Companion', '-srcfolder', dmgStage, '-ov', '-format', 'UDZO', '-fs', 'HFS+', dmgPath]);
  fs.rmSync(dmgStage, { recursive: true, force: true });
  return dmgPath;
}

function packageWindowsExe({ root, outDir, stageDir, version, arch }) {
  const run = (file, args, opts = {}) => execFileSync(file, args, { stdio: 'inherit', ...opts });
  const winStage = path.join(outDir, `companion-win-stage-${arch}`);
  fs.rmSync(winStage, { recursive: true, force: true });
  fs.mkdirSync(path.join(winStage, 'bin'), { recursive: true });

  // Build windowed Chattering Companion.exe (PE subsystem = 2, zero console popup).
  const { windowed } = require('./pe-windowed.js');
  const nodeExe = path.join(stageDir, 'runtime', 'node', 'node.exe');
  if (!fs.existsSync(nodeExe)) {
    throw new Error(`Bundled node.exe missing at ${nodeExe}`);
  }
  fs.writeFileSync(path.join(winStage, 'Chattering Companion.exe'), windowed(fs.readFileSync(nodeExe)).buffer);
  fs.copyFileSync(path.join(root, 'install', 'windows', 'companion-open.js'), path.join(winStage, 'bin', 'companion-open.js'));
  fs.writeFileSync(
    path.join(winStage, 'bin', 'chattering-companion.cmd'),
    '@echo off\r\nsetlocal\r\nset /p V=<"%~dp0..\\current.txt"\r\n"%~dp0..\\versions\\%V%\\runtime\\node\\node.exe" "%~dp0..\\versions\\%V%\\companion\\desktop-companion.js" %*\r\n'
  );

  const iscc = [
    process.env.ISCC,
    'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
    'C:\\Program Files\\Inno Setup 6\\ISCC.exe',
  ].find(f => f && fs.existsSync(f));
  if (!iscc) {
    throw new Error('Inno Setup 6 (ISCC.exe) is required to build the Windows Companion installer.');
  }

  const outBase = assetNameForTarget('win', arch).replace(/\.exe$/i, '');
  run(iscc, [
    '/Qp',
    `/DVersion=${version}`,
    `/DArch=${arch}`,
    `/DPayload=${stageDir}`,
    `/DStage=${winStage}`,
    `/DIcon=${path.join(root, 'icons', 'chattering.ico')}`,
    `/DOutDir=${outDir}`,
    `/DOutName=${outBase}`,
    path.join(root, 'install', 'windows', 'companion.iss'),
  ]);
  fs.rmSync(winStage, { recursive: true, force: true });
  return path.join(outDir, `${outBase}.exe`);
}

function packageLinuxTarGz({ outDir, stageDir, arch }) {
  const assetName = assetNameForTarget('linux', arch);
  const archive = path.join(outDir, assetName);
  fs.rmSync(archive, { force: true });
  const stageName = path.basename(stageDir);
  const t = spawnSync('tar', ['-czf', archive, '-C', path.dirname(stageDir), stageName], { stdio: 'inherit' });
  if (t.status !== 0) {
    throw new Error(`tar failed with status ${t.status}`);
  }
  return archive;
}

function parseBuildArgs(argv = process.argv.slice(2)) {
  const opts = {
    dryRun: false,
    stageOnly: false,
    skipInstaller: false,
    includeNode: true,
    anyNode: Boolean(process.env.CHATTERING_BUILD_ANY_NODE),
    target: '',
    arch: '',
    outDir: '',
    defaultHub: process.env.CHATTERING_COMPANION_DEFAULT_HUB || DEFAULT_HOSTED_HUB_URL,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--stage-only') opts.stageOnly = true;
    else if (a === '--skip-installer') opts.skipInstaller = true;
    else if (a === '--no-node') opts.includeNode = false;
    else if (a === '--any-node') opts.anyNode = true;
    else if (a === '--target') opts.target = argv[++i] || '';
    else if (a.startsWith('--target=')) opts.target = a.slice('--target='.length);
    else if (a === '--arch') opts.arch = argv[++i] || '';
    else if (a.startsWith('--arch=')) opts.arch = a.slice('--arch='.length);
    else if (a === '--out-dir') opts.outDir = argv[++i] || '';
    else if (a.startsWith('--out-dir=')) opts.outDir = a.slice('--out-dir='.length);
    else if (a === '--default-hub') opts.defaultHub = argv[++i] || '';
    else if (a.startsWith('--default-hub=')) opts.defaultHub = a.slice('--default-hub='.length);
    else if (a === '-h' || a === '--help') opts.help = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function buildCompanion(rawOpts = {}) {
  const root = rawOpts.root || ROOT;
  const pkg = require(path.join(root, 'package.json'));
  const pinnedNode = fs.readFileSync(path.join(root, '.node-version'), 'utf8').trim();
  const target = normalizeTarget(rawOpts.target);
  const arch = normalizeArch(rawOpts.arch);
  const defaultHub = normalizeHubUrl(rawOpts.defaultHub || DEFAULT_HOSTED_HUB_URL).origin;
  const outDir = path.resolve(rawOpts.outDir || path.join(root, 'dist'));
  const dryRun = Boolean(rawOpts.dryRun);
  const stageOnly = Boolean(rawOpts.stageOnly);
  const skipInstaller = Boolean(rawOpts.skipInstaller);
  const includeNode = rawOpts.includeNode !== undefined ? Boolean(rawOpts.includeNode) : true;
  const anyNode = Boolean(rawOpts.anyNode || process.env.CHATTERING_BUILD_ANY_NODE || dryRun || stageOnly);

  if (!anyNode && process.version !== 'v' + pinnedNode) {
    throw new Error(`Build with Node ${pinnedNode} (.node-version), not ${process.version}, or pass --any-node / CHATTERING_BUILD_ANY_NODE=1.`);
  }

  const manifest = computeCompanionManifest(root);
  if (manifest.missing.length > 0) {
    throw new Error(`Missing local dependencies in companion manifest: ${JSON.stringify(manifest.missing)}`);
  }

  let commit = null;
  try {
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  } catch {}

  const stageName = `chattering-companion-${pkg.version}-${target}-${arch}`;
  const stageDir = path.join(outDir, stageName);
  const assetName = assetNameForTarget(target, arch);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      product: 'chattering-companion',
      version: pkg.version,
      commit,
      target,
      arch,
      node: process.version,
      defaultHubUrl: defaultHub,
      assetName,
      stageDir,
      files: manifest.files,
      fileCount: manifest.files.length,
      appBytes: manifest.totalBytes,
    };
  }

  fs.mkdirSync(outDir, { recursive: true });
  const staged = stagePayload({
    root,
    stageDir,
    manifest,
    version: pkg.version,
    commit,
    target,
    arch,
    defaultHub,
    includeNode,
  });

  let artifact = null;
  let sha256 = null;
  let bytes = 0;

  if (!stageOnly && !skipInstaller) {
    if (target === 'macos') {
      if (process.platform !== 'darwin') {
        throw new Error('Building a macOS .dmg requires running on macOS (use --stage-only or --dry-run on Linux).');
      }
      artifact = packageMacDmg({ root, outDir, stageDir, version: pkg.version, arch });
    } else if (target === 'win') {
      if (process.platform !== 'win32') {
        throw new Error('Building a Windows Setup .exe requires running on Windows with Inno Setup 6 (use --stage-only or --dry-run on Linux).');
      }
      artifact = packageWindowsExe({ root, outDir, stageDir, version: pkg.version, arch });
    } else {
      artifact = packageLinuxTarGz({ outDir, stageDir, arch });
    }
    sha256 = writeChecksum(artifact);
    bytes = fs.statSync(artifact).size;
  }

  const result = {
    ok: true,
    dryRun: false,
    product: 'chattering-companion',
    version: pkg.version,
    commit,
    target,
    arch,
    node: process.version,
    defaultHubUrl: defaultHub,
    assetName,
    stageDir: staged.stageDir,
    nodeDest: staged.nodeDest,
    artifact: artifact ? artifact.split(path.sep).join('/') : null,
    sha256,
    bytes,
    fileCount: manifest.files.length,
    appBytes: manifest.totalBytes,
  };

  if (!stageOnly) {
    fs.writeFileSync(path.join(outDir, 'companion-build-result.json'), JSON.stringify(result, null, 2) + '\n');
  }
  return result;
}

if (require.main === module) {
  try {
    const opts = parseBuildArgs(process.argv.slice(2));
    if (opts.help) {
      console.log('Usage: node scripts/build-companion.js [--dry-run] [--stage-only] [--skip-installer] [--no-node] [--any-node] [--target macos|win|linux] [--arch x64|arm64] [--out-dir <dir>] [--default-hub <url>]');
      process.exit(0);
    }
    const res = buildCompanion(opts);
    console.log(JSON.stringify(res, null, 2));
  } catch (err) {
    console.error('build-companion:', err && err.message ? err.message : err);
    process.exit(1);
  }
}

module.exports = {
  COMPANION_ENTRYPOINTS,
  EXPLICIT_ASSETS,
  FORBIDDEN_SERVER_FILES,
  normalizeTarget,
  normalizeArch,
  assetNameForTarget,
  renderMacInfoPlist,
  renderLinuxDesktopEntry,
  renderLinuxLauncher,
  computeCompanionManifest,
  parseBuildArgs,
  buildCompanion,
};

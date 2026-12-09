import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { preparePageBundle, inlineLocalAssets, needsMp4Faststart } from '../src/assets.js';

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

/** Generate an uncompressed-friendly noisy RGB PNG larger than 30 KB for WebP tests. */
function makeLargePng(width = 320, height = 240) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  let seed = 0x12345678;
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const off = y * stride + 1 + x * 3;
      raw[off] = ((x * 3 + y) ^ (seed >>> 24)) & 0xff;
      raw[off + 1] = ((y * 2 + x) ^ (seed >>> 16)) & 0xff;
      raw[off + 2] = ((x ^ y) + ((seed >>> 8) & 0x3f)) & 0xff;
    }
  }
  const idat = deflateSync(raw, { level: 1 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeTempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'vibeshare-assets-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('assets: deduplicates local PNG refs into WebP and adds img decoding/lazy hints', (t) => {
  const dir = makeTempDir(t);
  const pngBuf = makeLargePng();
  assert.ok(pngBuf.length > 35000, `test PNG should be >35KB, got ${pngBuf.length}`);
  writeFileSync(path.join(dir, 'hero.png'), pngBuf);
  writeFileSync(path.join(dir, 'two.png'), makeLargePng(260, 200));
  writeFileSync(path.join(dir, 'three.png'), makeLargePng(280, 200));

  const html = `<!doctype html><html><body>
    <a href="hero.png"><img src="hero.png" alt="first"></a>
    <img src="two.png" alt="second">
    <img src="three.png" alt="third">
  </body></html>`;
  const htmlFile = path.join(dir, 'index.html');
  writeFileSync(htmlFile, html);

  const bundle = preparePageBundle(html, { sourceFile: htmlFile, access: 'anyone', optimize: true });
  t.after(() => bundle.cleanup());

  assert.equal(bundle.hasAssets, true);
  const files = readdirSync(bundle.assetsDir);
  assert.equal(files.length, 3, `expected 3 deduplicated webp files, got ${files.join(', ')}`);
  assert.ok(files.every((f) => f.endsWith('.webp')));
  const heroFile = files.find((f) => f.startsWith('hero-'));
  assert.ok(heroFile);
  assert.ok(statSync(path.join(bundle.assetsDir, heroFile)).size < pngBuf.length);

  // Both <a href> and <img src> point to the exact same deduplicated WebP.
  assert.match(bundle.html, new RegExp(`<a href="_assets/${heroFile}">`));
  assert.match(bundle.html, new RegExp(`<img src="_assets/${heroFile}"[^>]*decoding="async"`));
  // First 2 images must not get loading="lazy"; 3rd image gets loading="lazy".
  const imgs = bundle.html.match(/<img\b[^>]*>/g) || [];
  assert.equal(imgs.length, 3);
  assert.ok(!imgs[0].includes('loading="lazy"'));
  assert.ok(!imgs[1].includes('loading="lazy"'));
  assert.ok(imgs[2].includes('loading="lazy"'));
  assert.equal(bundle.stats.bundledFiles, 3);
  assert.equal(bundle.stats.optimizedImages, 3);
});

test('assets: extracts & deduplicates large base64 data URIs while keeping tiny SVGs inline', (t) => {
  const dir = makeTempDir(t);
  const pngBuf = makeLargePng();
  const dataUri = `data:image/png;base64,${pngBuf.toString('base64')}`;
  const svgUri = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64')}`;

  const html = `<!doctype html><html><body>
    <a href="${dataUri}"><img src="${dataUri}"></a>
    <img src="${svgUri}">
  </body></html>`;
  const htmlFile = path.join(dir, 'index.html');
  writeFileSync(htmlFile, html);

  const bundle = preparePageBundle(html, { sourceFile: htmlFile, access: 'anyone', optimize: true });
  t.after(() => bundle.cleanup());

  assert.equal(bundle.hasAssets, true);
  assert.equal(bundle.stats.extractedDataUris, 1);
  const files = readdirSync(bundle.assetsDir);
  assert.equal(files.length, 1);
  assert.ok(files[0].startsWith('m-') && files[0].endsWith('.webp'));
  assert.ok(!bundle.html.includes('data:image/png;base64,'));
  assert.ok(bundle.html.includes(svgUri), 'tiny inline SVG must stay inline');
  assert.ok(bundle.html.includes(`<a href="_assets/${files[0]}">`));
});

test('assets: moves MP4 moov atom to front, generates poster, and sets preload/playsinline', (t) => {
  let hasFfmpeg = true;
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  } catch {
    hasFfmpeg = false;
  }
  if (!hasFfmpeg) return;

  const dir = makeTempDir(t);
  const rawMp4 = path.join(dir, 'clip.mp4');
  // Create a synthetic MP4 without +faststart so moov is placed at the end after mdat.
  execFileSync('ffmpeg', [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=15:duration=1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    rawMp4,
  ]);
  assert.equal(needsMp4Faststart(rawMp4), true, 'raw ffmpeg MP4 without faststart should have moov after mdat');

  const html = '<!doctype html><html><body><video controls><source src="clip.mp4" type="video/mp4"></video></body></html>';
  const htmlFile = path.join(dir, 'index.html');
  writeFileSync(htmlFile, html);

  const bundle = preparePageBundle(html, { sourceFile: htmlFile, access: 'anyone', optimize: true });
  t.after(() => bundle.cleanup());

  assert.equal(bundle.hasAssets, true);
  const files = readdirSync(bundle.assetsDir);
  const mp4File = files.find((f) => f.endsWith('.mp4'));
  const posterFile = files.find((f) => f.includes('-poster-') && f.endsWith('.webp'));
  assert.ok(mp4File, 'optimized mp4 should exist');
  assert.ok(posterFile, 'auto-generated WebP poster should exist');
  assert.equal(needsMp4Faststart(path.join(bundle.assetsDir, mp4File)), false, 'bundled MP4 must have moov before mdat');

  assert.match(bundle.html, new RegExp(`poster="_assets/${posterFile}"`));
  assert.match(bundle.html, /preload="metadata"/);
  assert.match(bundle.html, /\bplaysinline\b/);
  assert.equal(bundle.stats.optimizedVideos, 1);
  assert.equal(bundle.stats.generatedPosters, 1);
});

test('assets: optimize=false bundles local files verbatim without conversion or extraction', (t) => {
  const dir = makeTempDir(t);
  const pngBuf = makeLargePng();
  writeFileSync(path.join(dir, 'raw.png'), pngBuf);
  const dataUri = `data:image/png;base64,${pngBuf.toString('base64')}`;
  const html = `<!doctype html><html><body><img src="raw.png"><img src="${dataUri}"></body></html>`;
  const htmlFile = path.join(dir, 'index.html');
  writeFileSync(htmlFile, html);

  const bundle = preparePageBundle(html, { sourceFile: htmlFile, access: 'anyone', optimize: false });
  t.after(() => bundle.cleanup());

  const files = readdirSync(bundle.assetsDir);
  assert.equal(files.length, 1);
  assert.ok(files[0].endsWith('.png'));
  assert.ok(bundle.html.includes(`src="_assets/${files[0]}"`));
  assert.ok(bundle.html.includes(dataUri), 'data URI must stay untouched when optimize=false');
  assert.equal(bundle.stats.optimizedImages, 0);
});

test('assets: gated pages emit zero _assets files and inline optimized images', (t) => {
  const dir = makeTempDir(t);
  const pngBuf = makeLargePng();
  writeFileSync(path.join(dir, 'secret.png'), pngBuf);
  const html = '<!doctype html><html><body><img src="secret.png"></body></html>';
  const htmlFile = path.join(dir, 'index.html');
  writeFileSync(htmlFile, html);

  const bundle = preparePageBundle(html, { sourceFile: htmlFile, access: 'password', optimize: true });
  t.after(() => bundle.cleanup());

  assert.equal(bundle.hasAssets, false);
  assert.equal(existsSync(bundle.assetsDir), false);
  assert.ok(!bundle.html.includes('_assets/'));
  assert.match(bundle.html, /data:image\/webp;base64,/);

  // inlineLocalAssets round-trips _assets references back to data URIs cleanly.
  const tmpAssets = path.join(dir, 'srv-assets');
  execFileSync('mkdir', ['-p', tmpAssets]);
  writeFileSync(path.join(tmpAssets, 'pic-1234567890ab.webp'), Buffer.from('WEBP_BYTES'));
  const restored = inlineLocalAssets('<img src="_assets/pic-1234567890ab.webp"><img src="https://x.test/_assets/keep.webp">', tmpAssets);
  assert.ok(restored.includes(`src="data:image/webp;base64,${Buffer.from('WEBP_BYTES').toString('base64')}"`));
  assert.ok(restored.includes('https://x.test/_assets/keep.webp'));
});

test('assets: bundles relative asset string literals in <script> and deduplicates with HTML', (t) => {
  const dir = makeTempDir(t);
  const subDir = path.join(dir, 'page');
  mkdirSync(path.join(subDir, 'assets', 's1'), { recursive: true });
  mkdirSync(path.join(dir, 'shared'), { recursive: true });

  const pngA = makeLargePng(260, 200);
  const pngB = makeLargePng(280, 200);
  const pngC = makeLargePng(300, 200);
  const pngShared = makeLargePng(240, 180);

  writeFileSync(path.join(subDir, 'assets', 's1', 'logo.png'), pngA);
  writeFileSync(path.join(subDir, 'assets', 's1', 'wm.png'), pngB);
  writeFileSync(path.join(subDir, 'assets', 's1', 'alt.png'), pngC);
  writeFileSync(path.join(dir, 'shared', 'bg.png'), pngShared);

  const html = `<!doctype html><html><body>
    <img src="assets/s1/logo.png" alt="logo">
    <script>
      const VARIANTS = {
        s1: {
          logo: "assets/s1/logo.png",
          wm: 'assets/s1/wm.png',
          tpl: \`assets/s1/alt.png\`,
          escaped: "assets\\/s1\\/wm.png",
          parent: "../shared/bg.png",
          dyn: \`\${true ? "assets/s1/logo.png" : 'assets/s1/alt.png'}\`,
          missing: "assets/s1/missing.png",
          abs: "/assets/s1/logo.png",
          ext: "https://example.com/assets/s1/logo.png"
        }
      };
    </script>
  </body></html>`;
  const htmlFile = path.join(subDir, 'index.html');
  writeFileSync(htmlFile, html);

  const bundle = preparePageBundle(html, { sourceFile: htmlFile, access: 'anyone', optimize: true });
  t.after(() => bundle.cleanup());

  assert.equal(bundle.hasAssets, true);
  assert.equal(bundle.stats.bundledFiles, 4);
  const files = readdirSync(bundle.assetsDir);
  assert.equal(files.length, 4);

  const logoFile = files.find((f) => f.startsWith('logo-'));
  const wmFile = files.find((f) => f.startsWith('wm-'));
  const altFile = files.find((f) => f.startsWith('alt-'));
  const bgFile = files.find((f) => f.startsWith('bg-'));
  assert.ok(logoFile && wmFile && altFile && bgFile);

  // Deduplicated with <img src>
  assert.ok(bundle.html.includes(`<img src="_assets/${logoFile}"`));
  assert.ok(bundle.html.includes(`logo: "_assets/${logoFile}"`));
  assert.ok(bundle.html.includes(`wm: '_assets/${wmFile}'`));
  assert.ok(bundle.html.includes(`tpl: \`_assets/${altFile}\``));
  assert.ok(bundle.html.includes(`escaped: "_assets/${wmFile}"`));
  assert.ok(bundle.html.includes(`parent: "_assets/${bgFile}"`));
  assert.ok(bundle.html.includes(`dyn: \`\${true ? "_assets/${logoFile}" : '_assets/${altFile}'}\``));

  // Unresolvable, absolute, and external refs stay untouched
  assert.ok(bundle.html.includes('missing: "assets/s1/missing.png"'));
  assert.ok(bundle.html.includes('abs: "/assets/s1/logo.png"'));
  assert.ok(bundle.html.includes('ext: "https://example.com/assets/s1/logo.png"'));
});

test('assets: <script> skips comments, regex literals, division, non-JS types, and bundles src', (t) => {
  const dir = makeTempDir(t);
  mkdirSync(path.join(dir, 'assets'), { recursive: true });
  writeFileSync(path.join(dir, 'assets', 'real.png'), makeLargePng(260, 200));
  writeFileSync(path.join(dir, 'assets', 'json-img.png'), makeLargePng(270, 200));
  writeFileSync(path.join(dir, 'local.js'), 'console.log("ok");\n');

  const html = `<!doctype html><html><body>
    <script src="local.js"></script>
    <script>
      // "assets/real.png"
      /* 'assets/real.png' */
      const re1 = /assets\\/real\\.png/;
      const re2 = /['"]/;
      const ratio = (10 + 20) / 2;
      const pick = "assets/real.png";
    </script>
    <script type="application/json">{"hero":"assets\\/json-img.png","skip":"assets/nope.png"}</script>
    <script type="text/plain">const ignored = "assets/real.png";</script>
  </body></html>`;
  const htmlFile = path.join(dir, 'index.html');
  writeFileSync(htmlFile, html);

  const bundle = preparePageBundle(html, { sourceFile: htmlFile, access: 'anyone', optimize: true });
  t.after(() => bundle.cleanup());

  const files = readdirSync(bundle.assetsDir);
  const realFile = files.find((f) => f.startsWith('real-'));
  const jsonFile = files.find((f) => f.startsWith('json-img-'));
  const jsFile = files.find((f) => f.startsWith('local-') && f.endsWith('.js'));
  assert.ok(realFile && jsonFile && jsFile);

  assert.ok(bundle.html.includes(`<script src="_assets/${jsFile}"></script>`));
  assert.ok(bundle.html.includes('// "assets/real.png"'));
  assert.ok(bundle.html.includes("/* 'assets/real.png' */"));
  assert.ok(bundle.html.includes('const re1 = /assets\\/real\\.png/;'));
  assert.ok(bundle.html.includes("const re2 = /['\"]/;"));
  assert.ok(bundle.html.includes('const ratio = (10 + 20) / 2;'));
  assert.ok(bundle.html.includes(`const pick = "_assets/${realFile}";`));
  assert.ok(bundle.html.includes(`{"hero":"_assets/${jsonFile}","skip":"assets/nope.png"}`));
  assert.ok(bundle.html.includes('<script type="text/plain">const ignored = "assets/real.png";</script>'));
});

test('assets: gated pages inline <script> assets and inlineLocalAssets round-trips <script>', (t) => {
  const dir = makeTempDir(t);
  writeFileSync(path.join(dir, 'secret.png'), makeLargePng(260, 200));
  const html = `<!doctype html><html><body><script>const CFG = { img: "secret.png" };</script></body></html>`;
  const htmlFile = path.join(dir, 'index.html');
  writeFileSync(htmlFile, html);

  const bundle = preparePageBundle(html, { sourceFile: htmlFile, access: 'password', optimize: true });
  t.after(() => bundle.cleanup());

  assert.equal(bundle.hasAssets, false);
  assert.equal(existsSync(bundle.assetsDir), false);
  assert.ok(!bundle.html.includes('_assets/'));
  assert.match(bundle.html, /img: "data:image\/webp;base64,/);

  const tmpAssets = path.join(dir, 'srv-assets');
  mkdirSync(tmpAssets, { recursive: true });
  writeFileSync(path.join(tmpAssets, 'pic-1234567890ab.webp'), Buffer.from('WEBP_BYTES'));
  const restored = inlineLocalAssets('<script>const x = "_assets/pic-1234567890ab.webp";</script>', tmpAssets);
  assert.ok(restored.includes(`"_assets/` ) === false);
  assert.ok(restored.includes(`"data:image/webp;base64,${Buffer.from('WEBP_BYTES').toString('base64')}"`));
});

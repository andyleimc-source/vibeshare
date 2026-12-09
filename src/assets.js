// Asset bundler and media fast-load optimizer for vibeshare.
// Discovers local relative assets and oversized inline base64 data URIs,
// deduplicates them by content hash, converts heavy raster images to WebP,
// ensures MP4s have moov-at-front faststart + poster/metadata hints, and stages
// everything into <stageDir>/_assets/ (or inlines optimized bytes for gated pages).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync,
  existsSync, statSync, openSync, readSync, fstatSync, closeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ASSET_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.avif', '.gif', '.svg', '.ico',
  '.mp4', '.webm', '.m4v', '.mov',
  '.mp3', '.m4a', '.ogg', '.wav',
  '.css', '.js', '.woff', '.woff2',
]);

const RASTER_OPT_EXTS = new Set(['.png', '.jpg', '.jpeg']);
const VIDEO_OPT_EXTS = new Set(['.mp4', '.m4v', '.mov']);
const JS_SCRIPT_TYPES = new Set([
  '',
  'text/javascript',
  'application/javascript',
  'text/ecmascript',
  'application/ecmascript',
  'module',
]);
const JSON_SCRIPT_TYPES = new Set(['application/json', 'application/ld+json']);
const REGEX_PREV_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void',
  'delete', 'await', 'yield', 'else', 'do', 'new', 'instanceof',
]);

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.m4v': 'video/x-m4v',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

const EXT_BY_MIME = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'image/x-icon': '.ico',
  'image/vnd.microsoft.icon': '.ico',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/x-m4v': '.m4v',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
};

const MIN_DATA_URI_B64_LEN = 21845; // ~16 KB decoded
const MIN_IMAGE_OPT_BYTES = 30 * 1024;
const VIDEO_BITRATE_THRESHOLD = 6_000_000;
const VIDEO_SIZE_THRESHOLD = 4 * 1024 * 1024;

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function safeStem(name, fallback = 'asset') {
  const s = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
  return s || fallback;
}

function splitUrlParts(rawUrl) {
  const hashIdx = rawUrl.indexOf('#');
  const beforeHash = hashIdx === -1 ? rawUrl : rawUrl.slice(0, hashIdx);
  const hashPart = hashIdx === -1 ? '' : rawUrl.slice(hashIdx);
  const qIdx = beforeHash.indexOf('?');
  const pathPart = qIdx === -1 ? beforeHash : beforeHash.slice(0, qIdx);
  return { pathPart, hashPart };
}

function isSkippableRef(ref) {
  const s = ref.trim();
  if (!s) return true;
  return /^(?:https?:|data:|blob:|mailto:|javascript:|\/\/|#)/i.test(s);
}

function isRelativeScriptRef(raw) {
  const s = raw.trim();
  if (!s || s.length > 1024 || /[\r\n\0]/.test(s)) return false;
  if (isSkippableRef(s)) return false;
  if (/^(?:\/|\\|[a-zA-Z]:[\\/]|file:)/i.test(s)) return false;
  return true;
}

function escapeJsString(value, quote) {
  const escaped = value.replace(/\\/g, '\\\\');
  if (quote === '`') {
    return escaped.replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
  }
  return escaped.replaceAll(quote, `\\${quote}`);
}

function hasCommand(cmd, args = ['--version']) {
  try {
    execFileSync(cmd, args, { stdio: ['ignore', 'ignore', 'ignore'] });
    return true;
  } catch {
    return false;
  }
}

function detectTools() {
  const hasCwebp = hasCommand('cwebp', ['-version']);
  const hasFfmpeg = hasCommand('ffmpeg', ['-version']);
  const hasFfprobe = hasCommand('ffprobe', ['-version']);
  let hasPillow = false;
  if (!hasCwebp) {
    hasPillow = hasCommand('python3', ['-c', 'import PIL.Image']);
  }
  return { hasCwebp, hasFfmpeg, hasFfprobe, hasPillow };
}

/** Return true when a PNG buffer contains an APNG acTL chunk before IDAT. */
function isAnimatedPng(buf) {
  if (buf.length < 16) return false;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return false;
  let offset = 8;
  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    if (type === 'acTL') return true;
    if (type === 'IDAT' || type === 'IEND') return false;
    offset += 12 + len;
  }
  return false;
}

/**
 * Pure-JS top-level MP4 box walker: returns true if `moov` appears after `mdat`
 * (meaning browsers must wait or range-seek to the end before playback) or if `.mov`.
 */
export function needsMp4Faststart(filePath) {
  if (path.extname(filePath).toLowerCase() === '.mov') return true;
  const fd = openSync(filePath, 'r');
  try {
    const fileSize = BigInt(fstatSync(fd).size);
    let offset = 0n;
    let seenMdat = false;
    const hdr = Buffer.allocUnsafe(16);

    while (offset + 8n <= fileSize) {
      const n = readSync(fd, hdr, 0, 16, Number(offset));
      if (n < 8) break;
      const size32 = hdr.readUInt32BE(0);
      const type = hdr.toString('ascii', 4, 8);
      let boxSize;
      if (size32 === 1) {
        if (n < 16) break;
        boxSize = hdr.readBigUInt64BE(8);
        if (boxSize < 16n) break;
      } else if (size32 === 0) {
        boxSize = fileSize - offset;
      } else {
        boxSize = BigInt(size32);
        if (boxSize < 8n) break;
      }

      if (type === 'moov') return seenMdat;
      if (type === 'mdat') seenMdat = true;
      offset += boxSize;
    }
    return false;
  } finally {
    closeSync(fd);
  }
}

function convertImageToWebp(inPath, origBuf, ext, tools, workDir, counter) {
  if (!RASTER_OPT_EXTS.has(ext) || origBuf.length < MIN_IMAGE_OPT_BYTES) return null;
  if (ext === '.png' && isAnimatedPng(origBuf)) return null;
  if (!tools.hasCwebp && !tools.hasPillow) return null;

  const outPath = path.join(workDir, `img-${counter}.webp`);
  try {
    if (tools.hasCwebp) {
      execFileSync('cwebp', ['-q', '82', '-m', '4', '-quiet', inPath, '-o', outPath], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } else {
      execFileSync('python3', [
        '-c',
        'import sys; from PIL import Image, ImageOps; im = ImageOps.exif_transpose(Image.open(sys.argv[1])); im.save(sys.argv[2], "WEBP", quality=82, method=4)',
        inPath,
        outPath,
      ], { stdio: ['ignore', 'ignore', 'pipe'] });
    }
    if (!existsSync(outPath)) return null;
    const webpBuf = readFileSync(outPath);
    if (webpBuf.length > 0 && webpBuf.length < origBuf.length * 0.95) {
      return { buf: webpBuf, ext: '.webp', mime: 'image/webp' };
    }
  } catch {
    // Fall back to the original image on encoder failure.
  }
  return null;
}

function probeVideo(inPath, tools) {
  if (!tools.hasFfprobe) return null;
  try {
    const raw = execFileSync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration,bit_rate:stream=codec_type,codec_name,pix_fmt,width',
      '-of', 'json',
      inPath,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function optimizeVideo(inPath, origBuf, ext, tools, workDir, counter) {
  if (!VIDEO_OPT_EXTS.has(ext) || !tools.hasFfmpeg) return null;

  const probe = probeVideo(inPath, tools);
  const streams = probe?.streams || [];
  const vStream = streams.find((s) => s.codec_type === 'video');
  const hasAudio = streams.some((s) => s.codec_type === 'audio');
  const duration = Number(probe?.format?.duration || 0);
  const rawBitrate = Number(vStream?.bit_rate || probe?.format?.bit_rate || 0);
  const bitrate = rawBitrate || (duration > 0 ? (origBuf.length * 8) / duration : 0);

  const nonH264 = vStream && vStream.codec_name !== 'h264';
  const non420 = vStream?.pix_fmt && vStream.pix_fmt !== 'yuv420p';
  const tooHeavy = origBuf.length > VIDEO_SIZE_THRESHOLD && bitrate > VIDEO_BITRATE_THRESHOLD;
  const needsTranscode = Boolean(vStream && (nonH264 || non420 || tooHeavy));

  const outPath = path.join(workDir, `vid-${counter}.mp4`);
  try {
    if (needsTranscode) {
      const args = [
        '-y', '-loglevel', 'error', '-i', inPath,
        '-vf', "scale='trunc(min(1920,iw)/2)*2':-2",
        '-c:v', 'libx264', '-crf', '24', '-preset', 'faster',
        '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
        ...(hasAudio ? ['-c:a', 'aac', '-b:a', '128k'] : ['-an']),
        outPath,
      ];
      execFileSync('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
      if (existsSync(outPath)) {
        const outBuf = readFileSync(outPath);
        if (outBuf.length > 0 && (nonH264 || non420 || ext === '.mov' || outBuf.length < origBuf.length)) {
          return { buf: outBuf, ext: '.mp4', mime: 'video/mp4' };
        }
      }
    } else if (needsMp4Faststart(inPath)) {
      execFileSync('ffmpeg', [
        '-y', '-loglevel', 'error', '-i', inPath,
        '-c', 'copy', '-movflags', '+faststart', outPath,
      ], { stdio: ['ignore', 'ignore', 'pipe'] });
      if (existsSync(outPath)) {
        const outBuf = readFileSync(outPath);
        if (outBuf.length > 0) {
          return { buf: outBuf, ext: '.mp4', mime: 'video/mp4' };
        }
      }
    }
  } catch {
    // Keep original video if ffmpeg fails.
  }
  return null;
}

function extractVideoPoster(videoPath, stem, tools, assetsDir, workDir, counter) {
  if (!tools.hasFfmpeg) return null;
  const tmpPng = path.join(workDir, `poster-${counter}.png`);
  for (const ts of ['0.1', '0']) {
    try {
      execFileSync('ffmpeg', [
        '-y', '-loglevel', 'error', '-ss', ts, '-i', videoPath,
        '-frames:v', '1', '-f', 'image2', tmpPng,
      ], { stdio: ['ignore', 'ignore', 'pipe'] });
      if (existsSync(tmpPng) && statSync(tmpPng).size > 0) break;
    } catch {
      // Retry at t=0 for single-frame / super-short clips.
    }
  }
  if (!existsSync(tmpPng) || statSync(tmpPng).size === 0) return null;

  let finalBuf = readFileSync(tmpPng);
  let ext = '.png';
  const webpPath = path.join(workDir, `poster-${counter}.webp`);
  try {
    if (tools.hasCwebp) {
      execFileSync('cwebp', ['-q', '78', '-m', '4', '-quiet', tmpPng, '-o', webpPath], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } else if (tools.hasPillow) {
      execFileSync('python3', [
        '-c',
        'import sys; from PIL import Image; Image.open(sys.argv[1]).save(sys.argv[2], "WEBP", quality=78, method=4)',
        tmpPng,
        webpPath,
      ], { stdio: ['ignore', 'ignore', 'pipe'] });
    }
    if (existsSync(webpPath) && statSync(webpPath).size > 0) {
      finalBuf = readFileSync(webpPath);
      ext = '.webp';
    }
  } catch {
    // Keep PNG poster if WebP conversion failed.
  }

  mkdirSync(assetsDir, { recursive: true });
  const hash12 = sha256Hex(finalBuf).slice(0, 12);
  const fileName = `${safeStem(stem, 'video')}-poster-${hash12}${ext}`;
  const destPath = path.join(assetsDir, fileName);
  if (!existsSync(destPath)) writeFileSync(destPath, finalBuf);
  return { relPath: `_assets/${fileName}`, bytes: finalBuf.length };
}

/**
 * Split HTML into inert/specialized segments so attribute rewrites and tag
 * enhancements never corrupt inline JS, CSS, or HTML comments.
 */
function splitHtmlSegments(html) {
  const re = /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>/gi;
  const segs = [];
  let last = 0;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (m.index > last) segs.push({ type: 'html', text: html.slice(last, m.index) });
    const raw = m[0];
    const lower = raw.slice(0, 8).toLowerCase();
    const type = lower.startsWith('<!--') ? 'comment' : lower.startsWith('<script') ? 'script' : 'style';
    segs.push({ type, text: raw });
    last = m.index + raw.length;
  }
  if (last < html.length) segs.push({ type: 'html', text: html.slice(last) });
  return segs;
}

/**
 * Bundle local relative assets and optimize oversized inline data URIs.
 * Returns { stageDir, htmlPath, html, assetsDir, hasAssets, stats, cleanup }.
 */
export function preparePageBundle(html, { sourceFile, access = 'anyone', optimize = true } = {}) {
  const stageDir = mkdtempSync(path.join(tmpdir(), 'vibeshare-bundle-'));
  const workDir = path.join(stageDir, '.work');
  const assetsDir = path.join(stageDir, '_assets');
  mkdirSync(workDir, { recursive: true });

  const cleanup = () => rmSync(stageDir, { recursive: true, force: true });
  const baseDir = sourceFile ? path.dirname(path.resolve(sourceFile)) : process.cwd();
  const isAnyone = access === 'anyone';
  const tools = optimize ? detectTools() : { hasCwebp: false, hasFfmpeg: false, hasFfprobe: false, hasPillow: false };

  const stats = {
    assetCount: 0,
    extractedDataUris: 0,
    bundledFiles: 0,
    optimizedImages: 0,
    optimizedVideos: 0,
    generatedPosters: 0,
    origHtmlBytes: Buffer.byteLength(html, 'utf8'),
    finalHtmlBytes: 0,
    totalAssetBytes: 0,
  };

  let counter = 0;
  // Keyed by raw content sha256 (plus optimization flag) so identical assets share one output.
  const processedByRawHash = new Map();
  const resolvedPathToRawHash = new Map();
  const emittedFiles = new Map(); // relPath -> { absPath, stem, bytes }

  function emitAssetBytes(stem, ext, buf) {
    mkdirSync(assetsDir, { recursive: true });
    const hash12 = sha256Hex(buf).slice(0, 12);
    const fileName = `${safeStem(stem, 'asset')}-${hash12}${ext}`;
    const relPath = `_assets/${fileName}`;
    const absPath = path.join(assetsDir, fileName);
    if (!emittedFiles.has(relPath)) {
      writeFileSync(absPath, buf);
      emittedFiles.set(relPath, { absPath, stem: safeStem(stem, 'asset'), bytes: buf.length });
      stats.assetCount += 1;
      stats.totalAssetBytes += buf.length;
    }
    return { relPath, absPath };
  }

  function processRawAsset({ buf, ext, stem, sourcePath }) {
    const rawHash = sha256Hex(buf);
    if (processedByRawHash.has(rawHash)) {
      return processedByRawHash.get(rawHash);
    }

    let finalBuf = buf;
    let finalExt = ext;
    let finalMime = MIME_BY_EXT[ext] || 'application/octet-stream';

    const tmpIn = sourcePath || path.join(workDir, `raw-${++counter}${ext}`);
    if (!sourcePath && optimize && (RASTER_OPT_EXTS.has(ext) || (isAnyone && VIDEO_OPT_EXTS.has(ext)))) {
      writeFileSync(tmpIn, buf);
    }

    if (optimize && RASTER_OPT_EXTS.has(ext)) {
      const optImg = convertImageToWebp(tmpIn, buf, ext, tools, workDir, ++counter);
      if (optImg) {
        finalBuf = optImg.buf;
        finalExt = optImg.ext;
        finalMime = optImg.mime;
        stats.optimizedImages += 1;
      }
    } else if (optimize && isAnyone && VIDEO_OPT_EXTS.has(ext)) {
      const optVid = optimizeVideo(tmpIn, buf, ext, tools, workDir, ++counter);
      if (optVid) {
        finalBuf = optVid.buf;
        finalExt = optVid.ext;
        finalMime = optVid.mime;
        stats.optimizedVideos += 1;
      }
    }

    let result;
    if (isAnyone) {
      const { relPath } = emitAssetBytes(stem, finalExt, finalBuf);
      result = { ref: relPath, ext: finalExt, mime: finalMime };
    } else {
      result = {
        ref: `data:${finalMime};base64,${finalBuf.toString('base64')}`,
        ext: finalExt,
        mime: finalMime,
      };
    }
    processedByRawHash.set(rawHash, result);
    return result;
  }

  function processLocalRef(rawRef) {
    if (isSkippableRef(rawRef)) return null;
    const { pathPart, hashPart } = splitUrlParts(rawRef.trim());
    if (!pathPart || emittedFiles.has(pathPart)) return null;

    let decoded;
    try { decoded = decodeURIComponent(pathPart); } catch { decoded = pathPart; }
    const ext = path.extname(decoded).toLowerCase();
    if (!ASSET_EXTS.has(ext)) return null;

    const abs = path.resolve(baseDir, decoded);
    if (!existsSync(abs)) return null;
    let st;
    try { st = statSync(abs); } catch { return null; }
    if (!st.isFile()) return null;

    if (resolvedPathToRawHash.has(abs)) {
      const cached = processedByRawHash.get(resolvedPathToRawHash.get(abs));
      return { ref: cached.ref + (isAnyone ? hashPart : ''), ext: cached.ext, mime: cached.mime };
    }

    const buf = readFileSync(abs);
    const rawHash = sha256Hex(buf);
    const firstSeen = !processedByRawHash.has(rawHash);
    const stem = path.basename(decoded, path.extname(decoded));
    const entry = processRawAsset({ buf, ext, stem, sourcePath: abs });
    resolvedPathToRawHash.set(abs, rawHash);
    if (firstSeen) stats.bundledFiles += 1;
    return { ref: entry.ref + (isAnyone ? hashPart : ''), ext: entry.ext, mime: entry.mime };
  }

  function replaceLargeDataUris(text) {
    if (!optimize) return text;
    const dataRe = /data:(image|video|audio)\/([a-z0-9.+-]+);base64,([A-Za-z0-9+/=\r\n]+)/gi;
    return text.replace(dataRe, (full, kind, subtype, b64) => {
      const mime = `${kind.toLowerCase()}/${subtype.toLowerCase()}`;
      if (mime === 'image/svg+xml') return full;
      const cleanB64 = b64.replace(/\s+/g, '');
      if (cleanB64.length < MIN_DATA_URI_B64_LEN) return full;

      const buf = Buffer.from(cleanB64, 'base64');
      if (buf.length === 0) return full;
      const ext = EXT_BY_MIME[mime];
      if (!ext) return full;

      const rawHash = sha256Hex(buf);
      const firstSeen = !processedByRawHash.has(rawHash);
      const entry = processRawAsset({ buf, ext, stem: 'm', sourcePath: null });
      if (firstSeen) stats.extractedDataUris += 1;
      return entry.ref;
    });
  }

  function rewriteHtmlAttrs(text) {
    return text.replace(/<([a-zA-Z][a-zA-Z0-9:-]*)(\s+[^<>]*?)?>/g, (full, tag, attrs = '') => {
      if (!attrs) return full;
      const lowerTag = tag.toLowerCase();
      let updated = attrs.replace(
        /(\s)(src|poster|href|srcset)\s*=\s*(["'])([\s\S]*?)\3/gi,
        (attrMatch, sp, attrName, quote, val) => {
          const lowerAttr = attrName.toLowerCase();
          if (lowerAttr === 'srcset') {
            const entries = val.match(/(?:data:[^,\s]+,[^\s,]+|[^\s,]+)(?:\s+[^,]+)?/g) || [];
            const parts = entries.map((item) => {
              const trimmed = item.trim();
              if (!trimmed) return trimmed;
              const m = /^(\S+)(\s+[\s\S]*)?$/.exec(trimmed);
              if (!m) return trimmed;
              const replaced = processLocalRef(m[1]);
              return replaced ? `${replaced.ref}${m[2] || ''}` : trimmed;
            });
            return `${sp}${attrName}=${quote}${parts.join(', ')}${quote}`;
          }

          if (lowerAttr === 'href') {
            const { pathPart } = splitUrlParts(val.trim());
            let decoded;
            try { decoded = decodeURIComponent(pathPart); } catch { decoded = pathPart; }
            if (!ASSET_EXTS.has(path.extname(decoded).toLowerCase())) return attrMatch;
          }

          const replaced = processLocalRef(val);
          if (!replaced) return attrMatch;
          return `${sp}${attrName}=${quote}${replaced.ref}${quote}`;
        },
      );

      // Update <source type="video/quicktime"> when a .mov was converted to .mp4.
      if (lowerTag === 'source' && /_assets\/[^"']+\.mp4(?:["'\s]|$)/i.test(updated)) {
        updated = updated.replace(/\btype\s*=\s*(["'])video\/quicktime\1/gi, 'type=$1video/mp4$1');
      }
      return `<${tag}${updated}>`;
    });
  }

  function rewriteStyleUrls(text) {
    return text.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, (full, quote, ref) => {
      const replaced = processLocalRef(ref);
      if (!replaced) return full;
      const q = quote || '"';
      return `url(${q}${replaced.ref}${q})`;
    });
  }

  function tryRewriteScriptString(rawInner, quote) {
    const normalized = rawInner.replace(/\\\//g, '/');
    if (normalized.includes('\\') || !isRelativeScriptRef(normalized)) return null;
    const replaced = processLocalRef(normalized);
    return replaced ? escapeJsString(replaced.ref, quote) : null;
  }

  function rewriteJsStringLiterals(code, { jsonOnly = false } = {}) {
    const n = code.length;
    const out = [];
    let lastEmit = 0;
    let i = 0;
    let canStartRegex = !jsonOnly;
    let prevWasDot = false;
    const templateBraceDepths = [];

    function scanTemplatePart(startIndex, isInitialPart) {
      let j = startIndex;
      while (j < n) {
        const ch = code[j];
        if (ch === '\\') {
          j += j + 1 < n ? 2 : 1;
          continue;
        }
        if (ch === '$' && code[j + 1] === '{') {
          templateBraceDepths.push(0);
          canStartRegex = true;
          prevWasDot = false;
          i = j + 2;
          return;
        }
        if (ch === '`') {
          if (isInitialPart) {
            const replacement = tryRewriteScriptString(code.slice(startIndex, j), '`');
            if (replacement !== null) {
              out.push(code.slice(lastEmit, startIndex), replacement);
              lastEmit = j;
            }
          }
          canStartRegex = false;
          prevWasDot = false;
          i = j + 1;
          return;
        }
        j += 1;
      }
      i = n;
    }

    while (i < n) {
      const ch = code[i];

      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
        i += 1;
        continue;
      }

      if (!jsonOnly) {
        if (ch === '/' && code[i + 1] === '/') {
          i += 2;
          while (i < n && code[i] !== '\n' && code[i] !== '\r') i += 1;
          continue;
        }
        if (ch === '/' && code[i + 1] === '*') {
          const end = code.indexOf('*/', i + 2);
          i = end === -1 ? n : end + 2;
          continue;
        }
        if (ch === '/' && canStartRegex) {
          let j = i + 1;
          let inClass = false;
          let closed = false;
          while (j < n) {
            const rc = code[j];
            if (rc === '\\') {
              if (j + 1 < n && code[j + 1] !== '\r' && code[j + 1] !== '\n') {
                j += 2;
                continue;
              }
              break;
            }
            if (rc === '\r' || rc === '\n') break;
            if (rc === '[' && !inClass) inClass = true;
            else if (rc === ']' && inClass) inClass = false;
            else if (rc === '/' && !inClass) {
              closed = true;
              j += 1;
              while (j < n && /[a-zA-Z]/.test(code[j])) j += 1;
              break;
            }
            j += 1;
          }
          if (closed) {
            i = j;
            canStartRegex = false;
            prevWasDot = false;
            continue;
          }
        }
      }

      if (ch === '"' || (!jsonOnly && ch === "'")) {
        const quote = ch;
        let j = i + 1;
        let closed = false;
        while (j < n) {
          const sc = code[j];
          if (sc === '\\') {
            if (j + 1 < n) {
              j += 2;
              continue;
            }
            break;
          }
          if (sc === '\r' || sc === '\n') break;
          if (sc === quote) {
            closed = true;
            break;
          }
          j += 1;
        }
        if (closed) {
          const replacement = tryRewriteScriptString(code.slice(i + 1, j), quote);
          if (replacement !== null) {
            out.push(code.slice(lastEmit, i + 1), replacement);
            lastEmit = j;
          }
          i = j + 1;
          canStartRegex = false;
          prevWasDot = false;
          continue;
        }
        i += 1;
        continue;
      }

      if (!jsonOnly && ch === '`') {
        scanTemplatePart(i + 1, true);
        continue;
      }

      if (jsonOnly) {
        i += 1;
        continue;
      }

      if (ch === '{') {
        if (templateBraceDepths.length > 0) {
          templateBraceDepths[templateBraceDepths.length - 1] += 1;
        }
        canStartRegex = true;
        prevWasDot = false;
        i += 1;
        continue;
      }

      if (ch === '}') {
        if (templateBraceDepths.length > 0) {
          const topIdx = templateBraceDepths.length - 1;
          if (templateBraceDepths[topIdx] === 0) {
            templateBraceDepths.pop();
            scanTemplatePart(i + 1, false);
            continue;
          }
          templateBraceDepths[topIdx] -= 1;
        }
        canStartRegex = true;
        prevWasDot = false;
        i += 1;
        continue;
      }

      if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$') {
        let j = i + 1;
        while (
          j < n
          && ((code[j] >= 'a' && code[j] <= 'z')
            || (code[j] >= 'A' && code[j] <= 'Z')
            || (code[j] >= '0' && code[j] <= '9')
            || code[j] === '_'
            || code[j] === '$')
        ) {
          j += 1;
        }
        const word = code.slice(i, j);
        canStartRegex = !prevWasDot && REGEX_PREV_KEYWORDS.has(word);
        prevWasDot = false;
        i = j;
        continue;
      }

      if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < n && code[i + 1] >= '0' && code[i + 1] <= '9')) {
        let j = i + 1;
        while (j < n && /[0-9a-fA-FxXoObBnN._eE]/.test(code[j])) {
          if ((code[j] === 'e' || code[j] === 'E') && (code[j + 1] === '+' || code[j + 1] === '-')) {
            j += 2;
            continue;
          }
          j += 1;
        }
        canStartRegex = false;
        prevWasDot = false;
        i = j;
        continue;
      }

      if (ch === '.') {
        prevWasDot = !(code[i + 1] === '.' && code[i + 2] === '.');
        canStartRegex = false;
        i += 1;
        continue;
      }

      if (ch === ')' || ch === ']') {
        canStartRegex = false;
        prevWasDot = false;
        i += 1;
        continue;
      }

      if ((ch === '+' && code[i + 1] === '+') || (ch === '-' && code[i + 1] === '-')) {
        prevWasDot = false;
        i += 2;
        continue;
      }

      if ('([,;:!?&|^~+-*%<>=/'.includes(ch)) {
        canStartRegex = true;
        prevWasDot = false;
        i += 1;
        continue;
      }

      prevWasDot = false;
      i += 1;
    }

    if (lastEmit === 0) return code;
    out.push(code.slice(lastEmit));
    return out.join('');
  }

  function rewriteScriptSegment(segText) {
    const m = /^(<script\b[^>]*>)([\s\S]*?)(<\/script>)$/i.exec(segText);
    if (!m) return segText;
    const [, openTag, body, closeTag] = m;
    const nextOpenTag = rewriteHtmlAttrs(openTag);
    const typeMatch = /\stype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(nextOpenTag);
    const rawType = (typeMatch ? (typeMatch[1] ?? typeMatch[2] ?? typeMatch[3] ?? '') : '')
      .split(';')[0]
      .trim()
      .toLowerCase();

    if (JS_SCRIPT_TYPES.has(rawType)) {
      return `${nextOpenTag}${rewriteJsStringLiterals(body, { jsonOnly: false })}${closeTag}`;
    }
    if (JSON_SCRIPT_TYPES.has(rawType)) {
      return `${nextOpenTag}${rewriteJsStringLiterals(body, { jsonOnly: true })}${closeTag}`;
    }
    return `${nextOpenTag}${body}${closeTag}`;
  }

  const segments = splitHtmlSegments(html).map((seg) => {
    if (seg.type === 'comment') return seg;
    let out = replaceLargeDataUris(seg.text);
    if (seg.type === 'html') out = rewriteHtmlAttrs(out);
    else if (seg.type === 'style') out = rewriteStyleUrls(out);
    else if (seg.type === 'script') out = rewriteScriptSegment(out);
    return { ...seg, text: out };
  });

  // Progressive loading hints for public pages: video poster/preload/playsinline + img decoding/lazy.
  let imgIndex = 0;
  const finalSegments = (optimize && isAnyone)
    ? segments.map((seg) => {
        if (seg.type !== 'html') return seg;
        let out = seg.text.replace(/<video\b([^>]*)>([\s\S]*?)<\/video>/gi, (full, attrs, inner) => {
          let newAttrs = attrs;
          const videoSrcMatch = /\bsrc\s*=\s*(["'])(_assets\/[^"'?#]+)\1/i.exec(attrs)
            || /<source\b[^>]*\bsrc\s*=\s*(["'])(_assets\/[^"'?#]+)\1/i.exec(inner);
          const videoRel = videoSrcMatch?.[2];
          const videoInfo = videoRel ? emittedFiles.get(videoRel) : null;

          if (videoInfo && !/\bposter\s*=/i.test(newAttrs)) {
            const poster = extractVideoPoster(videoInfo.absPath, videoInfo.stem, tools, assetsDir, workDir, ++counter);
            if (poster) {
              newAttrs += ` poster="${poster.relPath}"`;
              stats.generatedPosters += 1;
              stats.assetCount += 1;
              stats.totalAssetBytes += poster.bytes;
            }
          }
          if (!/\bpreload\s*=/i.test(newAttrs) && !/\bautoplay\b/i.test(newAttrs)) {
            newAttrs += ' preload="metadata"';
          }
          if (!/\bplaysinline\b/i.test(newAttrs)) {
            newAttrs += ' playsinline';
          }
          return `<video${newAttrs}>${inner}</video>`;
        });

        out = out.replace(/<img\b([^>]*?)(\/?)>/gi, (full, attrs, selfClose) => {
          const idx = imgIndex++;
          let newAttrs = attrs;
          if (!/\bdecoding\s*=/i.test(newAttrs)) newAttrs += ' decoding="async"';
          if (idx >= 2 && !/\bloading\s*=/i.test(newAttrs)) newAttrs += ' loading="lazy"';
          return `<img${newAttrs}${selfClose}>`;
        });
        return { ...seg, text: out };
      })
    : segments;

  const finalHtml = finalSegments.map((s) => s.text).join('');
  rmSync(workDir, { recursive: true, force: true });

  const htmlPath = path.join(stageDir, 'index.html');
  writeFileSync(htmlPath, finalHtml, 'utf8');
  stats.finalHtmlBytes = Buffer.byteLength(finalHtml, 'utf8');

  return {
    stageDir,
    htmlPath,
    html: finalHtml,
    assetsDir,
    hasAssets: isAnyone && stats.assetCount > 0,
    stats,
    cleanup,
  };
}

/**
 * Inline `_assets/<file>` references back into data URIs when converting an
 * existing public bundled page into a client-encrypted gated page.
 */
export function inlineLocalAssets(html, assetsDir) {
  if (!assetsDir || !existsSync(assetsDir)) return html;
  const resolvedRoot = path.resolve(assetsDir);
  const cache = new Map();

  return html.replace(
    /(?<![a-zA-Z0-9/:_-])(?:\.\/)?_assets\/([a-zA-Z0-9._-]+)/g,
    (full, name) => {
      if (cache.has(name)) return cache.get(name);
      const abs = path.resolve(resolvedRoot, name);
      if (!abs.startsWith(resolvedRoot + path.sep) || !existsSync(abs)) return full;
      let st;
      try { st = statSync(abs); } catch { return full; }
      if (!st.isFile()) return full;
      const mime = MIME_BY_EXT[path.extname(name).toLowerCase()] || 'application/octet-stream';
      const dataUri = `data:${mime};base64,${readFileSync(abs).toString('base64')}`;
      cache.set(name, dataUri);
      return dataUri;
    },
  );
}

// Incremental SSH/rsync backend: stores the canonical state on the remote host
// (<remoteDir>/{public,pages,sources}) so multiple machines deploy per-page
// without overwriting each other or syncing a large local git repo.
//
// Compatible with macOS openrsync 2.6.9 (never uses --mkpath or --chmod).

import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dataDir, stableStringify } from './store.js';
import { gateHtml, disabledStub, landingPage } from './gate.js';
import { inlineLocalAssets } from './assets.js';
import { pageUrl } from './deploy.js';

function usageErr(msg, code = 'USAGE') {
  const e = new Error(msg);
  e.code = code;
  e.exit = 1;
  e.handled = false;
  return e;
}

export function assertSafeSlug(slug) {
  if (typeof slug !== 'string' || !slug || !/^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/i.test(slug)) {
    throw usageErr(`Invalid slug: "${slug}"`);
  }
  const parts = slug.split('/');
  if (parts.some((p) => p === '.' || p === '..')) {
    throw usageErr(`Invalid slug: "${slug}"`);
  }
  return slug;
}

export function assertSafeRemoteDir(dir) {
  if (typeof dir !== 'string' || !dir.startsWith('/') || /^\/+$/.test(dir) || /[\r\n\0]/.test(dir)) {
    throw usageErr(`Invalid remoteDir: "${dir}" (must be a non-root absolute path)`);
  }
  return dir.replace(/\/+$/, '');
}

function assertTarget(target) {
  const host = String(target?.host || '');
  if (!host || host.startsWith('-') || /[\s\0]/.test(host)) {
    throw usageErr(`Invalid SSH host: "${host}"`);
  }
  const port = Number(target?.port || 22);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw usageErr(`Invalid SSH port: "${target?.port}"`);
  }
  const remoteDir = assertSafeRemoteDir(target?.remoteDir);
  return { ...target, host, port, remoteDir };
}

/** POSIX single-quote escaping so remote args never suffer shell expansion. */
export function sq(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function sshArgs(t) {
  return ['-p', String(t.port), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10'];
}

function sshExec(target, script, args = [], { input, allowExit = [] } = {}) {
  const t = assertTarget(target);
  const cmd = `sh -c ${sq(script)} _${args.length ? ' ' + args.map(sq).join(' ') : ''}`;
  try {
    const stdout = execFileSync('ssh', [...sshArgs(t), t.host, cmd], {
      input,
      encoding: 'utf8',
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    if (allowExit.includes(err.status)) {
      return {
        status: err.status,
        stdout: (err.stdout || '').toString('utf8'),
        stderr: (err.stderr || '').toString('utf8'),
      };
    }
    const detail = ((err.stderr || '') + ' ' + (err.message || '')).toString().trim();
    const e = new Error(`SSH command failed on ${t.host}: ${detail}`);
    e.code = 'SSH_ERROR';
    e.exit = 2;
    e.handled = false;
    throw e;
  }
}

function rsyncExec(target, src, dst, extraArgs = []) {
  const t = assertTarget(target);
  const rsh = `ssh -p ${t.port} -o BatchMode=yes -o ConnectTimeout=10`;
  try {
    execFileSync('rsync', ['-azL', ...extraArgs, '-e', rsh, src, dst], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (err) {
    const detail = ((err.stderr || '') + ' ' + (err.message || '')).toString().trim();
    const e = new Error(`rsync failed (${t.host}): ${detail}`);
    e.code = 'SSH_ERROR';
    e.exit = 2;
    e.handled = false;
    throw e;
  }
}

export function sshInitRemote(target) {
  const t = assertTarget(target);
  const script = `
    set -e
    r="$1"
    umask 022
    mkdir -p "$r" "$r/public"
    chmod 0755 "$r" "$r/public"
    umask 077
    mkdir -p "$r/pages" "$r/sources"
    chmod 0700 "$r/pages" "$r/sources"
    cat > "$r/public/index.html.tmp"
    chmod 0644 "$r/public/index.html.tmp"
    cp "$r/public/index.html.tmp" "$r/public/404.html.tmp"
    chmod 0644 "$r/public/404.html.tmp"
    mv -f "$r/public/index.html.tmp" "$r/public/index.html"
    mv -f "$r/public/404.html.tmp" "$r/public/404.html"
  `;
  sshExec(t, script, [t.remoteDir], { input: landingPage() });
}

export function sshReadPage(target, slug) {
  const t = assertTarget(target);
  assertSafeSlug(slug);
  const res = sshExec(
    t,
    'f="$1/pages/$2.json"; if [ -f "$f" ]; then cat "$f"; else exit 44; fi',
    [t.remoteDir, slug],
    { allowExit: [44] },
  );
  if (res.status === 44) return null;
  const page = JSON.parse(res.stdout);
  return { ...page, slug };
}

function ensureLandingAndPageDirs(target, slug, { createAssetsDir = false } = {}) {
  const t = assertTarget(target);
  const script = `
    set -e
    r="$1"; s="$2"; with_assets="$3"
    umask 022
    mkdir -p "$r" "$r/public" "$r/public/$s"
    if [ "$with_assets" = "1" ]; then
      mkdir -p "$r/public/$s/_assets"
      chmod 0755 "$r/public/$s/_assets"
    fi
    chmod 0755 "$r" "$r/public" "$r/public/$s"
    umask 077
    mkdir -p "$(dirname "$r/pages/$s.json")" "$(dirname "$r/sources/$s.html")"
    chmod 0700 "$r/pages" "$r/sources"
    if [ ! -f "$r/public/index.html" ] || [ ! -f "$r/public/404.html" ]; then
      cat > "$r/public/.landing.tmp"
      chmod 0644 "$r/public/.landing.tmp"
      [ -f "$r/public/index.html" ] || cp "$r/public/.landing.tmp" "$r/public/index.html"
      [ -f "$r/public/404.html" ] || cp "$r/public/.landing.tmp" "$r/public/404.html"
      chmod 0644 "$r/public/index.html" "$r/public/404.html"
      rm -f "$r/public/.landing.tmp"
    fi
  `;
  sshExec(t, script, [t.remoteDir, slug, createAssetsDir ? '1' : '0'], { input: landingPage() });
}

export function sshShare(target, { slug, filePath, html, page, bundle }) {
  const t = assertTarget(target);
  assertSafeSlug(slug);
  const hasAssets = page.access === 'anyone' && !!bundle?.hasAssets;
  ensureLandingAndPageDirs(t, slug, { createAssetsDir: hasAssets });
  const metaJson = stableStringify({ ...page, slug });
  const absFile = path.resolve(filePath);

  if (page.access === 'anyone') {
    const uploadHtml = bundle ? bundle.htmlPath : absFile;
    rsyncExec(t, uploadHtml, `${t.host}:${t.remoteDir}/public/${slug}/index.html`);
    if (hasAssets) {
      // Only --delete inside _assets/, never on public/<slug>/ so child slugs survive.
      rsyncExec(t, `${bundle.assetsDir}/`, `${t.host}:${t.remoteDir}/public/${slug}/_assets/`, ['--delete']);
    }
    const finalize = hasAssets
      ? `
      set -e
      r="$1"; s="$2"
      chmod 0644 "$r/public/$s/index.html"
      chmod -R a+rX,go-w "$r/public/$s/_assets"
      cp "$r/public/$s/index.html" "$r/sources/$s.html.tmp"
      chmod 0600 "$r/sources/$s.html.tmp"
      mv -f "$r/sources/$s.html.tmp" "$r/sources/$s.html"
      rm -rf "$r/sources/$s.assets.tmp"
      cp -R "$r/public/$s/_assets" "$r/sources/$s.assets.tmp"
      chmod -R go-rwx "$r/sources/$s.assets.tmp"
      chmod 0700 "$r/sources/$s.assets.tmp"
      rm -rf "$r/sources/$s.assets"
      mv "$r/sources/$s.assets.tmp" "$r/sources/$s.assets"
      cat > "$r/pages/$s.json.tmp"
      chmod 0600 "$r/pages/$s.json.tmp"
      mv -f "$r/pages/$s.json.tmp" "$r/pages/$s.json"
    `
      : `
      set -e
      r="$1"; s="$2"
      chmod 0644 "$r/public/$s/index.html"
      rm -rf "$r/public/$s/_assets" "$r/sources/$s.assets"
      cp "$r/public/$s/index.html" "$r/sources/$s.html.tmp"
      chmod 0600 "$r/sources/$s.html.tmp"
      mv -f "$r/sources/$s.html.tmp" "$r/sources/$s.html"
      cat > "$r/pages/$s.json.tmp"
      chmod 0600 "$r/pages/$s.json.tmp"
      mv -f "$r/pages/$s.json.tmp" "$r/pages/$s.json"
    `;
    sshExec(t, finalize, [t.remoteDir, slug], { input: metaJson });
    return;
  }

  const plainHtml = bundle ? bundle.html : html;
  const tmp = mkdtempSync(path.join(tmpdir(), 'vibeshare-gate-'));
  try {
    const gatedPath = path.join(tmp, 'index.html');
    const plainPath = path.join(tmp, 'source.html');
    writeFileSync(gatedPath, gateHtml(plainHtml, {
      mode: page.access, pin: page.pin, emails: page.emails, title: page.title,
    }));
    writeFileSync(plainPath, plainHtml);
    rsyncExec(t, gatedPath, `${t.host}:${t.remoteDir}/public/${slug}/index.html`);
    rsyncExec(t, plainPath, `${t.host}:${t.remoteDir}/sources/${slug}.html`);
    const finalize = `
      set -e
      r="$1"; s="$2"
      chmod 0644 "$r/public/$s/index.html"
      chmod 0600 "$r/sources/$s.html"
      rm -rf "$r/public/$s/_assets" "$r/sources/$s.assets"
      cat > "$r/pages/$s.json.tmp"
      chmod 0600 "$r/pages/$s.json.tmp"
      mv -f "$r/pages/$s.json.tmp" "$r/pages/$s.json"
    `;
    sshExec(t, finalize, [t.remoteDir, slug], { input: metaJson });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function sshWritePageMeta(target, slug, page) {
  const t = assertTarget(target);
  assertSafeSlug(slug);
  const metaJson = stableStringify({ ...page, slug });
  const script = `
    set -e
    r="$1"; s="$2"
    umask 077
    mkdir -p "$(dirname "$r/pages/$s.json")"
    cat > "$r/pages/$s.json.tmp"
    chmod 0600 "$r/pages/$s.json.tmp"
    mv -f "$r/pages/$s.json.tmp" "$r/pages/$s.json"
  `;
  sshExec(t, script, [t.remoteDir, slug], { input: metaJson });
}

export function sshDisable(target, slug, page) {
  const t = assertTarget(target);
  assertSafeSlug(slug);
  ensureLandingAndPageDirs(t, slug);
  const metaJson = stableStringify({ ...page, slug });
  const tmp = mkdtempSync(path.join(tmpdir(), 'vibeshare-stub-'));
  try {
    const stubPath = path.join(tmp, 'index.html');
    writeFileSync(stubPath, disabledStub(page.title));
    rsyncExec(t, stubPath, `${t.host}:${t.remoteDir}/public/${slug}/index.html`);
    const finalize = `
      set -e
      r="$1"; s="$2"
      chmod 0644 "$r/public/$s/index.html"
      rm -rf "$r/public/$s/_assets"
      cat > "$r/pages/$s.json.tmp"
      chmod 0600 "$r/pages/$s.json.tmp"
      mv -f "$r/pages/$s.json.tmp" "$r/pages/$s.json"
    `;
    sshExec(t, finalize, [t.remoteDir, slug], { input: metaJson });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function sshRenderFromRemoteSource(target, slug, page) {
  const t = assertTarget(target);
  assertSafeSlug(slug);
  const hasSrc = sshExec(
    t,
    'if [ ! -f "$1/sources/$2.html" ]; then exit 44; fi; if [ -d "$1/sources/$2.assets" ]; then echo "HAS_ASSETS"; fi',
    [t.remoteDir, slug],
    { allowExit: [44] },
  );
  if (hasSrc.status === 44) {
    sshWritePageMeta(t, slug, page);
    return {
      warning: `${slug}: source file is missing — kept the page that is already live (re-share the file to restore it).`,
    };
  }

  const hasRemoteAssets = hasSrc.stdout.includes('HAS_ASSETS');
  ensureLandingAndPageDirs(t, slug);
  const metaJson = stableStringify({ ...page, slug });
  const tmp = mkdtempSync(path.join(tmpdir(), 'vibeshare-render-'));
  try {
    const srcLocal = path.join(tmp, 'source.html');
    const outLocal = path.join(tmp, 'index.html');
    rsyncExec(t, `${t.host}:${t.remoteDir}/sources/${slug}.html`, srcLocal);
    let src = readFileSync(srcLocal, 'utf8');
    if (page.access !== 'anyone' && hasRemoteAssets) {
      const assetsLocal = path.join(tmp, '_assets');
      mkdirSync(assetsLocal, { recursive: true });
      rsyncExec(t, `${t.host}:${t.remoteDir}/sources/${slug}.assets/`, `${assetsLocal}/`);
      src = inlineLocalAssets(src, assetsLocal);
    }
    const outHtml = page.access === 'anyone'
      ? src
      : gateHtml(src, { mode: page.access, pin: page.pin, emails: page.emails, title: page.title });
    writeFileSync(outLocal, outHtml);
    rsyncExec(t, outLocal, `${t.host}:${t.remoteDir}/public/${slug}/index.html`);
    const finalize = page.access === 'anyone' && hasRemoteAssets
      ? `
      set -e
      r="$1"; s="$2"
      chmod 0644 "$r/public/$s/index.html"
      rm -rf "$r/public/$s/_assets.tmp"
      cp -R "$r/sources/$s.assets" "$r/public/$s/_assets.tmp"
      chmod -R a+rX,go-w "$r/public/$s/_assets.tmp"
      chmod 0755 "$r/public/$s/_assets.tmp"
      rm -rf "$r/public/$s/_assets"
      mv "$r/public/$s/_assets.tmp" "$r/public/$s/_assets"
      cat > "$r/pages/$s.json.tmp"
      chmod 0600 "$r/pages/$s.json.tmp"
      mv -f "$r/pages/$s.json.tmp" "$r/pages/$s.json"
    `
      : `
      set -e
      r="$1"; s="$2"
      chmod 0644 "$r/public/$s/index.html"
      rm -rf "$r/public/$s/_assets"
      cat > "$r/pages/$s.json.tmp"
      chmod 0600 "$r/pages/$s.json.tmp"
      mv -f "$r/pages/$s.json.tmp" "$r/pages/$s.json"
    `;
    sshExec(t, finalize, [t.remoteDir, slug], { input: metaJson });
    return { warning: null };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function sshRemove(target, slug) {
  const t = assertTarget(target);
  assertSafeSlug(slug);
  const script = `
    set -e
    r="$1"; s="$2"
    rm -rf "$r/public/$s/index.html" "$r/public/$s/_assets" "$r/pages/$s.json" "$r/sources/$s.html" "$r/sources/$s.assets"
    d="$r/public/$s"
    while [ "$d" != "$r/public" ] && [ "\${d#"$r/public/"}" != "$d" ]; do
      rmdir "$d" 2>/dev/null || break
      d=$(dirname "$d")
    done
    for root in "$r/pages" "$r/sources"; do
      d=$(dirname "$root/$s")
      while [ "$d" != "$root" ] && [ "\${d#"$root/"}" != "$d" ]; do
        rmdir "$d" 2>/dev/null || break
        d=$(dirname "$d")
      done
    done
  `;
  sshExec(t, script, [t.remoteDir, slug]);
}

export function sshListPages(target) {
  const t = assertTarget(target);
  const cachePages = path.join(dataDir(), 'ssh-cache', 'pages');
  mkdirSync(cachePages, { recursive: true, mode: 0o700 });
  rsyncExec(t, `${t.host}:${t.remoteDir}/pages/`, `${cachePages}/`, ['--delete']);

  const pages = {};
  const walk = (rel) => {
    const abs = rel ? path.join(cachePages, rel) : cachePages;
    let entries;
    try { entries = readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(childRel);
      else if (e.name.endsWith('.json')) {
        const slug = childRel.slice(0, -5).split(path.sep).join('/');
        try {
          const page = JSON.parse(readFileSync(path.join(cachePages, childRel), 'utf8'));
          pages[slug] = { ...page, slug, url: pageUrl(t, slug) };
        } catch { /* skip unreadable file */ }
      }
    }
  };
  walk('');
  return { version: 1, project: t.label, pages };
}

function hasBin(cmd, args) {
  try {
    execFileSync(cmd, args, { stdio: ['ignore', 'ignore', 'ignore'] });
    return true;
  } catch {
    return false;
  }
}

export function sshDoctor(target) {
  const checks = {
    backend: 'ssh',
    ssh: { present: hasBin('ssh', ['-V']) },
    rsync: { present: hasBin('rsync', ['--version']) },
    config: target ? {
      host: target.host,
      remoteDir: target.remoteDir,
      baseUrl: target.baseUrl,
      port: target.port || 22,
    } : null,
  };

  if (!checks.ssh.present || !checks.rsync.present) {
    return {
      ok: false,
      backend: 'ssh',
      checks,
      code: 'MISSING_BIN',
      hint: 'Ensure both `ssh` and `rsync` are installed and on PATH.',
    };
  }

  let res;
  try {
    const t = assertTarget(target);
    const script = `
      set -e
      r="$1"
      test -d "$r/public" -a -w "$r/public"
      test -d "$r/pages" -a -w "$r/pages"
      test -d "$r/sources" -a -w "$r/sources"
      (cd "$r/pages" && find . -type f -name '*.json' | sed 's|^\\./||; s|\\.json$||' | sort)
      echo "---VIBESHARE-SOURCES---"
      (cd "$r/sources" && find . -type f -name '*.html' -not -path '*.assets/*' | sed 's|^\\./||; s|\\.html$||' | sort)
    `;
    res = sshExec(t, script, [t.remoteDir]);
  } catch (err) {
    checks.remote = { reachable: false, writable: false, error: err.message };
    return {
      ok: false,
      backend: 'ssh',
      checks,
      code: 'SSH_ERROR',
      hint: `${err.message} (check SSH connectivity or run \`vibeshare init --ssh ...\`)`,
    };
  }

  checks.remote = { reachable: true, writable: true };
  const [pagesRaw = '', sourcesRaw = ''] = res.stdout.split('---VIBESHARE-SOURCES---');
  const pageList = pagesRaw.split('\n').map((s) => s.trim()).filter(Boolean);
  const sourceList = sourcesRaw.split('\n').map((s) => s.trim()).filter(Boolean);
  const pageSet = new Set(pageList);
  const sourceSet = new Set(sourceList);

  const missingSources = pageList.filter((s) => !sourceSet.has(s)).sort();
  const orphanSources = sourceList.filter((s) => !pageSet.has(s)).sort();
  checks.ledger = {
    ok: missingSources.length === 0 && orphanSources.length === 0,
    pages: pageList.length,
    missingSources,
    orphanSources,
  };

  return { ok: true, backend: 'ssh', checks };
}

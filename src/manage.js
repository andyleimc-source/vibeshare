// Managed (root-domain) model: pages live at <base>/<slug>/, tracked in a
// manifest (local workspace for Firebase, or canonical server dir for SSH),
// with two orthogonal axes — status (enabled|disabled) and access
// (anyone|password|email|email_password) — plus optional expiry whose default
// action is DISABLE (not delete). Delete is always manual.

import { readFileSync, statSync, copyFileSync, mkdirSync, existsSync } from 'node:fs';
import { randomInt } from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ACCESS_MODES, normalizeEmail } from './gate.js';
import { preparePageBundle } from './assets.js';
import { resolveWhen, relativeLabel } from './when.js';
import { slugifyPath } from './channel.js';
import { paths, readManifest, removePageFiles, ensureWorkspace } from './store.js';
import { transact, pageUrl } from './deploy.js';
import { resolveBackend } from './config.js';
import {
  sshReadPage, sshShare, sshWritePageMeta, sshDisable,
  sshRenderFromRemoteSource, sshRemove, sshListPages,
} from './ssh-backend.js';
import * as ui from './ui.js';

function usage(msg) {
  const e = new Error(msg); e.code = 'USAGE'; e.exit = 1; e.handled = false; return e;
}

function genPin() {
  return String(randomInt(0, 10000)).padStart(4, '0');
}

function titleFromHtml(html, fallback) {
  const m = /<title[^>]*>([^<]*)<\/title>/i.exec(html);
  return (m && m[1].trim()) || fallback;
}

/**
 * Namespace for the default slug: pages deploy to <namespace>/<file> so every
 * project gets its own directory on the site. Uses the enclosing git repo's
 * folder name when available, else the cwd's folder name.
 */
function defaultNamespace(file) {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: path.dirname(path.resolve(file)), stdio: ['ignore', 'pipe', 'ignore'],
    }).toString().trim();
    if (top) return path.basename(top);
  } catch { /* not a git repo */ }
  return path.basename(process.cwd());
}

/** Read access flags off the parsed opts → {mode, rawPin, emails, generated}. */
export function accessFromOpts(opts) {
  const emails = (typeof opts.email === 'string' ? opts.email : '')
    .split(',').map(normalizeEmail).filter(Boolean);
  // --password / --pin: value if provided, else auto-generate a 4-digit PIN.
  let pin = null, generated = false, wantsPass = false;
  for (const k of ['password', 'pin']) {
    if (opts[k] !== undefined) {
      wantsPass = true;
      if (typeof opts[k] === 'string' && opts[k] !== '') pin = opts[k];
    }
  }
  if (wantsPass && pin == null) { pin = genPin(); generated = true; }

  let mode;
  if (emails.length && wantsPass) mode = 'email_password';
  else if (emails.length) mode = 'email';
  else if (wantsPass) mode = 'password';
  else mode = 'anyone';
  if (!ACCESS_MODES.has(mode)) throw usage(`Unknown access mode: ${mode}`);
  const rawPin = (mode === 'password' || mode === 'email_password') ? pin : null;
  return { mode, rawPin, emails, generated };
}

function applyAccess(page, acc) {
  page.access = acc.mode;
  page.emails = acc.emails || [];
  page.pin = (acc.mode === 'password' || acc.mode === 'email_password') ? acc.rawPin : null;
}

function accessLabel(page) {
  switch (page.access) {
    case 'password': return 'password 🔒';
    case 'email': return 'email 🔒';
    case 'email_password': return 'email+pass 🔒';
    default: return 'anyone';
  }
}

/** Lazy expiry: apply any past-due expiry to the manifest in place. → changed bool. */
export function sweep(manifest, nowMs = Date.now()) {
  let changed = false;
  for (const [slug, page] of Object.entries(manifest.pages)) {
    if (!page.expireAt) continue;
    if (new Date(page.expireAt).getTime() > nowMs) continue;
    if (page.expireAction === 'delete') {
      removePageFiles(slug);
      delete manifest.pages[slug];
    } else {
      page.status = 'disabled';
      page.expireAt = null;
      page.updatedAt = new Date(nowMs).toISOString();
    }
    changed = true;
  }
  return changed;
}

function sweepSsh(target, manifest, nowMs = Date.now()) {
  let changed = false;
  for (const [slug, page] of Object.entries(manifest.pages)) {
    if (!page.expireAt) continue;
    if (new Date(page.expireAt).getTime() > nowMs) continue;
    if (page.expireAction === 'delete') {
      sshRemove(target, slug);
      delete manifest.pages[slug];
    } else {
      page.status = 'disabled';
      page.expireAt = null;
      page.updatedAt = new Date(nowMs).toISOString();
      sshDisable(target, slug, page);
    }
    changed = true;
  }
  return changed;
}

function getPage(manifest, slug) {
  const page = manifest.pages[slug];
  if (!page) throw usage(`No such page: "${slug}". See: vibeshare list`);
  return page;
}

function getSshPageOrThrow(target, slug) {
  if (!slug) throw usage('Missing <slug>. See: vibeshare list');
  const page = sshReadPage(target, slug);
  if (!page) throw usage(`No such page: "${slug}". See: vibeshare list`);
  return page;
}

function pinNote(acc) {
  if (acc.mode === 'password' || acc.mode === 'email_password') {
    const how = acc.generated ? '(auto-generated)' : '';
    return acc.generated
      ? `  password ${ui.color.bold(acc.rawPin)} ${how}  ·  4-digit PINs are brute-forceable — use a longer one for anything sensitive`
      : `  password set`;
  }
  return null;
}

// ─────────────────────────── commands ───────────────────────────

export async function shareCmd(file, opts) {
  const json = !!opts.json;
  const target = resolveBackend(opts);
  if (!file) throw usage('Missing <file>. Usage: vibeshare <file.html> [--password|--email a@b.com] [--expire 3d]');

  let resolvedFile = path.resolve(file);
  let dirSlugBase = null;
  let st;
  try { st = statSync(resolvedFile); } catch { const e = new Error(`Path not found: ${file}`); e.code = 'PATH_NOT_FOUND'; throw e; }
  if (st.isDirectory()) {
    const candidate = path.join(resolvedFile, 'index.html');
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      dirSlugBase = path.basename(resolvedFile);
      resolvedFile = candidate;
    } else {
      throw usage('Folders are not supported in the managed model yet — pass a single .html file.');
    }
  }

  const html = readFileSync(resolvedFile, 'utf8');
  // --name/--slug is used verbatim (may itself be "a/b" or a flat "a");
  // otherwise pages nest under the project's namespace: <repo-or-cwd>/<file>.
  const named = opts.name || opts.slug;
  const leaf = dirSlugBase || path.basename(resolvedFile, path.extname(resolvedFile));
  const slug = (named
    ? slugifyPath(named)
    : slugifyPath(`${defaultNamespace(resolvedFile)}/${leaf}`)) || 'page';
  const title = opts.title || titleFromHtml(html, slug);
  const acc = accessFromOpts(opts);
  const expireAt = opts.expire ? resolveWhen(opts.expire).toISOString() : null;
  const expireAction = (opts['delete'] || opts['then-delete']) ? 'delete' : 'disable';

  const now = new Date().toISOString();
  const url = pageUrl(target, slug);
  let bundleStats = null;

  if (target.type === 'ssh') {
    const existing = sshReadPage(target, slug);
    if (existing && !opts.force && !opts.yes) {
      throw usage(`A page "${slug}" already exists. Re-run with --force to overwrite, or --name to pick another slug.`);
    }
    const page = existing ? { ...existing } : { slug, createdAt: now };
    page.title = title;
    page.sourcePath = resolvedFile;
    page.status = 'enabled';
    applyAccess(page, acc);
    page.expireAt = expireAt;
    page.expireAction = expireAction;
    page.updatedAt = now;
    page.url = url;
    const bundle = preparePageBundle(html, {
      sourceFile: resolvedFile,
      access: acc.mode,
      optimize: !opts['no-optimize'],
    });
    bundleStats = bundle.stats;
    try {
      sshShare(target, { slug, filePath: resolvedFile, html, page, bundle });
    } finally {
      bundle.cleanup();
    }
  } else {
    await transact(target.project, (m) => {
      // Checked inside the transaction, i.e. after the shared state is pulled:
      // a slug taken on another machine is only visible once we're in sync, and
      // silently overwriting it is how you clobber someone else's page.
      if (m.pages[slug] && !opts.force && !opts.yes) {
        throw usage(`A page "${slug}" already exists. Re-run with --force to overwrite, or --name to pick another slug.`);
      }
      mkdirSync(path.dirname(paths.source(slug)), { recursive: true });
      copyFileSync(resolvedFile, paths.source(slug));
      const page = m.pages[slug] || { slug, createdAt: now };
      page.title = title;
      page.sourcePath = resolvedFile;
      page.status = 'enabled';
      applyAccess(page, acc);
      page.expireAt = expireAt;
      page.expireAction = expireAction;
      page.updatedAt = now;
      page.url = url;
      m.pages[slug] = page;
    });
  }

  if (json) {
    ui.emitJson({
      ok: true,
      slug,
      url,
      access: acc.mode,
      pin: acc.rawPin || null,
      expiresAt: expireAt,
      expireAction,
      ...(bundleStats ? { assets: bundleStats.assetCount, stats: bundleStats } : {}),
    });
  } else {
    ui.ok(`Shared  ${file}  →  ${ui.color.bold(ui.color.cyan(url))}`);
    if (bundleStats && bundleStats.assetCount > 0) {
      const kb = (n) => `${(n / 1024).toFixed(0)}KB`;
      ui.info(ui.color.dim(`  bundled ${bundleStats.assetCount} asset(s) (${kb(bundleStats.totalAssetBytes)}, html ${kb(bundleStats.finalHtmlBytes)})`));
    }
    const note = pinNote(acc); if (note) ui.info(ui.color.dim(note));
    if (acc.mode === 'email' || acc.mode === 'email_password') ui.info(ui.color.dim(`  allowed: ${acc.emails.join(', ')}`));
    if (expireAt) ui.info(ui.color.dim(`  expires ${relativeLabel(expireAt)} (${new Date(expireAt).toISOString().slice(0, 16).replace('T', ' ')}) → ${expireAction}`));
    ui.info(ui.color.dim(`  vibeshare disable ${slug}  ·  vibeshare rm ${slug}`));
  }
  return { slug, url };
}

export async function listCmd(opts) {
  const json = !!opts.json;
  const target = resolveBackend(opts);
  let manifest;
  if (target.type === 'ssh') {
    manifest = sshListPages(target);
    sweepSsh(target, manifest);
  } else {
    ensureWorkspace(target.project);
    // lazy sweep — apply due expiries; redeploy only if something changed.
    manifest = readManifest();
    if (sweep(manifest)) {
      await transact(target.project, (m) => { sweep(m); });
      manifest = readManifest();
    }
  }
  const pages = Object.values(manifest.pages);
  if (json) { ui.emitJson({ ok: true, project: target.label, pages }); return pages; }
  if (pages.length === 0) { ui.info(ui.color.dim('No pages. Try:  vibeshare ./index.html')); return pages; }
  for (const p of pages.sort((a, b) => (a.slug < b.slug ? -1 : 1))) {
    const status = p.status === 'disabled' ? ui.color.dim('closed') : ui.color.bold('open  ');
    const exp = p.expireAt ? relativeLabel(p.expireAt) + `→${p.expireAction}` : '—';
    ui.info(`${status} ${p.slug.padEnd(22)} ${accessLabel(p).padEnd(14)} ${exp.padEnd(16)} ${ui.color.cyan(p.url)}`);
  }
  ui.info(ui.color.dim(`\n${pages.length} page(s) · ${target.label}`));
  return pages;
}

export async function enableCmd(slug, opts) {
  const target = resolveBackend(opts);
  const url = pageUrl(target, slug);
  if (target.type === 'ssh') {
    const page = getSshPageOrThrow(target, slug);
    page.status = 'enabled';
    page.updatedAt = new Date().toISOString();
    page.url = url;
    const { warning } = sshRenderFromRemoteSource(target, slug, page);
    if (warning && !opts.json) ui.warn(warning);
  } else {
    await transact(target.project, (m) => { getPage(m, slug).status = 'enabled'; m.pages[slug].updatedAt = new Date().toISOString(); });
  }
  if (opts.json) ui.emitJson({ ok: true, slug, status: 'enabled' }); else ui.ok(`Opened  ${slug}  →  ${ui.color.cyan(url)}`);
}

export async function disableCmd(slug, opts) {
  const target = resolveBackend(opts);
  if (target.type === 'ssh') {
    const page = getSshPageOrThrow(target, slug);
    page.status = 'disabled';
    page.updatedAt = new Date().toISOString();
    page.url = pageUrl(target, slug);
    sshDisable(target, slug, page);
  } else {
    await transact(target.project, (m) => { getPage(m, slug).status = 'disabled'; m.pages[slug].updatedAt = new Date().toISOString(); });
  }
  if (opts.json) ui.emitJson({ ok: true, slug, status: 'disabled' }); else ui.ok(`Closed  ${slug}  (content kept; re-open with: vibeshare enable ${slug})`);
}

export async function accessCmd(slug, opts) {
  const target = resolveBackend(opts);
  const acc = accessFromOpts(opts);
  if (target.type === 'ssh') {
    const page = getSshPageOrThrow(target, slug);
    applyAccess(page, acc);
    page.updatedAt = new Date().toISOString();
    page.url = pageUrl(target, slug);
    if (page.status === 'disabled') {
      sshWritePageMeta(target, slug, page);
    } else {
      const { warning } = sshRenderFromRemoteSource(target, slug, page);
      if (warning && !opts.json) ui.warn(warning);
    }
  } else {
    await transact(target.project, (m) => { const p = getPage(m, slug); applyAccess(p, acc); p.updatedAt = new Date().toISOString(); });
  }
  if (opts.json) ui.emitJson({ ok: true, slug, access: acc.mode, pin: acc.rawPin || null });
  else { ui.ok(`Access for ${slug}: ${accessLabel({ access: acc.mode })}`); const n = pinNote(acc); if (n) ui.info(ui.color.dim(n)); if (acc.emails.length) ui.info(ui.color.dim(`  allowed: ${acc.emails.join(', ')}`)); }
}

export async function expireCmd(slug, when, opts) {
  const target = resolveBackend(opts);
  if (!when) throw usage('Missing <when>. Usage: vibeshare expire <slug> 3d   (or 2h / 2026-07-01)');
  const at = resolveWhen(when).toISOString();
  const action = opts['delete'] ? 'delete' : 'disable';
  if (target.type === 'ssh') {
    const page = getSshPageOrThrow(target, slug);
    page.expireAt = at;
    page.expireAction = action;
    page.updatedAt = new Date().toISOString();
    sshWritePageMeta(target, slug, page);
  } else {
    await transact(target.project, (m) => { const p = getPage(m, slug); p.expireAt = at; p.expireAction = action; p.updatedAt = new Date().toISOString(); return { redeploy: false }; });
  }
  if (opts.json) ui.emitJson({ ok: true, slug, expiresAt: at, expireAction: action });
  else ui.ok(`${slug} will ${action} ${relativeLabel(at)} (${new Date(at).toISOString().slice(0, 16).replace('T', ' ')})`);
}

export async function keepCmd(slug, opts) {
  const target = resolveBackend(opts);
  if (target.type === 'ssh') {
    const page = getSshPageOrThrow(target, slug);
    page.expireAt = null;
    page.updatedAt = new Date().toISOString();
    sshWritePageMeta(target, slug, page);
  } else {
    await transact(target.project, (m) => { const p = getPage(m, slug); p.expireAt = null; p.updatedAt = new Date().toISOString(); return { redeploy: false }; });
  }
  if (opts.json) ui.emitJson({ ok: true, slug, expiresAt: null }); else ui.ok(`${slug} will stay until you remove it.`);
}

export async function rmCmd(slug, opts) {
  const target = resolveBackend(opts);
  if (!slug) throw usage('Missing <slug>. Usage: vibeshare rm <slug>');
  if (target.type === 'ssh') {
    getSshPageOrThrow(target, slug);
    sshRemove(target, slug);
  } else {
    // Existence is checked inside the transaction so a page published from
    // another machine can be removed from this one once the state is pulled.
    await transact(target.project, (m) => { getPage(m, slug); removePageFiles(slug); delete m.pages[slug]; });
  }
  if (opts.json) ui.emitJson({ ok: true, removed: slug }); else ui.ok(`Removed ${slug}.`);
}

export async function gcCmd(opts) {
  const target = resolveBackend(opts);
  let manifest;
  if (target.type === 'ssh') {
    manifest = sshListPages(target);
    if (!sweepSsh(target, manifest)) {
      if (opts.json) ui.emitJson({ ok: true, changed: false }); else if (!opts.quiet) ui.info('Nothing expired.');
      return;
    }
  } else {
    ensureWorkspace(target.project);
    const before = readManifest();
    if (!sweep(structuredClone(before))) { if (opts.json) ui.emitJson({ ok: true, changed: false }); else if (!opts.quiet) ui.info('Nothing expired.'); return; }
    ({ manifest } = await transact(target.project, (m) => { sweep(m); }));
  }
  if (opts.json) ui.emitJson({ ok: true, changed: true, pages: Object.keys(manifest.pages) });
  else ui.ok('Swept expired pages.');
}

export async function openCmd(slug, opts) {
  const target = resolveBackend(opts);
  const p = target.type === 'ssh' ? sshReadPage(target, slug) : readManifest().pages[slug];
  if (!p) throw usage(`No such page: "${slug}".`);
  const url = pageUrl(target, slug);
  const { spawn } = await import('node:child_process');
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
  try { spawn(cmd, [url], { stdio: 'ignore', detached: true }).unref(); } catch { /* ignore */ }
  if (opts.json) ui.emitJson({ ok: true, slug, url }); else ui.info(`Opening ${ui.color.cyan(url)}`);
}

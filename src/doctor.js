// Preflight checks shared by `doctor`, `init`, and `share`.

import { runFirebase, runFirebaseJson, resolveFirebase } from './firebase.js';
import { classifyFirebaseError, parseLoginList, CODES } from './classify.js';
import { readConfig, resolveBackend } from './config.js';
import { readManifest, sourceSlugs, paths } from './store.js';
import { sshDoctor } from './ssh-backend.js';
import { existsSync } from 'node:fs';

/** Is a firebase binary resolvable at all? */
export function checkFirebasePresent() {
  const r = resolveFirebase();
  return { present: true, via: r.cmd === process.execPath ? 'bundled' : 'PATH' };
}

/** @returns {Promise<{ loggedIn:boolean, accounts:string[] }>} */
export async function checkLogin() {
  const res = await runFirebase(['login:list']);
  const accounts = parseLoginList(res.stdout + '\n' + res.stderr);
  return { loggedIn: accounts.length > 0, accounts };
}

/** @returns {Promise<{ ok:boolean, projects:Array, code?:string, hint?:string }>} */
export async function listProjects() {
  const r = await runFirebaseJson(['projects:list']);
  if (!r.ok) {
    const { code, hint } = classifyFirebaseError(r.stderr + ' ' + (r.error || '') + ' ' + r.raw);
    return { ok: false, projects: [], code, hint };
  }
  const arr = Array.isArray(r.data) ? r.data : r.data?.projects || [];
  return { ok: true, projects: arr };
}

/**
 * Ledger integrity: every page record needs its retained source to be
 * re-renderable. A record without one still deploys (render.js keeps whatever
 * is live and warns), but it can never be updated, re-gated, or rebuilt on a
 * fresh machine — so it is worth surfacing before a deploy rather than during.
 * @returns {{ok:boolean, pages:number, missingSources:string[], orphanSources:string[]}}
 */
export function checkLedger() {
  const manifest = readManifest();
  const slugs = Object.keys(manifest.pages);
  const missingSources = slugs.filter((slug) => !existsSync(paths.source(slug))).sort();
  const known = new Set(slugs);
  const orphanSources = sourceSlugs().filter((slug) => !known.has(slug)).sort();
  return {
    ok: missingSources.length === 0 && orphanSources.length === 0,
    pages: slugs.length,
    missingSources,
    orphanSources,
  };
}

/**
 * Full preflight. Returns a structured report; never throws.
 * @returns {Promise<{ ok:boolean, checks:object, code?:string, hint?:string }>}
 */
export async function doctor() {
  const cfg = readConfig();
  if (cfg?.backend === 'ssh' || (!cfg?.backend && cfg?.ssh)) {
    try {
      return sshDoctor(resolveBackend());
    } catch (err) {
      return {
        ok: false,
        backend: 'ssh',
        checks: { backend: 'ssh', config: cfg?.ssh || null },
        code: err.code || 'NO_PROJECT',
        hint: err.message,
      };
    }
  }

  const checks = {};
  checks.firebase = checkFirebasePresent();
  checks.ledger = checkLedger();

  const login = await checkLogin();
  checks.login = login;
  if (!login.loggedIn) {
    return { ok: false, checks, code: CODES.NOT_LOGGED_IN, hint: 'Run: firebase login' };
  }

  checks.config = cfg ? { project: cfg.project, account: cfg.account } : null;

  // account drift guard
  if (cfg?.account && !login.accounts.includes(cfg.account)) {
    checks.accountMismatch = { expected: cfg.account, available: login.accounts };
  }

  const proj = await listProjects();
  checks.projects = proj.ok ? proj.projects.map((p) => p.projectId) : [];
  if (!proj.ok) {
    return { ok: false, checks, code: proj.code, hint: proj.hint };
  }

  if (!cfg?.project) {
    return { ok: false, checks, code: CODES.NO_PROJECT, hint: 'Run: vibeshare init' };
  }
  if (!checks.projects.includes(cfg.project)) {
    return {
      ok: false,
      checks,
      code: CODES.NO_PROJECT,
      hint: `Configured project "${cfg.project}" not visible to ${cfg.account || 'this account'}. Run: vibeshare init`,
    };
  }

  return { ok: true, checks };
}

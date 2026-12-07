// Read/write vibeshare config at ~/.config/vibeshare/config.json
// (honors $XDG_CONFIG_HOME). Stores either Firebase project+account or SSH target.

import { homedir } from 'node:os';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';

export function configDir() {
  const base = process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config');
  return path.join(base, 'vibeshare');
}

export function configPath() {
  return path.join(configDir(), 'config.json');
}

export function readConfig() {
  try {
    return JSON.parse(readFileSync(configPath(), 'utf8'));
  } catch {
    return null;
  }
}

export function writeConfig(cfg) {
  mkdirSync(configDir(), { recursive: true });
  const merged = { version: 1, ...readConfig(), ...cfg };
  for (const k of Object.keys(merged)) {
    if (merged[k] === undefined) delete merged[k];
  }
  writeFileSync(configPath(), JSON.stringify(merged, null, 2) + '\n');
  return merged;
}

export function hasConfig() {
  return existsSync(configPath());
}

/**
 * Resolve the active publishing backend from CLI flags or config.json.
 * @returns {{type:'firebase', project:string, label:string} | {type:'ssh', host:string, remoteDir:string, baseUrl:string, port:number, label:string}}
 */
export function resolveBackend(opts = {}) {
  if (opts.project) {
    return { type: 'firebase', project: opts.project, label: opts.project };
  }
  const cfg = readConfig();
  if ((cfg?.backend === 'ssh' || (!cfg?.backend && cfg?.ssh)) && cfg?.ssh?.host && cfg?.ssh?.remoteDir && cfg?.ssh?.baseUrl) {
    const remoteDir = String(cfg.ssh.remoteDir).replace(/\/+$/, '') || '/';
    const baseUrl = String(cfg.ssh.baseUrl).replace(/\/+$/, '');
    const port = Number(cfg.ssh.port || 22);
    const label = new URL(baseUrl).host;
    return { type: 'ssh', host: cfg.ssh.host, remoteDir, baseUrl, port, label };
  }
  if (cfg?.project) {
    return { type: 'firebase', project: cfg.project, label: cfg.project };
  }
  const e = new Error('No backend configured. Run: vibeshare init  (or: vibeshare init --ssh user@host --url https://...)');
  e.code = 'NO_PROJECT'; e.exit = 2; e.handled = false;
  throw e;
}

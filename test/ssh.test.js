import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync,
  rmSync, chmodSync, statSync, readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

function setupFakeTransport(binDir) {
  const sshShim = `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('-V')) process.exit(0);
let i = 0;
while (i < args.length) {
  if (args[i] === '-p' || args[i] === '-o') { i += 2; continue; }
  break;
}
i++; // host
const cmd = args[i];
try {
  execFileSync('sh', ['-c', cmd], { stdio: 'inherit' });
} catch (err) {
  process.exit(err.status || 1);
}
`;

  const rsyncShim = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) process.exit(0);
let del = false;
const pos = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--delete') del = true;
  else if (a === '-e') i++;
  else if (!a.startsWith('-')) pos.push(a);
}
const stripHost = (p) => {
  const m = /^[^/][^:]*:(.+)$/.exec(p);
  return m ? m[1] : p;
};
const src = stripHost(pos[0]);
const dst = stripHost(pos[1]);

if (src.endsWith('/')) {
  const srcRoot = src.replace(/\\/+$/, '');
  const dstRoot = dst.replace(/\\/+$/, '');
  fs.mkdirSync(dstRoot, { recursive: true });
  const keep = new Set();
  const copyDir = (rel) => {
    const curSrc = rel ? path.join(srcRoot, rel) : srcRoot;
    const curDst = rel ? path.join(dstRoot, rel) : dstRoot;
    fs.mkdirSync(curDst, { recursive: true });
    for (const e of fs.readdirSync(curSrc, { withFileTypes: true })) {
      const nextRel = rel ? path.join(rel, e.name) : e.name;
      if (e.isDirectory()) copyDir(nextRel);
      else {
        fs.copyFileSync(path.join(srcRoot, nextRel), path.join(dstRoot, nextRel));
        keep.add(nextRel);
      }
    }
  };
  copyDir('');
  if (del) {
    const prune = (rel) => {
      const cur = rel ? path.join(dstRoot, rel) : dstRoot;
      for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
        const nextRel = rel ? path.join(rel, e.name) : e.name;
        const full = path.join(dstRoot, nextRel);
        if (e.isDirectory()) {
          prune(nextRel);
          if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
        } else if (!keep.has(nextRel)) {
          fs.rmSync(full, { force: true });
        }
      }
    };
    prune('');
  }
} else {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}
`;

  mkdirSync(binDir, { recursive: true });
  const sshPath = path.join(binDir, 'ssh');
  const rsyncPath = path.join(binDir, 'rsync');
  writeFileSync(sshPath, sshShim);
  writeFileSync(rsyncPath, rsyncShim);
  chmodSync(sshPath, 0o755);
  chmodSync(rsyncPath, 0o755);
}

async function freshEnv(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'vibeshare-ssh-test-'));
  const cfgHome = path.join(root, 'config');
  const dataHome = path.join(root, 'data');
  const remoteDir = path.join(root, 'remote-srv');
  const binDir = path.join(root, 'bin');
  setupFakeTransport(binDir);

  const prev = {
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    PATH: process.env.PATH,
  };
  process.env.XDG_CONFIG_HOME = cfgHome;
  process.env.XDG_DATA_HOME = dataHome;
  process.env.PATH = `${binDir}:${prev.PATH}`;

  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  });

  const bust = `?t=${Math.random()}`;
  const config = await import('../src/config.js' + bust);
  const deploy = await import('../src/deploy.js' + bust);
  const sshBackend = await import('../src/ssh-backend.js' + bust);
  const cli = await import('../src/cli.js' + bust);
  return { root, remoteDir, config, deploy, sshBackend, cli };
}

test('resolveBackend & pageUrl: supports firebase, ssh, and --project override', async (t) => {
  const { config, deploy } = await freshEnv(t);

  assert.throws(() => config.resolveBackend(), (e) => e.code === 'NO_PROJECT');
  assert.deepEqual(config.resolveBackend({ project: 'override-fb' }), {
    type: 'firebase', project: 'override-fb', label: 'override-fb',
  });

  config.writeConfig({
    backend: 'ssh',
    ssh: { host: 'user@host', remoteDir: '/srv/vibe/', baseUrl: 'https://vibe.example.com:8443/' },
    project: 'vibe.example.com:8443',
  });

  const b = config.resolveBackend();
  assert.equal(b.type, 'ssh');
  assert.equal(b.remoteDir, '/srv/vibe');
  assert.equal(b.baseUrl, 'https://vibe.example.com:8443');
  assert.equal(b.port, 22);
  assert.equal(deploy.pageUrl(b, 'team/doc'), 'https://vibe.example.com:8443/team/doc/');
  assert.equal(deploy.pageUrl('legacy-proj', 'x'), 'https://legacy-proj.web.app/x/');
  assert.equal(config.resolveBackend({ project: 'override-fb' }).type, 'firebase');

  // Switching back to firebase drops stale ssh keys cleanly
  const fb = config.writeConfig({ backend: 'firebase', ssh: undefined, project: 'demo-fb', account: 'a@b.com' });
  assert.equal(fb.ssh, undefined);
  assert.equal(config.resolveBackend().type, 'firebase');
});

test('ssh-backend validation: rejects unsafe slugs and remoteDirs', async (t) => {
  const { sshBackend } = await freshEnv(t);
  for (const bad of ['', '..', '../etc/passwd', 'a/../b', 'a b', 'a;rm', '$(id)', '/leading']) {
    assert.throws(() => sshBackend.assertSafeSlug(bad), (e) => e.code === 'USAGE', `should reject "${bad}"`);
  }
  for (const good of ['hello', 'xiyou/cutscenes-ch01', 'a/b/c_1.0']) {
    assert.equal(sshBackend.assertSafeSlug(good), good);
  }
  for (const badDir of ['', '/', '///', 'relative/path', '/tmp/\nrm']) {
    assert.throws(() => sshBackend.assertSafeRemoteDir(badDir), (e) => e.code === 'USAGE');
  }
});

test('ssh lifecycle: init, share, gate, disable, enable, access, expire/gc, rm, doctor', async (t) => {
  const { root, remoteDir, cli } = await freshEnv(t);

  // Capture JSON stdout cleanly
  const origWrite = process.stdout.write.bind(process.stdout);
  let lastOut = '';
  process.stdout.write = (chunk) => { lastOut += String(chunk); return true; };
  t.after(() => { process.stdout.write = origWrite; });

  const runJson = async (args) => {
    lastOut = '';
    const code = await cli.main([...args, '--json']);
    assert.equal(code, 0, `command failed: ${args.join(' ')} -> ${lastOut}`);
    return JSON.parse(lastOut.trim().split('\n').pop());
  };

  // 1. init --ssh
  const initRes = await runJson([
    'init', '--ssh', 'ubuntu@dummy', '--remote-dir', remoteDir, '--url', 'https://vibe.example.com:8443',
  ]);
  assert.equal(initRes.backend, 'ssh');
  assert.ok(existsSync(path.join(remoteDir, 'public', 'index.html')));
  assert.ok(existsSync(path.join(remoteDir, 'public', '404.html')));
  assert.equal(statSync(path.join(remoteDir, 'pages')).mode & 0o777, 0o700);
  assert.equal(statSync(path.join(remoteDir, 'sources')).mode & 0o777, 0o700);

  // 2. share plaintext + gated pages under same namespace
  const f1 = path.join(root, 'report.html');
  const f2 = path.join(root, 'secret.html');
  writeFileSync(f1, '<!doctype html><title>Report</title><h1>PUBLIC-DOC</h1>');
  writeFileSync(f2, '<!doctype html><title>Secret</title><h1>SECRET-MARKER-XYZ</h1>');

  const s1 = await runJson(['share', f1, '--name', 'team/report']);
  assert.equal(s1.url, 'https://vibe.example.com:8443/team/report/');
  assert.match(readFileSync(path.join(remoteDir, 'public', 'team', 'report', 'index.html'), 'utf8'), /PUBLIC-DOC/);
  assert.equal(statSync(path.join(remoteDir, 'public', 'team', 'report', 'index.html')).mode & 0o777, 0o644);
  assert.equal(statSync(path.join(remoteDir, 'sources', 'team', 'report.html')).mode & 0o777, 0o600);
  assert.equal(statSync(path.join(remoteDir, 'pages', 'team', 'report.json')).mode & 0o777, 0o600);

  // Refuses overwrite without --force
  lastOut = '';
  const dupCode = await cli.main(['share', f1, '--name', 'team/report', '--json']);
  assert.equal(dupCode, 1);

  const s2 = await runJson(['share', f2, '--name', 'team/secret', '--password', '4321']);
  assert.equal(s2.access, 'password');
  const gatedLive = readFileSync(path.join(remoteDir, 'public', 'team', 'secret', 'index.html'), 'utf8');
  assert.ok(!gatedLive.includes('SECRET-MARKER-XYZ'), 'gated public page must not leak plaintext');
  assert.ok(gatedLive.includes('crypto.subtle'));
  assert.match(readFileSync(path.join(remoteDir, 'sources', 'team', 'secret.html'), 'utf8'), /SECRET-MARKER-XYZ/);

  // 3. list
  const listed = await runJson(['list']);
  assert.equal(listed.pages.length, 2);

  // 4. disable & enable preserve password gate
  await runJson(['disable', 'team/secret']);
  assert.match(readFileSync(path.join(remoteDir, 'public', 'team', 'secret', 'index.html'), 'utf8'), /This page is closed/);

  await runJson(['enable', 'team/secret']);
  const reEnabled = readFileSync(path.join(remoteDir, 'public', 'team', 'secret', 'index.html'), 'utf8');
  assert.ok(!reEnabled.includes('SECRET-MARKER-XYZ'), 're-enabled gated page stays encrypted');
  assert.ok(reEnabled.includes('crypto.subtle'));

  // 5. access change to anyone reveals source in public
  await runJson(['access', 'team/secret']);
  assert.match(readFileSync(path.join(remoteDir, 'public', 'team', 'secret', 'index.html'), 'utf8'), /SECRET-MARKER-XYZ/);

  // 6. expire + gc closes expired page
  await runJson(['expire', 'team/secret', '2020-01-01']);
  const gcRes = await runJson(['gc']);
  assert.equal(gcRes.changed, true);
  assert.match(readFileSync(path.join(remoteDir, 'public', 'team', 'secret', 'index.html'), 'utf8'), /This page is closed/);

  // 7. keep clears expiry
  await runJson(['expire', 'team/report', '2029-01-01']);
  const keepRes = await runJson(['keep', 'team/report']);
  assert.equal(keepRes.expiresAt, null);

  // 8. rm removes target without touching sibling, then removes sibling and prunes dirs
  await runJson(['rm', 'team/secret']);
  assert.ok(!existsSync(path.join(remoteDir, 'public', 'team', 'secret', 'index.html')));
  assert.ok(existsSync(path.join(remoteDir, 'public', 'team', 'report', 'index.html')), 'sibling must survive');

  await runJson(['rm', 'team/report']);
  assert.ok(!existsSync(path.join(remoteDir, 'public', 'team')), 'empty parent dir pruned');
  assert.ok(!existsSync(path.join(remoteDir, 'pages', 'team')));
  assert.ok(!existsSync(path.join(remoteDir, 'sources', 'team')));

  // 9. doctor & sync
  const docRes = await runJson(['doctor']);
  assert.equal(docRes.ok, true);
  assert.equal(docRes.backend, 'ssh');
  assert.equal(docRes.checks.ledger.pages, 0);

  const syncRes = await runJson(['sync']);
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.backend, 'ssh');

  // 10. multi-asset lifecycle: bundle _assets/, disable hides _assets/, enable restores,
  // password gate inlines & removes public _assets/, child slug survives parent --force, rm cleans all.
  const bundleDir = path.join(root, 'gallery');
  mkdirSync(bundleDir, { recursive: true });
  writeFileSync(path.join(bundleDir, 'pic.png'), Buffer.from('tiny-png-bytes'));
  const gHtml = path.join(bundleDir, 'index.html');
  writeFileSync(gHtml, '<!doctype html><title>Gallery</title><a href="pic.png"><img src="pic.png"></a>');

  const gShare = await runJson(['share', gHtml, '--name', 'team/gallery', '--no-optimize']);
  assert.equal(gShare.assets, 1);
  const pubAssetsDir = path.join(remoteDir, 'public', 'team', 'gallery', '_assets');
  const srcAssetsDir = path.join(remoteDir, 'sources', 'team', 'gallery.assets');
  assert.equal(readdirSync(pubAssetsDir).length, 1);
  assert.equal(readdirSync(srcAssetsDir).length, 1);
  assert.equal(statSync(srcAssetsDir).mode & 0o777, 0o700);
  const assetName = readdirSync(pubAssetsDir)[0];
  assert.match(readFileSync(path.join(remoteDir, 'public', 'team', 'gallery', 'index.html'), 'utf8'), new RegExp(`_assets/${assetName}`));

  // Child slug under same prefix must survive parent --force update
  const childHtml = path.join(root, 'child.html');
  writeFileSync(childHtml, '<!doctype html><title>Child</title><h1>CHILD-LIVE</h1>');
  await runJson(['share', childHtml, '--name', 'team/gallery/sub']);
  writeFileSync(gHtml, '<!doctype html><title>Gallery v2</title><img src="pic.png"><p>V2</p>');
  await runJson(['share', gHtml, '--name', 'team/gallery', '--force', '--no-optimize']);
  assert.match(readFileSync(path.join(remoteDir, 'public', 'team', 'gallery', 'sub', 'index.html'), 'utf8'), /CHILD-LIVE/);
  assert.match(readFileSync(path.join(remoteDir, 'public', 'team', 'gallery', 'index.html'), 'utf8'), /V2/);

  // Disable deletes public/_assets while keeping sources/*.assets; enable restores it
  await runJson(['disable', 'team/gallery']);
  assert.equal(existsSync(pubAssetsDir), false, 'disabled page must not leave public/_assets');
  assert.equal(existsSync(srcAssetsDir), true, 'disabled page keeps sources/*.assets');
  await runJson(['enable', 'team/gallery']);
  assert.equal(readdirSync(pubAssetsDir).length, 1, 're-enabled page restores public/_assets');

  // Switching to password gate removes public/_assets and serves encrypted self-contained HTML
  await runJson(['access', 'team/gallery', '--password', '9876']);
  assert.equal(existsSync(pubAssetsDir), false, 'gated page must remove public/_assets');
  const gatedGallery = readFileSync(path.join(remoteDir, 'public', 'team', 'gallery', 'index.html'), 'utf8');
  assert.ok(!gatedGallery.includes(assetName), 'gated page must not leak plaintext _assets path');
  assert.ok(gatedGallery.includes('crypto.subtle'));

  // Switching back to anyone restores public/_assets
  await runJson(['access', 'team/gallery']);
  assert.equal(readdirSync(pubAssetsDir).length, 1, 'unlocking restores public/_assets');

  // Cleanup child + parent gallery, then verify doctor ledger stays clean
  await runJson(['rm', 'team/gallery/sub']);
  await runJson(['rm', 'team/gallery']);
  assert.equal(existsSync(path.join(remoteDir, 'public', 'team', 'gallery')), false);
  assert.equal(existsSync(srcAssetsDir), false);
  const docAfter = await runJson(['doctor']);
  assert.equal(docAfter.ok, true);
  assert.equal(docAfter.checks.ledger.ok, true);
  assert.equal(docAfter.checks.ledger.pages, 0);
});

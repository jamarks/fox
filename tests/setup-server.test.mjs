// Server setup trusts local deploy files only when run from its own script path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const setup = new URL('../setup-server.sh', import.meta.url);

async function selection({ execute = false } = {}) {
  const source = await readFile(setup, 'utf8');
  const start = source.indexOf('# Only the setup script itself can identify a checkout;');
  const end = source.indexOf('\nstep "System packages"', start);
  assert.ok(start !== -1 && end !== -1, 'setup source-selection block exists');
  return `set -euo pipefail\nFOX_REPO=https://github.com/example/fox.git\nFOX_REF=selected\nfail() { echo "$*" >&2; exit 1; }\n${source.slice(start, end)}\nprintf '%s\\n' "$SRC"\n${execute ? '"$DEPLOY/fox-update"' : 'cat "$DEPLOY/fox-update"'}\n`;
}

for (const redirected of [false, true]) {
  test(redirected ? 'server setup read from a regular file through /dev/stdin ignores adjacent deploy files'
    : 'piped server setup fetches deploy files instead of using the caller directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fox-setup-'));
    try {
      const caller = join(dir, 'caller');
      const archiveRoot = join(dir, 'archive');
      const archive = join(dir, 'selected.tar.gz');
      const bin = join(dir, 'bin');
      const marker = join(dir, 'local-updater-ran');
      await mkdir(join(caller, 'deploy'), { recursive: true });
      await mkdir(join(archiveRoot, 'fox-selected', 'deploy'), { recursive: true });
      await mkdir(bin);
      await writeFile(join(caller, 'deploy', 'fox-update'), '#!/bin/sh\nprintf ran > "$FOX_TEST_MARKER"\necho caller updater\n', { mode: 0o755 });
      await writeFile(join(archiveRoot, 'fox-selected', 'deploy', 'fox-update'), '#!/bin/sh\necho selected updater\n', { mode: 0o755 });
      execFileSync('tar', ['-czf', archive, '-C', archiveRoot, 'fox-selected']);
      await writeFile(join(bin, 'curl'), '#!/bin/sh\n[ "$1" = -fsSL ] && [ "$2" = https://github.com/example/fox/archive/selected.tar.gz ] || exit 1\ncat "$FOX_TEST_ARCHIVE"\n', { mode: 0o755 });
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FOX_TEST_ARCHIVE: archive, FOX_TEST_MARKER: marker };
      const script = await selection({ execute: true });
      if (redirected) {
        env.FOX_TEST_INPUT = join(caller, 'input');
        await writeFile(env.FOX_TEST_INPUT, script);
      }
      const stdout = execFileSync('bash', redirected ? ['-c', 'exec bash /dev/stdin < "$FOX_TEST_INPUT"'] : ['-s'], {
        cwd: caller, env, encoding: 'utf8', ...(!redirected && { input: script }),
      });
      const [source, updater] = stdout.trim().split('\n');
      assert.notEqual(source, caller);
      assert.equal(updater, 'selected updater');
      await assert.rejects(readFile(marker), { code: 'ENOENT' });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

test('server setup executed from a checkout without deploy files fetches the selected ref', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fox-setup-missing-'));
  try {
    const caller = join(dir, 'caller');
    const checkout = join(dir, 'checkout with spaces');
    const archiveRoot = join(dir, 'archive');
    const archive = join(dir, 'selected.tar.gz');
    const bin = join(dir, 'bin');
    await mkdir(join(caller, 'deploy'), { recursive: true });
    await mkdir(checkout);
    await mkdir(join(archiveRoot, 'fox-selected', 'deploy'), { recursive: true });
    await mkdir(bin);
    await writeFile(join(caller, 'deploy', 'fox-update'), 'caller updater\n');
    await writeFile(join(archiveRoot, 'fox-selected', 'deploy', 'fox-update'), 'selected updater\n');
    await writeFile(join(checkout, 'setup-server.sh'), await selection());
    execFileSync('tar', ['-czf', archive, '-C', archiveRoot, 'fox-selected']);
    await writeFile(join(bin, 'curl'), '#!/bin/sh\n[ "$1" = -fsSL ] && [ "$2" = https://github.com/example/fox/archive/selected.tar.gz ] || exit 1\ncat "$FOX_TEST_ARCHIVE"\n', { mode: 0o755 });
    const stdout = execFileSync('bash', [join(checkout, 'setup-server.sh')], {
      cwd: caller,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FOX_TEST_ARCHIVE: archive },
      encoding: 'utf8',
    });
    const [source, updater] = stdout.trim().split('\n');
    assert.notEqual(source, caller);
    assert.equal(updater, 'selected updater');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('server setup executed through a symlink uses the script checkout', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fox-setup-file-'));
  try {
    const caller = join(dir, 'caller');
    const checkout = join(dir, 'checkout');
    await mkdir(join(caller, 'deploy'), { recursive: true });
    await mkdir(join(checkout, 'deploy'), { recursive: true });
    await writeFile(join(checkout, 'deploy', 'fox-update'), 'checkout updater\n');
    await writeFile(join(caller, 'deploy', 'fox-update'), 'caller updater\n');
    await writeFile(join(checkout, 'setup-server.sh'), await selection());
    await symlink(join(checkout, 'setup-server.sh'), join(caller, 'setup-server.sh'));
    const stdout = execFileSync('bash', [join(caller, 'setup-server.sh')], { cwd: caller, encoding: 'utf8' });
    assert.equal(stdout, `${checkout}\ncheckout updater\n`);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

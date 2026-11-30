// Deployment metadata must be installed without trusting paths left behind by the build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, readdir, symlink, rename, lstat, rm, chmod, stat, readlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const exec = promisify(execFile);
const updater = new URL('../deploy/fox-update', import.meta.url).pathname;
// Exercise the updater's actual install function without needing root or the server's paths.
async function install(build, identity, release, metadata) {
  return exec('bash', ['-c', 'source "$1"; umask 077; fail() { echo "$*" >&2; exit 1; }; install_metadata "$2" "$3" "$4" "$5"', 'test', updater, build, identity, release, metadata]);
}

async function fixture(run) {
  const dir = await mkdtemp(join(tmpdir(), 'fox-update-metadata-'));
  const build = join(dir, 'build'), release = join(dir, 'releases', 'commit');
  const metadata = join(dir, 'staging', 'VERSION.json'), sentinel = join(dir, 'sentinel');
  try {
    await mkdir(build); await mkdir(join(dir, 'releases')); await mkdir(join(dir, 'staging'));
    await writeFile(metadata, '{"commit":"new"}\n');
    await writeFile(sentinel, 'protected original\n');
    await chmod(sentinel, 0o400);
    const { stdout } = await exec('stat', ['-c', '%d:%i', build]);
    await run({ dir, build, release, metadata, sentinel, identity: stdout.trim() });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test('deploy metadata replaces a build symlink without writing to its target', () => fixture(async ({ build, identity, release, metadata, sentinel }) => {
  await symlink(sentinel, join(build, 'VERSION.json'));
  await install(build, identity, release, metadata);
  assert.equal(await readFile(sentinel, 'utf8'), 'protected original\n');
  assert.equal(await readFile(join(release, 'VERSION.json'), 'utf8'), '{"commit":"new"}\n');
  assert.equal((await lstat(join(release, 'VERSION.json'))).isFile(), true);
}));

test('release contains independent files despite an open build descriptor', () => fixture(async ({ build, identity, release, metadata }) => {
  const source = join(build, 'server.mjs');
  await writeFile(source, 'tested content\n');
  const original = await stat(source);
  const worker = spawn(process.execPath, ['-e', `
    const fs = require('node:fs');
    const fd = fs.openSync(process.argv[1], 'a');
    process.stdout.write('ready\\n');
    process.stdin.once('data', () => {
      fs.writeSync(fd, 'later write\\n');
      process.stdout.write('written\\n');
      fs.closeSync(fd);
    });
  `, source], { stdio: ['pipe', 'pipe', 'inherit'] });
  try {
    assert.equal((await once(worker.stdout, 'data'))[0].toString(), 'ready\n');
    await install(build, identity, release, metadata);
    const published = join(release, 'server.mjs');
    assert.notEqual((await stat(published)).ino, original.ino);
    const written = once(worker.stdout, 'data');
    worker.stdin.write('write\n');
    assert.equal((await written)[0].toString(), 'written\n');
    assert.equal(await readFile(published, 'utf8'), 'tested content\n');
  } finally {
    worker.kill();
    if (worker.exitCode === null) await once(worker, 'exit');
  }
}));

test('copies internal symlinks without following their targets', () => fixture(async ({ build, identity, release, metadata }) => {
  await writeFile(join(build, 'module.mjs'), 'export default 1;\n');
  await symlink('module.mjs', join(build, 'alias.mjs'));
  await install(build, identity, release, metadata);
  assert.equal(await readlink(join(release, 'alias.mjs')), 'module.mjs');
  assert.equal((await lstat(join(release, 'alias.mjs'))).isSymbolicLink(), true);
}));

test('release files remain readable under a restrictive deploy umask', () => fixture(async ({ build, identity, release, metadata }) => {
  await mkdir(join(build, 'nested'));
  await writeFile(join(build, 'nested', 'start.sh'), '#!/bin/sh\n', { mode: 0o755 });
  await install(build, identity, release, metadata);
  assert.equal((await stat(release)).mode & 0o777, 0o755);
  assert.equal((await stat(join(release, 'nested'))).mode & 0o777, 0o755);
  assert.equal((await stat(join(release, 'nested', 'start.sh'))).mode & 0o777, 0o755);
}));

test('refuses links outside the release tree', () => fixture(async ({ build, identity, release, metadata, sentinel }) => {
  await symlink(sentinel, join(build, 'external'));
  await assert.rejects(install(build, identity, release, metadata), /link leaves the release tree/);
  await assert.rejects(lstat(release), { code: 'ENOENT' });
  assert.equal(await readFile(sentinel, 'utf8'), 'protected original\n');
}));

test('refuses relative symlink chains that escape through an internal link', () => fixture(async ({ dir, build, identity, release, metadata, sentinel }) => {
  await mkdir(join(build, 'nested'));
  await symlink('../../sentinel', join(build, 'nested', 'outside'));
  await symlink('nested/outside', join(build, 'alias'));
  await assert.rejects(install(build, identity, release, metadata), /link leaves the release tree/);
  await assert.rejects(lstat(release), { code: 'ENOENT' });
  assert.deepEqual(await readdir(join(dir, 'releases')), []);
  assert.equal(await readFile(sentinel, 'utf8'), 'protected original\n');
}));

test('failed metadata install leaves no release for the next update to trust', () => fixture(async ({ dir, build, identity, release, metadata }) => {
  await mkdir(join(build, 'VERSION.json'));
  await assert.rejects(install(build, identity, release, metadata), /VERSION.json/);
  await assert.rejects(lstat(release), { code: 'ENOENT' });
  assert.equal((await readFile(metadata, 'utf8')), '{"commit":"new"}\n');
  assert.deepEqual(await readdir(join(dir, 'releases')), []);
}));

test('deploy refuses symlinked and replaced build directories', () => fixture(async ({ dir, build, identity, release, metadata, sentinel }) => {
  await rename(build, join(dir, 'original'));
  await symlink(join(dir, 'original'), build);
  await assert.rejects(install(build, identity, release, metadata), /unsafe build directory/);
  await rm(build);
  await mkdir(build);
  await assert.rejects(install(build, identity, release, metadata), /unsafe build directory/);
  await assert.rejects(lstat(release), { code: 'ENOENT' });
  assert.equal(await readFile(sentinel, 'utf8'), 'protected original\n');
}));

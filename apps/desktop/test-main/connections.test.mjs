import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { failureText } from '../electron/words.mjs';
// What a failure says, in the catalogs' source language: the tests read its words.
const told = (pattern) => (error) => pattern.test(failureText(error));

const connections = createRequire(import.meta.url)('../electron/connections.cjs');
function signedIn(base, url) {
  const entry = connections.create(base, url.replace(/^wss:\/\//, ''));
  connections.writeSettings(base, entry.id, {
    login: { url, fingerprint: '', mode: 'remote' },
    pending: undefined,
  });
  return entry.id;
}
const profile = (context) => {
  const base = mkdtempSync(join(tmpdir(), 'cc-connections-'));
  context.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
};

test('the first connection leads the list and keeps the program profile', (context) => {
  const base = profile(context);
  assert.deepEqual(connections.list(base), [{ id: '', name: '主连接' }]);
  assert.equal(connections.directory(base, ''), base);
  const work = connections.create(base, '  工作   账号 ');
  assert.equal(work.name, '工作 账号');
  assert.match(work.id, /^[a-z0-9]{8}$/);
  assert.equal(connections.directory(base, work.id), join(base, 'connections', work.id));
  assert.ok(existsSync(connections.directory(base, work.id)));
  connections.rename(base, '', '个人');
  assert.deepEqual(connections.list(base), [{ id: '', name: '个人' }, work]);
  assert.throws(() => connections.create(base, '个人'), told(/同名/));
  assert.throws(() => connections.rename(base, work.id, ''), told(/名称/));
  assert.throws(() => connections.rename(base, 'missing0', '别的'), told(/不存在/));
});

test('a command line names only a connection that is in the list', (context) => {
  const base = profile(context);
  const { id } = connections.create(base, '工作');
  assert.equal(connections.requested(['app', `--connection=${id}`], base), id);
  assert.equal(connections.requested(['app', '--connection=../../else'], base), '');
  assert.equal(connections.requested(['app', '--connection=abcdefgh'], base), '');
  assert.equal(connections.requested(['app'], base), '');
});

test('a connection is removed with its profile, unless its window is open', (context) => {
  const base = profile(context);
  const { id } = connections.create(base, '工作');
  writeFileSync(join(connections.directory(base, id), 'drafts.json'), '{}');
  connections.mark(base, id, true);
  assert.equal(connections.running(base, id), true);
  assert.throws(() => connections.remove(base, id), told(/还开着/));
  // What it has running is told to the other connections, not to itself.
  connections.mark(base, id, true, [{ id: 's1', folder: 'D:\\work' }, { folder: 1 }]);
  assert.deepEqual(connections.busy(base, ''), [
    { name: '工作', runs: [{ id: 's1', folder: 'D:\\work' }] },
  ]);
  assert.deepEqual(connections.busy(base, id), []);
  connections.mark(base, id, false);
  assert.equal(connections.running(base, id), false);
  assert.deepEqual(connections.busy(base, ''), []);
  assert.throws(() => connections.remove(base, ''), told(/不存在/));
  connections.remove(base, id);
  assert.equal(existsSync(connections.directory(base, id)), false);
  assert.deepEqual(connections.list(base), [{ id: '', name: '主连接' }]);
  assert.ok(existsSync(base));
});

test('a damaged list and a shared value that is not there are passed over', (context) => {
  const base = profile(context);
  assert.equal(connections.readShared(base, 'prefs'), undefined);
  connections.writeShared(base, 'prefs', { a: 1 });
  assert.deepEqual(connections.readShared(base, 'prefs'), { a: 1 });
  connections.writeShared(base, 'connections', [
    { id: '../up', name: '坏' },
    { id: 'abcd1234', name: '好' },
    { id: 'abcd1234', name: '重复' },
    null,
  ]);
  assert.deepEqual(connections.list(base), [
    { id: '', name: '主连接' },
    { id: 'abcd1234', name: '好' },
  ]);
});

test('legacy projects acknowledge each service and generation independently without deleting the backup', (t) => {
  const base = profile(t);
  connections.writeShared(base, 'projects', ['D:\\work', 12]);
  connections.writeShared(base, 'prefs', { projectNames: { 'd:\\work': '工作', x: 7 } });
  const expected = { projects: ['D:\\work'], names: { 'd:\\work': '工作' } };
  connections.snapshotLegacyProjects(base);
  connections.writeShared(base, 'prefs', { theme: 'dark' });
  assert.deepEqual(connections.legacyProjects(base, 'A/history1'), expected);
  // An interrupted import has not acknowledged completion, so a retry retains the full list.
  assert.deepEqual(connections.legacyProjects(base, 'A/history1'), expected);
  connections.projectsMoved(base, 'A/history1');
  assert.equal(connections.legacyProjects(base, 'A/history1'), null);
  assert.deepEqual(connections.legacyProjects(base, 'B/history1'), expected);
  assert.deepEqual(connections.legacyProjects(base, 'A/history2'), expected);
  assert.deepEqual(connections.readShared(base, 'projects'), ['D:\\work', 12]);
  connections.projectsMoved(base, 'B/history1');
  assert.equal(connections.legacyProjects(base, 'B/history1'), null);
  assert.deepEqual(connections.legacyProjects(base, 'A/history2'), expected);
});

test('readCcdtDeviceId resolves ccdt config directories per platform and validates UUIDs', (context) => {
  const root = profile(context);
  const ccdtUuid = '11111111-2222-4333-8444-555555555555';

  // Windows APPDATA
  const winAppData = join(root, 'win-appdata');
  mkdirSync(join(winAppData, 'ccdt'), { recursive: true });
  writeFileSync(join(winAppData, 'ccdt', 'config.json'), JSON.stringify({ deviceId: ccdtUuid }));
  assert.equal(
    connections.readCcdtDeviceId({ APPDATA: winAppData }, 'win32', join(root, 'home')),
    ccdtUuid,
  );

  // Explicit CCDT_CONFIG_DIR overrides platform default
  const customDir = join(root, 'custom-ccdt');
  mkdirSync(customDir, { recursive: true });
  const customUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  writeFileSync(join(customDir, 'config.json'), JSON.stringify({ deviceId: customUuid }));
  assert.equal(
    connections.readCcdtDeviceId(
      { APPDATA: winAppData, CCDT_CONFIG_DIR: customDir },
      'win32',
      join(root, 'home'),
    ),
    customUuid,
  );

  // macOS Library/Application Support/ccdt
  const macHome = join(root, 'mac-home');
  mkdirSync(join(macHome, 'Library', 'Application Support', 'ccdt'), { recursive: true });
  writeFileSync(
    join(macHome, 'Library', 'Application Support', 'ccdt', 'config.json'),
    JSON.stringify({ deviceId: ccdtUuid }),
  );
  assert.equal(connections.readCcdtDeviceId({}, 'darwin', macHome), ccdtUuid);

  // Linux XDG_CONFIG_HOME and ~/.config fallback
  const xdg = join(root, 'xdg');
  mkdirSync(join(xdg, 'ccdt'), { recursive: true });
  writeFileSync(join(xdg, 'ccdt', 'config.json'), JSON.stringify({ deviceId: customUuid }));
  assert.equal(
    connections.readCcdtDeviceId({ XDG_CONFIG_HOME: xdg }, 'linux', join(root, 'linux-home')),
    customUuid,
  );
  assert.equal(
    connections.ccdtConfigDir({}, 'linux', '/home/alice'),
    join('/home/alice', '.config', 'ccdt'),
  );

  // Missing or invalid UUID returns null
  const invalidDir = join(root, 'invalid-ccdt');
  mkdirSync(invalidDir, { recursive: true });
  writeFileSync(join(invalidDir, 'config.json'), JSON.stringify({ deviceId: 'not-a-uuid' }));
  assert.equal(connections.readCcdtDeviceId({ CCDT_CONFIG_DIR: invalidDir }), null);
  assert.equal(connections.readCcdtDeviceId({ CCDT_CONFIG_DIR: join(root, 'absent') }), null);
});

test('isPrimaryDesktop picks exactly one live desktop connection process and hands over when it closes', (context) => {
  const base = profile(context);
  const idA = signedIn(base, 'wss://s1.example/ws');
  const idB = signedIn(base, 'wss://s2.example/ws');
  connections.mark(base, idA, true);
  connections.mark(base, idB, true);

  const aPrimary = connections.isPrimaryDesktop(base, idA);
  const bPrimary = connections.isPrimaryDesktop(base, idB);
  assert.notEqual(aPrimary, bPrimary, 'exactly one running window must be primary');
  const winner = aPrimary ? idA : idB;
  const runnerUp = aPrimary ? idB : idA;

  // Closing the primary window promotes the remaining running window immediately.
  connections.mark(base, winner, false);
  assert.equal(connections.isPrimaryDesktop(base, runnerUp), true);
  assert.equal(connections.isPrimaryDesktop(base, null), false);
});

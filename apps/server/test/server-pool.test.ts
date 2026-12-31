import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION, serverMessageSchema } from '@cc-desk-tunnel/protocol';
import type { ServerMessage } from '@cc-desk-tunnel/protocol';
import { createProxyServer } from '../src/server.ts';
import { quotas } from '../src/claude.ts';
import { settingsPath } from '../src/native-settings.ts';
import { zhOf } from './fixtures/zh.ts';

// The deployed CLI adapter runs on Unix; Windows is a desktop client in this architecture.
const nativeTest = process.platform === 'win32' ? test.skip : test;

// The fixture CLI polls its state file during a run, so the file is replaced whole: written beside it, then renamed
// over it. A plain write can be read half-done and fail the run.
function writeFixture(file: string, data: string) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, data);
  renameSync(temporary, file);
}

async function fixture(t: TestContext, fail = 'quota', graceMs?: number) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cc-pool-integration-')));
  const config = join(dir, 'original');
  mkdirSync(config);
  writeFixture(
    join(config, 'fixture.json'),
    JSON.stringify({ loggedIn: true, email: 'a@example.test', fail, hours: 1 }),
  );
  const token = randomUUID();
  const log = join(dir, 'calls.jsonl');
  const server = createProxyServer({
    token,
    dataDir: dir,
    reverseProxy: true,
    graceMs,
    tunnel: { probe: async () => {} },
    claude: {
      executable: resolve('apps/server/test/fixtures/pool-cli.mjs'),
      environment: {
        CLAUDE_CONFIG_DIR: config,
        POOL_TEST_LOG: log,
        ANTHROPIC_API_KEY: 'offline-provider-key',
      },
    },
  });
  const url = (await server.listen(0)).replace('http', 'ws') + '/ws';
  const socket = new WebSocket(url);
  const messages: ServerMessage[] = [];
  socket.on('message', (raw) =>
    messages.push(serverMessageSchema.parse(JSON.parse(raw.toString()))),
  );
  t.after(async () => {
    socket.terminate();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const wait = async (predicate: (message: ServerMessage) => boolean, timeout = 20000) => {
    for (let i = 0; i < timeout / 10; i++) {
      const found = messages.findIndex(predicate);
      if (found >= 0) return messages.splice(found, 1)[0];
      await delay(10);
    }
    throw new Error(`Timed out: ${JSON.stringify(messages.slice(-5))}`);
  };
  const request = async (command: object) => {
    const requestId = randomUUID();
    socket.send(JSON.stringify({ ...command, requestId }));
    const reply = await wait(
      (message) => message.type === 'response' && message.requestId === requestId,
    );
    assert.ok(reply.type === 'response' && reply.ok, JSON.stringify(reply));
    return reply as Extract<ServerMessage, { type: 'response' }>;
  };
  await once(socket, 'open');
  socket.send(
    JSON.stringify({
      type: 'auth',
      protocolVersion: PROTOCOL_VERSION,
      token,
      deviceName: 'pool test',
      tunnel: true,
    }),
  );
  socket.send(JSON.stringify({ type: 'device', id: randomUUID(), platform: 'linux' }));
  const ready = await wait((message) => message.type === 'ready');
  assert.equal(ready.type, 'ready');
  assert.ok(ready.type === 'ready' && ready.features?.includes('account-pool'));
  assert.ok(ready.type === 'ready' && ready.features?.includes('account-pool-remove'));
  const serverDeviceId = ready.type === 'ready' ? ready.serverDeviceId : '';
  const offer = await wait((message) => message.type === 'tunnel.offer');
  socket.send(
    JSON.stringify({
      type: 'tunnel.credentials',
      shells: ['bash'],
      connectionId: offer.type === 'tunnel.offer' && offer.connectionId,
      username: 'test',
      privateKey: 'unused offline test key',
      hostPublicKey: 'ssh-ed25519 AAAA',
    }),
  );
  await wait((message) => message.type === 'tunnel.ready');
  await request({ type: 'pool.add', name: 'B' });
  const added = await wait(
    (message) => message.type === 'pool.state' && message.accounts.length === 2,
  );
  assert.equal(added.type, 'pool.state');
  const id = added.type === 'pool.state' ? added.accounts[1].id : '';
  writeFixture(
    join(dir, 'accounts', id, 'config', 'fixture.json'),
    JSON.stringify({ loggedIn: true, email: 'b@example.test', hours: 2 }),
  );
  await request({ type: 'pool.configure', values: { enabled: true } });
  await request({ type: 'pool.status', refresh: true });
  await wait(
    (message) =>
      message.type === 'pool.state' &&
      !message.refreshing &&
      message.accounts.every((account) => account.limits?.available),
  );
  return { dir, config, server, socket, messages, request, wait, id, log, serverDeviceId };
}

nativeTest(
  'one connection rotates isolated CLI accounts inside the same session and resumes the new native history',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    await f.request({ type: 'settings.update', accountId: f.id, values: { language: 'chinese' } });
    await f.request({ type: 'settings.get', accountId: f.id });
    await f.wait(
      (message) => message.type === 'settings.state' && message.values.language === 'chinese',
    );
    await f.request({ type: 'settings.get', accountId: 'default' });
    await f.wait(
      (message) => message.type === 'settings.state' && message.values.language === null,
    );
    const created = await f.request({
      type: 'session.create',
      title: 'one task',
      projectPath: '/local/project',
    });
    const sessionId = created.sessionId!;
    await f.request({
      type: 'message.send',
      sessionId,
      text: 'finish this task without repeating completed edits',
    });
    await f.wait(
      (message) =>
        message.type === 'session.event' &&
        message.event.sessionId === sessionId &&
        message.event.payload.type === 'run.status' &&
        message.event.payload.status === 'completed',
    );
    const session = f.server.store.get(sessionId).session;
    assert.equal(session.accountId, f.id);
    assert.equal(f.server.store.list().length, 1);
    assert.equal(session.projectPath, '/local/project');
    const calls = readFileSync(f.log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(calls.length, 2);
    assert.notEqual(calls[0].directory, calls[1].directory);
    assert.equal(calls[1].apiKeyPresent, false);
    assert.ok(calls[1].prompt.includes('账号池续接'));
    assert.ok(calls[1].prompt.includes('finish this task'));
    assert.ok(calls[1].prompt.endsWith('\n\ncontinue'));
    const resumed = f.server.store.snapshot(sessionId).events;
    const continues = resumed.filter(
      ({ payload }) => payload.type === 'message.user' && payload.continued,
    );
    assert.equal(continues.length, 1, 'one visible continue is sent after the account switch');
    const continuation = continues[0].payload;
    assert.ok(continuation.type === 'message.user');
    assert.equal(continuation.text, 'continue');
    assert.deepEqual(
      resumed.flatMap(({ payload }) =>
        payload.type === 'message.delivery' && payload.messageId === continuation.messageId
          ? [payload.status]
          : [],
      ),
      ['submitted', 'queued', 'received'],
    );
    assert.ok(
      resumed.some(
        ({ payload }) =>
          payload.type === 'text.delta' && zhOf(payload.text).includes('b@example.test'),
      ),
      'the second account actually answers without another click or message',
    );
    // A visible session keeps the totals of every account segment after rotating.
    const insertUsage = f.server.store.database.prepare(`INSERT INTO api_requests
      (at, session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
       cost_usd, duration_ms, ttft_ms, source, request_id, prompt_id)
      VALUES (?, ?, 'test-model', 10, ?, 100, 0, 0.1, 1000, 100, 'sdk', ?, ?)`);
    for (const [id, output] of [
      [calls[0].sessionId, 200],
      [calls[1].sessionId, 300],
      [randomUUID(), 9000],
    ] as const)
      insertUsage.run(Date.now(), id, output, randomUUID(), randomUUID());
    await f.request({ type: 'session.stats', sessionId });
    const stats = await f.wait((m) => m.type === 'session.stats' && m.sessionId === sessionId);
    assert.ok(stats.type === 'session.stats');
    assert.equal(stats.requests, 2);
    assert.equal(
      stats.costUsd,
      0.2,
      'cost includes both native account segments, without unrelated sessions',
    );
    assert.equal(stats.turns, 2);
    assert.equal(stats.outputTokens, 500, 'both accounts count, unrelated sessions do not');
    const nativeId = calls[1].sessionId;
    await f.request({ type: 'message.send', sessionId, text: 'another turn' });
    await f.wait(
      (message) =>
        message.type === 'session.event' &&
        message.event.payload.type === 'run.status' &&
        message.event.payload.status === 'completed',
    );
    const last = JSON.parse(readFileSync(f.log, 'utf8').trim().split('\n').at(-1)!);
    assert.equal(last.sessionId, nativeId, JSON.stringify(last));
    assert.equal(last.prompt, 'another turn');
    const events = f.server.store.snapshot(sessionId).events;
    assert.equal(events.filter((event) => event.payload.type === 'message.user').length, 3);
    assert.ok(
      events.some(
        (event) =>
          event.payload.type === 'native.notice' && zhOf(event.payload.text).includes('账号池续接'),
      ),
    );
  },
);

nativeTest(
  'enabling the pool during a running task applies before and after quota rejection',
  { timeout: 60000 },
  async (t) => {
    for (const alreadyRejected of [false, true]) {
      await t.test(
        alreadyRejected ? 'already waiting for quota' : 'before quota is rejected',
        async (t) => {
          const f = await fixture(t);
          await f.request({ type: 'pool.configure', values: { enabled: false } });
          const file = join(f.config, 'fixture.json');
          if (!alreadyRejected)
            writeFixture(
              file,
              JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), pauseBeforeQuota: true }),
            );
          const { sessionId } = await f.request({
            type: 'session.create',
            title: 'enable while running',
            projectPath: '/local/project',
          });
          await f.request({ type: 'message.send', sessionId, text: 'finish this task' });
          await f.wait(
            (message) =>
              message.type === 'session.event' &&
              (alreadyRejected
                ? message.event.payload.type === 'run.error' &&
                  message.event.payload.code === 'quota_five_hour'
                : message.event.payload.type === 'native.session'),
          );
          await f.request({ type: 'pool.configure', values: { enabled: true } });
          if (!alreadyRejected)
            writeFixture(
              file,
              JSON.stringify({
                ...JSON.parse(readFileSync(file, 'utf8')),
                pauseBeforeQuota: false,
              }),
            );
          await f.wait(
            (message) =>
              message.type === 'session.event' &&
              message.event.payload.type === 'run.status' &&
              message.event.payload.status === 'completed',
            10000,
          );
          assert.equal(f.server.store.get(sessionId!).session.accountId, f.id);
          assert.equal(readFileSync(f.log, 'utf8').trim().split('\n').length, 2);
        },
      );
    }
  },
);

nativeTest(
  'an unknown tool result blocks automatic cross-account replay',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t, 'unknown');
    const { sessionId } = await f.request({
      type: 'session.create',
      title: 'uncertain task',
      projectPath: '/local/project',
    });
    await f.request({ type: 'message.send', sessionId, text: 'do work once' });
    await f.wait(
      (message) =>
        message.type === 'session.event' &&
        message.event.payload.type === 'run.status' &&
        message.event.payload.status === 'failed',
    );
    assert.equal(readFileSync(f.log, 'utf8').trim().split('\n').length, 1);
    assert.equal(f.server.store.get(sessionId!).session.accountId, 'default');
    assert.ok(
      f.server.store
        .snapshot(sessionId!)
        .events.some(
          ({ payload }) =>
            payload.type === 'native.notice' &&
            zhOf(payload.text).includes('自动接力已暂停：工具执行结果未确认'),
        ),
    );
    const pool = await f.request({ type: 'pool.status' });
    assert.ok(pool.ok);
    await f.wait(
      (message) =>
        message.type === 'pool.state' &&
        message.accounts.some(
          (account) => account.id === 'default' && (account.blockedUntil ?? 0) > Date.now(),
        ),
    );
  },
);

nativeTest(
  'all exhausted accounts pause and stopping the task cancels the wait',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    await f.request({ type: 'pool.account.update', accountId: f.id, enabled: false });
    const { sessionId } = await f.request({
      type: 'session.create',
      title: 'wait task',
      projectPath: '/local/project',
    });
    await f.request({ type: 'message.send', sessionId, text: 'finish later' });
    await f.wait(
      (message) =>
        message.type === 'session.event' &&
        message.event.payload.type === 'native.notice' &&
        zhOf(message.event.payload.text).includes('任务已暂停'),
    );
    await f.request({
      type: 'run.cancel',
      sessionId,
      runId: f.server.store.get(sessionId!).session.activeRun!.id,
    });
    await f.wait(
      (message) =>
        message.type === 'session.event' &&
        message.event.payload.type === 'run.status' &&
        message.event.payload.status === 'cancelled',
      2000,
    );
    assert.equal(readFileSync(f.log, 'utf8').trim().split('\n').length, 1);
  },
);

nativeTest(
  'an exhausted account resumes its existing native context after quota recovery',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    await f.request({ type: 'pool.account.update', accountId: f.id, enabled: false });
    const file = join(f.config, 'fixture.json');
    writeFixture(
      file,
      JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), resetSeconds: 1 }),
    );
    const { sessionId } = await f.request({
      type: 'session.create',
      title: 'recover task',
      projectPath: '/local/project',
    });
    await f.request({ type: 'message.send', sessionId, text: 'finish after reset' });
    await f.wait(
      (message) =>
        message.type === 'session.event' &&
        message.event.payload.type === 'native.notice' &&
        zhOf(message.event.payload.text).includes('任务已暂停'),
    );
    writeFixture(file, JSON.stringify({ loggedIn: true, email: 'a@example.test' }));
    await f.wait(
      (message) =>
        message.type === 'session.event' &&
        message.event.payload.type === 'run.status' &&
        message.event.payload.status === 'completed',
      45000,
    );
    const calls = readFileSync(f.log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(calls.length, 2);
    assert.equal(calls[1].sessionId, calls[0].sessionId);
    assert.equal(f.server.store.get(sessionId!).session.accountId, 'default');
  },
);

nativeTest(
  'project quota reset resumes the same native session once and supports enabling during a run',
  { timeout: 60000 },
  async (t) => {
    for (const late of [false, true])
      await t.test(late ? 'enable after rejection' : 'enable before run', async (t) => {
        const f = await fixture(t);
        await f.request({ type: 'pool.configure', values: { enabled: false } });
        const configFile = join(f.config, 'fixture.json');
        writeFixture(
          configFile,
          JSON.stringify({ ...JSON.parse(readFileSync(configFile, 'utf8')), resetSeconds: 2 }),
        );
        const projectPath = '/local/resume-project';
        if (!late) await f.request({ type: 'project.quotaResume', projectPath, enabled: true });
        const { sessionId } = await f.request({
          type: 'session.create',
          title: 'resume later',
          projectPath,
        });
        await f.request({ type: 'message.send', sessionId, text: 'finish the task' });
        await f.wait(
          (message) =>
            message.type === 'session.event' &&
            message.event.payload.type === 'run.error' &&
            message.event.payload.code === 'quota_five_hour',
        );
        if (late) await f.request({ type: 'project.quotaResume', projectPath, enabled: true });
        const waiting = await f.wait(
          (message) =>
            message.type === 'session.event' &&
            message.event.payload.type === 'native.notice' &&
            zhOf(message.event.payload.text).includes('随后自动发送 continue'),
        );
        assert.ok(waiting);
        const rejection = f.server.store
          .snapshot(sessionId!)
          .events.find(
            (event) =>
              event.payload.type === 'run.error' && event.payload.code === 'quota_five_hour',
          )!;
        const reset =
          rejection.payload.type === 'run.error' ? Date.parse(rejection.payload.resetsAt!) : 0;
        assert.equal(readFileSync(f.log, 'utf8').trim().split('\n').length, 1);
        writeFixture(configFile, JSON.stringify({ loggedIn: true, email: 'a@example.test' }));
        await f.wait(
          (message) =>
            message.type === 'session.event' &&
            message.event.sessionId === sessionId &&
            message.event.payload.type === 'run.status' &&
            message.event.payload.status === 'completed',
        );
        assert.ok(Date.now() >= reset);
        const calls = readFileSync(f.log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        assert.equal(calls.length, 2);
        assert.equal(calls[1].prompt, 'continue');
        assert.ok(calls[1].at >= reset + 1000);
        assert.equal(calls[1].sessionId, calls[0].sessionId);
        assert.equal(calls[1].directory, calls[0].directory);
        assert.ok(
          calls[1].args.includes('--resume=' + calls[0].sessionId) ||
            calls[1].args.includes('--resume'),
        );
        assert.equal(f.server.store.get(sessionId!).session.accountId, 'default');
        const continued = f.server.store
          .snapshot(sessionId!)
          .events.filter(
            (event) => event.payload.type === 'message.user' && event.payload.text === 'continue',
          );
        assert.equal(continued.length, 1);
      });
  },
);

nativeTest(
  'project quota waiting can be cancelled by its switch or stop without sending continue',
  { timeout: 60000 },
  async (t) => {
    for (const action of ['disable', 'stop'])
      await t.test(action, async (t) => {
        const f = await fixture(t);
        await f.request({ type: 'pool.configure', values: { enabled: false } });
        const projectPath = '/local/cancel-project';
        await f.request({ type: 'project.quotaResume', projectPath, enabled: true });
        const { sessionId } = await f.request({
          type: 'session.create',
          title: 'cancel wait',
          projectPath,
        });
        await f.request({ type: 'message.send', sessionId, text: 'finish later' });
        await f.wait(
          (message) =>
            message.type === 'session.event' &&
            message.event.payload.type === 'native.notice' &&
            zhOf(message.event.payload.text).includes('随后自动发送 continue'),
        );
        if (action === 'disable')
          await f.request({ type: 'project.quotaResume', projectPath, enabled: false });
        else
          await f.request({
            type: 'run.cancel',
            sessionId,
            runId: f.server.store.get(sessionId!).session.activeRun!.id,
          });
        await f.wait(
          (message) =>
            message.type === 'session.event' &&
            message.event.payload.type === 'run.status' &&
            message.event.payload.status === 'cancelled',
          2000,
        );
        assert.equal(f.server.store.get(sessionId!).session.activeRun, null);
        assert.equal(readFileSync(f.log, 'utf8').trim().split('\n').length, 1);
      });
  },
);

nativeTest(
  'project auto continue does not resume unrelated projects or unknown tool results',
  { timeout: 60000 },
  async (t) => {
    for (const unsafe of [false, true])
      await t.test(unsafe ? 'unknown tool result' : 'different project', async (t) => {
        const f = await fixture(t, unsafe ? 'unknown' : 'quota-result');
        await f.request({ type: 'pool.configure', values: { enabled: false } });
        await f.request({
          type: 'project.quotaResume',
          projectPath: '/local/enabled',
          enabled: true,
        });
        const { sessionId } = await f.request({
          type: 'session.create',
          title: 'do not retry',
          projectPath: unsafe ? '/local/enabled' : '/local/disabled',
        });
        await f.request({ type: 'message.send', sessionId, text: 'do work once' });
        await f.wait(
          (message) =>
            message.type === 'session.event' &&
            message.event.payload.type === 'run.status' &&
            message.event.payload.status === 'failed',
        );
        assert.equal(readFileSync(f.log, 'utf8').trim().split('\n').length, 1);
        assert.equal(f.server.store.get(sessionId!).session.activeRun, null);
      });
  },
);

nativeTest(
  'a project switch wakes an existing account-pool quota wait',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    await f.request({ type: 'pool.account.update', accountId: f.id, enabled: false });
    const projectPath = '/local/enable-while-waiting';
    const { sessionId } = await f.request({
      type: 'session.create',
      title: 'waiting pool',
      projectPath,
    });
    await f.request({ type: 'message.send', sessionId, text: 'continue after quota' });
    await f.wait(
      (message) =>
        message.type === 'session.event' &&
        message.event.payload.type === 'native.notice' &&
        zhOf(message.event.payload.text).includes('任务已暂停'),
    );
    await f.request({ type: 'project.quotaResume', projectPath, enabled: true });
    await f.wait(
      (message) =>
        message.type === 'session.event' &&
        message.event.payload.type === 'native.notice' &&
        zhOf(message.event.payload.text).includes('随后自动发送 continue'),
      2000,
    );
    await f.request({ type: 'project.quotaResume', projectPath, enabled: false });
    await f.wait(
      (message) =>
        message.type === 'session.event' &&
        message.event.payload.type === 'run.status' &&
        message.event.payload.status === 'cancelled',
      2000,
    );
    assert.equal(readFileSync(f.log, 'utf8').trim().split('\n').length, 1);
  },
);

nativeTest(
  'slash commands reach the native CLI unchanged and publish command output and updated catalogs',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t, '');
    await f.request({ type: 'pool.configure', values: { enabled: false } });
    const file = join(f.config, 'fixture.json');
    writeFixture(
      file,
      JSON.stringify({
        loggedIn: true,
        email: 'a@example.test',
        commands: [
          { name: 'goal', description: 'Set goal', argumentHint: '<condition>' },
          { name: 'exit', description: 'Exit', argumentHint: '' },
        ],
        terminalCommands: ['exit'],
        commandOutput: 'Goal configured',
        changedCommands: [
          { name: 'goal', description: 'Set goal', argumentHint: '<condition>' },
          { name: 'review', description: 'Review code', argumentHint: '' },
        ],
      }),
    );
    const { sessionId } = await f.request({
      type: 'session.create',
      title: 'commands',
      projectPath: '/local/project',
    });
    const text = '/goal 所有测试通过，并修复现有错误';
    await f.request({ type: 'message.send', sessionId, text });
    await f.wait(
      (message) =>
        message.type === 'session.event' &&
        message.event.payload.type === 'run.status' &&
        message.event.payload.status === 'completed',
    );
    const calls = readFileSync(f.log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].prompt, text);
    assert.equal(
      calls[1].prompt,
      '/goal',
      'completion probes native state without another model turn',
    );
    const events = f.server.store.snapshot(sessionId!).events;
    assert.ok(
      events.some(
        (event) =>
          event.payload.type === 'text.delta' &&
          zhOf(event.payload.text).includes('Goal configured'),
      ),
    );
    assert.ok(
      events.some(
        (event) =>
          event.payload.type === 'native.notice' &&
          zhOf(event.payload.text).startsWith('当前目标：'),
      ),
    );
    const catalog = events.findLast(
      (event) => event.payload.type === 'native.capabilities',
    )!.payload;
    assert.equal(catalog.type, 'native.capabilities');
    if (catalog.type === 'native.capabilities') {
      assert.deepEqual(catalog.commands, ['goal', 'review']);
      assert.deepEqual(catalog.terminalCommands, ['exit']);
      assert.equal(catalog.commandDetails?.[0].argumentHint, '<condition>');
    }
    // Changing the shell adds a context notice. A slash command must be refused before that
    // notice can turn it into ordinary text, and refusing it must not consume the notice.
    await f.request({ type: 'device.shell', shell: 'bash' });
    const shellRequest = randomUUID();
    f.socket.send(
      JSON.stringify({
        type: 'message.send',
        sessionId,
        requestId: shellRequest,
        text: '/goal keep context',
      }),
    );
    const shellRejected = await f.wait(
      (m) => m.type === 'response' && m.requestId === shellRequest,
    );
    assert.ok(
      shellRejected.type === 'response' &&
        !shellRejected.ok &&
        shellRejected.code === 'command_context_changed',
    );
    assert.match(f.server.store.notice(sessionId!, f.serverDeviceId), /prefers Git Bash/);
    await f.request({ type: 'session.account', sessionId, accountId: f.id });
    const requestId = randomUUID();
    f.socket.send(
      JSON.stringify({ type: 'message.send', sessionId, requestId, text: '/goal keep context' }),
    );
    const rejected = await f.wait(
      (message) => message.type === 'response' && message.requestId === requestId,
    );
    assert.ok(
      rejected.type === 'response' && !rejected.ok && rejected.code === 'command_context_changed',
    );
    assert.equal(readFileSync(f.log, 'utf8').trim().split('\n').length, 2);
  },
);

nativeTest(
  'pool countdown targets earliest recovery even with project resume enabled and resumes once',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    const backup = join(f.dir, 'accounts', f.id, 'config', 'fixture.json');
    const at = Date.now() + 5000;
    writeFixture(
      backup,
      JSON.stringify({
        loggedIn: true,
        email: 'b@example.test',
        blocked: true,
        resetsAt: new Date(at).toISOString(),
      }),
    );
    const projectPath = '/local/earliest';
    await f.request({ type: 'project.quotaResume', projectPath, enabled: true });
    const { sessionId } = await f.request({
      type: 'session.create',
      title: 'earliest recovery',
      projectPath,
    });
    await f.request({ type: 'message.send', sessionId, text: 'finish earliest' });
    const waiting = await f.wait(
      (m) =>
        m.type === 'pool.state' &&
        m.quotaWaits?.some((w) => w.sessionId === sessionId && w.accountId === f.id) === true,
    );
    assert.ok(waiting.type === 'pool.state');
    assert.equal(waiting.quotaWaits![0].at, at);
    assert.equal(readFileSync(f.log, 'utf8').trim().split('\n').length, 1);
    // A successful quota observation is available when the scheduled check fires.
    writeFixture(
      backup,
      JSON.stringify({
        loggedIn: true,
        email: 'b@example.test',
        // A new read after reset reports the next window, not the expired one.
        resetsAt: new Date(at + 5 * 3600_000).toISOString(),
      }),
    );
    await f.wait(
      (m) =>
        m.type === 'session.event' &&
        m.event.sessionId === sessionId &&
        m.event.payload.type === 'run.status' &&
        m.event.payload.status === 'completed',
    );
    const calls = readFileSync(f.log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(calls.length, 2);
    assert.ok(calls[1].at >= at + 1000);
    assert.equal(calls[1].directory, join(f.dir, 'accounts', f.id, 'config'));
    assert.match(calls[1].prompt, /finish earliest/);
    assert.notEqual(calls[1].sessionId, calls[0].sessionId);
    assert.equal(
      f.server.store
        .snapshot(sessionId!)
        .events.filter((e) => e.payload.type === 'message.user' && e.payload.text === 'continue')
        .length,
      1,
    );
    f.messages.splice(0);
    await f.request({ type: 'pool.status' });
    const done = await f.wait((m) => m.type === 'pool.state');
    assert.ok(done.type === 'pool.state');
    assert.deepEqual(done.quotaWaits, []);
  },
);

nativeTest('global instructions are isolated by account', async (t) => {
  const f = await fixture(t);
  writeFileSync(join(f.config, 'CLAUDE.md'), 'Default account instructions');
  await f.request({ type: 'instructions.get', accountId: f.id });
  const state = await f.wait((m) => m.type === 'instructions.state');
  assert.ok(state.type === 'instructions.state');
  assert.equal(state.text, '');
  await f.request({
    type: 'instructions.update',
    accountId: f.id,
    text: 'Second account instructions',
    version: state.version,
  });
  await f.wait((m) => m.type === 'instructions.state');
  assert.equal(
    readFileSync(join(f.dir, 'accounts', f.id, 'config', 'CLAUDE.md'), 'utf8'),
    'Second account instructions',
  );
  await f.request({ type: 'instructions.get' });
  const original = await f.wait((m) => m.type === 'instructions.state');
  assert.ok(original.type === 'instructions.state');
  assert.equal(original.text, 'Default account instructions');
  assert.equal(readFileSync(join(f.config, 'CLAUDE.md'), 'utf8'), original.text);
});

nativeTest(
  'queued messages wait through account rotation, then start once on the selected account',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    const file = join(f.config, 'fixture.json');
    writeFixture(
      file,
      JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), pauseBeforeQuota: true }),
    );
    const created = await f.request({
      type: 'session.create',
      title: 'queued rotation',
      projectPath: '/local/project',
    });
    const sessionId = created.sessionId!;
    await f.request({ type: 'message.send', sessionId, text: 'first task' });
    await f.wait(
      (message) =>
        message.type === 'session.event' && message.event.payload.type === 'native.session',
    );
    await f.request({ type: 'message.enqueue', sessionId, text: 'queued follow-up' });
    assert.equal(f.server.store.get(sessionId).session.messageQueue?.items.length, 1);
    writeFixture(
      file,
      JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), pauseBeforeQuota: false }),
    );
    for (let i = 0; i < 2; i++)
      await f.wait(
        (message) =>
          message.type === 'session.event' &&
          message.event.payload.type === 'run.status' &&
          message.event.payload.status === 'completed',
      );
    const calls = readFileSync(f.log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(calls.length, 3);
    assert.ok(calls[1].prompt.endsWith('\n\ncontinue'));
    assert.equal(calls[2].prompt, 'queued follow-up');
    assert.equal(calls[2].directory, calls[1].directory);
    assert.equal(f.server.store.get(sessionId).session.messageQueue?.items.length, 0);
    const messages = f.server.store
      .snapshot(sessionId)
      .events.flatMap(({ payload }) => (payload.type === 'message.user' ? [payload.text] : []));
    assert.deepEqual(messages, ['first task', 'continue', 'queued follow-up']);
  },
);

nativeTest(
  'moving a project carries its quota-resume switch and retains the pending message queue',
  async (t) => {
    const f = await fixture(t);
    const from = '/local/project';
    const to = '/local/renamed';
    const created = await f.request({ type: 'session.create', title: 'move', projectPath: from });
    const sessionId = created.sessionId!;
    await f.request({ type: 'project.quotaResume', projectPath: from, enabled: true });
    await f.request({ type: 'message.queue.pause', sessionId, paused: true });
    await f.request({ type: 'message.enqueue', sessionId, text: 'pending' });
    await f.request({ type: 'project.move', from, to });
    await f.wait(
      (message) =>
        message.type === 'pool.state' &&
        !!message.quotaResumeProjects?.some((project) => project.projectPath === to),
    );
    const session = f.server.store.get(sessionId).session;
    assert.equal(session.projectPath, to);
    assert.equal(session.messageQueue?.items[0].text, 'pending');
    assert.equal(session.messageQueue?.paused, true);
  },
);

for (const queued of [false, true])
  nativeTest(
    `cross-server handoff ${queued ? 'with queue' : 'without queue'} releases only an acknowledged quota wait and rejects a duplicate or stale run`,
    { timeout: 30000 },
    async (t) => {
      const f = await fixture(t);
      writeFixture(
        join(f.dir, 'accounts', f.id, 'config', 'fixture.json'),
        JSON.stringify({ loggedIn: true, email: 'b@example.test', blocked: true }),
      );
      const { sessionId } = await f.request({
        type: 'session.create',
        title: 'cross server',
        projectPath: '/local/transfer',
      });
      await f.request({ type: 'message.send', sessionId, text: 'unfinished task' });
      await f.wait(
        (m) =>
          m.type === 'pool.state' && !!m.quotaWaits?.some((wait) => wait.sessionId === sessionId),
      );
      const runId = f.server.store.get(sessionId!).session.activeRun!.id;
      const wrong = randomUUID();
      f.socket.send(
        JSON.stringify({ type: 'run.handoff', sessionId, runId: randomUUID(), requestId: wrong }),
      );
      const rejected = await f.wait((m) => m.type === 'response' && m.requestId === wrong);
      assert.ok(
        rejected.type === 'response' && !rejected.ok && rejected.code === 'handoff_unavailable',
      );
      assert.equal(f.server.store.get(sessionId!).session.activeRun?.id, runId);
      if (queued) {
        await f.request({ type: 'message.enqueue', sessionId, text: 'queued first' });
        await f.request({ type: 'message.enqueue', sessionId, text: 'queued second' });
        for (const queueIds of [undefined, [randomUUID()]]) {
          const requestId = randomUUID();
          f.socket.send(
            JSON.stringify({ type: 'run.handoff', sessionId, runId, queueIds, requestId }),
          );
          const rejected = await f.wait((m) => m.type === 'response' && m.requestId === requestId);
          assert.ok(
            rejected.type === 'response' && !rejected.ok && rejected.code === 'handoff_blocked',
          );
          assert.equal(f.server.store.get(sessionId!).session.activeRun?.id, runId);
        }
      }
      const queueIds = f.server.store
        .get(sessionId!)
        .session.messageQueue?.items.map((item) => item.id);
      await f.request({ type: 'run.handoff', sessionId, runId, ...(queued ? { queueIds } : {}) });
      await f.wait(
        (m) =>
          m.type === 'session.event' &&
          m.event.sessionId === sessionId &&
          m.event.payload.type === 'run.status' &&
          m.event.payload.status === 'cancelled',
      );
      assert.equal(f.server.store.get(sessionId!).session.activeRun, null);
      if (queued) {
        const queue = f.server.store.get(sessionId!).session.messageQueue!;
        assert.deepEqual(queue.handoff, { paused: false });
        assert.equal(queue.paused, true);
        assert.deepEqual(
          queue.items.map((item) => item.text),
          ['queued first', 'queued second'],
        );
        for (const command of [
          { type: 'message.queue.pause', paused: false },
          { type: 'message.queue.remove', messageId: queue.items[0].id },
          { type: 'message.enqueue', text: 'new' },
          { type: 'message.send', text: 'continue' },
          { type: 'session.handoff', queueIds },
        ]) {
          const requestId = randomUUID();
          f.socket.send(JSON.stringify({ ...command, sessionId, requestId }));
          const rejected = await f.wait((m) => m.type === 'response' && m.requestId === requestId);
          assert.ok(rejected.type === 'response' && !rejected.ok);
        }
        assert.deepEqual(f.server.store.get(sessionId!).session.messageQueue!.items, queue.items);
      }
      const duplicate = randomUUID();
      f.socket.send(
        JSON.stringify({ type: 'run.handoff', sessionId, runId, requestId: duplicate }),
      );
      const reply = await f.wait((m) => m.type === 'response' && m.requestId === duplicate);
      assert.ok(reply.type === 'response' && !reply.ok);
      if (queued) {
        const queue = f.server.store.get(sessionId!).session.messageQueue!;
        const rejectedId = randomUUID();
        f.socket.send(
          JSON.stringify({
            type: 'session.handoff.cancel',
            sessionId,
            queueIds: [randomUUID()],
            requestId: rejectedId,
          }),
        );
        const rejected = await f.wait((m) => m.type === 'response' && m.requestId === rejectedId);
        assert.ok(rejected.type === 'response' && !rejected.ok);
        assert.ok(f.server.store.get(sessionId!).session.messageQueue!.handoff);
        const originalDevice = f.server.store.get(sessionId!).session.device!;
        f.socket.send(JSON.stringify({ type: 'device', id: randomUUID(), platform: 'linux' }));
        const foreignId = randomUUID();
        f.socket.send(
          JSON.stringify({
            type: 'session.handoff.cancel',
            sessionId,
            queueIds,
            requestId: foreignId,
          }),
        );
        const foreign = await f.wait((m) => m.type === 'response' && m.requestId === foreignId);
        assert.ok(foreign.type === 'response' && !foreign.ok && foreign.code === 'handoff_device');
        f.socket.send(JSON.stringify({ type: 'device', id: originalDevice.id, platform: 'linux' }));
        await f.request({ type: 'session.handoff.cancel', sessionId, queueIds });
        const recovered = f.server.store.get(sessionId!).session.messageQueue!;
        assert.deepEqual(recovered.items, queue.items);
        assert.equal(recovered.paused, true);
        assert.equal(recovered.handoff, undefined);
        assert.equal(recovered.reasonCode, undefined);
        assert.equal(f.server.store.get(sessionId!).session.activeRun, null);
        f.server.store.append(sessionId!, runId, {
          type: 'native.tasks',
          tasks: [{ id: 'old-build', kind: 'local_bash', description: 'historical build' }],
        });
        const blockedId = randomUUID();
        f.socket.send(
          JSON.stringify({ type: 'session.handoff', sessionId, queueIds, requestId: blockedId }),
        );
        const blocked = await f.wait((m) => m.type === 'response' && m.requestId === blockedId);
        assert.ok(blocked.type === 'response' && !blocked.ok && blocked.code === 'handoff_blocked');
        assert.equal(f.server.store.get(sessionId!).session.messageQueue!.handoff, undefined);
        await f.request({
          type: 'session.handoff',
          sessionId,
          queueIds,
          confirmedTaskIds: ['old-build'],
        });
        assert.ok(f.server.store.get(sessionId!).session.messageQueue!.handoff);
        await f.request({ type: 'session.handoff.cancel', sessionId, queueIds });
        await f.request({ type: 'message.queue.remove', sessionId, messageId: queue.items[0].id });
        assert.deepEqual(f.server.store.get(sessionId!).session.messageQueue!.items, [
          queue.items[1],
        ]);
      }
      assert.equal(readFileSync(f.log, 'utf8').trim().split('\n').length, 1);
    },
  );

nativeTest(
  'server-hosted sessions rotate pool accounts without requiring a desktop SSH seat',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    const created = await f.request({
      type: 'server.session.create',
      title: 'server pool handoff',
    });
    const sessionId = created.sessionId!;
    await f.request({ type: 'message.send', sessionId, text: 'continue the server task' });
    await f.wait(
      (message) =>
        message.type === 'session.event' &&
        message.event.sessionId === sessionId &&
        message.event.payload.type === 'run.status' &&
        message.event.payload.status === 'completed',
    );
    assert.equal(f.server.store.get(sessionId).session.accountId, f.id);
    const calls = readFileSync(f.log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(calls.length, 2);
    assert.ok(calls[1].prompt.endsWith('\n\ncontinue'));
    assert.equal(
      f.server.store
        .snapshot(sessionId)
        .events.filter(({ payload }) => payload.type === 'message.user' && payload.continued)
        .length,
      1,
    );
  },
);

nativeTest(
  'idle queued quota rejection stays unsent, is marked for automatic handoff, and explicit pause clears eligibility',
  async (t) => {
    const f = await fixture(t);
    for (const directory of [f.config, join(f.dir, 'accounts', f.id, 'config')]) {
      const file = join(directory, 'fixture.json');
      writeFixture(
        file,
        JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), blocked: true }),
      );
    }
    await f.request({ type: 'pool.status', refresh: true });
    await f.wait(
      (m) =>
        m.type === 'pool.state' &&
        !m.refreshing &&
        m.accounts.every((a) =>
          a.limits?.windows.some((w) => w.name === 'five_hour' && w.utilization === 100),
        ),
    );
    const created = await f.request({
      type: 'session.create',
      title: 'idle quota queue',
      projectPath: '/local/project',
    });
    const sessionId = created.sessionId!;
    await f.request({ type: 'message.enqueue', sessionId, text: 'next task' });
    const session = f.server.store.get(sessionId).session;
    assert.equal(session.activeRun, null);
    assert.equal(session.messageQueue?.reasonCode, 'pool_unavailable');
    assert.equal(session.messageQueue?.paused, true);
    assert.equal(session.messageQueue?.items.length, 1);
    assert.equal(
      f.server.store.userMessage(sessionId, session.messageQueue!.items[0].id),
      undefined,
    );
    await f.request({ type: 'message.queue.pause', sessionId, paused: true });
    assert.equal(f.server.store.get(sessionId).session.messageQueue?.reasonCode, undefined);
    assert.equal(f.server.store.get(sessionId).session.messageQueue?.reason, undefined);
  },
);

nativeTest(
  'manual account priority is honored on the next run and falls back when exhausted',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t, '');
    const { sessionId } = await f.request({
      type: 'session.create',
      title: 'manual choice',
      projectPath: '/local/project',
    });
    const send = async () => {
      await f.request({ type: 'message.send', sessionId, text: 'continue the task' });
      await f.wait(
        (message) =>
          message.type === 'session.event' &&
          message.event.sessionId === sessionId &&
          message.event.payload.type === 'run.status' &&
          message.event.payload.status === 'completed',
      );
    };
    await send();
    assert.equal(f.server.store.get(sessionId!).session.accountId, 'default');
    await f.request({
      type: 'pool.configure',
      values: { enabled: true, strategy: 'order', order: [f.id, 'default'] },
    });
    await send();
    assert.equal(f.server.store.get(sessionId!).session.accountId, f.id);
    const backup = join(f.dir, 'accounts', f.id, 'config', 'fixture.json');
    writeFixture(
      backup,
      JSON.stringify({ loggedIn: true, email: 'b@example.test', blocked: true, hours: 2 }),
    );
    await f.request({ type: 'pool.status', refresh: true });
    await f.wait(
      (message) =>
        message.type === 'pool.state' &&
        !message.refreshing &&
        message.accounts.some(
          (account) =>
            account.id === f.id &&
            account.limits?.windows.some(
              (window) => window.name === 'five_hour' && window.utilization === 100,
            ),
        ),
    );
    await send();
    assert.equal(f.server.store.get(sessionId!).session.accountId, 'default');
    assert.equal(readFileSync(f.log, 'utf8').trim().split('\n').length, 3);
  },
);

nativeTest(
  'weekly exhaustion waits for both windows, then continues once; manual stop cancels recovery',
  { timeout: 120000 },
  async (t) => {
    for (const goal of [false, true])
      for (const stop of [false, true])
        await t.test(
          `${goal ? 'goal ' : ''}${stop ? 'manual stop' : 'automatic continue'}`,
          async (t) => {
            const f = await fixture(t);
            await f.request({ type: 'pool.account.update', accountId: f.id, enabled: false });
            const file = join(f.config, 'fixture.json');
            const fiveAt = Date.now() + 5000;
            writeFixture(
              file,
              JSON.stringify({
                loggedIn: true,
                email: 'a@example.test',
                fail: 'quota',
                quotaWindow: 'seven_day',
                resetSeconds: 1,
                weeklyBlocked: true,
                weeklyResetsAt: new Date(Date.now() + 1000).toISOString(),
                blocked: true,
                resetsAt: new Date(fiveAt).toISOString(),
              }),
            );
            const { sessionId } = await f.request({
              type: 'session.create',
              title: 'overnight weekly',
              projectPath: '/local/weekly',
            });
            await f.request({
              type: 'message.send',
              sessionId,
              text: goal ? '/goal finish overnight' : 'finish overnight',
            });
            await f.wait(
              (m) =>
                m.type === 'session.event' &&
                m.event.payload.type === 'run.error' &&
                m.event.payload.code === 'quota_weekly',
            );
            const waiting = await f.wait(
              (m) =>
                m.type === 'pool.state' &&
                m.quotaWaits?.some((w) => w.sessionId === sessionId && w.at === fiveAt) === true,
            );
            assert.ok(waiting);
            const calls = () =>
              readFileSync(f.log, 'utf8')
                .trim()
                .split('\n')
                .map((line) => JSON.parse(line))
                .filter((call) => call.prompt !== '/goal');
            assert.equal(calls().length, 1);
            // Weekly quota recovers first. The five-hour quota must still prevent execution.
            writeFixture(
              file,
              JSON.stringify({
                loggedIn: true,
                email: 'a@example.test',
                blocked: true,
                resetsAt: new Date(fiveAt).toISOString(),
              }),
            );
            await f.request({ type: 'pool.status', refresh: true });
            assert.equal(calls().length, 1);
            if (stop)
              await f.request({
                type: 'run.cancel',
                sessionId,
                runId: f.server.store.get(sessionId!).session.activeRun!.id,
              });
            writeFixture(file, JSON.stringify({ loggedIn: true, email: 'a@example.test' }));
            if (stop) {
              await delay(5500);
              await f.request({ type: 'pool.status', refresh: true });
              assert.equal(calls().length, 1);
              if (goal) assert.equal(f.server.store.get(sessionId!).session.goal?.status, 'paused');
            } else {
              await f.wait(
                (m) =>
                  m.type === 'session.event' &&
                  m.event.sessionId === sessionId &&
                  m.event.payload.type === 'run.status' &&
                  m.event.payload.status === 'completed',
              );
              assert.equal(calls().length, 2);
              assert.equal(calls()[1].prompt, 'continue');
              assert.equal(calls()[1].sessionId, calls()[0].sessionId);
              assert.ok(calls()[1].at >= fiveAt);
            }
          },
        );
  },
);

nativeTest(
  'goal survives quota rotation with native confirmation and one continuation',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    const { sessionId } = await f.request({
      type: 'session.create',
      title: 'goal rotation',
      projectPath: '/local/project',
    });
    await f.request({ type: 'message.send', sessionId, text: '/goal 完成所有回归再提交' });
    await f.wait(
      (m) =>
        m.type === 'session.event' &&
        m.event.sessionId === sessionId &&
        m.event.payload.type === 'run.status' &&
        m.event.payload.status === 'completed',
    );
    const session = f.server.store.get(sessionId!).session;
    assert.equal(session.accountId, f.id);
    assert.equal(session.goal?.condition, '完成所有回归再提交');
    assert.equal(session.goal?.status, 'active');
    const calls = readFileSync(f.log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      calls.map((call) => call.prompt),
      ['/goal 完成所有回归再提交', '/goal 完成所有回归再提交', '/goal'],
    );
    assert.notEqual(calls[0].sessionId, calls[1].sessionId);
    assert.ok(
      calls[1].appendSystemPrompt.includes('continuation below') &&
        calls[1].appendSystemPrompt.includes('continue'),
    );
    const events = f.server.store.snapshot(sessionId!).events;
    const received = events.filter(
      (e) => e.payload.type === 'message.delivery' && e.payload.status === 'received',
    );
    assert.equal(
      received.length,
      1,
      'only the target model acknowledges its continuation; local probes do not',
    );
    assert.ok(
      events.filter((e) => e.payload.type === 'native.goal' && e.payload.goal.status === 'active')
        .length >= 2,
    );
    const context = f.server.store.continuationContext(sessionId!);
    assert.ok(context?.includes('continue'));
    await f.request({ type: 'pool.configure', values: { enabled: false } });
    await f.request({ type: 'run.continue', sessionId });
    await f.wait(
      (m) =>
        m.type === 'session.event' &&
        m.event.sessionId === sessionId &&
        m.event.payload.type === 'run.status' &&
        m.event.payload.status === 'completed',
    );
    const resumed = readFileSync(f.log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .slice(calls.length);
    assert.equal(
      resumed.filter((call) => call.prompt.startsWith('/goal ')).length,
      0,
      'same native segment retains its hook',
    );
    assert.ok(
      resumed.every((call) => call.appendSystemPrompt.includes(context)),
      'the original handoff context survives later native resumes',
    );
    writeFixture(
      join(f.config, 'fixture.json'),
      JSON.stringify({ loggedIn: true, email: 'a@example.test', hours: 1 }),
    );
    await f.request({ type: 'pool.configure', values: { enabled: true } });
    await f.request({ type: 'pool.status', refresh: true });
    const nativeId = f.server.store.get(sessionId!).session.nativeSessionId;
    await f.request({ type: 'message.send', sessionId, text: '/goal' });
    await f.wait(
      (m) =>
        m.type === 'session.event' &&
        m.event.sessionId === sessionId &&
        m.event.payload.type === 'run.status' &&
        m.event.payload.status === 'completed',
    );
    assert.equal(
      f.server.store.get(sessionId!).session.nativeSessionId,
      nativeId,
      'status queries stay with the goal even when another account has higher priority',
    );
    assert.equal(f.server.store.get(sessionId!).session.goal?.condition, '完成所有回归再提交');
  },
);

nativeTest(
  'goal completion, clear and manual stop stay stopped across later messages',
  { timeout: 60000 },
  async (t) => {
    for (const ending of ['finished', 'cleared', 'paused'] as const)
      await t.test(ending, async (t) => {
        const f = await fixture(t, '');
        await f.request({ type: 'pool.configure', values: { enabled: false } });
        const file = join(f.config, 'fixture.json');
        const config = {
          loggedIn: true,
          email: 'a@example.test',
          finishGoal: ending === 'finished',
          pauseBeforeQuota: ending === 'paused',
        };
        writeFixture(file, JSON.stringify(config));
        const { sessionId } = await f.request({
          type: 'session.create',
          title: 'goal lifecycle',
          projectPath: '/local/project',
        });
        const ended = () =>
          f.wait(
            (m) =>
              m.type === 'session.event' &&
              m.event.sessionId === sessionId &&
              m.event.payload.type === 'run.status' &&
              ['completed', 'cancelled'].includes(m.event.payload.status),
          );
        await f.request({ type: 'message.send', sessionId, text: '/goal 检查完毕' });
        if (ending === 'paused') {
          await f.wait(
            (m) =>
              m.type === 'session.event' &&
              m.event.payload.type === 'native.goal' &&
              m.event.payload.goal.status === 'active',
          );
          await f.request({
            type: 'run.cancel',
            sessionId,
            runId: f.server.store.get(sessionId!).session.activeRun!.id,
          });
        }
        await ended();
        writeFixture(file, JSON.stringify({ ...config, pauseBeforeQuota: false }));
        if (ending === 'cleared') {
          await f.request({ type: 'message.send', sessionId, text: '/goal clear' });
          await ended();
        }
        assert.equal(f.server.store.get(sessionId!).session.goal?.status, ending);
        await f.request({ type: 'message.send', sessionId, text: '只报告当前状态' });
        await ended();
        assert.equal(f.server.store.get(sessionId!).session.goal?.status, ending);
        const calls = readFileSync(f.log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        assert.equal(calls.filter((call) => call.prompt === '/goal 检查完毕').length, 1);
        assert.equal(calls.at(-1).prompt, '只报告当前状态');
        if (ending === 'paused')
          assert.deepEqual(
            calls.slice(-3).map((call) => call.prompt),
            ['/goal', '/goal clear', '只报告当前状态'],
          );
        const nativeGoal = JSON.parse(
          readFileSync(join(f.config, `goal-${calls[0].sessionId}.json`), 'utf8'),
        );
        assert.equal(nativeGoal, null);
      });
  },
);

nativeTest(
  'imported goal is restored separately from a long excerpt; refusal never falls back to plain continue',
  { timeout: 60000 },
  async (t) => {
    for (const rejectGoal of [false, true])
      await t.test(rejectGoal ? 'refused' : 'restored', async (t) => {
        const f = await fixture(t, '');
        await f.request({ type: 'pool.configure', values: { enabled: false } });
        writeFixture(
          join(f.config, 'fixture.json'),
          JSON.stringify({ loggedIn: true, email: 'a@example.test', rejectGoal, finishGoal: true }),
        );
        const { sessionId } = await f.request({
          type: 'session.create',
          title: 'imported goal',
          projectPath: '/local/project',
        });
        const goal = {
          condition: '最初约定的验收条件',
          status: 'active',
          iterations: 8,
          lastReason: '还有两项测试',
          updatedAt: new Date().toISOString(),
        };
        await f.request({ type: 'session.configure', sessionId, permissionMode: 'auto', goal });
        const text = `continue\n参考历史：${'很长的历史记录'.repeat(1500)}\n上一操作已完成，不可重复。`;
        await f.request({ type: 'message.send', sessionId, text });
        await f.wait(
          (m) =>
            m.type === 'session.event' &&
            m.event.sessionId === sessionId &&
            m.event.payload.type === 'run.status' &&
            m.event.payload.status === (rejectGoal ? 'failed' : 'completed'),
        );
        const calls = readFileSync(f.log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        assert.equal(calls[0].prompt, `/goal ${goal.condition}`);
        assert.ok(
          calls[0].appendSystemPrompt.includes(text),
          'context is present before /goal starts working',
        );
        assert.equal(
          calls.filter((call) => call.prompt === text || call.prompt === 'continue').length,
          0,
        );
        if (rejectGoal) {
          assert.equal(calls.length, 1);
          const events = f.server.store.snapshot(sessionId!).events;
          assert.ok(
            events.some(
              (e) =>
                e.payload.type === 'run.error' && e.payload.code === 'goal_restore_unconfirmed',
            ),
          );
          assert.equal(
            events.filter(
              (e) => e.payload.type === 'message.delivery' && e.payload.status === 'received',
            ).length,
            0,
          );
        } else assert.equal(f.server.store.get(sessionId!).session.goal?.status, 'finished');
      });
  },
);

nativeTest(
  'background tasks that end with the CLI stop blocking a handoff; ones a crash may have left keep asking',
  { timeout: 60000 },
  async (t) => {
    for (const mode of ['cancel', 'crash'] as const) {
      const f = await fixture(t, '');
      for (const file of [
        join(f.config, 'fixture.json'),
        join(f.dir, 'accounts', f.id, 'config', 'fixture.json'),
      ]) {
        const config = JSON.parse(readFileSync(file, 'utf8'));
        writeFixture(file, JSON.stringify({ ...config, background: mode }));
      }
      const created = await f.request({ type: 'session.create', title: mode, projectPath: '/p' });
      const sessionId = created.sessionId!;
      await f.request({ type: 'message.send', sessionId, text: 'start a background shell' });
      const started = await f.wait(
        (message) =>
          message.type === 'session.event' &&
          message.event.sessionId === sessionId &&
          message.event.payload.type === 'native.tasks' &&
          message.event.payload.tasks.length === 1,
      );
      assert.ok(started.type === 'session.event');
      const runId = started.event.runId!;
      if (mode === 'cancel') await f.request({ type: 'run.cancel', sessionId, runId });
      await f.wait(
        (message) =>
          message.type === 'session.event' &&
          message.event.sessionId === sessionId &&
          message.event.payload.type === 'run.status' &&
          ['cancelled', 'failed'].includes(message.event.payload.status),
      );
      const tasks = f.server.store
        .snapshot(sessionId)
        .events.filter((event) => event.runId === runId && event.payload.type === 'native.tasks')
        .map(({ payload }) => (payload.type === 'native.tasks' ? payload.tasks.length : -1));
      assert.deepEqual(tasks, mode === 'cancel' ? [1, 0] : [1], mode);
    }
  },
);

nativeTest(
  'two live terminals update only their own pool accounts and preserve other session metrics',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t, 'none', 100);
    writeFixture(
      join(f.config, 'settings.json'),
      JSON.stringify({ statusLine: { type: 'command', command: 'echo account-A-status' } }),
    );
    writeFixture(
      join(f.dir, 'accounts', f.id, 'config', 'settings.json'),
      JSON.stringify({ statusLine: { type: 'command', command: 'echo account-B-status' } }),
    );
    const a = (
      await f.request({ type: 'session.create', title: 'terminal A', projectPath: '/project' })
    ).sessionId!;
    const b = (
      await f.request({ type: 'session.create', title: 'terminal B', projectPath: '/project' })
    ).sessionId!;
    f.server.store.selectAccount(a, 'default');
    f.server.store.selectAccount(b, f.id);
    await f.request({ type: 'session.subscribe', sessionId: a, afterSequence: 0 });
    await f.request({
      type: 'terminal.open',
      sessionId: a,
      cols: 80,
      rows: 24,
      continueSession: true,
    });
    const openedA = await f.wait((m) => m.type === 'terminal.opened' && m.sessionId === a);
    await f.request({
      type: 'terminal.open',
      sessionId: b,
      cols: 80,
      rows: 24,
      continueSession: true,
    });
    const openedB = await f.wait((m) => m.type === 'terminal.opened' && m.sessionId === b);
    assert.ok(openedA.type === 'terminal.opened' && openedB.type === 'terminal.opened');
    const settingsA = readFileSync(join(f.dir, 'terminals', `${openedA.terminalId}.json`), 'utf8');
    const settingsB = readFileSync(join(f.dir, 'terminals', `${openedB.terminalId}.json`), 'utf8');
    assert.match(settingsA, /account-A-status/);
    assert.doesNotMatch(settingsA, /account-B-status/);
    assert.match(settingsB, /account-B-status/);
    assert.doesNotMatch(settingsB, /account-A-status/);

    await f.request({
      type: 'settings.update',
      accountId: 'default',
      values: { autoCompactWindow: 500_000 },
    });
    await f.request({
      type: 'settings.update',
      accountId: f.id,
      values: { autoCompactWindow: 250_000 },
    });
    const status = (used: number) =>
      JSON.stringify({
        model: { id: 'test-model' },
        context_window: {
          context_window_size: 1_000_000,
          current_usage: { input_tokens: 100_000 },
        },
        rate_limits: {
          five_hour: { used_percentage: used, resets_at: Math.floor(Date.now() / 1000) + 3600 },
        },
      });
    writeFixture(join(f.dir, 'terminals', `${openedA.terminalId}.status`), status(33));
    writeFixture(join(f.dir, 'terminals', `${openedB.terminalId}.status`), status(78));
    await f.wait(
      (m) =>
        m.type === 'pool.state' &&
        m.accounts.some(
          (a) =>
            a.id === 'default' &&
            a.limits?.windows.some((w) => w.name === 'five_hour' && w.utilization === 33),
        ) &&
        m.accounts.some(
          (a) =>
            a.id === f.id &&
            a.limits?.windows.some((w) => w.name === 'five_hour' && w.utilization === 78),
        ),
    );
    const metricsA = f.server.store.lastMetrics(a);
    const latestB = f.server.store
      .snapshot(b)
      .events.findLast((event) => event.payload.type === 'native.metrics')?.payload;
    const metricsB = latestB?.type === 'native.metrics' ? latestB : null;
    assert.equal(metricsA?.rateLimits, undefined, 'quota is no longer saved with session context');
    assert.equal(metricsB?.rateLimits, undefined);
    assert.equal(
      quotas
        .current(Date.now(), settingsPath(f.config))
        .rateLimits?.windows.find((w) => w.name === 'five_hour')?.utilization,
      33,
    );
    assert.equal(
      quotas
        .current(Date.now(), settingsPath(join(f.dir, 'accounts', f.id, 'config')))
        .rateLimits?.windows.find((w) => w.name === 'five_hour')?.utilization,
      78,
    );
    assert.equal(metricsA?.context?.percentage, 20);
    assert.equal(metricsB?.context?.percentage, 40, 'each terminal uses its own account settings');
    assert.ok(
      !f.messages.some(
        (m) =>
          m.type === 'session.event' &&
          m.event.sessionId === b &&
          m.event.payload.type === 'native.metrics',
      ),
      'an unrelated terminal cannot replace the selected conversation metrics',
    );
    // A delayed native answer writes cache/context metrics without a fresh quota reading.
    // It must not erase the account's last valid quota or make the account unavailable.
    const transcript = join(f.dir, 'delayed-terminal.jsonl');
    writeFileSync(transcript, '');
    writeFixture(
      join(f.dir, 'terminals', `${openedA.terminalId}.hooks`),
      JSON.stringify({
        hook_event_name: 'SessionStart',
        session_id: a,
        transcript_path: transcript,
      }) + '\n',
    );
    await delay(700); // the hook installs the record watcher before the CLI appends its answer
    writeFixture(
      transcript,
      JSON.stringify({
        type: 'assistant',
        uuid: randomUUID(),
        sessionId: a,
        timestamp: new Date().toISOString(),
        message: {
          id: randomUUID(),
          content: [{ type: 'text', text: 'delayed native answer' }],
          usage: { cache_creation: { ephemeral_1h_input_tokens: 10 } },
        },
      }) + '\n',
    );
    await f.wait(
      (m) =>
        m.type === 'session.event' &&
        m.event.sessionId === a &&
        m.event.payload.type === 'native.metrics' &&
        m.event.payload.cacheTtl === '1h',
    );
    for (let i = f.messages.length - 1; i >= 0; i--)
      if (f.messages[i].type === 'pool.state') f.messages.splice(i, 1);
    await f.request({ type: 'pool.status' });
    const retained = await f.wait(
      (m) =>
        m.type === 'pool.state' &&
        m.accounts.some(
          (account) =>
            account.id === 'default' && account.limits?.windows.some((w) => w.utilization === 33),
        ),
    );
    assert.ok(
      retained.type === 'pool.state' &&
        retained.accounts.find((account) => account.id === 'default')?.limits?.available,
    );
    const activeA = f.server.store.get(a).session.activeRun?.id;
    await f.request({ type: 'session.status', sessionId: a, quota: true });
    assert.equal(
      f.server.store.get(a).session.activeRun?.id,
      activeA,
      'manual quota refresh leaves the terminal running',
    );
    await f.request({ type: 'terminal.close', sessionId: a, terminalId: openedA.terminalId });
    await f.request({ type: 'terminal.close', sessionId: b, terminalId: openedB.terminalId });
  },
);

nativeTest(
  'compaction stays on its original account even when pool priority changes',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t, '');
    const { sessionId } = await f.request({
      type: 'session.create',
      title: 'compact safely',
      projectPath: '/local/project',
    });
    await f.request({ type: 'message.send', sessionId, text: 'prepare the session' });
    const completed = () =>
      f.wait(
        (m) =>
          m.type === 'session.event' &&
          m.event.sessionId === sessionId &&
          m.event.payload.type === 'run.status' &&
          m.event.payload.status === 'completed',
      );
    await completed();
    const before = f.server.store.get(sessionId!).session.nativeSessionId;
    await f.request({
      type: 'pool.configure',
      values: { strategy: 'order', order: [f.id, 'default'] },
    });
    await f.request({ type: 'session.compact', sessionId });
    await completed();
    assert.equal(f.server.store.get(sessionId!).session.accountId, 'default');
    assert.equal(f.server.store.get(sessionId!).session.nativeSessionId, before);
    const calls = readFileSync(f.log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].directory, calls[1].directory);
    assert.equal(calls[1].prompt, '/compact');
  },
);

nativeTest(
  'automatic idle compaction leaves failed, goal, queued and handoff sessions untouched',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t, '');
    const ids: string[] = [];
    for (const kind of ['completed', 'failed', 'goal', 'queue', 'handoff']) {
      const { sessionId } = await f.request({
        type: 'session.create',
        title: kind,
        projectPath: '/local/project',
      });
      const id = sessionId!;
      ids.push(id);
      if (kind === 'completed') {
        await f.request({
          type: 'message.send',
          sessionId: id,
          text: 'seed persisted native history',
        });
        await f.wait(
          (m) =>
            m.type === 'session.event' &&
            m.event.sessionId === id &&
            m.event.payload.type === 'run.status' &&
            m.event.payload.status === 'completed',
        );
      }
      f.server.store.selectAccount(id, 'default');
      const runId = randomUUID();
      f.server.store.append(id, runId, {
        type: 'native.session',
        nativeSessionId: id,
        accountId: 'default',
        model: 'test',
        version: 'test',
      });
      f.server.store.append(id, runId, {
        type: 'native.context',
        nativeSessionId: id,
        persisted: true,
      });
      if (kind === 'goal')
        f.server.store.append(id, runId, {
          type: 'native.goal',
          goal: {
            condition: 'keep working',
            status: 'paused',
            iterations: 1,
            updatedAt: new Date().toISOString(),
          },
        });
      if (kind === 'queue')
        f.server.store.setMessageQueue(id, {
          paused: true,
          items: [
            {
              id: randomUUID(),
              text: 'queued',
              scenario: 'chat',
              createdAt: new Date().toISOString(),
            },
          ],
        });
      if (kind === 'handoff') f.server.store.selectAccount(id, f.id);
      f.server.store.append(
        id,
        runId,
        {
          type: 'native.metrics',
          context: {
            model: 'test',
            usedTokens: 150000,
            windowTokens: 1000000,
            percentage: 15,
            measuredAt: new Date().toISOString(),
            categories: [],
          },
          usage: null,
          rateLimits: null,
          cacheTtl: '1h',
        },
        new Date(Date.now() - 51 * 60000).toISOString(),
      );
      f.server.store.append(id, runId, {
        type: 'run.status',
        status: kind === 'failed' ? 'failed' : 'completed',
        connectionId: 'test',
      });
    }
    await f.request({
      type: 'pool.configure',
      values: { strategy: 'order', order: [f.id, 'default'] },
    });
    await f.request({ type: 'compaction.update', values: { enabled: true } });
    for (let i = 0; i < 1000; i++) {
      const events = f.server.store.snapshot(ids[0]).events;
      if (
        events.some((e) => e.payload.type === 'message.user' && e.payload.text === '/compact') &&
        !f.server.store.get(ids[0]).session.activeRun
      )
        break;
      await delay(10);
    }
    const events = f.server.store.snapshot(ids[0]).events;
    assert.equal(
      events
        .map((e) => e.payload)
        .filter((p) => p.type === 'run.status')
        .at(-1)?.status,
      'completed',
      JSON.stringify(events.map((e) => e.payload)),
    );
    await delay(200);
    const calls = readFileSync(f.log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(calls.length, 2, 'one seed turn, then only the completed idle session compacts');
    assert.equal(calls[1].prompt, '/compact');
    assert.equal(f.server.store.get(ids[0]).session.accountId, 'default');
    for (const id of ids.slice(1))
      assert.equal(
        f.server.store
          .snapshot(id)
          .events.some((e) => e.payload.type === 'message.user' && e.payload.text === '/compact'),
        false,
      );
    assert.equal(f.server.store.get(ids[2]).session.goal?.status, 'paused');
    assert.equal(f.server.store.get(ids[3]).session.messageQueue?.items.length, 1);
  },
);

nativeTest(
  'a missing native record during compaction never disables the account or replays on another account',
  async (t) => {
    const f = await fixture(t, '');
    const { sessionId } = await f.request({
      type: 'session.create',
      title: 'missing compact history',
      projectPath: '/local/project',
    });
    f.server.store.selectAccount(sessionId!, 'default');
    f.server.store.append(sessionId!, randomUUID(), {
      type: 'native.session',
      nativeSessionId: sessionId!,
      accountId: 'default',
      model: 'test',
      version: 'test',
    });
    await f.request({ type: 'session.compact', sessionId });
    await f.wait(
      (m) =>
        m.type === 'session.event' &&
        m.event.sessionId === sessionId &&
        m.event.payload.type === 'run.status' &&
        m.event.payload.status === 'failed',
    );
    await f.request({ type: 'pool.status' });
    const state = f.messages.filter((m) => m.type === 'pool.state').at(-1);
    assert.ok(state?.type === 'pool.state');
    assert.equal(state.accounts.find((a) => a.id === 'default')?.error, undefined);
    assert.equal(f.server.store.get(sessionId!).session.accountId, 'default');
    assert.equal(
      f.server.store.snapshot(sessionId!).events.filter((e) => e.payload.type === 'message.user')
        .length,
      1,
    );
  },
);

nativeTest(
  'ccdt continues the original native account despite a new priority and records its persistence on exit',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t, '');
    const { sessionId } = await f.request({
      type: 'session.create',
      title: 'terminal native account',
      projectPath: '/project',
    });
    await f.request({ type: 'message.send', sessionId, text: 'seed native context' });
    await f.wait(
      (m) =>
        m.type === 'session.event' &&
        m.event.sessionId === sessionId &&
        m.event.payload.type === 'run.status' &&
        m.event.payload.status === 'completed',
    );
    const before = f.server.store.get(sessionId!).session.nativeSessionId ?? sessionId!;
    await f.request({
      type: 'pool.configure',
      values: { strategy: 'order', order: [f.id, 'default'] },
    });
    await f.request({ type: 'terminal.open', sessionId, cols: 80, rows: 24 });
    const opened = await f.wait((m) => m.type === 'terminal.opened' && m.sessionId === sessionId);
    assert.ok(opened.type === 'terminal.opened');
    assert.equal(f.server.store.get(sessionId!).session.accountId, 'default');
    assert.equal(f.server.store.get(sessionId!).session.nativeSessionId ?? sessionId, before);
    await f.request({ type: 'terminal.close', sessionId, terminalId: opened.terminalId });
    await f.wait((m) => m.type === 'terminal.closed' && m.terminalId === opened.terminalId);
    const context = f.server.store
      .snapshot(sessionId!)
      .events.map((e) => e.payload)
      .findLast((p) => p.type === 'native.context');
    assert.ok(context?.type === 'native.context');
    assert.equal(context.nativeSessionId, before);
    assert.equal(context.persisted, true);
    assert.equal(f.server.store.get(sessionId!).session.accountId, 'default');
  },
);

for (const mode of ['skipped', 'replied_in_chat', 'legacy'] as const) {
  nativeTest(
    `native questions distinguish ${mode} without blocking later messages`,
    { timeout: 30000 },
    async (t) => {
      const f = await fixture(t, '');
      writeFixture(
        join(f.config, 'fixture.json'),
        JSON.stringify({
          loggedIn: true,
          email: 'a@example.test',
          askQuestion: true,
          questionLegacy: mode === 'legacy',
        }),
      );
      await f.request({ type: 'pool.configure', values: { enabled: false } });
      const { sessionId } = await f.request({
        type: 'session.create',
        title: 'native question',
        projectPath: '/question',
      });
      await f.request({ type: 'session.subscribe', sessionId, afterSequence: 0 });
      await f.request({ type: 'message.send', sessionId, text: 'Ask a question' });
      const approval = await f.wait(
        (m) =>
          m.type === 'session.event' &&
          m.event.sessionId === sessionId &&
          m.event.payload.type === 'approval.requested',
      );
      assert.ok(
        approval.type === 'session.event' && approval.event.payload.type === 'approval.requested',
      );
      if (mode === 'replied_in_chat')
        await f.request({ type: 'message.send', sessionId, text: 'Continue with the chat answer' });
      else
        await f.request({
          type: 'approval.reply',
          sessionId,
          runId: approval.event.runId,
          approvalId: approval.event.payload.approvalId,
          allowed: false,
        });
      await f.wait(
        (m) =>
          m.type === 'session.event' &&
          m.event.sessionId === sessionId &&
          m.event.payload.type === 'run.status' &&
          m.event.payload.status === 'completed',
      );
      const response = JSON.parse(readFileSync(join(f.config, 'question-response.json'), 'utf8'));
      if (mode === 'legacy') assert.equal(response.behavior, 'deny');
      else {
        assert.equal(response.behavior, 'allow');
        assert.equal(response.updatedInput.annotations['Proceed?'].unanswered, mode);
        assert.match(
          response.updatedInput.answers['Proceed?'],
          mode === 'skipped' ? /skipped/ : /replied in the chat/,
        );
      }
      assert.equal(f.server.store.get(sessionId!).session.activeRun, null);
    },
  );
}

nativeTest(
  'pool login expiry is read from each isolated account and cleared on logout',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t, '');
    const dates = ['2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z'];
    for (const [file, email, loginExpiresAt] of [
      [join(f.config, 'fixture.json'), 'a@example.test', dates[0]],
      [join(f.dir, 'accounts', f.id, 'config', 'fixture.json'), 'b@example.test', dates[1]],
    ])
      writeFixture(file, JSON.stringify({ loggedIn: true, email, loginExpiresAt }));
    await f.request({ type: 'pool.status', refresh: true });
    const ready = await f.wait(
      (m) =>
        m.type === 'pool.state' &&
        !m.refreshing &&
        m.accounts.find((a) => a.id === 'default')?.loginExpiresAt === dates[0] &&
        m.accounts.find((a) => a.id === f.id)?.loginExpiresAt === dates[1],
    );
    assert.ok(ready.type === 'pool.state');
    await f.request({ type: 'pool.account.logout', accountId: 'default' });
    await f.wait(
      (m) =>
        m.type === 'pool.state' &&
        m.accounts.find((a) => a.id === 'default')?.loggedIn === false &&
        m.accounts.find((a) => a.id === 'default')?.loginExpiresAt === undefined &&
        m.accounts.find((a) => a.id === f.id)?.loginExpiresAt === dates[1],
    );
  },
);

nativeTest(
  'setup tokens stay in their account settings, are absent from broadcasts and logout only clears its own token',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t, '');
    const original = join(f.config, 'settings.json');
    const second = join(f.dir, 'accounts', f.id, 'config', 'settings.json');
    const tokens = ['test-only-original-secret', 'test-only-second-secret'];
    for (const [accountId, token] of [
      ['default', tokens[0]],
      [f.id, tokens[1]],
    ]) {
      f.messages.length = 0;
      await f.request({ type: 'pool.account.token', accountId, token });
      await f.wait(
        (m) =>
          m.type === 'pool.state' && !m.refreshing && m.accounts.every((a) => a.limits?.available),
      );
    }
    const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(read(original).env.CLAUDE_CODE_OAUTH_TOKEN, tokens[0]);
    assert.equal(read(second).env.CLAUDE_CODE_OAUTH_TOKEN, tokens[1]);
    await f.request({ type: 'settings.get', accountId: f.id });
    for (const secret of tokens) assert.equal(JSON.stringify(f.messages).includes(secret), false);
    await f.request({ type: 'pool.account.logout', accountId: 'default' });
    assert.equal(read(original).env?.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(read(second).env.CLAUDE_CODE_OAUTH_TOKEN, tokens[1]);
  },
);

nativeTest(
  'pool accounts can be removed without deleting session history, and busy or built-in accounts stay',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t, '');
    const credential = join(f.dir, 'accounts', f.id, 'config', 'fixture.json');
    assert.equal(existsSync(credential), true);
    await f.request({
      type: 'pool.configure',
      values: { enabled: false, preferredId: f.id, strategy: 'order', order: [f.id, 'default'] },
    });
    const created = await f.request({
      type: 'session.create',
      title: 'keep history',
      projectPath: '/local/project',
    });
    const sessionId = created.sessionId!;
    await f.request({ type: 'session.account', sessionId, accountId: f.id });
    await f.request({
      type: 'message.send',
      sessionId,
      text: 'remember this isolated account turn',
    });
    await f.wait(
      (message) =>
        message.type === 'session.event' &&
        message.event.sessionId === sessionId &&
        message.event.payload.type === 'run.status' &&
        message.event.payload.status === 'completed',
    );
    const nativeId = f.server.store.get(sessionId).session.nativeSessionId!;
    f.server.store.database
      .prepare(
        `INSERT INTO api_requests
      (at, session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
       cost_usd, duration_ms, source, request_id, prompt_id)
      VALUES (?, ?, 'removed-account-test', 100, 321, 0, 0, 0.1, 1000, 'sdk', ?, ?)`,
      )
      .run(Date.now(), nativeId, randomUUID(), randomUUID());
    await f.request({ type: 'session.stats', sessionId });
    const statsBefore = await f.wait(
      (m) => m.type === 'session.stats' && m.sessionId === sessionId,
    );
    assert.ok(statsBefore.type === 'session.stats');
    assert.equal(statsBefore.outputTokens, 321, 'the original native id contributes to totals');
    const before = f.server.store.snapshot(sessionId).events.length;
    assert.ok(before > 0);
    assert.equal(f.server.store.get(sessionId).session.accountId, f.id);

    const deny = async (command: object, code: string) => {
      const requestId = randomUUID();
      f.socket.send(JSON.stringify({ ...command, requestId }));
      const reply = await f.wait(
        (message) => message.type === 'response' && message.requestId === requestId,
      );
      assert.ok(reply.type === 'response' && !reply.ok);
      assert.equal(reply.type === 'response' ? reply.code : undefined, code);
    };
    await deny({ type: 'pool.account.remove', accountId: 'default' }, 'account_protected');
    assert.equal(f.server.store.list().length, 1);

    await f.request({ type: 'pool.add', name: 'C' });
    const extraState = await f.wait(
      (message) => message.type === 'pool.state' && message.accounts.length === 3,
    );
    assert.equal(extraState.type, 'pool.state');
    const extra =
      extraState.type === 'pool.state'
        ? extraState.accounts.find((account) => account.id !== 'default' && account.id !== f.id)?.id
        : undefined;
    assert.ok(extra);
    try {
      await f.request({ type: 'pool.account.login', accountId: extra });
      await f.wait(
        (message) =>
          message.type === 'pool.state' &&
          message.accounts.some((account) => account.id === extra && account.login),
      );
      await deny({ type: 'pool.account.remove', accountId: extra }, 'login_active');
    } finally {
      await f.request({ type: 'pool.account.cancel', accountId: extra });
    }
    await f.wait(
      (message) =>
        message.type === 'pool.state' &&
        message.accounts.some((account) => account.id === extra && !account.login),
    );
    f.messages.length = 0;
    await f.request({ type: 'pool.status' });
    let idle = await f.wait((message) => message.type === 'pool.state');
    while (idle.type === 'pool.state' && idle.refreshing)
      idle = await f.wait((message) => message.type === 'pool.state' && !message.refreshing);
    assert.equal(idle.type, 'pool.state');
    if (idle.type === 'pool.state') {
      const target = idle.accounts.find((account) => account.id === f.id);
      assert.ok(target);
      assert.equal(target.busy, false, JSON.stringify(target));
      assert.equal(target.login, null);
    }

    const idleAgain = async () => {
      f.messages.length = 0;
      await f.request({ type: 'pool.status' });
      let state = await f.wait((message) => message.type === 'pool.state');
      while (state.type === 'pool.state' && state.refreshing)
        state = await f.wait((message) => message.type === 'pool.state' && !message.refreshing);
      const target =
        state.type === 'pool.state'
          ? state.accounts.find((account) => account.id === f.id)
          : undefined;
      return target?.busy === false;
    };
    if (!(await idleAgain())) {
      // A late quota probe can mark the account busy again; wait once more after it finishes.
      await f.wait(
        (message) =>
          message.type === 'pool.state' &&
          !message.refreshing &&
          message.accounts.some((account) => account.id === f.id && account.busy === false),
      );
    }
    await f.request({ type: 'pool.account.remove', accountId: f.id });
    const removed = await f.wait(
      (message) =>
        message.type === 'pool.state' && !message.accounts.some((account) => account.id === f.id),
    );
    assert.equal(removed.type, 'pool.state');
    if (removed.type === 'pool.state') {
      assert.equal(removed.settings.preferredId, 'default');
      assert.equal(removed.settings.order.includes(f.id), false);
      assert.equal(
        removed.accounts.some((account) => account.id === 'default'),
        true,
      );
    }
    assert.equal(existsSync(join(f.dir, 'accounts', f.id)), false);
    assert.equal(existsSync(join(f.config, 'fixture.json')), true);
    const session = f.server.store.get(sessionId).session;
    assert.equal(session.id, sessionId);
    assert.equal(session.accountId, 'default');
    assert.equal(f.server.store.snapshot(sessionId).events.length >= before, true);
    assert.equal(
      f.server.store
        .snapshot(sessionId)
        .events.some(
          (event) =>
            event.payload.type === 'native.notice' &&
            zhOf(event.payload.text).includes('已从账号池删除') &&
            zhOf(event.payload.text).includes('会话记录已保留'),
        ),
      true,
    );
    await f.request({ type: 'session.stats', sessionId });
    const statsAfter = await f.wait((m) => m.type === 'session.stats' && m.sessionId === sessionId);
    assert.ok(statsBefore.type === 'session.stats' && statsAfter.type === 'session.stats');
    const { requestId: _beforeId, ...beforeStats } = statsBefore;
    const { requestId: _afterId, ...afterStats } = statsAfter;
    assert.deepEqual(
      afterStats,
      beforeStats,
      'removing an account retains all native segment usage',
    );
    await f.request({ type: 'session.delete', sessionId });
    assert.throws(() => f.server.store.get(sessionId));
  },
);

nativeTest(
  'a running pool account cannot be removed until the task ends',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t, 'quota');
    await f.request({ type: 'pool.configure', values: { enabled: false, preferredId: f.id } });
    const created = await f.request({
      type: 'session.create',
      title: 'busy account',
      projectPath: '/local/project',
    });
    const sessionId = created.sessionId!;
    await f.request({ type: 'session.account', sessionId, accountId: f.id });
    await f.request({ type: 'message.send', sessionId, text: 'stay running on this account' });
    await f.wait(
      (message) =>
        message.type === 'session.event' &&
        message.event.sessionId === sessionId &&
        message.event.payload.type === 'run.status' &&
        message.event.payload.status === 'running',
    );
    const requestId = randomUUID();
    f.socket.send(JSON.stringify({ type: 'pool.account.remove', accountId: f.id, requestId }));
    const reply = await f.wait(
      (message) => message.type === 'response' && message.requestId === requestId,
    );
    assert.ok(reply.type === 'response' && !reply.ok);
    assert.equal(reply.type === 'response' ? reply.code : undefined, 'account_busy');
    assert.equal(f.server.store.get(sessionId).session.accountId, f.id);
    assert.equal(existsSync(join(f.dir, 'accounts', f.id)), true);
    f.messages.length = 0;
    await f.request({ type: 'pool.status' });
    const state = await f.wait((message) => message.type === 'pool.state');
    assert.equal(
      state.type === 'pool.state' && state.accounts.some((account) => account.id === f.id),
      true,
    );
    await f.request({
      type: 'run.cancel',
      sessionId,
      runId: f.server.store.get(sessionId).session.activeRun!.id,
    });
    await f.wait(
      (message) =>
        message.type === 'session.event' &&
        message.event.sessionId === sessionId &&
        message.event.payload.type === 'run.status' &&
        (message.event.payload.status === 'cancelled' ||
          message.event.payload.status === 'completed'),
    );
  },
);

nativeTest(
  'account-level quota broadcasts preserve the default and isolated pool accounts separately',
  async (t) => {
    const f = await fixture(t, 'none');
    const at = Date.now();
    const window = (utilization: number) => [
      { name: 'five_hour', utilization, resetsAt: new Date(at + 3600000).toISOString() },
    ];
    f.messages.length = 0;
    quotas.observeTerminal(window(78), at, settingsPath(f.config));
    quotas.observeTerminal(window(21), at, settingsPath(join(f.dir, 'accounts', f.id, 'config')));
    const primary = await f.wait(
      (message) => message.type === 'quota' && message.accountId === 'default',
    );
    const secondary = await f.wait(
      (message) => message.type === 'quota' && message.accountId === f.id,
    );
    assert.ok(primary.type === 'quota' && secondary.type === 'quota');
    assert.equal(primary.rateLimits?.windows[0].utilization, 78);
    assert.equal(secondary.rateLimits?.windows[0].utilization, 21);
    await f.request({ type: 'pool.status' });
    const state = await f.wait(
      (message) =>
        message.type === 'pool.state' &&
        message.accounts.find((account) => account.id === 'default')?.limits?.windows[0]
          .utilization === 78 &&
        message.accounts.find((account) => account.id === f.id)?.limits?.windows[0].utilization ===
          21,
    );
    assert.equal(state.type, 'pool.state');
  },
);

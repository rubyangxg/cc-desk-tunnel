import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getActiveResourcesInfo } from 'node:process';
import { Subagents, workerSubagents } from '../src/subagents.ts';
import { SessionStore } from '../src/store.ts';

// Writes what the CLI saves for one session with one subagent, under a config directory of its own.
function fixture(config: string, dir: string, sessionId: string, marker: string) {
  const project = join(config, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(join(project, sessionId, 'subagents'), { recursive: true });
  const at = new Date().toISOString();
  const line = (entry: object) => JSON.stringify(entry) + '\n';
  const base = { sessionId, cwd: dir, timestamp: at, isSidechain: false };
  writeFileSync(
    join(project, sessionId + '.jsonl'),
    line({
      ...base,
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      message: { role: 'user', content: 'hi' },
    }) +
      line({
        ...base,
        type: 'assistant',
        uuid: randomUUID(),
        parentUuid: null,
        message: {
          role: 'assistant',
          id: randomUUID(),
          content: [
            { type: 'tool_use', id: 'call1', name: 'Agent', input: { description: marker } },
          ],
        },
      }),
  );
  const child = join(project, sessionId, 'subagents');
  writeFileSync(
    join(child, 'agent-abc123.jsonl'),
    line({
      ...base,
      isSidechain: true,
      agentId: 'abc123',
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      message: { role: 'user', content: marker + '-child' },
    }),
  );
  writeFileSync(
    join(child, 'agent-abc123.meta.json'),
    JSON.stringify({ agentType: 'general-purpose', toolUseId: 'call1' }),
  );
}

const workers = () => getActiveResourcesInfo().filter((name) => name === 'Worker').length;
async function settled(expected: number) {
  for (let i = 0; i < 100 && workers() !== expected; i++)
    await new Promise((resolve) => setTimeout(resolve, 20));
  return workers();
}

test('subagent records are read in a worker under the given account environment', async (t) => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'ccdt-agent-worker-')));
  const store = new SessionStore(join(home, 'data'));
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const dir = join(home, 'work');
  mkdirSync(dir);
  const create = () =>
    store.create(randomUUID(), 'test', dir, { id: randomUUID(), name: 'dev' }).id;
  const first = join(home, 'account-a');
  const second = join(home, 'account-b');
  // Each account has its own session, so one account's saved index cannot mask the other's records.
  const sessions = new Map([
    [first, create()],
    [second, create()],
  ]);
  fixture(first, dir, sessions.get(first)!, 'account-a-task');
  fixture(second, dir, sessions.get(second)!, 'account-b-task');
  const before = workers();
  for (const [config, marker] of [
    [first, 'account-a-task'],
    [second, 'account-b-task'],
  ]) {
    const sessionId = sessions.get(config)!;
    const source = workerSubagents({ CLAUDE_CONFIG_DIR: config });
    assert.deepEqual(await source.listSubagents(sessionId, { dir }), ['abc123']);
    assert.ok(
      JSON.stringify(await source.getSubagentMessages(sessionId, 'abc123', { dir })).includes(
        marker + '-child',
      ),
    );
    const agents = new Subagents(store, () => {});
    const request = { sessionId, requestId: randomUUID() };
    const list = await agents.read({ ...request, type: 'subagent.list' }, dir, source);
    assert.equal(list.type, 'subagent.list');
    assert.deepEqual(
      list.agents.map((agent) => [agent.agentId, agent.description]),
      [['abc123', marker]],
    );
    const page = await agents.read(
      { ...request, type: 'subagent.history', agentId: 'abc123' },
      dir,
      source,
    );
    assert.ok(JSON.stringify(page).includes(marker + '-child'));
  }
  assert.equal(await settled(before), before);
});

test('a worker read that fails or times out rejects and leaves no worker behind', async (t) => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'ccdt-agent-worker-fail-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const before = workers();
  // The config directory is a file, so the SDK's directory lookup fails inside the worker.
  const broken = join(home, 'not-a-directory');
  writeFileSync(broken, '');
  const dir = join(home, 'work');
  mkdirSync(dir);
  const failing = workerSubagents({ CLAUDE_CONFIG_DIR: broken });
  const listed = await failing.listSubagents(randomUUID(), { dir }).then(
    (value) => ({ value }),
    (error: Error) => ({ error }),
  );
  // Either an empty result or a rejection is acceptable; neither may hang or leak.
  assert.ok('value' in listed ? Array.isArray(listed.value) : listed.error instanceof Error);
  await assert.rejects(
    workerSubagents({ CLAUDE_CONFIG_DIR: home }, 1).listSubagents(randomUUID(), { dir }),
    /timed out/,
  );
  await assert.rejects(
    workerSubagents({ CLAUDE_CONFIG_DIR: home }, 1).getSessionMessages(randomUUID(), { dir }),
    /timed out/,
  );
  assert.equal(await settled(before), before);
  // The worker path still works after timeouts.
  assert.deepEqual(
    await workerSubagents({ CLAUDE_CONFIG_DIR: home }).listSubagents(randomUUID(), { dir }),
    [],
  );
  assert.equal(await settled(before), before);
});

test('an unlinked child without a spawning call ID does not read the parent record', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ccdt-agent-shortcircuit-'));
  const store = new SessionStore(root);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const sessionId = store.create(randomUUID(), 'test', root, { id: randomUUID(), name: 'dev' }).id;
  let parentReads = 0;
  const agents = new Subagents(store, () => {}, {
    listSubagents: async () => ['orphan'],
    getSubagentMessages: async (id) => [
      {
        session_id: id,
        type: 'user',
        message: { role: 'user', content: 'task' },
        uuid: randomUUID(),
        parent_agent_id: null,
        parent_tool_use_id: null,
      },
    ],
    getSessionMessages: async () => {
      parentReads++;
      return [];
    },
  });
  store.saveSubagent(sessionId, { agentId: 'orphan', status: 'unknown' });
  await assert.rejects(
    agents.read(
      { type: 'subagent.history', sessionId, requestId: randomUUID(), agentId: 'orphan' },
      root,
    ),
    { code: 'subagent_unavailable' },
  );
  assert.equal(parentReads, 0);
});

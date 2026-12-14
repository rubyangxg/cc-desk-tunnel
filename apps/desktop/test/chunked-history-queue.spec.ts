import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { Session } from '@cc-desk-tunnel/protocol';

// The service answers session.subscribe with [session.snapshot, session.queue, fragment?], and sends that whole
// list in session.history.part pieces once it is longer than 32 KiB. Opening such a session must not be taken for
// a page that does not match the request, which closed the connection.
test('a session whose chunked subscription carries its queue opens and stays connected', async ({
  page,
}) => {
  const now = new Date().toISOString();
  const connectionId = randomUUID();
  const runId = randomUUID();
  const session: Session = {
    id: randomUUID(),
    title: '分片历史带队列',
    autoTitle: false,
    projectPath: 'D:\\工作\\分片历史',
    permissionMode: 'auto',
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun: null,
  };
  let delivered = '';
  let closedByClient = false;
  await page.routeWebSocket('ws://127.0.0.1:18894/ws', (route) => {
    const reply = (value: unknown) => route.send(JSON.stringify(value));
    let history:
      { requestId: string; text: string; offset: number; outstanding: number } | undefined;
    const deliver = () => {
      if (!history) return;
      while (history.outstanding < 4 && history.offset < history.text.length) {
        const data = history.text.slice(history.offset, history.offset + 32768);
        history.offset += data.length;
        history.outstanding++;
        reply({
          type: 'session.history.part',
          requestId: history.requestId,
          sessionId: session.id,
          data,
          last: history.offset === history.text.length,
        });
      }
      if (!history.outstanding) {
        reply({ type: 'response', requestId: history.requestId, ok: true });
        history = undefined;
      }
    };
    let sequence = 0;
    const event = (payload: unknown) => ({
      sessionId: session.id,
      runId,
      sequence: ++sequence,
      createdAt: now,
      payload,
    });
    const events = [
      event({
        type: 'message.user',
        messageId: randomUUID(),
        text: '讲一段长内容',
        scenario: 'chat',
      }),
    ];
    // Well past the 32 KiB at which the service starts sending pieces.
    for (let n = 0; n < 12; n++)
      events.push(
        event({
          type: 'text.delta',
          messageId: randomUUID(),
          text: '这是一段用来撑大历史页的回复。'.repeat(200),
        }),
      );
    events.push(event({ type: 'text.delta', messageId: randomUUID(), text: '长内容到此结束。' }));
    route.onClose(() => {
      closedByClient = true;
    });
    route.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'device') return;
      if (message.type === 'auth') {
        reply({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          serverDeviceId: '00000000-0000-4000-8000-000000000001',
          version: '0.0.1',
          connectionId,
          adapter: 'claude-code',
          projects: [],
          sessions: [session],
        });
        return;
      }
      if (message.type === 'session.subscribe') {
        const text = JSON.stringify([
          {
            type: 'session.snapshot',
            requestId: message.requestId,
            session,
            mode: 'replace',
            firstSequence: 1,
            lastSequence: sequence,
            hasEarlier: false,
            events,
          },
          {
            type: 'session.queue',
            sessionId: session.id,
            queue: {
              paused: false,
              items: [{ id: randomUUID(), text: '排队的下一条', scenario: 'chat' }],
            },
          },
        ]);
        delivered = text;
        history = { requestId: message.requestId, offset: 0, outstanding: 0, text };
        deliver();
        return;
      }
      if (message.type === 'session.history.next' && history) {
        history.outstanding--;
        deliver();
        return;
      }
      if (message.requestId) reply({ type: 'response', requestId: message.requestId, ok: true });
    });
  });
  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18894/ws');
  await page
    .getByLabel('服务凭据', { exact: true })
    .fill('test-only-view-token-with-enough-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  const expand = page.getByRole('button', { name: '展开会话列表', exact: true });
  if (await expand.isVisible()) await expand.click();
  await page
    .locator('.session-row')
    .filter({ hasText: session.title })
    .locator('.session-select')
    .click();
  await expect(page.getByText('长内容到此结束。')).toBeVisible();
  expect(delivered.length).toBeGreaterThan(32768);
  expect(delivered).toContain('"session.queue"');
  await expect(page.getByText('连接中断，上次读取未完成')).toHaveCount(0);
  await expect(page.getByText('历史消息格式不兼容')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '连接', exact: true })).toHaveCount(0);
  expect(closedByClient).toBe(false);
});

import { Worker } from 'node:worker_threads';
import type {
  getSessionMessages,
  getSubagentMessages,
  listSubagents,
  SDKMessage,
  SessionMessage,
} from '@anthropic-ai/claude-agent-sdk';
import {
  MAX_FRAME_BYTES,
  subagentIdSchema,
  subagentSummarySchema,
  eventSchema,
} from '@cc-desk-tunnel/protocol';
import type {
  Command,
  EventPayload,
  SessionEvent,
  SubagentSummary,
} from '@cc-desk-tunnel/protocol';
import { phrase } from '@cc-desk-tunnel/i18n';
import { DomainError } from './errors.ts';
import { terminalEvents } from './terminal-transcript.ts';
import type { TerminalHook } from './terminal-transcript.ts';
import { stopOnly, type SessionStore } from './store.ts';

type Agent = SubagentSummary;
type Change = Partial<Agent> & { agentId: string };
const validId = (id: unknown): id is string => subagentIdSchema.safeParse(id).success;
const short = (value: unknown, n = 300) =>
  typeof value === 'string' ? value.slice(0, n) : undefined;

// Each CLI owns its task IDs. A delegation's tool_result can mean "launched", well before
// the task's own end. A resumed task keeps its ID; discard late notifications of an older run.
export class AgentTasks {
  private tasks = new Map<string, string | undefined>();
  observe(message: SDKMessage, report: (change: Change) => void) {
    if (message.type !== 'system' || !('task_id' in message) || !validId(message.task_id)) return;
    const agentId = message.task_id;
    const known = this.tasks.get(agentId);
    if (known && 'run_id' in message && message.run_id && message.run_id < known) return;
    if (
      message.subtype === 'task_started' &&
      message.task_type === 'local_agent' &&
      !message.ambient &&
      !message.skip_transcript &&
      !message.parent_task_id &&
      (message.spawn_depth ?? 1) === 1
    ) {
      this.tasks.set(agentId, message.run_id);
      report({
        agentId,
        status: 'running',
        toolUseId: message.tool_use_id,
        agentType: short(message.subagent_type, 100),
        description: short(message.description),
        background: message.is_backgrounded,
      });
    } else if (message.subtype === 'task_notification' && this.tasks.has(agentId)) {
      report({ agentId, status: message.status, toolUseId: message.tool_use_id });
    } else if (message.subtype === 'task_updated' && this.tasks.has(agentId)) {
      const { status, is_backgrounded } = message.patch;
      const end =
        status === 'killed'
          ? 'stopped'
          : status === 'completed' || status === 'failed'
            ? status
            : undefined;
      if (end || is_backgrounded !== undefined)
        report({ agentId, status: end, background: is_backgrounded });
    }
  }
}

// The terminal's launch hook may come after the agent has already stopped. Never reopen it.
export function terminalAgent(hook: TerminalHook): Change | undefined {
  const agentId = hook.agent_id;
  if (hook.hook_event_name === 'SubagentStart' && validId(agentId))
    return { agentId, status: 'running', agentType: short(hook.agent_type, 100) };
  if (hook.hook_event_name === 'SubagentStop' && validId(agentId))
    return { agentId, status: 'completed' };
  const result = hook.tool_response;
  if (
    !hook.agent_id &&
    hook.hook_event_name === 'PostToolUse' &&
    (hook.tool_name === 'Agent' || hook.tool_name === 'Task') &&
    validId(result?.agentId)
  ) {
    return {
      agentId: result.agentId,
      toolUseId: short(hook.tool_use_id, 256),
      description: short(hook.tool_input?.description),
      agentType: short(hook.tool_input?.subagent_type, 100),
      background: result.status === 'async_launched',
      status: result.status === 'completed' ? 'completed' : undefined,
    };
  }
}

type Read = Extract<Command, { type: 'subagent.list' | 'subagent.history' }>;
const unavailable = () =>
  new DomainError('subagent_unavailable', phrase('service:session.agentUnavailable'));
const PAGE_SIZE = 40;
export type SubagentSource = {
  listSubagents: typeof listSubagents;
  getSubagentMessages: typeof getSubagentMessages;
  getSessionMessages: typeof getSessionMessages;
};
type Environment = Record<string, string | undefined>;

// A large transcript takes long enough to parse that doing it on the server's own thread delays every
// other request, message.send included, past the client's reply timeout. Each read runs in the native
// store worker instead, with the session account's environment, and is bounded and cleaned up.
export const SUBAGENT_READ_TIMEOUT_MS = 15000;
function workerRead<T>(
  environment: Environment | undefined,
  timeoutMs: number,
  workerData: Record<string, unknown>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const env = Object.fromEntries(
      Object.entries({ ...process.env, ...environment }).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    );
    const worker = new Worker(new URL('./native-store-worker.ts', import.meta.url), {
      env,
      workerData,
    });
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle();
      void worker.terminate();
    };
    const timer = setTimeout(
      () => finish(() => reject(new Error('Subagent record read timed out.'))),
      timeoutMs,
    );
    worker.once('message', (message: { value: T; error?: string }) =>
      finish(() => (message.error ? reject(new Error(message.error)) : resolve(message.value))),
    );
    worker.once('error', (error) => finish(() => reject(error)));
    worker.once('exit', (code) => {
      if (code !== 0) finish(() => reject(new Error('Subagent record reader exited.')));
    });
  });
}

// Reads subagent records off the main thread, under the given account environment (CLAUDE_CONFIG_DIR).
export function workerSubagents(
  environment?: Environment,
  timeoutMs = SUBAGENT_READ_TIMEOUT_MS,
): SubagentSource {
  return {
    listSubagents: (id, options) =>
      workerRead(environment, timeoutMs, { action: 'listSubagents', id, options }),
    getSubagentMessages: (id, agentId, options) =>
      workerRead(environment, timeoutMs, { action: 'subagentMessages', id, agentId, options }),
    getSessionMessages: (id, options) =>
      workerRead(environment, timeoutMs, { action: 'messages', id, options }),
  };
}
const sdk = workerSubagents();

// The SDK exposes the spawning tool ID on a child's messages. Only for old or incomplete
// index entries, match that ID against the parent, never description, order or tool output.
function calls(sessionId: string, messages: SessionMessage[]) {
  const found = new Map<string, Partial<Agent>>();
  for (const entry of messages) {
    if (
      entry.session_id !== sessionId ||
      entry.parent_agent_id ||
      entry.parent_tool_use_id ||
      entry.type !== 'assistant'
    )
      continue;
    const blocks = (entry.message as { content?: unknown })?.content;
    if (!Array.isArray(blocks)) continue;
    for (const block of blocks)
      if (
        block?.type === 'tool_use' &&
        (block.name === 'Agent' || block.name === 'Task') &&
        typeof block.id === 'string'
      ) {
        found.set(block.id, {
          toolUseId: block.id,
          description: short(block.input?.description),
          agentType: short(block.input?.subagent_type, 100),
        });
      }
  }
  return found;
}

export class Subagents {
  private store: SessionStore;
  private publish: (sessionId: string, agent?: Agent) => void;
  private source: SubagentSource;
  constructor(
    store: SessionStore,
    publish: (sessionId: string, agent?: Agent) => void,
    source = sdk,
  ) {
    this.store = store;
    this.publish = publish;
    this.source = source;
  }
  change(sessionId: string, change: Change, quiet = false) {
    const previous = this.store.subagent(sessionId, change.agentId);
    const patch = Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined));
    const next = subagentSummarySchema.safeParse({ status: 'unknown', ...previous, ...patch });
    if (!next.success || JSON.stringify(previous) === JSON.stringify(next.data)) return;
    if (!previous && stopOnly(next.data)) return;
    this.store.saveSubagent(sessionId, next.data);
    if (!quiet) this.publish(sessionId, next.data);
    return true;
  }
  finish(sessionId: string, status: 'unknown' | 'stopped') {
    if (!this.store.get(sessionId).session.subagentCount) return;
    for (const agent of this.store.subagents(sessionId))
      if (agent.status === 'running') this.change(sessionId, { agentId: agent.agentId, status });
  }
  // `source` lets the server read under the session account's environment.
  async read(command: Read, dir: string, source = this.source) {
    const { sessionId, requestId } = command;
    const ids = new Set((await source.listSubagents(sessionId, { dir })).filter(validId));
    if (command.type === 'subagent.history') {
      const { agentId, beforeSequence } = command;
      let known = this.store.subagent(sessionId, agentId);
      // Directory membership alone can include CLI-internal agents. Only a tracked
      // task or a historical Agent/Task call joined by list() authorizes a read.
      if (!known) throw unavailable();
      const messages = ids.has(agentId)
        ? await source.getSubagentMessages(sessionId, agentId, { dir })
        : [];
      // Recheck after every read that may have raced deletion or the end notification.
      const { session } = this.store.get(sessionId);
      known = this.store.subagent(sessionId, agentId);
      if (messages.some((m) => m.session_id !== sessionId || m.parent_agent_id))
        throw unavailable();
      if (messages.length && !known?.toolUseId) {
        const toolId = messages[0].parent_tool_use_id;
        // Without the spawning call's ID nothing can be joined; skip reading the whole parent record.
        const call =
          toolId &&
          calls(sessionId, await source.getSessionMessages(sessionId, { dir })).get(toolId);
        if (!call) throw unavailable();
        this.change(sessionId, { agentId, ...call });
        known = this.store.subagent(sessionId, agentId);
      }
      const page = agentPage(
        sessionId,
        messages,
        known?.status ?? 'unknown',
        session.createdAt,
        beforeSequence,
      );
      return { type: 'subagent.page' as const, sessionId, requestId, agentId, ...page };
    }
    const offset = command.offset ?? 0;
    const indexed = new Map(this.store.subagents(sessionId).map((agent) => [agent.agentId, agent]));
    const all = [...new Set([...indexed.keys(), ...ids])];
    const page = all.slice(offset, offset + PAGE_SIZE);
    let parent: ReturnType<typeof calls> | undefined;
    let changed = false;
    for (const agentId of page) {
      const known = indexed.get(agentId);
      if ((known && (known.toolUseId || known.status !== 'running')) || !ids.has(agentId)) continue;
      // An unreadable old transcript must not hide the rest of this page.
      const messages = await source
        .getSubagentMessages(sessionId, agentId, { dir })
        .catch(() => []);
      if (messages.some((m) => m.session_id !== sessionId || m.parent_agent_id)) continue;
      const id = messages[0]?.parent_tool_use_id;
      if (!id) continue;
      parent ??= calls(sessionId, await source.getSessionMessages(sessionId, { dir }));
      const call = parent.get(id);
      if (!call) continue;
      const { session } = this.store.get(sessionId);
      const latest = this.store.subagent(sessionId, agentId);
      const last = messages.at(-1);
      const answer =
        last?.type === 'assistant' &&
        (last.message as { stop_reason?: unknown })?.stop_reason === 'end_turn';
      if (
        this.change(
          sessionId,
          {
            agentId,
            ...call,
            ...latest,
            status: latest?.status ?? (!session.activeRun && answer ? 'completed' : 'unknown'),
          },
          true,
        )
      )
        changed = true;
    }
    // Discovering older records changes the directory once per page, never once per child.
    if (changed) this.publish(sessionId);
    const agents = page.flatMap((id) => this.store.subagent(sessionId, id) ?? []);
    const next = offset + page.length;
    return {
      type: 'subagent.list' as const,
      sessionId,
      requestId,
      agents,
      ...(next < all.length ? { nextOffset: next } : {}),
    };
  }
}

// Isolated conversion, with stable IDs for folds and pagination across reads. The server
// never appends these events to the parent's run, history cache, plugin feed or statistics.
export function agentPage(
  sessionId: string,
  messages: SessionMessage[],
  status: Agent['status'],
  createdAt: string,
  before?: number,
) {
  const events: SessionEvent[] = [];
  const ids = new Map<string, string>();
  let truncated = false;
  const record = (payload: EventPayload, at?: string) => {
    const sequence = events.length + 1;
    if ('messageId' in payload && payload.messageId) {
      if (!ids.has(payload.messageId))
        ids.set(payload.messageId, '00000000-0000-4000-8000-' + String(sequence).padStart(12, '0'));
      payload.messageId = ids.get(payload.messageId)!;
    }
    if (at && Number.isFinite(Date.parse(at))) createdAt = new Date(at).toISOString();
    events.push({ sessionId, runId: sessionId, sequence, createdAt, payload });
  };
  terminalEvents(
    messages.map((entry) => ({ ...entry, parent_tool_use_id: null })),
    new Set(),
    record,
  );
  if (events.length && status !== 'running')
    record({
      type: 'run.status',
      connectionId: sessionId,
      status: status === 'stopped' ? 'cancelled' : status === 'unknown' ? 'completed' : status,
    });
  if (before !== undefined && before > events.length)
    throw new DomainError('invalid_cursor', phrase('service:history.resumeCursor'));
  let index = before === undefined ? events.length : before - 1;
  const end = index;
  let remaining = MAX_FRAME_BYTES - 2048;
  while (index > 0 && end - index < 200) {
    const event = events[index - 1];
    let size = Buffer.byteLength(JSON.stringify(event)) + 1;
    if (size > remaining) {
      if (index < end && !(index === end - 1 && events[index].payload.type === 'run.status')) break;
      const payload = event.payload;
      for (const key of ['text', 'output', 'input'] as const) {
        if (key in payload) {
          const data = payload as Record<string, unknown>;
          data[key] = String(data[key]).slice(0, 32000) + '…';
        }
      }
      truncated = true;
      size = Buffer.byteLength(JSON.stringify(event)) + 1;
      if (size > remaining) throw unavailable();
    }
    if (!eventSchema.safeParse(event).success) throw unavailable();
    remaining -= size;
    index--;
  }
  return {
    events: events.slice(index, end),
    firstSequence: index < end ? index + 1 : 0,
    hasEarlier: index > 0,
    ...(truncated && { truncated }),
    ...(!events.length && status === 'running' && { preparing: true }),
  };
}

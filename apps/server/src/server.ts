import { ProjectQuotaSettings } from './project-quota.ts';
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, RequestListener } from 'node:http';
import type { Duplex } from 'node:stream';
import { createServer as createHttpsServer } from 'node:https';
import { WebSocket, WebSocketServer, createWebSocketStream } from 'ws';
import { nativeStore } from './native-store.ts';
import {
  AccountPool,
  availableAccount,
  orderedAccounts,
  nextAccountReset,
} from './account-pool.ts';
import { poolHandoff, handoffBlockReason } from './pool-handoff.ts';
import { goalCommand, setsGoal } from './native-goal.ts';
import {
  accountStatus,
  accountLogout,
  NativeLogin,
  configureSetupToken,
} from './native-account.ts';
import { listSubagents } from '@anthropic-ai/claude-agent-sdk';
import {
  authSchema,
  commandSchema,
  requestIdOf,
  continues,
  deviceHost,
  deviceIdentitySchema,
  isFragment,
  historyControlSchema,
  leaveSchema,
  MAX_FRAME_BYTES,
  pathKey,
  platformOf,
  PROTOCOL_VERSION,
  runWorking,
  TUNNEL_CLOSE,
  tunnelCarrierSchema,
  filesAttachSchema,
  tunnelCredentialsSchema,
  forwardOfferSchema,
  forwardAnswerSchema,
  forwardRequestSchema,
  mcpOfferSchema,
  reportedRemote,
  projectRemotesSchema,
  bgOfferSchema,
  bgAnswerSchema,
  bgServiceNameSchema,
  MAX_BG_COMMAND_LENGTH,
  MAX_BG_CWD_LENGTH,
  MAX_BG_LOG_BYTES,
  MAX_BG_LOG_LINES,
  jsonByteLength,
  truncateBgLogTail,
  terminalControlSchema,
  webActivitySchema,
  webAuthSchema,
} from '@cc-desk-tunnel/protocol';
import type {
  AccountState,
  BgAnswer,
  BgOffer,
  BgRequest,
  BgServiceSummary,
  Command,
  Device,
  DeviceShell,
  EventPayload,
  TerminalActivity,
  TerminalActor,
  Fragment,
  ServerMessage,
  Session,
  TerminalControl,
  ForwardOffer,
  McpOffer,
  TunnelCredentials,
} from '@cc-desk-tunnel/protocol';
import {
  runClaude,
  nativeContext,
  nativeDirectory,
  prepareNativeDirectory,
  quotas,
  readNativeStatus,
  givenTitle,
  renamedInCli,
  terminalTitle,
} from './claude.ts';
import type { ClaudeOptions, ClaudeRun, PlanDecision, Unanswered } from './claude.ts';
import { Countdowns } from './approval-countdown.ts';
import { autoModeRules } from './auto-mode.ts';
import { ClientReleases } from './client-release.ts';
import { DomainError, said, textOf, wordsOf } from './errors.ts';
import {
  classifyProbeFailure,
  logFailure,
  probeFailureMessages,
  trackTask,
} from './diagnostics.ts';
import { phrase, type Phrase, type Words } from '@cc-desk-tunnel/i18n';
import { HistoryDelivery } from './history-delivery.ts';
import { IdleCompactions } from './idle-compaction.ts';
import { readIdentity, writeIdentity } from './identity.ts';
import {
  credentialLaunch,
  credentialState,
  readCredentials,
  removeApiKey,
  saveApiKey,
  useCredential,
} from './credentials.ts';
import { CLI_MEMORY, memoryFree, memoryTotal } from './memory.ts';
import { NativeInput } from './native-input.ts';
import { statusLineQuota } from './native-controls.ts';
import { completeOnboarding } from './native-onboarding.ts';
import { readNativeSettings, updateNativeSettings, settingsPath } from './native-settings.ts';
import { readInstructions, writeInstructions, instructionsPath } from './native-instructions.ts';
import {
  ccMcpServerName,
  removeTerminalMcpConfig,
  resolveSessionMcp,
  trackMcpFailures,
  writeTerminalMcpConfig,
} from './mcp.ts';
import type { SessionMcpRegistration } from './mcp.ts';
import { Subagents, terminalAgent, workerSubagents } from './subagents.ts';
import type { NativeTerminal } from './native-terminal.ts';
import {
  activitySteps,
  childActivity,
  focusIn,
  statusLineContext,
  terminalActivity,
  TerminalFollow,
  leavesTasks,
  terminalHooks,
  terminalSettings,
  watchPath,
  CONTINUE,
} from './terminal-transcript.ts';
import { Plugins } from './plugins.ts';
import { inOrder } from './question.ts';
import { ServiceEvents } from './service-events.ts';
import { simulate } from './simulation.ts';
import { SessionStore } from './store.ts';
import { Throttle } from './throttle.ts';
import {
  Door,
  ProbeFailure,
  Tunnel,
  program,
  sessionSsh,
  sessionSshPath,
  writeDevices,
} from './tunnel.ts';
import { devicesNamed, named, namedMessage } from './device-names.ts';
import { ANSWER_MS, forwardSocket, listenForwardRequests, portFree } from './forward-command.ts';
import type { ForwardOutcome } from './forward-command.ts';
import { bgSocket, listenBgRequests, quoteShellCommand } from './bg-command.ts';
import type { BgCommandOutcome } from './bg-command.ts';
import { listenSqlRequests, sqlSocket } from './sql-command.ts';
import { SqlQueries } from './sql-query.ts';
import { FileService } from './files.ts';
import type { FilesOptions } from './files.ts';
import type { TunnelOptions } from './tunnel.ts';
import { ServiceUpdates, serviceVersion } from './updates.ts';
import { ClaudeVersions } from './claude-versions.ts';
import { confinedCli } from './confinement.ts';
import type { UpdateOptions } from './updates.ts';
import { UsageLog, createUsageReceiver, telemetryEnvironment } from './usage.ts';
import { WebAccess } from './web-access.ts';
import { browserActivity, browserCommands, isWebCommand } from './web-commands.ts';

type Peer = {
  socket: WebSocket;
  id: string;
  address: string;
  authenticated: boolean;
  browser?: string;
  origin?: string;
  // A browser that came through a trusted proxy, which serves it the proxy's certificate.
  proxied?: boolean;
  // The computer it is from: the name it signed in with, and the identity that follows in a frame of its own.
  name: string;
  device?: Device;
  tunnel?: Tunnel;
  // It puts the forwards Claude asks for to its user (`forward.request`); and how the forwards it offered stood
  // last, and when it heard (`forward.state`).
  forwardConsent?: boolean;
  // It is the desktop client's: its channel carries the computer's commands while it is there.
  desktop?: boolean;
  forwardStates?: {
    states: { id: string; port: number; state: 'open' | 'taken' | 'failed' }[];
    at: number;
  };
  registering: boolean;
  // The client said it was closing the connection: nothing is kept for it to come back to.
  left: boolean;
  // The client keeps the plan quota current on its screen, so the service reads it while runs go on.
  quotaWanted?: boolean;
  // The session it shows in a window in front of the user (see `presence`).
  viewing?: string | null;
  subscriptions: Set<string>;
  history?: HistoryDelivery;
  responses: Map<string, { command: string; response: Promise<ServerMessage> }>;
  poolClient?: boolean;
};
// A run belongs to the computer its session is on, not to the connection that started it: connections come
// and go with the network, and the CLI goes on working here meanwhile. `connectionId` only names the one that
// started it, in the record.
// What holds a service upgrade back, as a refusal says it: sessions at work, a session being moved or changed, a
// sign-in under way. Null when nothing does. Open terminals at rest and background tasks only end with the restart.
export function upgradeHeld(
  sessions: Session[],
  mutating: boolean,
  signingIn: boolean,
  checking = false,
) {
  const working = sessions.filter((session) => runWorking(session.activeRun));
  const titles = working.slice(0, 3).map((session) => session.title);
  const reasons = [
    ...(working.length > 3
      ? [phrase('service:update.runningMany', { titles, count: working.length })]
      : working.length
        ? [phrase('service:update.running', { titles, count: working.length })]
        : []),
    ...(mutating ? [phrase('service:update.mutating')] : []),
    ...(signingIn ? [phrase('service:update.signingIn')] : []),
    ...(checking ? [phrase('service:update.checking')] : []),
  ];
  return reasons.length ? phrase('service:update.held', { reasons }) : null;
}
export type Run = {
  id: string;
  sessionId: string;
  device: string;
  connectionId: string;
  controller: AbortController;
  // Simulation keeps its single tool and approval here; native runs use `approvals` and `input`.
  toolId?: string;
  toolFinished: boolean;
  approvalId?: string;
  // The simulated approval when it is a plan.
  planApproval?: string;
  decide?: (allowed: boolean, answers?: Record<string, string>, plan?: PlanDecision) => void;
  approvals: Map<
    string,
    (
      allowed: boolean,
      answers?: Record<string, string>,
      unanswered?: Unanswered,
      plan?: PlanDecision,
      expired?: boolean,
    ) => void
  >;
  // The time limits on safety checks' approvals, and how many ran out since the user last sent a message.
  countdowns: Countdowns;
  // The approvals that are Claude's questions, answered or left unanswered rather than allowed or denied.
  questions: Set<string>;
  // The approvals that are Claude's plans, which alone may be answered with a mode to carry them out in.
  plans: Set<string>;
  // Approvals and questions answered already: a second answer, from another window or computer, came late.
  answered: Set<string>;
  cancelReason?: Words;
  // The run is a /compact, which there is nothing to continue of.
  compact: boolean;
  // The service's own compaction of an idle session, as long as nobody sends a message into it: plugins hear nothing
  // of it.
  unasked?: boolean;
  // Output still arriving in pieces: sent on as it comes, recorded once it is whole.
  open?: Fragment;
  input?: NativeInput;
  controls: ClaudeRun['controls'];
  quotaWaiting?: boolean;
  quotaDeadline?: { accountId: string; at: number };
  wakeQuota?: () => void;
  attempted?: Set<string>;
  nativeId?: string;
  goalContinuation?: boolean;
  goalIntent?: boolean;
  compacting?: boolean;
  // Serialize reports so later totals never arrive before earlier ones.
  stats: ReturnType<typeof inOrder>;
};
type Terminal = {
  id: string;
  sessionId: string;
  // The connection showing it. The terminal outlives a lost connection by `graceMs`.
  owner?: Peer;
  // Whether the window showing it is in front of the user, as that window reports it to the CLI, which asks for it
  // (focus reports); unknown until it does.
  focused?: boolean;
  // Another connection that ended it, which the one showing it is told of.
  closedBy?: Peer;
  device: string;
  nativeId: string;
  process?: NativeTerminal;
  idle?: ReturnType<typeof setTimeout>;
  // How the terminal continues its session: what it adds to the session, read from the CLI's record (see
  // `TerminalFollow`), its own files and how far its hooks were read, what its CLI was last doing, the time of the last
  // of its turns' events recorded, and whether it moved to another native session (and the session was told).
  continued: {
    follow: TerminalFollow;
    settingsPath: string;
    mcpConfigPath?: string;
    hooksPath: string;
    // What its CLI last showed in the status line, and the quota and context last heard from it.
    statusPath: string;
    quota?: string;
    context?: string;
    offset: number;
    heard: Promise<void>;
    activity?: TerminalActivity;
    // Its last turn ended with background tasks still going on.
    background?: boolean;
    childWaits: Set<string>;
    at: string;
    // The connection showing it and the name of its computer, as the session tells them.
    connectionId: string;
    holder: string;
    elsewhere?: boolean;
    toldElsewhere?: boolean;
    // What stops watching its files, and what a wait for its record to change goes on with (see `turnWritten`).
    stops: (() => void)[];
    changed?: () => void;
    // Reads of its hooks or record asked for and not begun yet (see `hookChanged`).
    hooksQueued?: boolean;
    recordQueued?: boolean;
  };
};
const INTERRUPTS = new Set(['\x1b', '\x03', '\x1b[27u', '\x1b[99;5u']);
// One of the user's computers, while it is connected or expected back: its connections, the door its commands
// go through, and the wait that ends its runs if it stays away.
type Seat = {
  device: string;
  // The computer as its latest connection told of it.
  place: Device;
  peers: Set<Peer>;
  door?: Door;
  opening?: Promise<void>;
  away?: NodeJS.Timeout;
};
type Login = { process: NativeLogin; owner: Peer; url?: string };
type CommandOf<T extends Command['type']> = Extract<Command, { type: T }>;
export type ServerOptions = {
  token: string;
  dataDir: string;
  stepMs?: number;
  allowedOrigins?: string[];
  claude?: ClaudeOptions;
  tunnel?: TunnelOptions;
  tls?: { cert: Buffer; key: Buffer };
  reverseProxy?: boolean;
  host?: string;
  // Where an administrator puts the Windows installer offered to clients; defaults to <dataDir>/client.
  clientDir?: string;
  // How many native runs and terminals may be going at once, over all connections; by default what the
  // memory of this machine holds.
  maxRuns?: number;
  // Following the published releases; absent, the service neither looks for nor installs newer versions.
  updates?: Omit<UpdateOptions, 'clientDir'>;
  // Where the custom Claude Code is installed (see claude-versions.ts); by default in the directory of the programs
  // of `updates`, and without that there is none.
  claudeDir?: string;
  // How long the runs of a computer go on after its last connection broke, for it to come back to. By default
  // five minutes with the real CLI and none in simulation.
  graceMs?: number;
  // Defaults to the frontend shipped beside the server. Tests can provide a small fixture directory.
  webDirectory?: string;
  // How the file panel reaches the service's files; `false` offers none.
  files?: FilesOptions | false;
};

// How many answered requests a connection remembers, to answer a resend of one the same way.
const REMEMBERED = 256;
// How much unfinished output a run holds before recording it, in characters.
const OPEN_LIMIT = 64 * 1024;
export function createProxyServer(options: ServerOptions) {
  if (options.token.length < 24)
    throw new Error('PROXY_TOKEN must contain at least 24 characters.');
  if (options.claude && (!options.tunnel || (!options.tls && !options.reverseProxy)))
    throw new Error(
      'Native mode requires TLS or explicit reverse proxy mode, and the execution channel.',
    );
  const store = new SessionStore(options.dataDir);
  const projectQuota = new ProjectQuotaSettings(store.database);
  const subagents = new Subagents(store, (sessionId, agent) => {
    if (agent) broadcast({ type: 'subagent.updated', sessionId, agent }, sessionId);
    updated(sessionId);
  });
  const usage = new UsageLog(store.database);
  usage.attribute((sessionId) => {
    try {
      return store.get(sessionId).session.device?.id ?? null;
    } catch {
      return null;
    }
  });
  const usageReceiver = options.claude ? createUsageReceiver(usage) : undefined;
  const peers = new Set<Peer>();
  // An API key has no plan quota to read.
  quotas.wanted = () =>
    readCredentials(store.directory).use !== 'api-key' &&
    [...peers].some(
      (peer) => peer.authenticated && (peer.quotaWanted ?? (!!peer.device || !!peer.browser)),
    );
  // The quota is the account's: every connection hears each change, and the usage periods follow it.
  quotas.changed = (quota) => {
    if (quota.rateLimits?.available) usage.observe(quota.rateLimits);
    broadcast({ type: 'quota', ...quota });
  };
  // Each reading of the quota is kept to look back on (see usage.ts).
  quotas.reported = (reading) => usage.keep(reading);
  // One run or one terminal per session, each a CLI process of its own in the session's directory. What reads
  // or changes the state the CLI keeps for all of them — a status read or session change (`mutations`), an
  // account change — waits until none is going.
  const runs = new Map<string, Run>();
  const mutations = new Map<string, 'status' | 'session'>();
  const forkReaders = new Set<string>();
  const terminals = new Map<string, Terminal>();
  const pool = options.claude
    ? new AccountPool(store.database, store.directory, options.claude)
    : undefined;
  const poolLogins = new Map<string, Login>();
  const poolProbes = new Map<string, AbortController>();
  let poolRefresh: Promise<void> | undefined;
  let poolTimer: NodeJS.Timeout | undefined;
  const seats = new Map<string, Seat>();
  // Last notified set of failed injected MCP servers per session, to avoid repeating notices on every turn.
  const mcpFailureNotified = new Map<string, string>();
  // Session MCP routes belong to the ACP connection that last registered them, even with a different carrier.
  const sessionMcps = new Map<string, SessionMcpRegistration & { peer: Peer; deviceId: string }>();
  // The connections that have said which local MCP servers their computer offers.
  const mcpOffered = new WeakSet<Tunnel>();
  const files =
    options.files === false
      ? undefined
      : new FileService(options.dataDir, {
          ...options.files,
          configDir:
            options.files?.configDir ??
            pool?.configDirectory('default') ??
            process.env.CLAUDE_CONFIG_DIR,
        });
  // The file panel's connections of each control connection, which end with it.
  const fileConnections = new Map<string, Set<WebSocket>>();
  // The service's events, made from what its sessions record and handed to the plugins (see docs/plugins.md).
  const plugins = new Plugins(
    store.directory,
    () => {
      if (!closing) broadcast({ type: 'plugins', plugins: plugins.list() });
    },
    options.claude?.confinement,
  );
  const events = new ServiceEvents(
    (sessionId) => ({
      session: store.get(sessionId).session,
      metrics: store.lastMetrics(sessionId),
      quota: quotas.current(),
    }),
    () => plugins.any(),
    (sessionId) =>
      [...peers].some((peer) => peer.authenticated && peer.viewing === sessionId) ||
      (!!terminals.get(sessionId)?.owner && terminals.get(sessionId)?.focused === true),
    (event) => plugins.dispatch(event),
    (sessionId, kind) => broadcast({ type: 'session.notice', sessionId, kind }),
  );
  const compactions = new IdleCompactions(store.directory, compactIdle);
  let identity = readIdentity(store.directory);
  armCompactions();
  const graceMs = options.graceMs ?? (options.claude ? 300_000 : 0);
  let login: Login | undefined;
  // Each run or terminal is a CLI process that keeps some 250 MB; more of them than the memory holds would
  // take the machine down, and every one of them with it.
  const capacity =
    options.maxRuns ?? Math.max(1, Math.floor((memoryTotal() - CLI_MEMORY) / CLI_MEMORY));
  // Background work that close() waits for.
  const tasks = new Set<Promise<unknown>>();
  const tunnelTasks = new Set<Promise<unknown>>();
  let closing = false;
  // Scope every update to the configuration that produced it, including terminal-only logins.
  quotas.changed = (quota, scope) => {
    if (closing) return;
    const account =
      scope === undefined
        ? undefined
        : pool?.accounts.find(
            (account) =>
              settingsPath(pool.options(account.id).environment?.CLAUDE_CONFIG_DIR) === scope,
          );
    if (scope !== undefined && !account) return;
    const accountId = account?.id ?? 'default';
    if (pool) {
      pool.observe(accountId, quota.rateLimits, quota.error && textOf(quota.error));
      publishPool();
    } else if (quota.rateLimits?.available) usage.observe(quota.rateLimits);
    broadcast({ type: 'quota', ...quota, accountId });
  };
  const currentQuota = () =>
    quotas.current(
      Date.now(),
      options.claude ? settingsPath(options.claude.environment?.CLAUDE_CONFIG_DIR) : undefined,
    );

  const adapter = options.claude ? 'claude-code' : 'simulation';
  const origins = options.allowedOrigins ?? [
    'http://127.0.0.1:5173',
    'http://localhost:5173',
    'file://',
    'null',
  ];
  const expectedToken = createHash('sha256').update(options.token).digest();
  const authorized = (token: string) =>
    timingSafeEqual(expectedToken, createHash('sha256').update(token).digest());
  const clientDir = options.clientDir ?? join(options.dataDir, 'client');
  const releases = new ClientReleases(clientDir);
  const version = serviceVersion();
  const updates: ServiceUpdates | undefined = options.updates
    ? new ServiceUpdates(
        // The next client of another version is offered the installer the moment it is here, and the clients
        // connected now are told of it: after an upgrade they reconnect before it has arrived.
        {
          ...options.updates,
          clientDir,
          installed: () =>
            void releases.refresh().then(() => {
              const client = installer();
              if (client && updates)
                broadcast({ type: 'service.update', ...updates.state, client });
            }),
        },
        (state) => broadcast({ type: 'service.update', ...state }),
      )
    : undefined;
  const programDir = options.updates?.programDir;
  const confinement = options.claude?.confinement;
  // The Claude Code that conversations and terminals start; signing in and out stays with the bundled one.
  const versions = options.claude
    ? new ClaudeVersions({
        root: options.claudeDir ?? (programDir ? join(programDir, 'claude') : undefined),
        dataDir: options.dataDir,
        bundled: options.claude.executable,
        ...(confinement && {
          launcher: (path: string) =>
            confinedCli(options.dataDir, confinement, path, 'claude-custom'),
        }),
        publish: (state) => broadcast({ type: 'claude.versions', ...state }),
      })
    : undefined;
  // The options a CLI starts with now: with the credential in use, read anew for each start.
  const withCredential = (claude: ClaudeOptions): ClaudeOptions => {
    const launch = credentialLaunch(store.directory);
    return launch
      ? {
          ...claude,
          environment: { ...claude.environment, ...launch.environment },
          settings: launch.settings,
        }
      : claude;
  };
  // The options a conversation's CLI starts with: the version chosen for conversations.
  const chatClaude = () =>
    withCredential({ ...options.claude!, executable: versions!.executable('chat') });
  const throttle = new Throttle();
  const web = new WebAccess({
    database: store.database,
    token: options.token,
    directory: options.webDirectory ?? fileURLToPath(new URL('../web/', import.meta.url)),
    dataDir: options.dataDir,
    tls: options.tls,
    reverseProxy: options.reverseProxy,
    host: options.host ?? '127.0.0.1',
  });
  // The service's own computer. Clients name it by its ID, in their language; the name is for the record.
  const serverDevice: Device = { id: web.serverDeviceId, name: 'server', platform: 'linux' };
  const originOf = (request: IncomingMessage) =>
    `${options.tls || options.reverseProxy ? 'https' : 'http'}://${request.headers.host}`;
  // Behind the reverse proxy every socket comes from the proxy itself; it passes the client on in X-Real-IP.
  const addressOf = (request: IncomingMessage) =>
    (options.reverseProxy && [request.headers['x-real-ip']].flat()[0]) ||
    request.socket.remoteAddress ||
    'unknown';
  function refuse(address: string, what = 'service token') {
    const count = throttle.fail(address);
    const wait = throttle.blocked(address);
    console.log(
      `Sign-in refused from ${address}: wrong ${what}, ${count} in a row${wait ? `; blocked for ${wait}s` : ''}`,
    );
  }

  const handler: RequestListener = (request, response) => {
    if (request.method === 'GET' && request.url === '/health') {
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ status: 'ok', protocolVersion: PROTOCOL_VERSION, adapter }));
    } else if (request.method === 'GET' && request.url === '/client/installer') {
      // The same secret as the WebSocket: only a signed-in client can fetch the installer.
      const release = releases.current;
      const address = addressOf(request);
      if (throttle.blocked(address)) {
        response.writeHead(429, { 'Retry-After': throttle.blocked(address) }).end();
      } else if (!authorized(request.headers.authorization?.replace(/^Bearer /, '') ?? '')) {
        refuse(address);
        response.writeHead(401).end();
      } else if (!release) {
        response.writeHead(404).end();
      } else {
        response.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': release.size,
          'Cache-Control': 'no-store',
        });
        createReadStream(release.path)
          .on('error', () => response.destroy())
          .pipe(response);
      }
    } else {
      void web
        .handle(request, response)
        .then((handled) => {
          if (!handled) response.writeHead(404).end();
        })
        .catch(() => {
          if (response.headersSent) response.destroy();
          else response.writeHead(500).end();
        });
    }
  };
  const server = options.tls
    ? createHttpsServer(
        {
          ...options.tls,
          SNICallback: (servername, done) => done(null, web.certificates.context(servername)),
        },
        handler,
      )
    : createServer(handler);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME_BYTES,
    perMessageDeflate: { serverNoContextTakeover: true, clientNoContextTakeover: true },
  });
  // Hands a connection that took a place among those not signed in to the WebSocket library. The connection gives
  // the place back once it is one (see `wss.on('connection')`); until then the socket does, as the library may
  // refuse a handshake and close the socket without ever handing it over.
  function handOver(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    gate: Throttle,
    address: string,
    details: Record<string, unknown>,
  ) {
    let handed = false;
    socket.once('close', () => {
      if (!handed) gate.leave(address);
    });
    wss.handleUpgrade(request, socket, head, (ws) => {
      handed = true;
      wss.emit('connection', ws, address, details);
    });
  }
  server.on('upgrade', (request, socket, head) => {
    if (!closing && web.matchesUpgrade(request)) {
      const address = web.address(request);
      const session = web.authenticate(request);
      if (!session) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      if (web.throttle.blocked(address) || !web.throttle.enter(address)) {
        socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
        return;
      }
      handOver(request, socket, head, web.throttle, address, {
        browser: session.id,
        origin: originOf(request),
        proxied: web.proxied(request),
      });
      return;
    }
    if (
      closing ||
      request.url !== '/ws' ||
      (request.headers.origin && !origins.includes(request.headers.origin))
    ) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const address = addressOf(request);
    if (throttle.blocked(address) || !throttle.enter(address)) {
      socket.end(
        `HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${throttle.blocked(address) || 5}\r\nConnection: close\r\n\r\n`,
      );
      return;
    }
    handOver(request, socket, head, throttle, address, { origin: originOf(request) });
  });

  function send(peer: Peer, message: ServerMessage) {
    // History benefits from compression; small live events and control replies do not need it.
    if (peer.socket.readyState === WebSocket.OPEN)
      peer.socket.send(JSON.stringify(nameOut(message)), {
        compress:
          message.type === 'session.snapshot' ||
          message.type === 'session.history.part' ||
          message.type === 'subagent.page',
      });
  }
  function broadcast(message: ServerMessage, sessionId?: string) {
    for (const peer of peers) {
      if (peer.authenticated && (!sessionId || peer.subscriptions.has(sessionId)))
        send(peer, message);
    }
  }
  // Where a session is made or moved to: the computer of the connection, or another of the user's that is
  // connected, into one of its projects.
  function destination(peer: Peer, command: { deviceId?: string; projectPath: string }) {
    if (!command.deviceId || command.deviceId === peer.device?.id) return deviceOf(peer);
    const seat = seats.get(command.deviceId);
    const device = seat && [...seat.peers].findLast((other) => other.device)?.device;
    if (!device) throw new DomainError('device_offline', phrase('service:device.offline'));
    if (!store.isProject(device.id, command.projectPath))
      throw new DomainError('unknown_project', phrase('service:device.unknownProject'));
    return device;
  }
  // Tells every window the projects when they changed.
  let projectList = JSON.stringify(store.projects());
  function announceProjects() {
    const projects = store.projects();
    const text = JSON.stringify(
      namedMessage({ type: 'projects', projects }, (id) => store.deviceNames().get(id)),
    );
    if (text === projectList) return;
    projectList = text;
    broadcast({ type: 'projects', projects });
  }
  // What a computer says of the Git remotes of its own projects, checked again here; projects with the same one come to
  // share their memory (`SessionStore.remote`).
  function reportRemotes(peer: Peer, remotes: { path: string; remote: string | null }[]) {
    if (!peer.device) return;
    let changed = false;
    for (const { path, remote } of remotes)
      changed =
        store.remote(
          peer.device.id,
          path,
          remote === null ? null : (reportedRemote(remote) ?? null),
        ) || changed;
    if (changed) announceProjects();
  }
  function deviceOf(peer: Peer) {
    if (!peer.device) throw new DomainError('device_unknown', phrase('service:device.unknown'));
    return peer.device;
  }
  // What goes to a window or ccdt names computers as the service calls them (see device-names.ts).
  const nameOut = (message: ServerMessage) =>
    namedMessage(message, (id) => store.deviceNames().get(id));
  // A connection by the computer it is from, as the service calls it; a browser's by what it said.
  const peerName = (peer: Peer) => (peer.device ? nameOf(peer.device) : peer.name);
  // A computer as the service calls it (see device-names.ts), and as Claude is told of it: with the name it gives
  // itself beside one the user gave it.
  const nameOf = (device: Pick<Device, 'id' | 'name'>) =>
    named(device as Device, store.deviceNames().get(device.id)).name;
  function spokenOf(device: Pick<Device, 'id' | 'name'> | undefined) {
    if (!device) return undefined;
    const { name, hostname } = named(device as Device, store.deviceNames().get(device.id));
    return hostname ? `${name}, host name ${hostname}` : name;
  }
  // The computer online that a word names: its host name, the name the user gave it or its own (see `devicesNamed`).
  function seatNamed(word: string) {
    const ids = devicesNamed(store.deviceNames(), word).filter((id) => seats.has(id));
    return ids.length === 1 ? ids[0] : undefined;
  }
  // The computers the service knows of: those connected, and those of the sessions and projects it keeps.
  function knownDevices() {
    const known = new Map<string, Device>();
    for (const seat of seats.values()) known.set(seat.device, seat.place);
    for (const { device } of [...store.list(), ...store.projects()])
      if (device && device.id !== serverDevice.id && !known.has(device.id))
        known.set(device.id, device);
    return [...known.values()];
  }
  // What the service calls a computer changed: every window is told again of what names it, and sessions of the
  // computers online.
  function renamedDevice(deviceId: string) {
    projectList = '';
    announceProjects();
    for (const session of store.list()) if (session.device?.id === deviceId) updated(session.id);
    announce();
  }
  // A session's commands run on the computer its project directory is on, whichever of the user's computers
  // asks; that computer has to be connected and its execution channel ready. One from before computers were
  // told apart becomes that of the first to use it. Gives the computer's ID.
  function target(peer: Peer, session: Session, execution = true) {
    if (session.device?.id === serverDevice.id) return serverDevice.id;
    const device = peer && !peer.browser ? deviceOf(peer) : undefined;
    if (!session.device) {
      // Before computers were told apart they were all Windows ones, and so is the session's project path.
      if (!device || platformOf(device) !== 'win32')
        throw new DomainError('other_device', phrase('service:device.onWindows'));
      updated(store.claim(session.id, device).id);
      announceProjects();
    }
    const place = session.device ?? device!;
    const seat = seats.get(place.id);
    if (place.id === device?.id) {
      // Any connection of this computer may carry its commands: `ccdt online` does for a terminal of ccdt.
      if (execution && options.claude && !(seat?.door?.ready && seat.door.ssh))
        throw new DomainError('execution_offline', phrase('service:device.notReady'));
    } else if (!seat?.peers.size)
      throw new DomainError(
        'device_offline',
        phrase('service:device.otherOffline', { name: nameOf(place) }),
      );
    else if (execution && options.claude && !seat.door?.ready)
      throw new DomainError(
        'execution_offline',
        phrase('service:device.otherNotReady', { name: nameOf(place) }),
      );
    return place.id;
  }
  // Which of the user's computers are connected and whether commands reach them, told to every window when
  // it changes. A computer whose runs wait for it to come back is not connected.
  let presence = '';
  function devices(): ServerMessage {
    return {
      type: 'devices',
      devices: [
        // The service itself is always there. It is listed once it has sessions, with Web on or off, so a
        // desktop that never used it is told of its computers just as before.
        ...(store.list().some((session) => session.device?.id === serverDevice.id)
          ? [{ ...serverDevice, ready: true, server: true as const }]
          : []),
        ...[...seats.values()].flatMap((seat) => {
          const device = [...seat.peers].findLast((peer) => peer.device)?.device;
          if (!device) return [];
          const { shells, shell } = store.execution(device.id, platformOf(device));
          const mcps = seat.door?.mcps() ?? [];
          const bg = seatBg(seat);
          const deviceKey = mcps.length ? store.mcpKey(device) : undefined;
          const announcedMcps = deviceKey
            ? mcps.map((entry) => ({
                ...entry,
                ccName: ccMcpServerName(deviceKey, entry.name),
              }))
            : [];
          const entry = store.deviceNames().get(device.id);
          return [
            {
              ...named(device, entry),
              ...(entry?.host ? { host: entry.host } : {}),
              ready: !options.tunnel || !!seat.door?.ready,
              shells,
              ...(shell ? { shell } : {}),
              ...(announcedMcps.length ? { mcps: announcedMcps } : {}),
              ...(bg.length ? { bg } : {}),
            },
          ];
        }),
      ],
    };
  }
  // What sessions reach the user's computers by, other than their own (see `writeDevices`).
  function reachable() {
    writeDevices(
      store.directory,
      [...seats.values()].flatMap((seat) => {
        const device = [...seat.peers].findLast((peer) => peer.device)?.device;
        const entry = device && store.deviceNames().get(device.id);
        const called = device && named(device, entry);
        return device && called && seat.door
          ? [
              {
                id: device.id,
                name: called.name,
                ...(called.hostname ? { hostname: called.hostname } : {}),
                host: entry?.host ?? deviceHost(device),
                platform: platformOf(device),
                ready: seat.door.ready,
                door: seat.door,
              },
            ]
          : [];
      }),
    );
  }
  function announce() {
    if (options.tunnel && !closing) reachable();
    const message = devices();
    const text = JSON.stringify(message);
    if (closing || text === presence) return;
    presence = text;
    broadcast(message);
  }
  function room() {
    if (!options.claude) return;
    if (runs.size + terminals.size >= capacity)
      throw new DomainError('capacity', phrase('service:capacity', { count: capacity }));
    // The count is a guess made at start; what other programs on the machine take shows only now.
    const free = memoryFree();
    if (free !== undefined && free < CLI_MEMORY)
      throw new DomainError(
        'capacity',
        phrase('service:memory', { free: Math.floor(free / 2 ** 20) }),
      );
  }
  // A connection as the one showing a terminal it took or ended is told of it.
  const actor = (peer: Peer): TerminalActor => ({
    name: peerName(peer),
    ...(peer.browser ? { browser: true } : {}),
  });
  function track(task: Promise<unknown>, group = tasks) {
    trackTask(group, task);
  }
  function updated(sessionId: string) {
    broadcast({ type: 'session.updated', session: store.get(sessionId).session });
  }
  function accountBusy(id: string) {
    if (pool?.locked.has(id)) return true;
    return [...runs.keys(), ...terminals.keys(), ...mutations.keys(), ...forkReaders].some(
      (sessionId) => {
        try {
          return (store.get(sessionId).session.accountId ?? 'default') === id;
        } catch {
          return false;
        }
      },
    );
  }
  function publishPool(target?: Peer) {
    if (!pool || closing) return;
    const state = pool.snapshot();
    usage.rememberAccounts();
    for (const account of state.accounts) {
      account.busy = accountBusy(account.id);
      if (account.limits?.available && account.checkedAt !== null)
        usage.observe(account.limits, account.checkedAt, account.id);
      account.usage = usage
        .summary(Date.now(), account.id)
        .windows.map(({ name, requests, costUsd }) => ({ name, requests, costUsd }));
    }
    const message = {
      type: 'pool.state' as const,
      ...state,
      quotaResumeProjects: projectQuota.list(),
      nextReset: nextAccountReset(state.accounts, [...pool.locked]),
      serverTime: Date.now(),
      quotaWaits: [...runs.values()]
        .filter((run) => run.quotaWaiting)
        .map((run) => {
          const reset =
            run.quotaDeadline ??
            (pool!.settings.enabled ? nextAccountReset(state.accounts, [...pool!.locked]) : null);
          return {
            sessionId: run.sessionId,
            accountId: reset?.accountId ?? null,
            at: reset?.at ?? null,
          };
        }),
    };
    if (target) send(target, message);
    else for (const peer of peers) if (peer.authenticated && peer.poolClient) send(peer, message);
  }
  // Records why checking an account failed: the log gets the masked error, the card a message naming the cause.
  // A rejected credential marks the account signed out, so the card asks for a new sign-in instead of a retry.
  function poolCheckFailed(accountId: string, step: string, error: unknown) {
    if (!pool) return;
    const kind = classifyProbeFailure(error);
    logFailure(`account pool ${accountId} ${step} (${kind})`, error);
    pool.update(accountId, {
      ...(kind === 'auth' ? { loggedIn: false, limits: null } : {}),
      checkedAt: Date.now(),
      error: probeFailureMessages[kind],
    });
  }
  async function refreshPool(asked = false) {
    if (!pool || closing) return;
    if (poolRefresh) return poolRefresh;
    pool.refreshing = true;
    publishPool();
    poolRefresh = (async () => {
      for (const account of pool.accounts) {
        if (closing) break;
        if (
          !account.enabled ||
          pool.locked.has(account.id) ||
          poolLogins.has(account.id) ||
          (account.id === 'default' && login)
        )
          continue;
        const claude = pool.options(account.id);
        // Each step fails for its own reasons, so each is caught and reported on its own.
        let identity: Awaited<ReturnType<typeof accountStatus>>;
        try {
          identity = await accountStatus(claude.executable, claude.environment);
        } catch (error) {
          if (!closing) poolCheckFailed(account.id, 'auth status', error);
          publishPool();
          continue;
        }
        if (closing) break;
        pool.update(account.id, {
          loggedIn: identity.loggedIn,
          email: identity.email,
          subscriptionType: identity.subscriptionType,
          authMethod: identity.authMethod,
          loginExpiresAt: identity.loginExpiresAt,
        });
        if (!identity.loggedIn) {
          pool.update(account.id, {
            limits: null,
            checkedAt: Date.now(),
            error: '尚未登录或登录已失效',
          });
          publishPool();
          continue;
        }
        try {
          const active = [...runs.values()].find(
            (run) =>
              (store.get(run.sessionId).session.accountId ?? 'default') === account.id &&
              run.controls.refresh,
          );
          if (active?.controls.refresh) await active.controls.refresh(asked);
          else {
            const controller = new AbortController();
            poolProbes.set(account.id, controller);
            const probeId =
              account.id === 'default' ? '00000000-0000-4000-8000-000000000000' : account.id;
            try {
              const { events } = await readNativeStatus(
                claude,
                store.directory,
                probeId,
                probeId,
                controller.signal,
                { asked },
              );
              const metrics = events.find((event) => event.type === 'native.metrics');
              if (!closing && metrics?.type === 'native.metrics')
                pool.observe(
                  account.id,
                  metrics.rateLimits ?? null,
                  metrics.errors?.usage && textOf(metrics.errors.usage),
                );
            } finally {
              poolProbes.delete(account.id);
            }
          }
        } catch (error) {
          if (!closing) poolCheckFailed(account.id, 'usage probe', error);
        }
        publishPool();
      }
    })().finally(() => {
      pool.refreshing = false;
      poolRefresh = undefined;
      publishPool();
    });
    return poolRefresh;
  }
  async function refreshFor(run: Run) {
    let abort!: () => void;
    const stopped = new Promise<void>((resolve) => {
      abort = resolve;
      run.controller.signal.addEventListener('abort', abort, { once: true });
      if (run.controller.signal.aborted) resolve();
    });
    try {
      await Promise.race([refreshPool(true), stopped]);
    } finally {
      run.controller.signal.removeEventListener('abort', abort);
    }
  }
  async function logoutAccount(id: string) {
    const claude = pool!.options(id);
    pool!.locked.add(id);
    publishPool();
    try {
      await accountLogout(claude.executable, claude.environment);
      quotas.clear(settingsPath(claude.environment?.CLAUDE_CONFIG_DIR));
      pool!.update(id, {
        loggedIn: false,
        email: undefined,
        subscriptionType: undefined,
        loginExpiresAt: undefined,
        limits: null,
        checkedAt: Date.now(),
        error: undefined,
        blockedUntil: null,
      });
    } finally {
      pool!.locked.delete(id);
      publishPool();
    }
  }
  async function poolCommand(peer: Peer, command: Extract<Command, { type: `pool.${string}` }>) {
    if (!pool) throw new DomainError('native_unavailable', '请连接已升级的 Claude Code 代理服务。');
    peer.poolClient = true;
    if (command.type === 'pool.status') {
      publishPool(peer);
      if (command.refresh || pool.accounts.some((account) => account.checkedAt === null))
        track(
          refreshPool(
            !!command.refresh || pool.accounts.some((account) => account.checkedAt === null),
          ),
        );
      return;
    }
    if (command.type === 'pool.add') {
      pool.add(command.requestId, command.name);
      publishPool();
      return;
    }
    if (command.type === 'pool.configure') {
      pool.configure(command.values);
      for (const run of runs.values()) {
        run.controls.quotaPolicyChanged?.();
        run.wakeQuota?.();
      }
      publishPool();
      return;
    }
    const id = command.accountId;
    const account = pool.get(id);
    if (command.type === 'pool.account.update') {
      pool.update(id, {
        ...(command.name !== undefined ? { name: command.name } : {}),
        ...(command.enabled !== undefined ? { enabled: command.enabled } : {}),
      });
      publishPool();
      return;
    }
    if (command.type === 'pool.account.remove') {
      if (id === 'default')
        throw new DomainError(
          'account_protected',
          '原有 Claude 账号是内置账号，不能从账号池删除。',
        );
      if (poolLogins.has(id) || (id === 'default' && login))
        throw new DomainError('login_active', '请先结束该账号的登录，再删除。');
      if (accountBusy(id) || pool.refreshing || poolProbes.has(id))
        throw new DomainError('account_busy', '请等待该账号的任务或额度检测结束，再删除。');
      const name = account.name;
      for (const session of store.list()) {
        if ((session.accountId ?? 'default') !== id) continue;
        store.selectAccount(session.id, 'default');
        record(session.id, command.requestId, {
          type: 'native.notice',
          text: `「${name}」已从账号池删除。会话记录已保留，下一条消息将使用「原有 Claude 账号」继续。`,
        });
        updated(session.id);
      }
      quotas.clear(settingsPath(pool.options(id).environment?.CLAUDE_CONFIG_DIR));
      pool.remove(id);
      publishPool();
      return;
    }
    if (id === 'default' && login)
      throw new DomainError('login_active', '原有账号正在其他页面登录，请先完成该流程。');
    const current = poolLogins.get(id);
    if (command.type === 'pool.account.code') {
      if (!current?.url || current.owner !== peer)
        throw new DomainError('login_inactive', '请在发起登录的窗口完成授权，或重新获取链接。');
      current.process.submit(command.code);
      return;
    }
    if (command.type === 'pool.account.cancel') {
      current?.process.cancel();
      return;
    }
    if (accountBusy(id) || pool.refreshing)
      throw new DomainError('account_busy', '请等待该账号的任务或额度检测结束，再管理登录。');
    if (current) throw new DomainError('login_active', '该账号已经在等待授权。');
    const claude = pool.options(id);
    if (command.type === 'pool.account.logout') {
      await logoutAccount(id);
      return;
    }
    if (command.type === 'pool.account.token') {
      configureSetupToken(command.token, settingsPath(claude.environment?.CLAUDE_CONFIG_DIR));
      quotas.clear(settingsPath(claude.environment?.CLAUDE_CONFIG_DIR));
      pool.update(id, { error: undefined, limits: null, checkedAt: null, blockedUntil: null });
      publishPool();
      track(refreshPool());
      return;
    }
    quotas.clear(settingsPath(claude.environment?.CLAUDE_CONFIG_DIR));
    pool.update(id, { error: undefined, limits: null });
    const signing: Login = {
      owner: peer,
      process: new NativeLogin(
        claude.executable,
        (succeeded, token) => {
          let notice = succeeded || signing.process.cancelled ? undefined : signing.process.error;
          if (succeeded && token && !signing.process.cancelled) {
            try {
              configureSetupToken(token, settingsPath(claude.environment?.CLAUDE_CONFIG_DIR));
            } catch {
              succeeded = false;
              notice = '令牌已生成但无法保存，请检查服务端账号设置目录。';
            }
            if (!closing)
              send(signing.owner, {
                type: 'account.token.created',
                token,
                saved: succeeded,
                error: notice && textOf(notice),
              });
          }
          if (poolLogins.get(id) === signing) poolLogins.delete(id);
          if (closing) return;
          pool.update(id, {
            login: null,
            error: notice && textOf(notice),
          });
          if (succeeded) completeOnboarding(claude.environment?.CLAUDE_CONFIG_DIR);
          publishPool();
          track(refreshPool());
        },
        (notice) => {
          if (!closing) {
            pool.update(id, { error: notice });
            publishPool();
          }
        },
        {
          method: command.type === 'pool.account.login' ? command.method : undefined,
          environment: claude.environment,
        },
      ),
    };
    poolLogins.set(id, signing);
    try {
      signing.url = await signing.process.url;
    } catch (error) {
      logFailure(`account pool ${id} login`, error);
      throw new DomainError('login_failed', '官方登录命令未返回链接，请检查 CLI 和网络。');
    }
    pool.update(id, { login: { url: signing.url, method: signing.process.method } });
    publishPool();
  }

  // Every record of a session is written here. It goes to the windows that watch the session, unless `quiet`, and to
  // the service's events, which the plugins hear (docs/plugins.md), unless it is no news (`untold`): what is read back
  // from Claude Code's own files, and what a run records that the service began by itself, nobody asking.
  function record(
    sessionId: string,
    runId: string,
    payload: EventPayload,
    createdAtOrOpts?: string | { at?: string; quiet?: boolean; untold?: boolean },
  ) {
    const opts =
      typeof createdAtOrOpts === 'string' || createdAtOrOpts === undefined
        ? { at: createdAtOrOpts }
        : createdAtOrOpts;
    const accountId = store.get(sessionId).session.accountId ?? 'default';
    if (
      payload.type === 'native.metrics' &&
      pool &&
      (payload.rateLimits || payload.errors?.usage)
    ) {
      pool.observe(
        accountId,
        payload.rateLimits ?? null,
        payload.errors?.usage && textOf(payload.errors.usage),
      );
      publishPool();
    }
    if (
      payload.type === 'native.metrics' &&
      payload.rateLimits?.available &&
      accountId === 'default'
    )
      usage.observe(payload.rateLimits);
    if (payload.type === 'native.metrics') {
      const { rateLimits: _quota, errors, ...figures } = payload;
      payload = { ...figures, ...(errors?.context ? { errors: { context: errors.context } } : {}) };
    }
    const event = store.append(sessionId, runId, payload, opts.at);
    if (!opts.quiet) broadcast({ type: 'session.event', event }, sessionId);
    if (!opts.untold) events.observe(event);
    if (payload.type === 'native.metrics' && payload.cacheTtl)
      compactions.arm(
        sessionId,
        Date.parse(event.createdAt),
        payload,
        Date.now(),
        terminals.has(sessionId),
      );
    else if (payload.type === 'message.user' || payload.type === 'native.compact')
      compactions.cancel(sessionId);
    return event;
  }
  // Each session's last turn sets when it is compacted while idle, as after the service starts or the setting changes.
  function armCompactions() {
    if (!compactions.settings.enabled) return;
    for (const session of store.list())
      if (!session.activeRun || terminals.has(session.id)) armCompaction(session.id);
  }
  function armCompaction(sessionId: string) {
    const turn = store.lastCachedTurn(sessionId);
    if (turn)
      compactions.arm(sessionId, turn.endedAt, turn.metrics, Date.now(), terminals.has(sessionId));
  }
  // Compacts an idle session before its prompt cache lapses, as the compact button does; see idle-compaction.ts. It
  // runs here whether or not a window or the session's computer is there. A session that runs is left alone; one a
  // terminal holds is compacted there (`compactTerminal`), and when the terminal ends first, its last turn is looked
  // at again. An account known to be out of quota would only refuse it, leaving the session a /compact and an error:
  // it is not sent, and the cache lapses as it would have.
  // Nor is a session that waits for the quota compacted, here or by its terminal's CLI, until that is over.
  function compactIdle(sessionId: string, stillDue: () => boolean) {
    if (closing || !options.claude) return;
    const terminal = terminals.get(sessionId);
    if (terminal) {
      try {
        const { session } = store.get(sessionId);
        const accountId = session.accountId ?? 'default';
        if (
          quotas.exhausted(
            Date.now(),
            settingsPath(pool!.options(accountId).environment?.CLAUDE_CONFIG_DIR),
          )
        )
          return;
      } catch {
        return;
      }
      return compactTerminal(terminal, stillDue);
    }
    try {
      const { session } = store.get(sessionId);
      const accountId = session.accountId ?? 'default';
      // A refusal on another account must not suppress this account's idle work.
      if (
        quotas.exhausted(
          Date.now(),
          settingsPath(pool!.options(accountId).environment?.CLAUDE_CONFIG_DIR),
        )
      )
        return;
      if (
        session.activeRun ||
        runs.has(sessionId) ||
        terminals.has(sessionId) ||
        mutations.size ||
        !session.device ||
        session.accountHandoff ||
        session.goal ||
        session.messageQueue?.items.length ||
        session.messageQueue?.handoff ||
        !availableAccount(pool!.get(session.accountId ?? 'default'))
      )
        return;
      const events = store.snapshot(sessionId).events;
      const lastStatus = events.findLast((event) => event.payload.type === 'run.status');
      if (
        lastStatus?.payload.type !== 'run.status' ||
        lastStatus.payload.status !== 'completed' ||
        handoffBlockReason(events, lastStatus.runId)
      )
        return;
      submit(undefined, { type: 'session.compact', requestId: randomUUID(), sessionId }, session);
      const run = runs.get(sessionId);
      if (run)
        emit(run, {
          type: 'native.notice',
          text: phrase('service:notice.cacheExpiring', {
            count: compactions.settings.afterMinutes,
          }),
        });
    } catch {
      // As many runs as the service holds are going, or the session's native record is gone: left as it is.
    }
  }
  // What a terminal's CLI left uncompacted, later than it compacts by itself (see idle-compaction.ts), is entered there
  // as /compact, as the user would. Not yet (false) while the CLI works, waits, or its prompt is not free (see
  // `atPrompt`). A session compacted since its last turn, smaller than the setting by what the CLI shows now, or one
  // the CLI left for another native session, is not.
  async function compactTerminal(terminal: Terminal, stillDue: () => boolean) {
    const { continued } = terminal;
    const turn = store.lastCachedTurn(terminal.sessionId);
    if (continued.elsewhere || !turn) return;
    if (!terminal.process) return false;
    const tokens = terminalContext(terminal)?.usedTokens;
    if (tokens !== undefined && tokens < compactions.settings.minTokens) return;
    if (continued.activity !== 'idle' || !(await terminal.process.atPrompt())) return false;
    if (
      !stillDue() ||
      closing ||
      terminals.get(terminal.sessionId) !== terminal ||
      continued.elsewhere
    )
      return;
    if (continued.activity !== 'idle') return false;
    record(
      terminal.sessionId,
      terminal.id,
      {
        type: 'native.notice',
        text: phrase('service:notice.cacheExpiring', {
          count: Math.floor((Date.now() - turn.endedAt) / 60_000),
        }),
      },
      { untold: true },
    );
    await terminal.process.submit('/compact');
  }
  // Records what has arrived of the output the run is in the middle of.
  function settle(run: Run) {
    const open = run.open;
    if (!open) return;
    run.open = undefined;
    record(run.sessionId, run.id, open, { untold: run.unasked });
  }
  function emit(run: Run, payload: EventPayload) {
    // A background task's word of itself is for whoever is watching now.
    if (payload.type === 'native.progress') {
      broadcast(
        { type: 'session.fragment', sessionId: run.sessionId, runId: run.id, payload },
        run.sessionId,
      );
      return;
    }
    if (isFragment(payload)) {
      if (run.open && !continues(run.open, payload)) settle(run);
      run.open = run.open ? { ...run.open, text: run.open.text + payload.text } : payload;
      broadcast(
        { type: 'session.fragment', sessionId: run.sessionId, runId: run.id, payload },
        run.sessionId,
      );
      // Very long output is recorded a part at a time, so that what is held here stays small.
      if (run.open.text.length >= OPEN_LIMIT) settle(run);
      return;
    }
    settle(run);
    if (payload.type === 'native.session' && pool) {
      const account = pool.get(store.get(run.sessionId).session.accountId ?? 'default');
      payload = { ...payload, accountId: account.id, accountName: account.name };
    }
    record(run.sessionId, run.id, payload, { untold: run.unasked });
    if (payload.type === 'native.session') store.handoffSubmitted(run.sessionId);
    if (payload.type === 'native.title') retitled(run.sessionId, payload.title);
    if (payload.type === 'native.compact') store.compacted(run.sessionId);
    if (payload.type === 'native.mode')
      broadcast({
        type: 'session.updated',
        session: store.adoptMode(run.sessionId, payload.permissionMode),
      });
    if (payload.type === 'run.status' || payload.type === 'native.goal') updated(run.sessionId);
  }
  // The session takes the title its CLI gives it only while its title is automatic: a rename of the user's stays.
  function retitled(sessionId: string, title: string) {
    if (!store.get(sessionId).session.autoTitle) return;
    broadcast({ type: 'session.updated', session: store.renameNative(sessionId, title) });
  }
  // The CLI reports its model requests a moment after the turn ends. Wait for as many as the turn made, then
  // record what they add up to; whatever has not come by then is left out and the figures are marked partial.
  async function turnStats(
    run: Run,
    turn: {
      messageId?: string;
      startedAt: number;
      endedAt: number;
      requests: number;
      outputTokens: number;
      promptIds: string[];
      background: boolean;
    },
    nativeId: string,
  ) {
    // Complete once every request of the main loop is there and the records add up to the output the CLI counted for the
    // turn, which includes its subagents. Subagent records must not stand in for a main request that is still on its way.
    const complete = (stats: { mainRequests: number; outputTokens: number }) =>
      stats.mainRequests >= turn.requests && stats.outputTokens >= turn.outputTokens;
    let stats = usage.turnStats(nativeId, turn);
    // Without a count of requests to wait for, give the usual export delay one chance.
    for (let waited = 0; waited < 8000; waited += 500) {
      if (turn.requests ? complete(stats) : waited >= 3000) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
      stats = usage.turnStats(nativeId, turn);
    }
    const { mainRequests, ...figures } = stats;
    if (figures.requests)
      emit(run, {
        type: 'turn.stats',
        messageId: turn.messageId,
        ...figures,
        partial: turn.background || !complete(stats),
      });
  }
  function finish(run: Run, status: 'completed' | 'cancelled' | 'failed', reason?: Words) {
    if (runs.get(run.sessionId) !== run) return;
    run.input?.close();
    if (run.toolId && !run.toolFinished) {
      const { message: output, phrase: note } = said(phrase('service:simulation.toolSkipped'));
      emit(run, {
        type: 'tool.result',
        toolId: run.toolId,
        status: 'cancelled',
        output,
        phrase: note,
        exitCode: null,
      });
    }
    subagents.finish(run.sessionId, status === 'cancelled' ? 'stopped' : 'unknown');
    emit(run, { type: 'run.status', status, reason, connectionId: run.connectionId });
    runs.delete(run.sessionId);
    publishPool();
    run.controller.abort();
    run.decide?.(false);
    for (const decide of run.approvals.values()) decide(false);
    run.approvals.clear();
    if (status !== 'completed' || run.cancelReason)
      pauseQueue(run.sessionId, '任务已停止或失败，请确认后继续队列。');
    else queueMicrotask(() => drainQueue(run.sessionId));
    // What Claude remembered may have filled the index of a memory projects share (`Project.memory.overfull`).
    announceProjects();
  }
  // A native run ends through its own adapter, which reports what is known about in-flight tools first.
  function cancel(run: Run, reason: Words) {
    if (!options.claude) {
      finish(run, 'cancelled', reason);
      return;
    }
    run.cancelReason = reason;
    end(run);
  }
  // The user's stop, as the CLI's Esc: the turn under way stops, and what was sent meanwhile goes on (see
  // `controls.interrupt`). A run that only waits on its background tasks has no turn to stop, and ends with them;
  // so does one whose CLI does not take the request.
  function stopTurn(run: Run, reason: Words) {
    // Pending input may continue in the CLI and finish successfully. The ordinary queue
    // must still wait for an explicit resume, just as when stopping without pending input.
    pauseQueue(run.sessionId, textOf(phrase('service:queue.pausedAfterStop')));
    const interrupt = run.controls.interrupt;
    if (
      !options.claude ||
      !interrupt ||
      store.get(run.sessionId).session.activeRun?.waiting === 'background'
    ) {
      cancel(run, reason);
      return;
    }
    run.cancelReason = reason;
    for (const decide of run.approvals.values()) decide(false);
    run.approvals.clear();
    void interrupt().catch(() => {
      if (runs.get(run.sessionId) === run) end(run);
    });
  }
  // The adapter closes the input itself: before that the CLI is told to drop its work (see `dropWork`).
  function end(run: Run) {
    run.controller.abort();
    for (const decide of run.approvals.values()) decide(false);
    run.approvals.clear();
  }
  function nativeRoot(sessionId: string) {
    return store.get(sessionId).session.nativeRoot ?? sessionId;
  }
  function sessionMcpInjection(deviceId: string, sessionId: string, projectPath: string) {
    const seat = seats.get(deviceId);
    const registered = sessionMcps.get(sessionId);
    const registrar = registered && seats.get(registered.deviceId)?.door;
    return resolveSessionMcp({
      deviceId,
      serverDeviceId: serverDevice.id,
      door: seat?.door,
      getDeviceKey: () => store.mcpKey(seat!.place),
      registration:
        registered && registrar?.sessionMcp
          ? { ...registered, mcpPort: registrar.mcpPort }
          : undefined,
      projectPath,
      sessionId,
    });
  }
  function resumesAfterQuota(run: Run) {
    return projectQuota.enabled(run.device, store.get(run.sessionId).session.projectPath);
  }
  // The CLI has exited before this timer is armed; no process or tool is replayed while waiting.
  async function waitForQuotaReset(run: Run, resetsAt: string | undefined) {
    const reset = Date.parse(resetsAt ?? '');
    // A stale rejection must not create a tight loop of billable requests.
    const deadline = reset > Date.now() ? reset + 1000 : Date.now() + 30_000;
    run.quotaWaiting = true;
    run.quotaDeadline = {
      accountId: store.get(run.sessionId).session.accountId ?? 'default',
      at: deadline,
    };
    publishPool();
    emit(run, {
      type: 'native.notice',
      text: `等待额度重置（${new Date(deadline).toISOString()}），随后自动发送 continue。`,
    });
    try {
      while (Date.now() < deadline && resumesAfterQuota(run) && !run.controller.signal.aborted) {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            run.controller.signal.removeEventListener('abort', done);
            run.wakeQuota = undefined;
            resolve();
          };
          const timer = setTimeout(done, Math.min(deadline - Date.now(), 30_000));
          run.wakeQuota = done;
          run.controller.signal.addEventListener('abort', done, { once: true });
          if (run.controller.signal.aborted) done();
        });
      }
      return resumesAfterQuota(run) && !run.controller.signal.aborted;
    } finally {
      run.quotaWaiting = false;
      run.quotaDeadline = undefined;
      publishPool();
    }
  }
  async function native(run: Run) {
    try {
      while (!run.controller.signal.aborted) {
        const { session } = store.get(run.sessionId);
        const hadGoal = session.goal?.status === 'active';
        const accountId = session.accountId ?? 'default';
        const claude =
          accountId === 'default'
            ? withCredential(pool!.options(accountId))
            : pool!.options(accountId);
        run.nativeId = session.nativeSessionId ?? session.id;
        const door = seats.get(run.device)?.door?.ssh;
        const own = run.device !== serverDevice.id;
        const ssh = !own
          ? sessionSsh(store.directory, run.sessionId, undefined)
          : door
            ? sessionSsh(store.directory, run.sessionId, door, run.device)
            : {
                configPath: join(sessionSshPath(store.directory, run.sessionId), 'config'),
                bin: join(sessionSshPath(store.directory, run.sessionId), 'bin'),
              };
        const said = store.promptValues(run.sessionId);
        const memory = store.memoryOf(session);
        const mcp = own ? sessionMcpInjection(run.device, session.id, said.projectPath) : undefined;
        if (!mcp) mcpFailureNotified.delete(run.sessionId);
        const onMcpFailed = (failed: string[]) => {
          const notice = trackMcpFailures(mcpFailureNotified, run.sessionId, failed);
          if (notice)
            emit(run, {
              type: 'native.notice',
              text: phrase('service:notice.mcpFailed', { names: notice }),
            });
        };
        let quota: Extract<EventPayload, { type: 'run.error' }> | undefined;
        const status = await runClaude(claude, {
          agent: (change) => subagents.change(run.sessionId, change),
          sessionId: run.sessionId,
          nativeSessionId: run.nativeId,
          stopAtQuota: () => pool!.settings.enabled || resumesAfterQuota(run),
          nativeRoot: session.nativeRoot ?? session.id,
          projectPath: said.projectPath,
          ...(memory ? { memory } : {}),
          ...(own ? { execution: said.execution } : {}),
          ...(mcp
            ? {
                mcpServers: mcp.servers,
                mcpDisplayNames: mcp.displayNames,
                ...(mcp.deviceKey
                  ? {
                      mcpPrompt: {
                        deviceKey: mcp.deviceKey,
                        deviceName: spokenOf(seats.get(run.device)?.place ?? session.device),
                      },
                    }
                  : {}),
              }
            : {}),
          ...(own ? { onMcpFailed, onMcpReady: () => refreshRunMcp(run) } : {}),
          permissionMode: session.permissionMode,
          model: session.model,
          effort: session.effort,
          goal: session.goal,
          goalContinuation: run.goalContinuation,
          continuationContext: store.continuationContext(
            run.sessionId,
            !store.hasNativeContext(run.sessionId) && session.goal?.status === 'active'
              ? run.input!.firstText()
              : undefined,
          ),
          input: run.input!,
          controls: run.controls,
          waiting: (background) =>
            emit(run, {
              type: 'run.status',
              status: 'running',
              connectionId: run.connectionId,
              ...(background ? { waiting: 'background' as const } : {}),
            }),
          turnEnded: (turn) => {
            // The account may rotate before this queued report starts.
            const nativeId = run.nativeId ?? run.sessionId;
            track(run.stats(() => turnStats(run, turn, nativeId)));
          },
          dataDir: store.directory,
          resume: store.hasNativeContext(run.sessionId),
          title: givenTitle(session),
          signal: run.controller.signal,
          ssh,
          emit: (event) => {
            if (
              event.type === 'run.error' &&
              (event.code === 'quota_five_hour' || event.code === 'quota_weekly')
            )
              quota = event;
            emit(run, event);
          },
          approve: (toolId, waiting, why, timed) => {
            if (run.controller.signal.aborted) return Promise.resolve({ allowed: false });
            const times = timed ? run.countdowns.capped() : undefined;
            if (times !== undefined) return Promise.resolve({ allowed: false, expired: { times } });
            const approvalId = randomUUID();
            if (waiting === 'question') run.questions.add(approvalId);
            if (waiting === 'plan') run.plans.add(approvalId);
            return new Promise((resolve) => {
              run.approvals.set(approvalId, (allowed, answers, unanswered, plan, expired) => {
                run.countdowns.stop(approvalId);
                run.questions.delete(approvalId);
                run.plans.delete(approvalId);
                emit(run, {
                  type: 'approval.resolved',
                  approvalId,
                  allowed,
                  ...planned(allowed, plan),
                  ...(expired ? { expired: true } : {}),
                });
                resolve({
                  allowed,
                  answers,
                  unanswered,
                  plan,
                  ...(expired ? { expired: {} } : {}),
                });
              });
              const deadline = timed
                ? run.countdowns.start(approvalId, () =>
                    answerApproval(
                      run,
                      approvalId,
                      false,
                      undefined,
                      undefined,
                      undefined,
                      undefined,
                      true,
                    ),
                  )
                : undefined;
              emit(run, {
                type: 'approval.requested',
                approvalId,
                toolId,
                ...why,
                ...(deadline ? { deadline: new Date(deadline).toISOString() } : {}),
              });
              emit(run, {
                type: 'run.status',
                status: 'awaiting_approval',
                connectionId: run.connectionId,
                waiting: waiting === 'plan' ? 'approval' : waiting,
              });
            });
          },
        });
        const events = store.runEvents(run.sessionId, run.id);
        if (quota) {
          pool!.block(
            accountId,
            quota.resetsAt,
            quota.code === 'quota_weekly' ? 'seven_day' : 'five_hour',
          );
          publishPool();
        }
        const blocked = handoffBlockReason(events, run.id);
        const goalEnded =
          (hadGoal || run.goalIntent) && store.get(run.sessionId).session.goal?.status !== 'active';
        if (
          run.compacting ||
          status !== 'failed' ||
          run.controller.signal.aborted ||
          (!pool!.settings.enabled && !resumesAfterQuota(run)) ||
          !quota ||
          goalEnded ||
          blocked
        ) {
          if (status === 'failed' && quota && !run.controller.signal.aborted && !run.compacting)
            emit(run, {
              type: 'native.notice',
              text: goalEnded
                ? '目标已结束或暂停，不再自动续跑。'
                : !pool!.settings.enabled && !resumesAfterQuota(run)
                  ? '自动接力未开启。开启账号池自动接力后，可手动继续当前任务。'
                  : `自动接力已暂停：${blocked}`,
            });
          if (status === 'failed' && !quota && !run.compacting)
            pool!.update(accountId, { error: '本次运行异常，请检测账号后再参与自动调度' });
          finish(run, status, run.cancelReason);
          return;
        }
        run.attempted ??= new Set();
        run.attempted.add(accountId);
        publishPool();
        if (pool!.settings.enabled) await refreshFor(run);
        let next = pool!.settings.enabled
          ? orderedAccounts(pool!.snapshot(), [...run.attempted, ...pool!.locked])[0]
          : undefined;
        let resumedAfterReset = false;
        let announcedProjectWait = false;
        if (!next && !resumesAfterQuota(run))
          emit(run, {
            type: 'native.notice',
            text: '账号池暂时没有可用额度，任务已暂停；服务端会检测额度恢复后继续。可以随时停止。',
          });
        while (
          !next &&
          !run.controller.signal.aborted &&
          (pool!.settings.enabled || resumesAfterQuota(run))
        ) {
          if (resumesAfterQuota(run) && !pool!.settings.enabled) {
            const reset = nextAccountReset([pool!.get(accountId)]);
            const resetsAt = reset ? new Date(reset.at).toISOString() : undefined;
            if (!(await waitForQuotaReset(run, resetsAt))) {
              finish(run, 'cancelled', run.cancelReason ?? '已取消额度重置后自动继续。');
              return;
            }
            await refreshFor(run);
            const account = pool!.get(accountId);
            if (!account.enabled || account.loggedIn !== true || pool!.locked.has(accountId)) {
              finish(run, 'failed', '账号已停用或未登录，请手动继续。');
              return;
            }
            if (!availableAccount(account)) continue;
            next = account;
            resumedAfterReset = true;
            break;
          }
          run.quotaWaiting = true;
          const reset = nextAccountReset(pool!.accounts, [...pool!.locked]);
          publishPool();
          const projectWait = resumesAfterQuota(run);
          if (projectWait && !announcedProjectWait) {
            announcedProjectWait = true;
            emit(run, {
              type: 'native.notice',
              text: '等待最早可用账号重置，随后自动发送 continue。',
            });
          }
          await new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(timer);
              run.controller.signal.removeEventListener('abort', done);
              run.wakeQuota = undefined;
              resolve();
            };
            const remaining = reset ? reset.at + 1000 - Date.now() : 30_000;
            const timer = setTimeout(done, remaining > 0 ? Math.min(remaining, 30_000) : 30_000);
            run.wakeQuota = done;
            run.controller.signal.addEventListener('abort', done, { once: true });
            if (run.controller.signal.aborted) done();
          });
          if (run.controller.signal.aborted) break;
          if (projectWait && !resumesAfterQuota(run)) {
            finish(run, 'cancelled', '已取消额度重置后自动继续。');
            return;
          }
          if (resumesAfterQuota(run) && !pool!.settings.enabled) continue;
          if (pool!.settings.enabled) {
            await refreshFor(run);
            next = orderedAccounts(pool!.snapshot(), [...pool!.locked])[0];
            resumedAfterReset = !!next;
          }
        }
        run.quotaWaiting = false;
        publishPool();
        if (
          !next ||
          run.controller.signal.aborted ||
          (run.device !== serverDevice.id && !seats.get(run.device)?.door?.ssh) ||
          (!pool!.settings.enabled && !resumedAfterReset)
        ) {
          finish(
            run,
            run.controller.signal.aborted ? 'cancelled' : 'failed',
            run.cancelReason ?? '账号池续接已暂停。',
          );
          return;
        }
        const source = pool!.get(accountId).name;
        const selected = store.selectAccount(run.sessionId, next.id);
        emit(run, {
          type: 'native.notice',
          text:
            next.id === accountId
              ? resumedAfterReset
                ? `已到额度重置时间，向 ${next.name} 的原会话发送 continue。`
                : `账号 ${next.name} 的额度已恢复，继续原生会话。`
              : `账号池续接：${source} → ${next.name}。本机项目和当前会话保留，使用最近对话与任务进度继续。`,
        });
        updated(run.sessionId);
        const messageId = randomUUID();
        const prompt =
          next.id !== accountId
            ? `${poolHandoff(store.history(run.sessionId, randomUUID(), 0).events)}\n\ncontinue`
            : resumedAfterReset
              ? 'continue'
              : CONTINUE;
        run.input = new NativeInput(selected.nativeSessionId ?? selected.id, (event) =>
          emit(run, event),
        );
        emit(run, {
          type: 'message.user',
          messageId,
          text: 'continue',
          scenario: 'chat',
          continued: true,
        });
        run.input.submit(messageId, prompt);
        run.goalContinuation = true;
      }
      finish(run, 'cancelled', run.cancelReason);
    } catch (error) {
      logFailure(`native run ${run.sessionId}`, error);
      emit(run, {
        type: 'run.error',
        code: 'native_adapter_failed',
        ...said(phrase('service:run.adapterFailed')),
      });
      finish(run, run.controller.signal.aborted ? 'cancelled' : 'failed', run.cancelReason);
    }
  }

  async function publishAccount(target?: Peer, notice?: Words) {
    const { accountStatus, savedTokenMalformed } = await import('./native-account.ts');
    const state: AccountState = {
      ...(await accountStatus(options.claude!.executable, options.claude!.environment)),
      login: login?.url ? { url: login.url, method: login.process.method } : null,
      notice:
        notice ??
        (savedTokenMalformed() ? phrase('service:account.savedTokenMalformed') : undefined),
      ...credentialState(store.directory),
    };
    if (pool)
      pool.update('default', {
        loggedIn: state.loggedIn,
        email: state.email,
        subscriptionType: state.subscriptionType,
        authMethod: state.authMethod,
      });
    if (target) send(target, { type: 'account.state', ...state });
    else broadcast({ type: 'account.state', ...state });
    publishPool();
  }
  async function account(peer: Peer, command: CommandOf<`account.${string}` & Command['type']>) {
    if (!options.claude)
      throw new DomainError('native_unavailable', phrase('service:simulation.noAccount'));
    if (command.type === 'account.status') {
      if (pool?.locked.has('default')) return;
      await publishAccount(peer);
      return;
    }
    if (poolLogins.has('default'))
      throw new DomainError('login_active', '原有账号正在账号池页面登录，请在那里完成。');
    if (command.type === 'account.code') {
      if (!login?.url)
        throw new DomainError('login_inactive', phrase('service:account.loginEnded'));
      // The token is shown to whoever finished the sign-in, which may be a later connection than the one that began it.
      login.owner = peer;
      login.process.submit(command.code);
      return;
    }
    if (command.type === 'account.cancel') {
      login?.process.cancel();
      return;
    }
    // Which credential is used is read as each CLI starts, so these do not wait for runs and terminals to end: those
    // going on keep the credential they started with.
    if (
      command.type === 'account.apiKey' ||
      command.type === 'account.apiKey.remove' ||
      command.type === 'account.use'
    ) {
      const before = readCredentials(store.directory).use;
      try {
        if (command.type === 'account.apiKey') saveApiKey(store.directory, command.key);
        else if (command.type === 'account.apiKey.remove') removeApiKey(store.directory);
        else useCredential(store.directory, command.use);
      } catch (error) {
        if (error instanceof DomainError) throw error;
        throw new DomainError(
          'credential_save_failed',
          phrase('service:account.apiKeySaveFailed', { detail: wordsOf(error) }),
        );
      }
      // The quota is the subscription's; an API key has none.
      await publishAccount();
      return;
    }
    if (
      terminals.size ||
      runs.size ||
      mutations.size ||
      forkReaders.size ||
      pool?.refreshing ||
      pool?.locked.has('default')
    )
      throw new DomainError('native_busy', phrase('service:account.busy'));
    const { NativeLogin, accountLogout, checkSetupToken, configureSetupToken } =
      await import('./native-account.ts');
    if (command.type === 'account.token') {
      if (login) throw new DomainError('login_active', phrase('service:account.cancelLoginFirst'));
      checkSetupToken(command.token);
      try {
        configureSetupToken(
          command.token,
          settingsPath(options.claude.environment?.CLAUDE_CONFIG_DIR),
        );
      } catch (error) {
        throw new DomainError(
          'token_save_failed',
          phrase('service:account.tokenSaveFailed', { detail: wordsOf(error) }),
        );
      }
      quotas.clear(settingsPath(options.claude?.environment?.CLAUDE_CONFIG_DIR));
      await publishAccount();
      return;
    }
    if (command.type === 'account.logout') {
      login?.process.cancel();
      try {
        await logoutAccount('default');
      } catch (error) {
        logFailure('account logout', error);
        throw new DomainError(
          'logout_failed',
          phrase('service:account.logoutFailed', { detail: wordsOf(error) }),
        );
      }
      quotas.clear(settingsPath(options.claude?.environment?.CLAUDE_CONFIG_DIR));
      await publishAccount();
      return;
    }
    if (!login) {
      const current: Login = {
        owner: peer,
        process: new NativeLogin(
          options.claude.executable,
          (succeeded, token) => {
            if (login === current) login = undefined;
            if (closing) return;
            let notice = succeeded || current.process.cancelled ? undefined : current.process.error;
            if (succeeded && token && !current.process.cancelled) {
              try {
                configureSetupToken(
                  token,
                  settingsPath(options.claude?.environment?.CLAUDE_CONFIG_DIR),
                );
                quotas.clear(settingsPath(options.claude?.environment?.CLAUDE_CONFIG_DIR));
              } catch (error) {
                succeeded = false;
                notice = phrase('service:account.tokenNotSaved', { detail: wordsOf(error) });
              }
              send(current.owner, {
                type: 'account.token.created',
                token,
                saved: succeeded,
                error: notice && textOf(notice),
              });
            }
            if (succeeded) completeOnboarding(options.claude?.environment?.CLAUDE_CONFIG_DIR);
            track(publishAccount(undefined, notice).catch(() => {}));
          },
          (text) => {
            if (closing || login !== current) return;
            track(publishAccount(undefined, text).catch(() => {}));
          },
          {
            method: command.type === 'account.login' ? command.method : undefined,
            environment: options.claude.environment,
          },
        ),
      };
      login = current;
      try {
        current.url = await current.process.url;
      } catch (error) {
        logFailure('account login', error);
        throw new DomainError('login_failed', wordsOf(error));
      }
    }
    await publishAccount();
  }

  // Starts the CLI without a prompt to read its account, model and quota state.
  async function readStatus(peer: Peer, command: CommandOf<'session.status'>) {
    if (!options.claude)
      throw new DomainError('native_unavailable', phrase('service:simulation.noAccountState'));
    // An API key has no plan quota to read.
    const quota = command.quota && readCredentials(store.directory).use !== 'api-key';
    // Whoever asked for the quota is told why none came. What was read all the same, the service has taken in by then.
    const answer = (unread?: Phrase) => {
      if (quota && unread) throw new DomainError('quota_unread', unread);
    };
    // During a run its own CLI answers, so quota can be reread without waiting for the turn to end.
    const active =
      runs.get(command.sessionId) ??
      [...runs.values()].find(
        (run) =>
          run.controls.refresh &&
          (store.get(run.sessionId).session.accountId ?? 'default') ===
            (store.get(command.sessionId).session.accountId ?? 'default'),
      );
    if (active?.controls.refresh && !mutations.size) {
      answer(await active.controls.refresh(quota));
      return;
    }
    // A terminal's session is read by a CLI of its own that does not take it up (its figures stay as they were).
    if (runs.size || mutations.size)
      throw new DomainError('native_busy', phrase('service:account.statusAfterRun'));
    const resume = !terminals.has(command.sessionId);
    const last = resume ? null : store.lastMetrics(command.sessionId);
    mutations.set(command.sessionId, 'status');
    const controller = new AbortController();
    const closed = () => controller.abort();
    peer.socket.once('close', closed);
    try {
      const { events, unread } = await readNativeStatus(
        pool!.options(store.get(command.sessionId).session.accountId ?? 'default'),
        store.directory,
        nativeRoot(command.sessionId),
        store.get(command.sessionId).session.nativeSessionId ?? command.sessionId,
        controller.signal,
        { asked: quota, previous: store.lastMetrics(command.sessionId)?.usage, resume },
      );
      for (const read of events) {
        const payload: EventPayload =
          resume || read.type !== 'native.metrics'
            ? read
            : { ...read, context: last?.context ?? null, usage: last?.usage ?? null };
        const event = record(command.sessionId, command.requestId, payload, { untold: true });
        if (!peer.subscriptions.has(command.sessionId))
          send(peer, { type: 'session.event', event });
      }
      updated(command.sessionId);
      answer(unread);
    } finally {
      peer.socket.removeListener('close', closed);
      mutations.delete(command.sessionId);
    }
  }
  // Any connection ends it, as any stops a run: a terminal left open on one computer would hold the session from the
  // rest. It answers once the terminal's turns are recorded, for the session to be taken up at once; one that ended
  // already, by another hand meanwhile, is done.
  async function closeTerminal(peer: Peer, command: CommandOf<'terminal.close'>) {
    const terminal = terminals.get(command.sessionId);
    if (!terminal || terminal.id !== command.terminalId) return;
    if (terminal.owner !== peer) terminal.closedBy ??= peer;
    await terminal.process?.close();
  }
  // A window's message to the CLI of the terminal holding the session. Not while the CLI waits on a choice, which the
  // text would answer. A command after a slash is the CLI's, as typed there. A message begun with `!` is a message:
  // the CLI would run the rest as a shell command at once, unasked, which no one sending from elsewhere means; begun
  // with a space, it is not (CLI 2.1.321).
  async function sendToTerminal(command: CommandOf<'terminal.send'>) {
    const terminal = terminals.get(command.sessionId);
    if (!terminal?.process || terminal.id !== command.terminalId)
      throw new DomainError('terminal_inactive', phrase('service:terminal.ended'));
    if (terminal.continued.activity === 'waiting')
      throw new DomainError('terminal_waiting', phrase('service:terminal.waiting'));
    if ((await terminal.process.atPrompt()) === false)
      throw new DomainError('terminal_unready', phrase('service:terminal.unready'));
    await terminal.process.submit(command.text.startsWith('!') ? ` ${command.text}` : command.text);
  }
  // The terminal occupies its session like a run does, so other connections see it as busy.
  async function openTerminal(peer: Peer, command: CommandOf<'terminal.open'>, session: Session) {
    if (!options.claude)
      throw new DomainError('native_unavailable', phrase('service:simulation.noTerminal'));
    const running = terminals.get(command.sessionId);
    // A ccdt back from a lost connection shows its terminal again, and does not take the session up anew once it ended.
    if (command.terminalId && running?.id !== command.terminalId)
      throw new DomainError('terminal_inactive', phrase('service:terminal.ended'));
    if (running?.process) return attachTerminal(peer, running, command);
    if (terminals.has(command.sessionId) || runs.has(command.sessionId) || mutations.size)
      throw new DomainError('native_busy', phrase('service:terminal.busy'));
    const device = target(peer, session);
    const ssh = seats.get(device)?.door?.ssh;
    if (!ssh && device !== serverDevice.id)
      throw new DomainError('execution_offline', phrase('service:device.notReadyShort'));
    room();
    // A terminal resumes this account's native conversation, even if priority has changed.
    const currentAccount = session.accountId ?? 'default';
    const selectedAccount = store.hasNativeContext(session.id)
      ? pool!.get(currentAccount)
      : pool!.choose(session.accountId);
    if (!selectedAccount.enabled || selectedAccount.loggedIn === false)
      throw new DomainError(
        'account_unavailable',
        '此会话的账号已停用或未登录，请先在账号池处理。',
      );
    if (poolLogins.has(selectedAccount.id) || (selectedAccount.id === 'default' && login))
      throw new DomainError('login_active', '请先完成此账号的登录。');
    session = store.selectAccount(session.id, selectedAccount.id);
    const id = randomUUID();
    const directory = join(store.directory, 'terminals');
    const current: Terminal = {
      id,
      sessionId: command.sessionId,
      owner: peer,
      device,
      nativeId: session.nativeSessionId ?? session.id,
      continued: {
        follow: new TerminalFollow(
          session.nativeSessionId ?? session.id,
          (payload, at) => terminalEvent(current, payload, at),
          () => {
            const accountId = store.get(current.sessionId).session.accountId ?? 'default';
            const claude = pool!.options(accountId);
            return nativeStore(claude, 'messages', current.nativeId, {
              dir: nativeDirectory(store.directory, nativeRoot(current.sessionId)),
              includeSystemMessages: true,
            });
          },
          () =>
            pool!.accounts.find(
              (account) =>
                account.id === (store.get(current.sessionId).session.accountId ?? 'default'),
            )?.name,
        ),
        stops: [],
        settingsPath: join(directory, `${id}.json`),
        hooksPath: join(directory, `${id}.hooks`),
        statusPath: join(directory, `${id}.status`),
        offset: 0,
        heard: Promise.resolve(),
        activity: 'idle',
        childWaits: new Set(),
        at: new Date().toISOString(),
        connectionId: peer.id,
        holder: peerName(peer),
      },
    };
    // Opening a terminal need not produce a new turn. Keep the previous cache deadline, allowing
    // the CLI its own chance first. A rejected open must not cancel the window's timer.
    terminals.set(current.sessionId, current);
    try {
      if (compactions.settings.enabled) armCompaction(current.sessionId);
      const { NativeTerminal, terminalArguments, terminalEnvironment } =
        await import('./native-terminal.ts');
      const accountId = session.accountId ?? 'default';
      const claude =
        accountId === 'default'
          ? withCredential(pool!.options(accountId))
          : pool!.options(accountId);
      const cwd = prepareNativeDirectory(claude, store.directory, nativeRoot(session.id));
      const resume = !!(await nativeStore(claude, 'info', current.nativeId, { dir: cwd }));
      const messages = await nativeStore(claude, 'messages', current.nativeId, {
        dir: cwd,
        includeSystemMessages: true,
      }).catch(() => []);
      // A record of the session with nothing in it, which a terminal that ended without a word left when it could
      // not clear it away (see the end below), makes the CLI refuse the session's ID as one in use.
      if (!resume && !messages.length)
        await nativeStore(claude, 'delete', current.nativeId, { dir: cwd }).catch(() => {});
      current.continued.follow.start(messages);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const execution =
        device !== serverDevice.id
          ? store.execution(session.device?.id, platformOf(session.device))
          : undefined;
      const memory = store.memoryOf(session);
      terminalSettings(
        current.continued.settingsPath,
        current.continued.hooksPath,
        claude.settingsPath,
        current.continued.statusPath,
        settingsPath(claude.environment?.CLAUDE_CONFIG_DIR),
        compactions.settings,
        autoModeRules(session.projectPath, execution, cwd),
        execution ? session.projectPath : undefined,
        options.claude.help,
        memory?.directory,
        claude.settings,
      );
      const mcp = sessionMcpInjection(device, session.id, session.projectPath);
      if (mcp) {
        const mcpConfigPath = join(directory, `${id}.mcp.json`);
        if (writeTerminalMcpConfig(mcpConfigPath, mcp.servers))
          current.continued.mcpConfigPath = mcpConfigPath;
      }
      if (closing || peer.socket.readyState !== WebSocket.OPEN)
        throw new Error('Connection closed');
      completeOnboarding(claude.environment?.CLAUDE_CONFIG_DIR);
      const reach = ssh
        ? sessionSsh(store.directory, session.id, ssh, session.device?.id)
        : undefined;
      current.process = new NativeTerminal(
        claude.executable,
        terminalArguments(claude, session, {
          resume,
          settingsPath: current.continued.settingsPath,
          ...(current.continued.mcpConfigPath
            ? {
                mcpConfigPath: current.continued.mcpConfigPath,
                mcpPrompt: mcp?.deviceKey
                  ? {
                      deviceKey: mcp.deviceKey,
                      deviceName: spokenOf(seats.get(device)?.place ?? session.device),
                    }
                  : undefined,
              }
            : {}),
          ...(execution ? { execution } : {}),
          ...(memory?.shared ? { memoryShared: true } : {}),
        }),
        {
          cwd: prepareNativeDirectory(claude, store.directory, nativeRoot(session.id)),
          cols: command.cols,
          rows: command.rows,
          env: terminalEnvironment(claude, process.env, reach),
          status: (activity) => void heardTerminal(current, false, activity),
          screen: {
            detached: () => {
              if (current.owner)
                send(current.owner, {
                  type: 'terminal.detached',
                  sessionId: current.sessionId,
                  terminalId: current.id,
                  reason: 'stalled',
                });
              detachTerminal(current);
            },
          },
        },
        (data, bytes) =>
          current.owner &&
          send(current.owner, {
            type: 'terminal.data',
            sessionId: current.sessionId,
            terminalId: current.id,
            data,
            bytes,
          }),
        async (exitCode) => {
          if (terminals.get(current.sessionId) !== current) return;
          clearTimeout(current.idle);
          const { hooksPath, mcpConfigPath, settingsPath, statusPath } = current.continued;
          for (const stop of current.continued.stops) stop();
          await heardTerminal(current, true);
          // A terminal that said nothing leaves no native session: its record, with nothing in it, would keep the
          // session's ID from a chat run or the next terminal, which the CLI refuses it to as one in use.
          if (current.continued.follow.empty)
            await nativeStore(claude, 'delete', current.nativeId, { dir: cwd }).catch(() => {});
          else
            record(
              current.sessionId,
              current.id,
              nativeContext(
                current.nativeId,
                await nativeStore(claude, 'info', current.nativeId, { dir: cwd }).catch(
                  () => undefined,
                ),
              ),
            );
          rmSync(settingsPath, { force: true });
          removeTerminalMcpConfig(mcpConfigPath);
          rmSync(hooksPath, { force: true });
          rmSync(statusPath, { force: true });
          // The windows hear of it as the session is updated.
          record(
            current.sessionId,
            current.id,
            { type: 'run.status', status: 'completed', surface: 'terminal', connectionId: peer.id },
            { quiet: true },
          );
          updated(current.sessionId);
          if (current.owner)
            send(current.owner, {
              type: 'terminal.closed',
              sessionId: current.sessionId,
              terminalId: current.id,
              exitCode,
              ...(current.closedBy && current.closedBy !== current.owner
                ? { by: actor(current.closedBy) }
                : {}),
            });
          subagents.finish(current.sessionId, 'stopped');
          terminals.delete(current.sessionId);
          // What the terminal's CLI did not compact before it ended is the service's again.
          if (compactions.settings.enabled) armCompaction(current.sessionId);
          // What was queued meanwhile waits for the user, who may have ended the terminal to stop.
          pauseQueue(current.sessionId, '终端已结束，请确认后继续队列。');
          announceProjects();
        },
      );
      record(
        command.sessionId,
        current.id,
        {
          type: 'run.status',
          status: 'running',
          surface: 'terminal',
          ...terminalDoes(current),
          connectionId: peer.id,
          holder: peerName(peer),
        },
        { quiet: true },
      );
      updated(command.sessionId);
      current.continued.stops.push(
        watchPath(current.continued.hooksPath, 500, () => hookChanged(current)),
        watchPath(current.continued.statusPath, 1000, () => terminalStatus(current)),
      );
      send(peer, { type: 'terminal.opened', sessionId: command.sessionId, terminalId: current.id });
    } catch (error) {
      logFailure(`terminal ${command.sessionId}`, error);
      await current.process?.close();
      if (!current.process) {
        rmSync(current.continued.settingsPath, { force: true });
        removeTerminalMcpConfig(current.continued.mcpConfigPath);
        rmSync(current.continued.hooksPath, { force: true });
        rmSync(current.continued.statusPath, { force: true });
      }
      if (terminals.get(current.sessionId) === current) {
        terminals.delete(current.sessionId);
        if (compactions.settings.enabled) armCompaction(current.sessionId);
        drainQueue(current.sessionId);
      }
      throw new DomainError('terminal_failed', phrase('service:terminal.startFailed'));
    }
  }
  // What a terminal's CLI is doing, as the session's events tell it.
  function terminalDoes({ continued: { activity, background } }: Terminal) {
    return {
      activity,
      ...(activity === 'idle' && background ? { waiting: 'background' as const } : {}),
    };
  }
  // Another look at a terminal that keeps running. The connection that showed it is told it no longer does.
  async function attachTerminal(
    peer: Peer,
    terminal: Terminal,
    command: CommandOf<'terminal.open'>,
  ) {
    const { sessionId, id: terminalId, continued } = terminal;
    if (terminal.owner && terminal.owner !== peer)
      send(terminal.owner, {
        type: 'terminal.detached',
        sessionId,
        terminalId,
        reason: 'taken',
        by: actor(peer),
      });
    terminal.owner = peer;
    terminal.focused = undefined;
    clearTimeout(terminal.idle);
    if (continued.connectionId !== peer.id) {
      continued.connectionId = peer.id;
      continued.holder = peerName(peer);
      record(
        sessionId,
        terminalId,
        {
          type: 'run.status',
          status: 'running',
          surface: 'terminal',
          ...terminalDoes(terminal),
          connectionId: peer.id,
          holder: peerName(peer),
        },
        { quiet: true },
      );
      updated(sessionId);
    }
    send(peer, { type: 'terminal.opened', sessionId, terminalId });
    await terminal.process!.attach(command.cols, command.rows);
  }
  // The connection that showed a terminal that continues its session was lost, or stopped taking its output. As
  // with a run, the CLI goes on for `graceMs`, for the client to come back and show it again; then it ends.
  function detachTerminal(terminal: Terminal) {
    terminal.owner = undefined;
    terminal.focused = undefined;
    terminal.process?.detach();
    clearTimeout(terminal.idle);
    if (closing || terminal.process?.closing || terminal.process?.exited) return;
    terminal.idle = setTimeout(() => {
      const task = terminal.process?.close();
      if (task) track(task);
    }, graceMs);
  }
  // What the hooks of a terminal that continues its session wrote since they were last read: the session shows what
  // its CLI is doing, and a turn that ended is settled once the record holds its end (see `turnWritten`). Reads go one
  // at a time, and the last, when the terminal `ended`, records what is left. `told` is what the CLI is doing as it
  // says so itself (see `programStatus`), or as a key that interrupts it implies; it holds when no hook came since. A
  // turn the user stops runs no hook, so its end is known only this way.
  function heardTerminal(terminal: Terminal, ended = false, told?: TerminalActivity) {
    const { continued } = terminal;
    const task = continued.heard
      .then(async () => {
        continued.hooksQueued = false;
        const { hooks, offset } = terminalHooks(continued.hooksPath, continued.offset);
        continued.offset = offset;
        const said: TerminalActivity[] = [];
        let parentHooks = false;
        let background = false;
        for (const hook of hooks) {
          if (!continued.elsewhere && hook.session_id === terminal.nativeId) {
            const agent = terminalAgent(hook);
            if (agent) subagents.change(terminal.sessionId, agent);
          }
          // Child hooks never supply the parent's transcript path or suppress its PTY status.
          if (
            hook.agent_id ||
            hook.hook_event_name === 'SubagentStart' ||
            hook.hook_event_name === 'SubagentStop'
          ) {
            const activity = childActivity(hook, continued.childWaits);
            if (activity) {
              parentHooks = true;
              said.push(activity);
            }
            continue;
          }
          parentHooks = true;
          if (typeof hook.session_id === 'string' && hook.session_id !== terminal.nativeId)
            continued.elsewhere = true;
          else if (!continued.follow.reader && typeof hook.transcript_path === 'string' && !ended)
            followRecord(terminal, hook.transcript_path);
          if (hook.hook_event_name === 'UserPromptSubmit' && !continued.elsewhere)
            continued.follow.submitted();
          const activity = terminalActivity(hook);
          if (activity) said.push(activity);
          if (activity) background = leavesTasks(hook);
        }
        if (told && !parentHooks) said.push(told);
        const stopped = told === 'idle' && !parentHooks && continued.activity !== 'idle';
        if (ended || stopped || (parentHooks && said.includes('idle'))) {
          continued.childWaits.clear();
          if (!ended) await turnWritten(terminal);
          await settleTerminal(terminal);
          terminalTurnEnded(terminal);
          await titleTerminal(terminal);
        }
        if (ended) return;
        const steps = activitySteps(continued.activity, said);
        if (!steps.length) return;
        for (const step of steps) {
          continued.activity = step;
          continued.background = background;
          record(terminal.sessionId, terminal.id, {
            type: 'run.status',
            status: 'running',
            surface: 'terminal',
            ...terminalDoes(terminal),
            connectionId: continued.connectionId,
            holder: continued.holder,
          });
        }
        updated(terminal.sessionId);
      })
      .catch(() => {});
    continued.heard = task;
    return task;
  }
  // The system tells of one change to a file several times: a read is asked for once until it begins.
  function hookChanged(terminal: Terminal) {
    if (terminal.continued.hooksQueued) return;
    terminal.continued.hooksQueued = true;
    void heardTerminal(terminal);
  }
  // The CLI's record of the session, read as the CLI writes it, from where it is when a hook names it: a turn shows
  // here part by part as it goes, a moment after the terminal (see `TerminalFollow`). Nothing the CLI writes before
  // its first hook is a turn's. Reads go one at a time, with those of the hooks.
  function followRecord(terminal: Terminal, path: string) {
    terminal.continued.follow.follow(path);
    terminal.continued.stops.push(watchPath(path, 1000, () => recordChanged(terminal)));
  }
  function recordChanged(terminal: Terminal) {
    const { continued } = terminal;
    continued.changed?.();
    if (continued.recordQueued) return;
    continued.recordQueued = true;
    continued.heard = continued.heard
      .then(() => {
        continued.recordQueued = false;
        continued.follow.take();
        // The CLI writes the end of a turn a moment after it says the turn is over.
        if (continued.activity === 'idle') terminalTurnEnded(terminal);
        // A title written just now (the CLI's own, a /rename) is the session's at once.
        if (continued.follow.reader?.named()) return titleTerminal(terminal);
      })
      .catch(() => {});
  }
  // The CLI writes a turn to its record as it says the turn is over, or a moment after. The turn is settled and its end
  // recorded once the record holds its end, for whoever follows it to read it whole; a turn whose end does not come
  // is waited for a while.
  async function turnWritten(terminal: Terminal) {
    const { continued } = terminal;
    const until = Date.now() + 3000;
    continued.follow.take();
    while (continued.follow.answering && Date.now() < until) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        continued.changed = resolve;
        timer = setTimeout(resolve, until - Date.now());
      });
      clearTimeout(timer);
      continued.changed = undefined;
      continued.follow.take();
    }
  }
  // Records what a terminal's CLI wrote, each at the time the CLI recorded it, after what was recorded of its turns
  // before and no later than now. What the terminal was doing is recorded as it happens, and does not move them: a
  // turn keeps the times it took.
  function terminalEvent(terminal: Terminal, payload: EventPayload, at?: string) {
    const { continued } = terminal;
    const now = new Date().toISOString();
    const time = at && !Number.isNaN(Date.parse(at)) ? new Date(at).toISOString() : now;
    continued.at = time < continued.at ? continued.at : time > now ? now : time;
    // What the terminal's CLI wrote in its own record is read back: the terminal's waits are told as they happen.
    record(terminal.sessionId, terminal.id, payload, { at: continued.at, untold: true });
  }
  // How full the context is, as the terminal's CLI last showed it in its status line.
  function terminalContext(terminal: Terminal) {
    try {
      return statusLineContext(
        JSON.parse(readFileSync(terminal.continued.statusPath, 'utf8')),
        readNativeSettings(
          settingsPath(
            pool!.options(store.get(terminal.sessionId).session.accountId ?? 'default').environment
              ?.CLAUDE_CONFIG_DIR,
          ),
        ).autoCompactWindow,
      );
    } catch {
      return null;
    }
  }
  // A terminal's turn is over, as a chat run's: the context it left and how long the cache it wrote lasts, from which
  // the session tells how long it has been idle (see idle.ts). A turn that asked the model nothing says nothing.
  function terminalTurnEnded(terminal: Terminal) {
    const ttl = terminal.continued.follow.transcript.cacheTtl();
    if (!ttl) return;
    const last = store.lastMetrics(terminal.sessionId);
    record(terminal.sessionId, terminal.id, {
      type: 'native.metrics',
      context: terminalContext(terminal) ?? last?.context ?? null,
      usage: last?.usage ?? null,
      cacheTtl: ttl,
    });
  }
  // What a terminal's CLI showed in its status line, each part where it belongs: the quota its replies carried, as a
  // chat run's stream would, goes to the account's (see `Quotas`); how full the context is goes to the session, as a
  // chat run's figures do during a turn.
  function terminalStatus(terminal: Terminal) {
    const { continued } = terminal;
    let windows;
    let context;
    try {
      const status: unknown = JSON.parse(readFileSync(continued.statusPath, 'utf8'));
      windows = statusLineQuota(status);
      context = statusLineContext(
        status,
        readNativeSettings(
          settingsPath(
            pool!.options(store.get(terminal.sessionId).session.accountId ?? 'default').environment
              ?.CLAUDE_CONFIG_DIR,
          ),
        ).autoCompactWindow,
      );
    } catch {
      return;
    }
    const heard = JSON.stringify(windows);
    if (windows.length && heard !== continued.quota) {
      continued.quota = heard;
      const claude = pool!.options(store.get(terminal.sessionId).session.accountId ?? 'default');
      quotas.observeTerminal(
        windows,
        Date.now(),
        settingsPath(claude.environment?.CLAUDE_CONFIG_DIR),
      );
    }
    const shown = context
      ? JSON.stringify([context.model, context.usedTokens, context.windowTokens])
      : undefined;
    if (!context || shown === continued.context) return;
    continued.context = shown;
    record(terminal.sessionId, terminal.id, {
      type: 'native.metrics',
      context,
      usage: store.lastMetrics(terminal.sessionId)?.usage ?? null,
    });
  }
  // The title the terminal's CLI gives the session, read from its record as a turn ends, as a chat run's is as the run
  // ends (see `terminalTitle`). Without it a session used only in a terminal keeps its placeholder title.
  async function titleTerminal(terminal: Terminal) {
    const { sessionId } = terminal;
    const { session } = store.get(sessionId);
    const info = await nativeStore(
      pool!.options(session.accountId ?? 'default'),
      'info',
      terminal.nativeId,
      { dir: nativeDirectory(store.directory, nativeRoot(sessionId)) },
    ).catch(() => undefined);
    // A name given with /rename in the terminal is the user's, as one given in a window is.
    const renamed = renamedInCli(session, info);
    const title = renamed ?? terminalTitle(session, info);
    if (!title) return;
    record(sessionId, terminal.id, title);
    if (renamed)
      broadcast({
        type: 'session.updated',
        session: store.renameNative(sessionId, title.title, true),
      });
    else retitled(sessionId, title.title);
  }
  // A turn the user interrupts runs no hook and leaves nothing in the CLI's record (CLI 2.1.293). A key that
  // interrupts it, typed while the CLI works, with no hook after it in a while, is taken for the end of the turn:
  // Esc and Ctrl+C, as they arrive plain or in the kitty keyboard protocol.
  function interruptingTerminal(terminal: Terminal, data: string) {
    const { continued } = terminal;
    if (continued.activity !== 'working' || !INTERRUPTS.has(data)) return;
    const { offset } = continued;
    setTimeout(() => {
      if (continued.activity === 'working' && continued.offset === offset)
        void heardTerminal(terminal, false, 'idle');
    }, 2000).unref();
  }
  // A turn of a terminal that continues its session ended, or the terminal did: what its CLI added to the native
  // session is settled in the session as the events of a chat run (see `TerminalFollow`). Moving on to another native
  // session, whose turns do not belong here, is told.
  async function settleTerminal(terminal: Terminal) {
    const { continued } = terminal;
    await continued.follow.settle(store.hasNativeContext(terminal.sessionId));
    if (continued.elsewhere && !continued.toldElsewhere) {
      continued.toldElsewhere = true;
      terminalEvent(terminal, {
        type: 'native.notice',
        text: phrase('service:notice.terminalSwitched'),
      });
    }
  }
  // Rename and delete change the native session first; the proxy record follows only when that succeeded.
  async function manageSession(
    command: CommandOf<'session.delete' | 'session.rename'>,
    session: Session,
  ) {
    if (session.activeRun)
      throw new DomainError('run_active', phrase('service:session.manageRunActive'));
    mutations.set(command.sessionId, 'session');
    try {
      if (options.claude) {
        const segments =
          command.type === 'session.delete'
            ? store.nativeSegments(session.id)
            : [
                {
                  id: session.nativeSessionId ?? session.id,
                  accountId: session.accountId ?? 'default',
                  root: nativeRoot(session.id),
                },
              ];
        for (const segment of segments) {
          // Removing an isolated account already deletes its native config/history directory.
          // Retained proxy segments still count toward usage, but have no native files to delete.
          if (
            command.type === 'session.delete' &&
            !pool!.accounts.some((account) => account.id === segment.accountId)
          )
            continue;
          const claude = pool!.options(segment.accountId);
          const nativeOptions = { dir: nativeDirectory(store.directory, segment.root) };
          if (!(await nativeStore(claude, 'info', segment.id, nativeOptions))) continue;
          if (command.type === 'session.delete')
            await nativeStore(claude, 'delete', segment.id, nativeOptions);
          else await nativeStore(claude, 'rename', segment.id, nativeOptions, command.title);
        }
      }
      if (command.type === 'session.delete') {
        store.delete(command.sessionId);
        mcpFailureNotified.delete(command.sessionId);
        sessionMcps.delete(command.sessionId);
        rmSync(sessionSshPath(store.directory, command.sessionId), {
          recursive: true,
          force: true,
        });
        broadcast({ type: 'session.deleted', sessionId: command.sessionId });
        for (const other of peers) other.subscriptions.delete(command.sessionId);
      } else {
        broadcast({
          type: 'session.updated',
          session: store.rename(command.sessionId, command.title),
        });
      }
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError('native_mutation_failed', phrase('service:session.updateFailed'));
    } finally {
      mutations.delete(command.sessionId);
    }
  }
  // A fork is the native session copied under a new ID, together with the proxy's record of it. The SDK cuts
  // a copy after a message and only knows the source's message IDs, so stopping before a message takes two
  // copies: one through that message, then one of it up to the entry before its last.
  async function fork(peer: Peer, command: CommandOf<'session.fork'>, session: Session) {
    // A terminal at rest between turns is copied as far as its turns go; its turns so far are recorded first.
    const terminal = terminals.get(command.sessionId);
    if (terminal?.continued.activity === 'idle') await terminal.continued.heard;
    else if (session.activeRun?.surface === 'terminal')
      throw new DomainError('run_active', phrase('service:session.forkRunActive'));
    const place = { device: deviceOf(peer), projectPath: command.projectPath };
    const existing = store.created(command.requestId);
    if (existing) return existing.id;
    const snapshot = {
      session: structuredClone(session),
      continuation: store.continuationContext(session.id),
    };
    const active = session.activeRun;
    if (active && options.claude) snapshot.session.accountId ??= 'default';
    const checkpoint = active ? store.forkCheckpoint(session.id, active.id) : undefined;
    let before = command.beforeMessageId
      ? store.forkPoint(command.sessionId, command.beforeMessageId)
      : checkpoint?.beforeSequence;
    // An explicit older edit point must not reach beyond the completed snapshot.
    if (checkpoint && before !== undefined) before = Math.min(before, checkpoint.beforeSequence);
    const boundary =
      checkpoint && before === checkpoint.beforeSequence
        ? checkpoint.beforeMessageId
        : command.beforeMessageId;
    const title = command.title ?? `${session.title.slice(0, 116)}（分叉）`;
    let id: string = randomUUID();
    let resumable = false;
    const readers = active ? forkReaders : mutations;
    if (active) forkReaders.add(command.sessionId);
    else mutations.set(command.sessionId, 'session');
    try {
      if (
        options.claude &&
        store.hasNativeContext(command.sessionId) &&
        (!checkpoint ||
          (before! > 1 && checkpoint.nativeSessionId === (session.nativeSessionId ?? session.id)))
      ) {
        const dir = nativeDirectory(store.directory, nativeRoot(command.sessionId));
        const claude = pool!.options(session.accountId ?? 'default');
        const nativeId = session.nativeSessionId ?? session.id;
        if (active) {
          // Read a fixed, persisted prefix. Never fork the growing tail or alter the running native session.
          const messages = await nativeStore(claude, 'messages', nativeId, { dir });
          const index = messages.findIndex((message) => message.uuid === boundary);
          if (index < 0)
            throw new DomainError(
              'fork_not_ready',
              '原生分叉节点尚未保存，请稍后重试；原任务仍在运行。',
            );
          const kept = messages[index - 1];
          if (kept) {
            id = (
              await nativeStore(claude, 'fork', nativeId, { dir, title, upToMessageId: kept.uuid })
            ).sessionId;
            resumable = true;
          }
        } else if (!command.beforeMessageId) {
          id = (await nativeStore(claude, 'fork', nativeId, { dir, title })).sessionId;
          resumable = true;
        } else {
          const through = await nativeStore(claude, 'fork', nativeId, {
            dir,
            upToMessageId: command.beforeMessageId,
          });
          try {
            const kept = (await nativeStore(claude, 'messages', through.sessionId, { dir })).at(-2);
            // Nothing before the message: the fork starts a native session of its own.
            if (kept) {
              id = (
                await nativeStore(claude, 'fork', through.sessionId, {
                  dir,
                  upToMessageId: kept.uuid,
                  title,
                })
              ).sessionId;
              resumable = true;
            }
          } finally {
            await nativeStore(claude, 'delete', through.sessionId, { dir });
          }
        }
      }
      const created = store.fork(
        command.requestId,
        command.sessionId,
        id,
        title,
        resumable,
        place,
        before,
        active ? snapshot : undefined,
      );
      // A copy has the terminal's turns so far, not the terminal: they end there, as they will once the terminal does.
      const held = session.activeRun;
      if (
        held?.surface === 'terminal' &&
        store.get(created.id).events.some((event) => event.runId === held.id)
      )
        record(
          created.id,
          held.id,
          {
            type: 'run.status',
            status: 'completed',
            surface: 'terminal',
            connectionId: held.connectionId,
          },
          { quiet: true, untold: true },
        );
      broadcast({ type: 'session.updated', session: store.get(created.id).session });
      announceProjects();
      return created.id;
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError('native_mutation_failed', phrase('service:session.forkFailed'));
    } finally {
      readers.delete(command.sessionId);
    }
  }
  // Prefixing a slash command with a handoff or a move notice turns it into ordinary prompt text.
  function assertCommandContext(session: Session, text: string) {
    const args = goalCommand(text);
    if (args && args.length > 4000)
      throw new DomainError('goal_too_long', '目标条件最多 4000 字符。');
    if (!options.claude || !/^\/[a-z][\w:-]*(?:\s|$)/i.test(text)) return;
    const known = session.prompt?.told ?? session.prompt;
    const execution = store.execution(session.device?.id, platformOf(session.device));
    const shellsChanged = known?.shells
      ? known.shells.join() !== execution.shells.join() || known.shell !== execution.shell
      : !!session.prompt?.told;
    if (
      session.accountHandoff ||
      (known &&
        !session.prompt?.compacted &&
        (known.projectPath !== session.projectPath ||
          known.device !== session.device?.id ||
          shellsChanged))
    )
      throw new DomainError(
        'command_context_changed',
        '账号、项目或 Shell 已切换，请先发送一条普通消息衔接上下文，再使用指令。',
      );
  }
  function goalIntent(run: Run, text: string) {
    const args = goalCommand(text);
    if (!args) return;
    run.goalIntent = true;
    const previous = store.get(run.sessionId).session.goal;
    // Until the CLI acknowledges it, this intent must never become an automatic continuation.
    const goal = setsGoal(args) ? { condition: args, iterations: 0 } : previous;
    if (goal)
      emit(run, {
        type: 'native.goal',
        goal: {
          ...goal,
          status: 'paused',
          updatedAt: new Date().toISOString(),
        },
      });
  }
  // A message starts a run on the computer the session is on, or joins the native run going there. Compacting
  // is the native /compact command sent as a message. Only idle compaction is initiated by the service.
  function submit(
    peer: Peer | undefined,
    command: CommandOf<'message.send' | 'session.compact' | 'run.continue'>,
    session: Session,
    origin: 'user' | 'queue' | 'idle' = 'user',
  ) {
    if (terminals.has(session.id))
      throw new DomainError('native_busy', phrase('service:session.inCcdt'));
    if (updates?.installing && command.type !== 'run.continue')
      throw new DomainError('service_upgrading', phrase('service:update.upgrading'));
    if (command.type === 'session.compact' && !options.claude && origin !== 'queue')
      throw new DomainError('native_unavailable', phrase('service:simulation.noCompaction'));
    if (
      command.type === 'session.compact' &&
      options.claude &&
      !store.hasNativeContext(command.sessionId)
    )
      throw new DomainError('native_context_missing', phrase('service:session.compactNoContext'));
    const continued = command.type === 'run.continue';
    if (continued && session.activeRun)
      throw new DomainError('run_active', phrase('service:run.active'));
    const text =
      command.type === 'session.compact' ? '/compact' : continued ? CONTINUE : command.text;
    const scenario = command.type === 'message.send' ? command.scenario : 'chat';
    // A repeated request ID is the same message arriving again, not a second message.
    const existing = store.userMessage(command.sessionId, command.requestId);
    if (existing?.payload.type === 'message.user') {
      if (existing.payload.text !== text || existing.payload.scenario !== scenario)
        throw new DomainError('request_conflict', phrase('service:request.conflict'));
      return;
    }
    if (session.activeRun) {
      const active = runs.get(command.sessionId);
      if (!options.claude || command.type !== 'message.send' || !active?.input)
        throw new DomainError('run_active', phrase('service:run.active'));
      if (active.controller.signal.aborted)
        throw new DomainError('run_finishing', phrase('service:run.stopping'));
      if (active.quotaWaiting)
        throw new DomainError('quota_waiting', phrase('service:run.quotaWaiting'));
      assertCommandContext(session, text);
      active.input.assertWritable();
      peer?.subscriptions.add(command.sessionId);
      active.unasked = false;
      active.compact = false;
      active.countdowns.reset();
      emit(active, { type: 'message.user', messageId: command.requestId, text, scenario });
      goalIntent(active, text);
      active.input.submit(
        command.requestId,
        store.nativePrompt(command.sessionId, serverDevice.id, text),
      );
      // A message sent while Claude waits on its question is the user's answer in the chat instead.
      for (const approvalId of [...active.questions])
        answerApproval(active, approvalId, false, undefined, 'replied_in_chat', peer?.id);
      return;
    }
    if (options.claude && mutations.size)
      throw new DomainError('native_busy', phrase('service:run.statusReading'));
    const device = origin === 'idle' ? session.device!.id : target(peer!, session);
    room();
    if (pool) {
      const current =
        session.accountId ?? (store.hasNativeContext(session.id) ? 'default' : undefined);
      // Re-evaluate priority only at a new run boundary; active runs retain their account.
      // /goal operates on this native session's hook. In particular, status/clear are local
      // commands and must still work at zero quota, without priority moving them to another account.
      const selected =
        (goalCommand(text) !== undefined || command.type === 'session.compact') && current
          ? pool.get(current)
          : pool.choose(pool.settings.enabled ? undefined : current);
      if (poolLogins.has(selected.id) || (selected.id === 'default' && login))
        throw new DomainError('login_active', '所选账号正在登录，请稍后发送。');
      const previous = session.accountId ?? 'default';
      const changed = store.selectAccount(session.id, selected.id);
      if (previous !== selected.id && changed.accountHandoff)
        record(session.id, command.requestId, {
          type: 'native.notice',
          text: `任务使用 ${selected.name} 继续；当前会话和本机项目保留，最近上下文将用于续接。`,
        });
      session = changed;
      updated(session.id);
    }
    assertCommandContext(session, text);
    peer?.subscriptions.add(command.sessionId);
    const run: Run = {
      id: randomUUID(),
      sessionId: command.sessionId,
      device,
      connectionId: peer?.id ?? serverDevice.id,
      unasked: origin === 'idle',
      compact: command.type === 'session.compact',
      controller: new AbortController(),
      toolFinished: false,
      approvals: new Map(),
      countdowns: new Countdowns(),
      questions: new Set(),
      plans: new Set(),
      answered: new Set(),
      controls: {},
      stats: inOrder(),
      goalContinuation: continued,
      compacting: command.type === 'session.compact',
    };
    runs.set(command.sessionId, run);
    if (options.claude)
      run.input = new NativeInput(session.nativeSessionId ?? run.sessionId, (event) =>
        emit(run, event),
      );
    emit(run, {
      type: 'message.user',
      messageId: command.requestId,
      text,
      scenario,
      ...(continued ? { continued } : {}),
    });
    emit(run, { type: 'run.status', status: 'running', connectionId: run.connectionId });
    goalIntent(run, text);
    // What Claude's system prompt no longer has right is told to it with this message; the transcript shows the
    // user's own text.
    run.input?.submit(
      command.requestId,
      session.accountHandoff
        ? poolHandoff(store.history(session.id, randomUUID(), 0).events)
        : store.nativePrompt(command.sessionId, serverDevice.id, text),
    );
    track(
      options.claude
        ? native(run)
        : simulate(
            run,
            { text, scenario, compact: command.type === 'session.compact' },
            {
              stepMs: options.stepMs ?? 110,
              projectPath: () => store.get(run.sessionId).session.projectPath,
              permissionMode: () => store.get(run.sessionId).session.permissionMode,
              emit: (payload) => emit(run, payload),
              finish: (status, reason) => finish(run, status, reason),
            },
          ),
    );
  }
  function pauseQueue(sessionId: string, reason: string) {
    const queue = store.get(sessionId).session.messageQueue;
    if (!queue?.items.length || queue.handoff) return;
    store.setMessageQueue(sessionId, { ...queue, paused: true, reason, reasonCode: undefined });
    updated(sessionId);
  }
  function drainQueue(sessionId: string) {
    if (closing) return;
    // Deleting a just-completed session may precede this microtask.
    if (!store.list().some((session) => session.id === sessionId)) return;
    const session = store.get(sessionId).session;
    const queue = session.messageQueue;
    if (
      !queue?.items.length ||
      queue.paused ||
      queue.handoff ||
      session.activeRun ||
      runs.has(sessionId)
    )
      return;
    const item = queue.items[0];
    try {
      if (terminals.has(sessionId) || mutations.has(sessionId) || updates?.installing)
        throw new DomainError('native_busy', '会话或服务正在维护，请稍后继续队列。');
      const candidates = [...(seats.get(session.device?.id ?? '')?.peers ?? [])];
      const peer = candidates.find(
        (entry) =>
          entry.socket.readyState === WebSocket.OPEN && (!options.claude || entry.tunnel?.ssh),
      );
      if (!peer) throw new DomainError('device_offline', '项目所在电脑未连接，请连接后继续队列。');
      store.setMessageQueue(sessionId, { ...queue, dispatching: item.id });
      submit(
        peer,
        {
          type: 'message.send',
          requestId: item.id,
          sessionId,
          text: item.text,
          scenario: item.scenario,
        },
        session,
      );
      store.setMessageQueue(sessionId, { items: queue.items.slice(1), paused: false });
      updated(sessionId);
    } catch (error) {
      // Once accepted into history it must never be sent a second time, even if dispatch failed later.
      const items = store.userMessage(sessionId, item.id) ? queue.items.slice(1) : queue.items;
      store.setMessageQueue(sessionId, {
        items,
        paused: true,
        reason: error instanceof Error ? error.message : '发送失败，请确认后继续队列。',
        ...(error instanceof DomainError &&
        error.code === 'pool_unavailable' &&
        items === queue.items
          ? { reasonCode: 'pool_unavailable' as const }
          : {}),
      });
      updated(sessionId);
    }
  }

  // Any window of any of the user's computers may stop a run or answer it. Two may do so at once: stopping
  // what has already stopped is nothing, and of two answers the first counts.
  function controlRun(
    peer: Peer,
    command: CommandOf<
      'run.cancel' | 'run.task.stop' | 'run.task.background' | 'approval.reply' | 'approval.hold'
    >,
  ) {
    const run = runs.get(command.sessionId);
    if (!run || run.id !== command.runId) {
      if (command.type !== 'approval.reply') return;
      throw new DomainError('run_inactive', phrase('service:run.ended'));
    }
    if (command.type === 'approval.reply' && run.answered.has(command.approvalId))
      throw new DomainError('approval_answered', phrase('service:approval.answered'));
    // A mode, a changed plan or feedback is an answer to Claude's plan only: an approval of anything else does not
    // change the mode by it.
    if (
      command.type === 'approval.reply' &&
      command.plan &&
      !(options.claude
        ? run.plans.has(command.approvalId)
        : run.planApproval === command.approvalId)
    )
      throw new DomainError('approval_invalid', phrase('service:approval.planOnly'));
    if (command.type === 'run.task.stop') {
      if (!run.controls.stopTask) return;
      // The CLI reports the task gone through its task list; a task already over is not an error.
      void run.controls.stopTask(command.taskId).catch(() => {});
      return;
    }
    if (command.type === 'run.task.background') {
      if (!run.controls.backgroundTask) return;
      // A call that has returned meanwhile is nothing to send; the CLI refuses only when background tasks are off.
      void run.controls.backgroundTask(command.toolId).catch(() => {
        if (runs.get(run.sessionId) === run)
          emit(run, {
            type: 'native.notice',
            text: phrase('service:notice.backgroundOff'),
          });
      });
      return;
    }
    // Answered or run out meanwhile, the approval has no countdown to stop, which is no error.
    if (command.type === 'approval.hold') {
      if (run.countdowns.stop(command.approvalId))
        emit(run, { type: 'approval.held', approvalId: command.approvalId });
      return;
    }
    if (command.type === 'run.cancel') {
      const goal = store.get(run.sessionId).session.goal;
      const reason = phrase(options.claude ? 'service:stopped.userNative' : 'service:stopped.user');
      if (goal?.status === 'active') {
        emit(run, {
          type: 'native.goal',
          goal: { ...goal, status: 'paused', updatedAt: new Date().toISOString() },
        });
        pauseQueue(run.sessionId, textOf(phrase('service:queue.pausedAfterStop')));
        cancel(run, reason);
      } else {
        stopTurn(run, reason);
      }
      return;
    }
    if (options.claude) {
      // A question the user declines is one they skipped.
      const skipped = !command.allowed && run.questions.has(command.approvalId);
      if (
        !answerApproval(
          run,
          command.approvalId,
          command.allowed,
          command.answers,
          skipped ? 'skipped' : undefined,
          peer.id,
          command.plan,
        )
      )
        throw new DomainError('approval_inactive', phrase('service:approval.inactive'));
      return;
    }
    if (!run.decide || run.approvalId !== command.approvalId)
      throw new DomainError('approval_inactive', phrase('service:approval.inactive'));
    const decide = run.decide;
    run.decide = undefined;
    run.answered.add(command.approvalId);
    decide(command.allowed, command.answers, command.plan);
  }

  // What the record keeps of a plan approved: the mode it was carried out in, and whether the user changed it.
  function planned(allowed: boolean, plan?: PlanDecision) {
    if (!allowed || !plan) return {};
    return { ...(plan.mode ? { mode: plan.mode } : {}), ...(plan.edited ? { edited: true } : {}) };
  }
  function answerApproval(
    run: Run,
    approvalId: string,
    allowed: boolean,
    answers: Record<string, string> | undefined,
    unanswered: Unanswered | undefined,
    connectionId = run.connectionId,
    plan?: PlanDecision,
    expired = false,
  ) {
    const decide = run.approvals.get(approvalId);
    if (!decide) return false;
    run.approvals.delete(approvalId);
    run.answered.add(approvalId);
    decide(allowed, answers, unanswered, plan, expired);
    if (!run.approvals.size) emit(run, { type: 'run.status', status: 'running', connectionId });
    return true;
  }

  // Resolves to the session ID carried in the response frame; account and usage commands have none.
  async function execute(peer: Peer, command: Command): Promise<string | undefined> {
    if (isWebCommand(command)) {
      send(
        peer,
        web.execute(command, {
          desktop: !peer.browser,
          address: peer.address,
          sessionId: peer.browser,
          origin: peer.origin,
        }),
      );
      return undefined;
    }
    switch (command.type) {
      case 'session.create.remote': {
        const source = store.get(command.sourceSessionId).session;
        target(peer, source);
        if (!source.device) throw new DomainError('device_unknown', '请先在电脑上打开原会话。');
        const session =
          source.device.id === serverDevice.id
            ? store.createOnServer(command.requestId, command.title, serverDevice)
            : store.create(
                command.requestId,
                command.title,
                source.projectPath,
                source.device,
                !store.isProject(source.device.id, source.projectPath),
              );
        peer.subscriptions.clear();
        peer.subscriptions.add(session.id);
        broadcast({ type: 'session.updated', session });
        return session.id;
      }
      case 'project.quotaResume': {
        if (!pool) throw new DomainError('native_unavailable', '此服务不支持自动继续。');
        peer.poolClient = true;
        const device = deviceOf(peer);
        projectQuota.set(device.id, command.projectPath, command.enabled);
        for (const run of runs.values()) {
          run.controls.quotaPolicyChanged?.();
          run.wakeQuota?.();
        }
        publishPool();
        return undefined;
      }
      case 'pool.status':
      case 'pool.add':
      case 'pool.configure':
      case 'pool.account.update':
      case 'pool.account.login':
      case 'pool.account.token':
      case 'pool.account.logout':
      case 'pool.account.cancel':
      case 'pool.account.remove':
      case 'pool.account.code':
        await poolCommand(peer, command);
        return undefined;
      case 'server.session.create': {
        const session = store.createOnServer(
          command.requestId,
          command.title,
          serverDevice,
          command.autoTitle,
        );
        peer.subscriptions.clear();
        peer.subscriptions.add(session.id);
        broadcast({ type: 'session.updated', session });
        announce();
        return session.id;
      }
      case 'account.status':
      case 'account.login':
      case 'account.token':
      case 'account.code':
      case 'account.cancel':
      case 'account.logout':
      case 'account.apiKey':
      case 'account.apiKey.remove':
      case 'account.use':
        await account(peer, command);
        return undefined;
      case 'settings.get':
      case 'settings.update': {
        if (!options.claude)
          throw new DomainError('native_unavailable', phrase('service:simulation.noSettings'));
        try {
          const path = settingsPath(
            pool!.options(command.accountId ?? 'default').environment?.CLAUDE_CONFIG_DIR,
          );
          const values =
            command.type === 'settings.get'
              ? readNativeSettings(path)
              : updateNativeSettings(command.values, path);
          send(peer, { type: 'settings.state', requestId: command.requestId, values });
        } catch (error) {
          logFailure(`settings ${command.type}`, error);
          throw new DomainError('settings_failed', phrase('service:settings.failed'));
        }
        return undefined;
      }
      case 'plugin.enable':
        plugins.enable(command.id, command.enabled, command.event);
        return undefined;
      case 'plugin.configure':
        plugins.configure(command.id, command.values);
        return undefined;
      case 'plugin.try':
        send(peer, {
          type: 'plugin.log',
          requestId: command.requestId,
          runs: await plugins.attempt(command.id, command.event),
        });
        return undefined;
      case 'plugin.log':
        send(peer, {
          type: 'plugin.log',
          requestId: command.requestId,
          runs: plugins.logOf(command.id, command.clear),
        });
        return undefined;
      case 'compaction.get':
        send(peer, {
          type: 'compaction.state',
          requestId: command.requestId,
          values: compactions.settings,
        });
        return undefined;
      case 'identity.update':
        identity = writeIdentity(store.directory, command.identity);
        broadcast({
          type: 'identity.state',
          requestId: command.requestId,
          identity: identity ?? null,
        });
        return undefined;
      case 'compaction.update': {
        const values = compactions.update(command.values);
        armCompactions();
        broadcast({ type: 'compaction.state', requestId: command.requestId, values });
        return undefined;
      }
      // Sessions on the computer are told with the user's next message to each (see `store.notice`).
      case 'device.shell':
        store.prefer(deviceOf(peer).id, command.shell);
        announce();
        return undefined;
      case 'instructions.get':
      case 'instructions.update': {
        if (!options.claude)
          throw new DomainError('native_unavailable', phrase('service:simulation.noInstructions'));
        try {
          const path = instructionsPath(
            pool!.options(command.accountId ?? 'default').environment?.CLAUDE_CONFIG_DIR,
          );
          const state =
            command.type === 'instructions.get'
              ? readInstructions(path)
              : writeInstructions(command.text, command.version, path);
          send(peer, { type: 'instructions.state', requestId: command.requestId, ...state });
        } catch (error) {
          if (error instanceof DomainError) throw error;
          throw new DomainError('instructions_failed', phrase('service:instructions.failed'));
        }
        return undefined;
      }
      case 'usage.summary':
        send(peer, {
          type: 'usage.summary',
          requestId: command.requestId,
          ...usage.summary(Date.now(), undefined, command.deviceId),
        });
        return undefined;
      case 'quota.watch':
        peer.quotaWanted = command.active;
        return undefined;
      case 'presence':
        peer.viewing = command.sessionId;
        return undefined;
      case 'session.stats':
        store.get(command.sessionId);
        send(peer, {
          type: 'session.stats',
          requestId: command.requestId,
          sessionId: command.sessionId,
          ...usage.sessionStats(
            command.sessionId,
            store.nativeSegments(command.sessionId).map((segment) => segment.id),
          ),
        });
        return undefined;
      case 'claude.versions.get':
      case 'claude.versions.install':
      case 'claude.versions.remove':
      case 'claude.versions.use': {
        if (!versions)
          throw new DomainError('native_unavailable', phrase('service:claudeVersions.simulation'));
        if (command.type === 'claude.versions.get' && command.check) void versions.check();
        if (command.type === 'claude.versions.install') void versions.install(command.version);
        if (command.type === 'claude.versions.remove') await versions.remove();
        if (command.type === 'claude.versions.use') versions.use(command.uses);
        send(peer, {
          type: 'claude.versions',
          requestId: command.requestId,
          ...(await versions.state()),
        });
        return undefined;
      }
      case 'service.update.check':
        if (!updates)
          throw new DomainError('updates_unavailable', phrase('service:update.untracked'));
        await updates.check();
        return undefined;
      case 'service.update.install': {
        if (!updates)
          throw new DomainError('updates_unavailable', phrase('service:update.untracked'));
        // The restart at the end cuts off whatever goes on. What is at work holds it back unless the user forces it;
        // an open terminal at rest, and background tasks a finished turn left, only end.
        const held = upgradeHeld(
          store.list(),
          mutations.size > 0 || forkReaders.size > 0,
          !!login || poolLogins.size > 0,
          !!pool?.refreshing,
        );
        if (held && !command.force) throw new DomainError('native_busy', held);
        try {
          updates.install(command.version);
        } catch (error) {
          throw new DomainError('update_unavailable', wordsOf(error));
        }
        return undefined;
      }
      case 'usage.query': {
        const sessions = store.list();
        const titles = new Map(sessions.map((session) => [session.id, session.title]));
        const logical = new Map(
          store.database
            .prepare('SELECT native_id, session_id FROM native_segments')
            .all()
            .map((row) => [String(row.native_id), String(row.session_id)]),
        );
        // A computer is known by its projects and sessions, and by its connection while it has neither.
        const names = new Map<string, string>();
        for (const { device } of store.projects()) names.set(device.id, device.name);
        for (const { device } of sessions) if (device) names.set(device.id, device.name);
        for (const { device } of peers) if (device) names.set(device.id, device.name);
        const page = usage.query(
          command,
          (id) => titles.get(logical.get(id) ?? id) ?? null,
          (deviceId) => names.get(deviceId) ?? null,
        );
        page.rows = page.rows.map((row) => ({
          ...row,
          sessionId: row.sessionId ? (logical.get(row.sessionId) ?? row.sessionId) : null,
        }));
        send(peer, {
          type: 'usage.page',
          requestId: command.requestId,
          ...page,
        });
        return undefined;
      }
      case 'bg.stop':
      case 'bg.restart':
      case 'bg.rm':
      case 'bg.log': {
        const seat = seats.get(command.deviceId);
        if (!seat?.peers.size)
          throw new DomainError('device_offline', phrase('service:device.offline'));
        const carrier =
          holderOf(seat, command.name) ?? (seat.door?.ready ? carrierPeerOf(seat) : undefined);
        if (!carrier)
          throw new DomainError('execution_offline', phrase('service:device.notReadyShort'));
        const answer = await requestDeviceBg(
          carrier,
          command.type === 'bg.log'
            ? {
                action: 'log',
                name: command.name,
                tail: command.tail,
                ...(command.command ? { command: true as const } : {}),
              }
            : command.type === 'bg.restart'
              ? { action: 'restart', name: command.name, byUser: true }
              : { action: command.type === 'bg.stop' ? 'stop' : 'rm', name: command.name },
        );
        if (!answer) throw new DomainError('bg_timeout', phrase('service:bg.timeout'));
        if (!answer.ok) {
          if (answer.code === 'not_found')
            throw new DomainError(
              'bg_not_found',
              answer.phrase ?? phrase('service:bg.notFound', { name: command.name }),
            );
          if (answer.code === 'still_running')
            throw new DomainError(
              'bg_still_running',
              answer.phrase ?? phrase('service:bg.stillRunning', { name: command.name }),
            );
          if (answer.code === 'already_running')
            throw new DomainError(
              'bg_already_running',
              answer.phrase ?? phrase('service:bg.alreadyRunning', { name: command.name }),
            );
          if (answer.code === 'limit_reached')
            throw new DomainError(
              'bg_limit_reached',
              answer.phrase ?? phrase('service:bg.limitReached'),
            );
          throw new DomainError(
            `bg_${answer.code ?? 'failed'}`,
            answer.phrase ?? (answer.message || phrase('service:bg.failed')),
          );
        }
        if (command.type === 'bg.log') {
          const fullCommand = command.command ? answer.command : undefined;
          const commandBytes = fullCommand !== undefined ? jsonByteLength(fullCommand) : 0;
          const bounded = truncateBgLogTail(
            answer.log ?? '',
            Math.max(2, MAX_BG_LOG_BYTES - commandBytes),
          );
          send(peer, {
            type: 'bg.log',
            requestId: command.requestId,
            deviceId: command.deviceId,
            name: command.name,
            content: bounded.text,
            truncated: answer.truncated === true || bounded.truncated,
            ...(fullCommand !== undefined ? { command: fullCommand } : {}),
          });
        }
        return undefined;
      }
      case 'project.move': {
        const from = pathKey(command.from);
        if (
          store
            .list()
            .some(
              (session) =>
                (mutations.has(session.id) || forkReaders.has(session.id)) &&
                pathKey(session.projectPath) === from,
            )
        )
          throw new DomainError('session_busy', phrase('service:session.updating'));
        const device = deviceOf(peer);
        for (const session of store.moveProject(command.from, command.to, device))
          broadcast({ type: 'session.updated', session });
        if (
          pathKey(command.from) !== pathKey(command.to) &&
          projectQuota.enabled(device.id, command.from)
        ) {
          projectQuota.set(device.id, command.to, true);
          projectQuota.set(device.id, command.from, false);
          publishPool();
        }
        announceProjects();
        return undefined;
      }
      case 'project.add':
        store.register(deviceOf(peer), command.path, command.name);
        announceProjects();
        return undefined;
      case 'project.remove':
        store.unregister(command.deviceId ?? deviceOf(peer).id, command.path);
        announceProjects();
        return undefined;
      case 'project.order':
        store.orderProjects(command.deviceId ?? deviceOf(peer).id, command.paths);
        announceProjects();
        return undefined;
      case 'project.rename':
        store.renameProject(command.deviceId ?? deviceOf(peer).id, command.path, command.name);
        announceProjects();
        return undefined;
      case 'device.rename': {
        if (command.deviceId === serverDevice.id)
          throw new DomainError('server_device', phrase('service:device.serverName'));
        const known = knownDevices();
        const device = known.find((item) => item.id === command.deviceId);
        if (!device) throw new DomainError('not_found', phrase('service:device.notKnown'));
        store.renameDevice(device, command.name, known);
        renamedDevice(device.id);
        return undefined;
      }
      // The memory a run or a terminal starts with changes from its next start.
      case 'project.memory.link':
        store.linkMemory(command.deviceId ?? deviceOf(peer).id, command.path, command.to);
        announceProjects();
        return undefined;
      case 'project.memory.unlink':
        store.unlinkMemory(command.deviceId ?? deviceOf(peer).id, command.path);
        announceProjects();
        return undefined;
      case 'session.memory':
        broadcast({
          type: 'session.updated',
          session: store.sessionMemory(command.sessionId, command.project),
        });
        announceProjects();
        return command.sessionId;
      case 'session.create': {
        const device = destination(peer, command);
        const session = store.create(
          command.requestId,
          command.title,
          command.projectPath,
          device,
          command.plain && device === peer.device,
          command.autoTitle,
        );
        peer.subscriptions.clear();
        peer.subscriptions.add(session.id);
        broadcast({ type: 'session.updated', session });
        // A new session offers the account's models from the start, as Claude Code last gave them in any session;
        // its first run reads them again. Without them a client that has seen no other session, such as ccdt serving
        // ACP, could offer only the default.
        const known = store.latestCapabilities();
        if (known) record(session.id, command.requestId, known);
        announceProjects();
        return session.id;
      }
    }
    const { session } = store.get(command.sessionId);
    if (command.type === 'session.mcp') {
      updateSessionMcps(peer, session, command);
      return session.id;
    }
    const readingHistory =
      command.type === 'session.subscribe' ||
      command.type === 'session.history' ||
      command.type === 'subagent.list' ||
      command.type === 'subagent.history';
    if (
      (mutations.has(command.sessionId) &&
        !(readingHistory && mutations.get(command.sessionId) === 'status')) ||
      (forkReaders.has(command.sessionId) &&
        [
          'session.fork',
          'session.rename',
          'session.delete',
          'session.move',
          'session.configure',
          'session.compact',
        ].includes(command.type))
    )
      throw new DomainError('session_busy', phrase('service:session.updating'));
    if (
      session.messageQueue?.handoff &&
      [
        'message.enqueue',
        'message.queue.remove',
        'message.queue.pause',
        'message.send',
        'run.continue',
        'session.compact',
      ].includes(command.type)
    )
      throw new DomainError('queue_handed_off', phrase('service:queue.handedOff'));
    switch (command.type) {
      case 'session.account': {
        if (!pool) throw new DomainError('native_unavailable', '此服务不支持账号池。');
        if (session.activeRun)
          throw new DomainError('run_active', '请先停止当前任务，再手动切换账号。');
        // Selecting the account changes stored metadata; the execution channel is checked when sending.
        target(peer, session, false);
        const account = pool.get(command.accountId);
        if (
          !account.enabled ||
          account.loggedIn !== true ||
          poolLogins.has(account.id) ||
          pool.locked.has(account.id)
        )
          throw new DomainError('account_unavailable', '请先登录并启用这个账号。');
        if ((session.accountId ?? 'default') !== account.id) {
          store.selectAccount(session.id, account.id);
          record(session.id, command.requestId, {
            type: 'native.notice',
            text: `已选择 ${account.name}。下一条消息会携带最近对话和任务进度，在同一本机项目继续。`,
          });
          updated(session.id);
        }
        return session.id;
      }
      case 'session.status':
        await readStatus(peer, command);
        return command.sessionId;
      case 'run.continue.cancel':
        // No automatic continuation after the plan quota is scheduled here: personal waits for the quota
        // inside the run itself (waitForQuotaReset), so there is nothing to cancel.
        return command.sessionId;
      // Whatever the session is doing: a run that is too loud is what one mutes.
      case 'session.mute':
        broadcast({
          type: 'session.updated',
          session: store.mute(command.sessionId, command.muted),
        });
        return command.sessionId;
      case 'session.pin':
        broadcast({
          type: 'session.updated',
          session: store.pin(command.sessionId, command.pinned),
        });
        return command.sessionId;
      case 'terminal.close':
        await closeTerminal(peer, command);
        return command.sessionId;
      case 'terminal.send':
        await sendToTerminal(command);
        return command.sessionId;
      case 'terminal.open':
        await openTerminal(peer, command, session);
        return command.sessionId;
      case 'subagent.list':
      case 'subagent.history': {
        if (!options.claude)
          throw new DomainError('subagent_unavailable', phrase('service:session.agentUnavailable'));
        send(
          peer,
          await subagents.read(
            command,
            nativeDirectory(store.directory, session.nativeRoot ?? session.id),
            // Transcripts live under the session account's CLAUDE_CONFIG_DIR.
            workerSubagents(
              pool!.options(session.accountId ?? 'default').environment ??
                options.claude.environment,
            ),
          ),
        );
        return session.id;
      }
      case 'session.subscribe': {
        // History a client kept goes on from its last event only while that event is still the one stored.
        const reset =
          !!command.afterCreatedAt &&
          !store.holds(command.sessionId, command.afterSequence, command.afterCreatedAt);
        peer.subscriptions.clear();
        peer.subscriptions.add(command.sessionId);
        const messages: ServerMessage[] = [
          {
            type: 'session.snapshot',
            ...store.history(
              command.sessionId,
              command.requestId,
              reset ? 0 : command.afterSequence,
            ),
            ...(reset ? { reset: true as const } : {}),
          },
          {
            type: 'session.queue',
            sessionId: session.id,
            queue: {
              paused: session.messageQueue?.paused ?? false,
              items: (session.messageQueue?.items ?? []).map(({ id, text, scenario }) => ({
                id,
                text,
                scenario,
              })),
            },
          },
        ];
        // The history ends where the run's unfinished output begins.
        {
          const run = runs.get(command.sessionId);
          if (run?.open)
            messages.push({
              type: 'session.fragment',
              sessionId: run.sessionId,
              runId: run.id,
              payload: run.open,
            });
        }
        peer.history ??= new HistoryDelivery((message) => send(peer, message));
        await peer.history.deliver(command.requestId, command.sessionId, messages.map(nameOut));
        return command.sessionId;
      }
      case 'session.history':
        peer.history ??= new HistoryDelivery((message) => send(peer, message));
        await peer.history.deliver(command.requestId, command.sessionId, [
          nameOut({
            type: 'session.snapshot',
            ...store.history(
              command.sessionId,
              command.requestId,
              0,
              command.beforeSequence,
              command.afterSequence,
            ),
          }),
        ]);
        return command.sessionId;
      case 'run.cancel':
      case 'run.task.stop':
      case 'run.task.background':
      case 'approval.reply':
      case 'approval.hold':
        controlRun(peer, command);
        return command.sessionId;
      case 'session.handoff':
      case 'run.handoff': {
        // Atomic check before abort: a stale client must never stop a run which already resumed.
        const run = runs.get(command.sessionId);
        if (
          command.type === 'run.handoff' &&
          (!run || run.id !== command.runId || !run.quotaWaiting || run.controller.signal.aborted)
        )
          throw new DomainError(
            'handoff_unavailable',
            '任务已恢复或不在额度等待中，请刷新后重试。',
          );
        const session = store.get(command.sessionId).session;
        if (
          command.type === 'session.handoff' &&
          (run || session.activeRun || terminals.has(session.id))
        )
          throw new DomainError('handoff_unavailable', '任务仍在运行，不能交接。');
        if (session.device?.id !== deviceOf(peer).id)
          throw new DomainError('handoff_device', '只能从项目所在电脑交接任务。');
        const lastRun =
          run?.id ?? store.history(session.id, command.requestId, 0).events.at(-1)?.runId;
        const blocked = lastRun
          ? handoffBlockReason(
              store.runEvents(session.id, lastRun),
              lastRun,
              command.type === 'session.handoff' ? command.confirmedMessageIds : undefined,
              command.type === 'session.handoff' ? command.confirmedTaskIds : undefined,
            )
          : null;
        if (blocked) throw new DomainError('handoff_blocked', blocked);
        const queue = session.messageQueue;
        const ids = queue?.items.map((item) => item.id) ?? [];
        if (command.queueIds && JSON.stringify(command.queueIds) !== JSON.stringify(ids))
          throw new DomainError('handoff_blocked', '排队消息已改变，请重新交接。');
        if (ids.length && (!command.queueIds || queue?.dispatching || queue?.handoff))
          throw new DomainError(
            'handoff_blocked',
            '当前队列无法交接，请升级客户端或检查消息状态。',
          );
        if (queue?.items.length) {
          store.setMessageQueue(session.id, {
            ...queue,
            paused: true,
            handoff: queue.handoff ?? { paused: queue.paused },
            reason: '跨服队列备份，请到续接会话继续。',
          });
          updated(session.id);
        }
        if (run) cancel(run, '已确认额度等待结束，交接到其他服务器。');
        return command.sessionId;
      }
      case 'session.handoff.cancel': {
        // Explicit recovery only: the client must first ask the user to check the destination.
        // Restore editing while paused, never execute or discard the original messages here.
        if (runs.has(session.id) || session.activeRun || terminals.has(session.id))
          throw new DomainError('handoff_unavailable', '任务仍在运行，不能恢复原队列。');
        if (session.device?.id !== deviceOf(peer).id)
          throw new DomainError('handoff_device', '请在项目所在电脑恢复原队列。');
        const queue = session.messageQueue;
        if (
          !queue?.handoff ||
          queue.dispatching ||
          JSON.stringify(command.queueIds) !== JSON.stringify(queue.items.map((item) => item.id))
        )
          throw new DomainError('handoff_unavailable', '队列状态已改变，请刷新后重试。');
        store.setMessageQueue(session.id, {
          items: queue.items,
          paused: true,
          reason: '原队列已恢复，请检查消息后继续队列。',
        });
        updated(session.id);
        return command.sessionId;
      }
    }
    if (
      terminals.has(command.sessionId) &&
      !(
        command.type === 'session.fork' &&
        terminals.get(command.sessionId)!.continued.activity === 'idle'
      )
    )
      throw new DomainError('native_busy', phrase('service:session.inCcdt'));
    switch (command.type) {
      case 'message.enqueue':
        target(peer, session, false);
        store.enqueue(session.id, {
          id: command.requestId,
          text: command.text,
          scenario: command.scenario,
          createdAt: new Date().toISOString(),
        });
        peer.subscriptions.add(session.id);
        updated(session.id);
        drainQueue(session.id);
        break;
      case 'message.queue.remove': {
        const queue = session.messageQueue;
        if (queue) {
          const items = queue.items.filter((item) => item.id !== command.messageId);
          store.setMessageQueue(
            session.id,
            items.length ? { ...queue, items } : { items, paused: false },
          );
          updated(session.id);
        }
        break;
      }
      case 'message.queue.pause': {
        const queue = session.messageQueue ?? { items: [], paused: false };
        store.setMessageQueue(session.id, {
          ...queue,
          paused: command.paused,
          reason: undefined,
          reasonCode: undefined,
        });
        updated(session.id);
        if (!command.paused) drainQueue(session.id);
        break;
      }
      case 'session.configure':
        broadcast({
          type: 'session.updated',
          session: store.configure(
            command.sessionId,
            command.permissionMode,
            command.model,
            command.effort,
            command.goal,
          ),
        });
        break;
      case 'session.move': {
        const device = destination(peer, command);
        if (session.activeRun && session.device?.id !== device.id)
          throw new DomainError('run_active', phrase('service:session.moveRunActive'));
        const moved = store.move(command.sessionId, command.projectPath, device);
        if (session.device?.id !== device.id) mcpFailureNotified.delete(command.sessionId);
        if (device.id === serverDevice.id) sessionMcps.delete(command.sessionId);
        updated(command.sessionId);
        announceProjects();
        break;
      }
      case 'session.delete':
      case 'session.rename':
        await manageSession(command, session);
        break;
      case 'session.fork':
        return fork(peer, command, session);
      case 'message.send':
      case 'session.compact':
      case 'run.continue':
        submit(peer, command, session);
        break;
      case 'message.withdraw': {
        const input = runs.get(command.sessionId)?.input;
        if (!(await input?.withdraw(command.messageId)))
          throw new DomainError('message_taken', phrase('service:run.messageTaken'));
        break;
      }
    }
    return command.sessionId;
  }

  const installer = () =>
    releases.current
      ? (({ version, size, sha256 }) => ({ version, size, sha256 }))(releases.current)
      : undefined;
  // The first frame must authenticate; a desktop client also asks for its execution channel here.
  function authenticate(peer: Peer, value: unknown) {
    if (peer.browser) {
      const auth = webAuthSchema.safeParse(value);
      if (
        !auth.success ||
        auth.data.protocolVersion !== PROTOCOL_VERSION ||
        !web.active(peer.browser)
      ) {
        peer.socket.close(4001, 'Invalid browser authentication');
        return false;
      }
      peer.authenticated = true;
      send(peer, {
        type: 'ready',
        protocolVersion: PROTOCOL_VERSION,
        connectionId: peer.id,
        adapter,
        model: options.claude?.model,
        version,
        sessions: store.list(),
        projects: store.projects(),
        historyId: store.historyId,
        serverDeviceId: serverDevice.id,
        quota: currentQuota(),
        identity,
        browser: {
          sessionId: peer.browser,
          serverDeviceId: serverDevice.id,
          selfSigned: web.selfSigned(peer.origin, peer.proxied),
        },
      });
      send(peer, devices());
      send(peer, { type: 'plugins', plugins: plugins.list() });
      return true;
    }
    const auth = authSchema.safeParse(value);
    // Only a wrong token counts against the address: an outdated client holding the right one is not guessing.
    const token = (value as { token?: unknown } | null)?.token;
    if (typeof token !== 'string' || !authorized(token)) refuse(peer.address);
    else throttle.succeed(peer.address);
    if (!auth.success || !authorized(auth.data.token)) {
      send(peer, {
        type: 'connection.error',
        code: 'unauthorized',
        ...said(phrase('service:connection.unauthorized')),
      });
      peer.socket.close(4001, 'Unauthorized');
      return false;
    }
    // A client of another version is told which version runs here and, if held, the installer to fetch.
    if (auth.data.protocolVersion !== PROTOCOL_VERSION) {
      // The installer of this version may still be on its way here, or its download may have failed: the
      // client is told how far it is and the download is started again if it is not running.
      const held = installer();
      if (held?.version !== version) updates?.prepareInstaller();
      send(peer, {
        type: 'connection.error',
        code: 'version_mismatch',
        ...said(phrase('service:connection.versionMismatch', { version })),
        service: version,
        client: held,
        ...(held?.version !== version && updates?.preparing
          ? { preparing: updates.preparing }
          : {}),
      });
      peer.socket.close(4002, 'Version mismatch');
      return false;
    }
    peer.authenticated = true;
    peer.name = auth.data.deviceName;
    send(peer, {
      type: 'ready',
      protocolVersion: PROTOCOL_VERSION,
      connectionId: peer.id,
      adapter,
      model: options.claude?.model,
      version,
      update: updates?.state,
      client: installer(),
      sessions: store.list(),
      features: [
        'idle-compaction',
        'remote-session-create',
        'server-projects',
        'running-session-fork',
        'chunked-history',
        'quota-watch',
        'persistent-terminal',
        'terminal-quota',
        'message-queue',
        'project-move',
        ...(pool
          ? [
              'account-pool',
              'account-pool-remove',
              'goal-continuation',
              'project-quota-resume',
              'cross-server-handoff',
              'cross-server-queue-handoff',
              'cross-server-queue-recovery',
              'cross-server-task-confirmation',
            ]
          : []),
      ],
      projects: store.projects(),
      historyId: store.historyId,
      serverDeviceId: serverDevice.id,
      quota: currentQuota(),
      identity,
      ...(files?.state && auth.data.tunnel && options.tunnel ? { files: files.state } : {}),
    });
    send(peer, devices());
    send(peer, { type: 'plugins', plugins: plugins.list() });
    // Every connection that asks has an execution channel of its own, to the computer it comes from.
    if (auth.data.tunnel && options.tunnel) {
      peer.tunnel = new Tunnel(options.tunnel, store.directory, peer.id, () =>
        peer.socket.close(4003, 'Tunnel closed'),
      );
      track(
        peer.tunnel
          .start()
          .then((offer) => send(peer, offer))
          .catch(() => {
            send(peer, {
              type: 'connection.error',
              code: 'tunnel_failed',
              ...said(phrase('service:connection.tunnelFailed')),
            });
            peer.socket.close(4003, 'Tunnel failed');
          }),
        tunnelTasks,
      );
    }
    return true;
  }
  // A connection whose first frame attaches it to a device's tunnel carries that tunnel's streams and nothing
  // else: it is no peer, receives no message and sends none. Only a wrong secret for a live tunnel counts
  // against the address; a carrier arriving after its tunnel ended is an ordinary race of disconnecting.
  function attachCarrier(peer: Peer, value: unknown) {
    const attach = tunnelCarrierSchema.safeParse(value);
    const tunnel = attach.success
      ? [...peers].find((owner) => owner.authenticated && owner.id === attach.data.connectionId)
          ?.tunnel
      : undefined;
    if (!attach.success || !tunnel) {
      peer.socket.close(TUNNEL_CLOSE.unknown, 'Unknown tunnel');
      return false;
    }
    if (!tunnel.matches(attach.data.secret)) {
      refuse(peer.address, 'tunnel secret');
      peer.socket.close(TUNNEL_CLOSE.refused, 'Unauthorized');
      return false;
    }
    peers.delete(peer);
    peer.socket.removeAllListeners('message');
    if (!tunnel.attachCarrier(peer.socket)) {
      peer.socket.close(TUNNEL_CLOSE.unknown, 'Unknown tunnel');
      return false;
    }
    return true;
  }
  // A connection for the file panel, signed in with the secret of its control connection's execution channel.
  // Like a channel it is no peer: it carries one SSH connection, served by `files`, and ends with its owner.
  function attachFiles(peer: Peer, value: unknown) {
    const attach = filesAttachSchema.safeParse(value);
    const owner = attach.success
      ? [...peers].find((other) => other.authenticated && other.id === attach.data.connectionId)
      : undefined;
    if (!attach.success || !owner?.tunnel || !files?.state) {
      peer.socket.close(TUNNEL_CLOSE.unknown, 'Unknown tunnel');
      return false;
    }
    if (!owner.tunnel.matches(attach.data.secret)) {
      refuse(peer.address, 'tunnel secret');
      peer.socket.close(TUNNEL_CLOSE.refused, 'Unauthorized');
      return false;
    }
    const open = fileConnections.get(owner.id) ?? new Set<WebSocket>();
    if (open.size >= 4) {
      peer.socket.close(TUNNEL_CLOSE.unknown, 'Too many file connections');
      return false;
    }
    fileConnections.set(owner.id, open);
    open.add(peer.socket);
    peer.socket.once('close', () => open.delete(peer.socket));
    peers.delete(peer);
    peer.socket.removeAllListeners('message');
    const stream = createWebSocketStream(peer.socket);
    stream.on('error', () => peer.socket.terminate());
    files.serve(stream, (target) => {
      if (target === 'server') return files.ownServer();
      const ssh = seats.get(target)?.door;
      return ssh?.ready && ssh.files
        ? [program('ssh'), '-F', ssh.files.configPath, '-s', 'device', 'sftp']
        : undefined;
    });
    return true;
  }
  function registerTunnel(peer: Peer, credentials: TunnelCredentials) {
    if (!peer.tunnel || peer.registering || credentials.connectionId !== peer.id) {
      peer.socket.close(4002, 'Inactive tunnel registration');
      return;
    }
    peer.registering = true;
    track(
      peer.tunnel
        .accept(credentials, peer.device?.platform)
        .then(() => {
          if (peer.device) store.equip(peer.device.id, peer.tunnel!.shells);
        })
        .then(() => adopt(peer))
        .then(() => {
          send(peer, { type: 'tunnel.ready', connectionId: peer.id });
        })
        .catch((error: unknown) => {
          // What the device or ssh answered, which tells why: the user is shown it rather than a guess.
          const answer = error instanceof ProbeFailure ? error.words : '';
          send(peer, {
            type: 'connection.error',
            code: 'ssh_failed',
            ...said(
              answer
                ? phrase('service:connection.sshFailedSaid', { said: answer })
                : phrase('service:connection.sshFailed'),
            ),
          });
          peer.socket.close(4003, 'SSH probe failed');
        }),
      tunnelTasks,
    );
  }
  // The device's forwards, from the connection that carries its commands once that is ready; any other is closed,
  // as for a registration out of turn.
  function offerForwards(peer: Peer, forwards: ForwardOffer['forwards']) {
    const tunnel = peer.tunnel;
    if (!tunnel?.ssh) {
      peer.socket.close(4002, 'Forwards before the channel was ready');
      return;
    }
    track(
      tunnel.offer(forwards).then((states) => {
        if (!peers.has(peer) || peer.tunnel !== tunnel) return;
        peer.forwardStates = { states, at: Date.now() };
        send(peer, { type: 'forward.state', forwards: states });
        announce();
      }),
      tunnelTasks,
    );
  }
  // The device's enabled local MCP servers, from the connection that carries its execution channel once ready;
  // any other connection is closed out of turn, matching `offerForwards`.
  function offerMcps(peer: Peer, servers: McpOffer['servers']) {
    const tunnel = peer.tunnel;
    if (!tunnel?.ssh) {
      peer.socket.close(4002, 'MCPs before the channel was ready');
      return;
    }
    tunnel.mcps = servers;
    mcpOffered.add(tunnel);
    announce();
    const seat = peer.device && seats.get(peer.device.id);
    if (seat?.door?.uses(tunnel)) refreshRunMcps(seat.device);
  }
  function updateSessionMcps(peer: Peer, session: Session, command: CommandOf<'session.mcp'>) {
    const deviceId = deviceOf(peer).id;
    if (session.device?.id === serverDevice.id)
      throw new DomainError('mcp_server_session', phrase('service:session.mcpServerSession'));
    const { registrationId, servers } = command;
    if (servers.length && registrationId) {
      sessionMcps.set(session.id, { peer, deviceId, registrationId, servers });
    } else {
      const old = sessionMcps.get(session.id);
      if (!old || (registrationId && (old.peer !== peer || old.registrationId !== registrationId)))
        return;
      sessionMcps.delete(session.id);
    }
    refreshRunMcp(runs.get(session.id));
  }
  // Client-held background services on a computer, reported as a full snapshot over the carrier's control connection.
  function offerBg(peer: Peer, services: BgOffer['services']) {
    const tunnel = peer.tunnel;
    if (!tunnel?.ssh) {
      peer.socket.close(4002, 'Background services before the channel was ready');
      return;
    }
    tunnel.bg = services;
    announce();
    const seat = peer.device && seats.get(peer.device.id);
    if (seat) settleBgWaiters(seat.device, seatBg(seat));
  }
  function carrierPeerOf(seat: Seat) {
    return [...seat.peers].findLast(
      (other) => other.tunnel?.ssh && seat.door?.uses(other.tunnel) && peers.has(other),
    );
  }
  // A computer's services may be held by more than one of its clients: `ccdt online` keeps those it started when
  // the desktop client takes the commands over. All of them are shown, the carrier's first where names repeat.
  function seatBg(seat: Seat): BgServiceSummary[] {
    const shown = new Map<string, BgServiceSummary>();
    for (const holder of [carrierPeerOf(seat), ...seat.peers])
      for (const service of holder?.tunnel?.bg ?? [])
        if (!shown.has(service.name)) shown.set(service.name, service);
    return [...shown.values()];
  }
  // The client holding a service by that name, to stop, restart, read or remove it there.
  function holderOf(seat: Seat, name: string) {
    const carrier = carrierPeerOf(seat);
    return [carrier, ...seat.peers].find(
      (holder) =>
        holder &&
        peers.has(holder) &&
        holder.tunnel?.ssh &&
        holder.tunnel.bg.some((service) => service.name === name),
    );
  }
  const BG_REQUEST_MS = 20_000;
  const bgAsks = new Map<string, { peer: Peer; resolve: (answer?: BgAnswer) => void }>();
  type BgWaiter = {
    device: string;
    name: string;
    computer: string;
    finish: (outcome: BgCommandOutcome) => void;
    awayTimer?: NodeJS.Timeout;
  };
  const bgWaiters = new Set<BgWaiter>();
  let bgRequests: { close(): Promise<void> } | undefined;

  function settleBgWaiters(deviceId: string, services: BgServiceSummary[]) {
    for (const waiter of [...bgWaiters]) {
      if (waiter.device !== deviceId) continue;
      const found = services.find((svc) => svc.name === waiter.name);
      if (!found)
        waiter.finish({ outcome: 'vanished', computer: waiter.computer, serviceName: waiter.name });
      else if (found.state !== 'running')
        waiter.finish({ outcome: 'waited', computer: waiter.computer, service: found });
    }
  }
  function markBgDeviceOnline(deviceId: string) {
    for (const waiter of bgWaiters) {
      if (waiter.device === deviceId && waiter.awayTimer) {
        clearTimeout(waiter.awayTimer);
        waiter.awayTimer = undefined;
      }
    }
  }
  function markBgDeviceAway(deviceId: string, left: boolean) {
    const waitMs = Math.max(graceMs, 60_000);
    for (const waiter of [...bgWaiters]) {
      if (waiter.device !== deviceId) continue;
      if (left) {
        waiter.finish({ outcome: 'offline', computer: waiter.computer });
      } else if (!waiter.awayTimer) {
        waiter.awayTimer = setTimeout(
          () => waiter.finish({ outcome: 'offline', computer: waiter.computer }),
          waitMs,
        );
      }
    }
  }
  function requestDeviceBg(
    peer: Peer,
    payload: Omit<BgRequest, 'type' | 'requestId'>,
    signal?: AbortSignal,
  ) {
    const requestId = randomUUID();
    return new Promise<BgAnswer | undefined>((resolve) => {
      const done = (answer?: BgAnswer) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
        bgAsks.delete(requestId);
        resolve(answer);
      };
      const aborted = () => done(undefined);
      if (signal?.aborted || !peers.has(peer)) {
        resolve(undefined);
        return;
      }
      const timer = setTimeout(() => done(undefined), BG_REQUEST_MS);
      signal?.addEventListener('abort', aborted, { once: true });
      bgAsks.set(requestId, { peer, resolve: done });
      send(peer, { type: 'bg.request', requestId, ...payload } as ServerMessage);
    });
  }
  async function handleBgCommand(value: unknown, signal: AbortSignal): Promise<BgCommandOutcome> {
    if (closing || !value || typeof value !== 'object') return { outcome: 'invalid' };
    const raw = value as {
      session?: unknown;
      action?: unknown;
      on?: unknown;
      name?: unknown;
      shell?: unknown;
      cwd?: unknown;
      command?: unknown;
      argv?: unknown;
      tail?: unknown;
      timeout?: unknown;
    };
    if (typeof raw.session !== 'string' || !raw.session || typeof raw.action !== 'string')
      return { outcome: 'invalid' };
    if (raw.on !== undefined && (typeof raw.on !== 'string' || !raw.on))
      return { outcome: 'invalid' };

    let title: string | undefined;
    let ownDeviceId: string | undefined;
    let ownDeviceName: string | undefined;
    let ownProjectPath: string | undefined;
    try {
      const stored = store.get(raw.session).session;
      title = stored.title;
      if (stored.device && stored.device.id !== serverDevice.id) {
        ownDeviceId = stored.device.id;
        ownDeviceName = nameOf(stored.device);
        ownProjectPath = stored.projectPath;
      }
    } catch {}

    const hostOf = (id: string) => store.deviceNames().get(id)?.host ?? 'device';
    if (raw.action === 'list' && !raw.on) {
      return {
        outcome: 'listed',
        filtered: false,
        devices: [...seats.values()].map((seat) => ({
          host: hostOf(seat.device),
          deviceName: nameOf(seat.place),
          ready: !!seat.door?.ready,
          services: seatBg(seat),
        })),
      };
    }

    const shellMatch = raw.on ? /^(.*)-(pwsh|bash|zsh)$/.exec(raw.on) : null;
    const impliedShell = shellMatch ? (shellMatch[2] as DeviceShell) : undefined;
    const bare = shellMatch ? shellMatch[1] : (raw.on ?? 'device');

    let deviceId = ownDeviceId;
    if (bare !== 'device') {
      const found = seatNamed(bare);
      if (!found) return { outcome: 'unknown', host: raw.on };
      deviceId = found;
    } else if (!ownDeviceId) {
      return { outcome: 'own' };
    }

    const seat = seats.get(deviceId!);
    const hostName = seat ? hostOf(seat.device) : bare;
    const computer = seat
      ? `${hostName} "${nameOf(seat.place)}"`
      : ownDeviceName
        ? `"${ownDeviceName}"`
        : (raw.on ?? 'device');

    if (raw.action === 'list') {
      if (!seat) return { outcome: 'offline', computer };
      return {
        outcome: 'listed',
        filtered: true,
        computer,
        devices: [
          {
            host: hostName,
            deviceName: nameOf(seat.place),
            ready: !!seat.door?.ready,
            services: seatBg(seat),
          },
        ],
      };
    }

    if (typeof raw.name !== 'string' || !bgServiceNameSchema.safeParse(raw.name).success)
      return { outcome: 'invalid' };
    const serviceName = raw.name;

    if (raw.action === 'wait') {
      if (
        raw.timeout !== undefined &&
        (typeof raw.timeout !== 'number' ||
          !Number.isInteger(raw.timeout) ||
          raw.timeout < 1 ||
          raw.timeout > 86_400)
      )
        return { outcome: 'invalid' };
      if (!seat || !seat.door?.ready) return { outcome: 'offline', computer };
      const existing = seatBg(seat).find((svc) => svc.name === serviceName);
      if (!existing) return { outcome: 'not_found', computer, serviceName };
      if (existing.state !== 'running') return { outcome: 'waited', computer, service: existing };
      const timeoutSec: number | undefined = raw.timeout;
      return new Promise<BgCommandOutcome>((resolve) => {
        let settled = false;
        let timeoutTimer: NodeJS.Timeout | undefined;
        const waiter: BgWaiter = {
          device: seat.device,
          name: serviceName,
          computer,
          finish: (outcome) => {
            if (settled) return;
            settled = true;
            if (timeoutTimer) clearTimeout(timeoutTimer);
            if (waiter.awayTimer) clearTimeout(waiter.awayTimer);
            signal.removeEventListener('abort', aborted);
            bgWaiters.delete(waiter);
            resolve(outcome);
          },
        };
        const aborted = () => waiter.finish({ outcome: 'offline', computer });
        if (signal.aborted) {
          resolve({ outcome: 'offline', computer });
          return;
        }
        signal.addEventListener('abort', aborted, { once: true });
        if (timeoutSec !== undefined) {
          timeoutTimer = setTimeout(
            () => waiter.finish({ outcome: 'timeout', computer, serviceName, timeout: timeoutSec }),
            timeoutSec * 1000,
          );
        }
        bgWaiters.add(waiter);
      });
    }

    const carrier = seat?.door?.ready ? carrierPeerOf(seat) : undefined;
    if (!seat || !carrier) return { outcome: 'offline', computer };
    const holder = holderOf(seat, serviceName);

    if (raw.action === 'run') {
      if (
        holder &&
        holder !== carrier &&
        holder.tunnel?.bg.some((svc) => svc.name === serviceName && svc.state === 'running')
      )
        return { outcome: 'already_running', computer, serviceName };
      const { shells, shell: preferredShell } = store.execution(
        seat.device,
        platformOf(seat.place),
      );
      const requestedShell =
        raw.shell === 'pwsh' || raw.shell === 'bash' || raw.shell === 'zsh'
          ? raw.shell
          : raw.shell !== undefined
            ? 'invalid'
            : impliedShell;
      if (requestedShell === 'invalid' || (requestedShell && !shells.includes(requestedShell)))
        return {
          outcome: 'invalid_shell',
          computer,
          shell: String(raw.shell ?? impliedShell),
          shells,
        };
      const chosenShell = requestedShell ?? preferredShell ?? shells[0];
      let commandText: string | undefined;
      if (typeof raw.command === 'string') commandText = raw.command.trim();
      else if (
        Array.isArray(raw.argv) &&
        raw.argv.length > 0 &&
        raw.argv.every((item) => typeof item === 'string')
      )
        commandText = quoteShellCommand(raw.argv, chosenShell).trim();
      const loneSurrogate =
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
      if (
        !commandText ||
        commandText.length > MAX_BG_COMMAND_LENGTH ||
        /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(commandText) ||
        loneSurrogate.test(commandText)
      )
        return { outcome: 'invalid' };
      let cwd: string | undefined;
      if (raw.cwd !== undefined) {
        if (
          typeof raw.cwd !== 'string' ||
          !raw.cwd.trim() ||
          raw.cwd.length > MAX_BG_CWD_LENGTH ||
          /[\x00-\x1f\x7f]/.test(raw.cwd) ||
          loneSurrogate.test(raw.cwd)
        )
          return { outcome: 'invalid' };
        cwd = raw.cwd.trim();
      } else if (ownDeviceId && seat.device === ownDeviceId && ownProjectPath) {
        cwd = ownProjectPath;
      }
      const answer = await requestDeviceBg(
        carrier,
        {
          action: 'run',
          name: serviceName,
          command: commandText,
          shell: chosenShell,
          ...(cwd ? { cwd } : {}),
          ...(title ? { session: { id: raw.session, title } } : {}),
        },
        signal,
      );
      if (!answer) return { outcome: 'device_timeout', computer };
      if (!answer.ok || !answer.service)
        return mapBgFailure(answer, computer, serviceName, shells, cwd);
      return { outcome: 'started', computer, service: answer.service };
    }

    if (raw.action === 'log') {
      const tail = typeof raw.tail === 'number' ? raw.tail : 100;
      if (!Number.isInteger(tail) || tail < 1 || tail > MAX_BG_LOG_LINES)
        return { outcome: 'invalid' };
      const answer = await requestDeviceBg(
        holder ?? carrier,
        { action: 'log', name: serviceName, tail },
        signal,
      );
      if (!answer) return { outcome: 'device_timeout', computer };
      if (!answer.ok) return mapBgFailure(answer, computer, serviceName);
      const bounded = truncateBgLogTail(answer.log ?? '');
      return {
        outcome: 'logged',
        computer,
        serviceName,
        content: bounded.text,
        truncated: answer.truncated === true || bounded.truncated,
      };
    }

    if (raw.action === 'stop' || raw.action === 'restart' || raw.action === 'rm') {
      const wasRunning =
        raw.action === 'stop'
          ? seatBg(seat).find((svc) => svc.name === serviceName)?.state === 'running'
          : undefined;
      const answer = await requestDeviceBg(
        holder ?? carrier,
        { action: raw.action, name: serviceName },
        signal,
      );
      if (!answer) return { outcome: 'device_timeout', computer };
      if (!answer.ok) return mapBgFailure(answer, computer, serviceName);
      if (raw.action === 'rm') return { outcome: 'removed', computer, serviceName };
      if (!answer.service)
        return { outcome: 'spawn_failed', computer, serviceName, detail: 'missing service record' };
      if (raw.action === 'restart')
        return { outcome: 'restarted', computer, service: answer.service };
      return {
        outcome: wasRunning === false ? 'already_ended' : 'stopped',
        computer,
        service: answer.service,
      };
    }

    return { outcome: 'invalid' };
  }
  function mapBgFailure(
    answer: BgAnswer,
    computer: string,
    serviceName: string,
    shells?: string[],
    cwd?: string,
  ): BgCommandOutcome {
    switch (answer.code) {
      case 'disabled':
        return { outcome: 'disabled', computer };
      case 'already_running':
        return { outcome: 'already_running', computer, serviceName };
      case 'not_found':
        return { outcome: 'not_found', computer, serviceName };
      case 'still_running':
        return { outcome: 'still_running', computer, serviceName };
      case 'limit_reached':
        return { outcome: 'limit_reached', computer };
      case 'invalid_shell':
        return { outcome: 'invalid_shell', computer, shell: answer.message, shells };
      case 'invalid_cwd':
        return { outcome: 'invalid_cwd', computer, cwd, detail: answer.message };
      default:
        return {
          outcome: 'spawn_failed',
          computer,
          serviceName,
          detail: answer.message,
        };
    }
  }
  // A run takes up the current device and session MCP servers immediately. A terminal reads its config at startup.
  function refreshRunMcp(run: Run | undefined) {
    if (!run?.controls.setMcpServers) return;
    let projectPath: string;
    try {
      projectPath = store.get(run.sessionId).session.projectPath;
    } catch {
      return;
    }
    const mcp = sessionMcpInjection(run.device, run.sessionId, projectPath);
    track(
      run.controls
        .setMcpServers(mcp?.servers ?? {}, mcp?.displayNames ?? {})
        .catch((error: Error) => {
          console.warn(`MCP servers of session ${run.sessionId} not updated: ${error.message}`);
        }),
    );
  }
  function refreshRunMcps(device: string) {
    for (const run of runs.values())
      if (run.device === device || sessionMcps.get(run.sessionId)?.deviceId === device)
        refreshRunMcp(run);
  }
  // Claude's forward requests waiting for the user's answer, by request ID, one per computer at a time; and where
  // the service takes them (forward-command.ts).
  const forwardAsks = new Map<
    string,
    { peer: Peer; device: string; answer: (accepted?: boolean) => void }
  >();
  let forwardRequests: { close(): Promise<void> } | undefined;
  // Claude's queries of the database (sql-command.ts).
  const sqlQueries = new SqlQueries(join(store.directory, 'sessions.sqlite'));
  let sqlRequests: { close(): Promise<void> } | undefined;
  // Puts a forward Claude asks for to the user, in the desktop client of the computer it is for, and says how it
  // ended; once the user agreed, whether it listens. The computer is the session's own, or one a host name of
  // `devices` names.
  async function askForward(
    value: unknown,
    asking: (name: string) => void,
    signal: AbortSignal,
  ): Promise<ForwardOutcome> {
    const { session, device: host } = (value ?? {}) as { session?: unknown; device?: unknown };
    const parsed = forwardRequestSchema.safeParse(value);
    if (
      closing ||
      !parsed.success ||
      typeof session !== 'string' ||
      (host !== undefined && typeof host !== 'string') ||
      !/^(?:\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]{1,253}):\d{1,5}$/.test(parsed.data.target)
    )
      return { outcome: 'invalid' };
    const request = parsed.data;
    let title: string | undefined;
    let own: string | undefined;
    try {
      const stored = store.get(session).session;
      title = stored.title;
      own = stored.device?.id === serverDevice.id ? undefined : stored.device?.id;
    } catch {}
    const bare = (host ?? 'device').replace(/-(?:pwsh|bash|zsh)$/, '');
    let id = own;
    if (bare !== 'device') {
      id = seatNamed(bare);
      if (!id) return { outcome: 'unknown' };
    } else if (!own) return { outcome: 'own' };
    const seat = seats.get(id!);
    if (!seat || !seat.door) return { outcome: 'offline', ...(host ? { name: host } : {}) };
    const name = nameOf(seat.place);
    const peer = [...seat.peers].findLast((other) => other.forwardConsent && peers.has(other));
    if (!peer) return { outcome: 'unasked', name };
    if (
      seat.door.forwards().some((forward) => forward.port === request.port) ||
      !(await portFree(request.port))
    )
      return { outcome: 'used', name };
    if (signal.aborted || !peers.has(peer)) return { outcome: 'timeout', name };
    // Checked after the wait above, so that two requests at once cannot both be put to the user.
    if ([...forwardAsks.values()].some((ask) => ask.device === seat.device))
      return { outcome: 'busy', name };
    const requestId = randomUUID();
    // The device may offer the forward before its answer arrives: what it offers from the request on counts.
    const sent = Date.now();
    const answer = await new Promise<'yes' | 'no' | 'late' | 'gone'>((resolve) => {
      const done = (result: 'yes' | 'no' | 'late' | 'gone') => {
        clearTimeout(timer);
        signal.removeEventListener('abort', withdrawn);
        forwardAsks.delete(requestId);
        resolve(result);
      };
      const timer = setTimeout(() => done('late'), ANSWER_MS);
      const withdrawn = () => done('late');
      signal.addEventListener('abort', withdrawn);
      forwardAsks.set(requestId, {
        peer,
        device: seat.device,
        answer: (accepted) => done(accepted === undefined ? 'gone' : accepted ? 'yes' : 'no'),
      });
      send(peer, {
        type: 'forward.request',
        requestId,
        ...request,
        ...(title ? { session: { id: session, title } } : {}),
      });
      asking(name);
    });
    if (answer === 'late' && peers.has(peer)) send(peer, { type: 'forward.withdrawn', requestId });
    if (answer !== 'yes')
      return {
        outcome: answer === 'no' ? 'declined' : answer === 'late' ? 'timeout' : 'offline',
        name,
      };
    // The device saved the forward and offers its forwards again, through whichever connection carries its
    // commands: how this one stands comes with that offer.
    for (let waited = 0; waited < 15_000 && !signal.aborted; waited += 250) {
      const current = seats.get(seat.device);
      const carrier = current
        ? [...current.peers].find((other) => other.tunnel && current.door?.uses(other.tunnel))
        : undefined;
      const stood =
        carrier?.forwardStates && carrier.forwardStates.at >= sent
          ? carrier.forwardStates.states.find((forward) => forward.port === request.port)
          : undefined;
      if (stood) return { outcome: stood.state, name };
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return { outcome: 'pending', name };
  }
  // Keystrokes, resizes and flow-control acknowledgments carry no request ID and get no response.
  function controlTerminal(peer: Peer, control: TerminalControl) {
    const current = terminals.get(control.sessionId);
    if (!current || current.owner !== peer || current.id !== control.terminalId) {
      send(peer, {
        type: 'connection.error',
        code: 'terminal_inactive',
        ...said(phrase('service:terminal.endedOrNotOwner')),
      });
      return;
    }
    try {
      if (control.type === 'terminal.input') {
        current.focused = focusIn(control.data) ?? current.focused;
        current.process?.write(control.data);
        interruptingTerminal(current, control.data);
      } else if (control.type === 'terminal.resize')
        current.process?.resize(control.cols, control.rows);
      else current.process?.acknowledge(control.bytes);
    } catch {
      const task = current.process?.close();
      if (task) track(task);
    }
  }
  // A request ID is answered once: a resend gets the same response, never a second execution.
  function dispatch(peer: Peer, command: Command) {
    // Reauthentication proofs and imported private keys must not stay in the request cache.
    const serialized =
      command.type.startsWith('web.') ||
      ['account.token', 'pool.account.token', 'account.code', 'pool.account.code'].includes(
        command.type,
      )
        ? createHash('sha256').update(JSON.stringify(command)).digest('hex')
        : JSON.stringify(command);
    const previous = peer.responses.get(command.requestId);
    if (previous) {
      if (previous.command === serialized)
        void previous.response.then((response) => send(peer, response));
      else
        send(peer, {
          type: 'response',
          requestId: command.requestId,
          ok: false,
          code: 'request_conflict',
          ...said(phrase('service:request.conflict')),
        });
      return;
    }
    const response = execute(peer, command).then(
      (sessionId): ServerMessage => ({
        type: 'response',
        requestId: command.requestId,
        ok: true,
        sessionId,
      }),
      (error): ServerMessage => {
        // A domain error is an answer the client shows; anything else is a fault only the log can explain.
        if (!(error instanceof DomainError)) logFailure(`command ${command.type}`, error);
        return {
          type: 'response',
          requestId: command.requestId,
          ok: false,
          code: error instanceof DomainError ? error.code : 'internal_error',
          ...(error instanceof DomainError
            ? { message: error.message, ...(error.phrase && { phrase: error.phrase }) }
            : said(phrase('service:failed'))),
        };
      },
    );
    peer.responses.set(command.requestId, { command: serialized, response });
    // A resend follows its request closely: the latest few are all that can still be asked for again.
    if (peer.responses.size > REMEMBERED)
      peer.responses.delete(peer.responses.keys().next().value!);
    track(response.then((value) => send(peer, value)));
  }
  // The computer's place here, made when the first of its connections says which computer it is.
  function enter(peer: Peer) {
    const place = deviceOf(peer);
    const device = place.id;
    let seat = seats.get(device);
    if (!seat) {
      seat = { device, place, peers: new Set() };
      seats.set(device, seat);
      events.device('DeviceOnline', place);
      if (options.tunnel) {
        seat.door = new Door(options.tunnel, store.directory, device);
        seat.opening = seat.door.start();
        seat.opening.catch(() => {});
      }
    }
    clearTimeout(seat.away);
    seat.away = undefined;
    seat.place = place;
    seat.peers.add(peer);
    if (store.seeDevice(place)) renamedDevice(device);
    markBgDeviceOnline(device);
    return seat;
  }
  // The channel that carries a computer's commands: its desktop client's while one is there, for some of the
  // computer's MCP servers (the built-in browser) are served by the desktop process alone and ccdt leaves the
  // commands to it; otherwise the newest that is ready. `ccdt online` keeps a channel of its own for the background
  // services it holds, and a reconnect may bring it back after the desktop's: it does not take the commands over.
  function carrierOf(seat: Seat) {
    const ready = [...seat.peers].filter((other) => other.tunnel?.ssh && peers.has(other));
    return (ready.findLast((other) => other.desktop) ?? ready.at(-1))?.tunnel;
  }
  // A connection whose channel is ready: it carries the computer's commands from now on if it is the one to.
  async function adopt(peer: Peer) {
    if (!peer.device || !peer.tunnel?.ssh) return;
    const seat = seats.get(peer.device.id);
    if (!seat?.door) return;
    await seat.opening;
    const hadSessionMcp = seat.door.sessionMcp;
    if (peers.has(peer) && seat.peers.has(peer)) {
      seat.door.use(carrierOf(seat));
      if (peer.tunnel.bg.length) settleBgWaiters(seat.device, seatBg(seat));
    }
    announce();
    // One that has not said yet does so once it is ready, and the runs take its servers up then.
    if (mcpOffered.has(peer.tunnel) || hadSessionMcp !== seat.door.sessionMcp)
      refreshRunMcps(seat.device);
  }
  // Nothing more is kept for a computer: its runs end and its door closes.
  function vacate(seat: Seat, reason: Words) {
    clearTimeout(seat.away);
    if (seats.get(seat.device) !== seat) return;
    seats.delete(seat.device);
    events.device('DeviceOffline', seat.place);
    for (const run of runs.values()) if (run.device === seat.device) cancel(run, reason);
    for (const terminal of terminals.values())
      if (terminal.device === seat.device) {
        const task = terminal.process?.close();
        if (task) track(task);
      }
    if (seat.door) track(seat.door.close(), tunnelTasks);
    announce();
  }
  // What belongs to the connection itself ends with it: its terminal, its tunnel. The runs of its computer go on.
  // If no other connection of that computer is here they are given `graceMs` for one to come back, unless the
  // client said it was leaving; nothing is replayed for a later connection either way. A sign-in goes on too: the
  // person is in a browser meanwhile, where a phone may suspend the page or a laptop drop its network, and the
  // link is shown again to the connection that comes back; the sign-in ends by itself after its timeout.
  function release(peer: Peer) {
    peers.delete(peer);
    const withdrawn: string[] = [];
    for (const [sessionId, registration] of sessionMcps) {
      if (registration.peer !== peer) continue;
      sessionMcps.delete(sessionId);
      withdrawn.push(sessionId);
    }
    for (const ask of forwardAsks.values()) if (ask.peer === peer) ask.answer();
    for (const ask of bgAsks.values()) if (ask.peer === peer) ask.resolve(undefined);
    peer.history?.cancel();
    if (login?.owner === peer) login.process.cancel();
    for (const item of poolLogins.values()) if (item.owner === peer) item.process.cancel();
    for (const terminal of terminals.values())
      if (terminal.owner !== peer) continue;
      // A client that said it is leaving closed its window: the terminal ends, as a local CLI's would.
      else if (!peer.left) detachTerminal(terminal);
      else {
        const task = terminal.process?.close();
        if (task) track(task);
      }
    const seat = peer.device && seats.get(peer.device.id);
    if (seat?.peers.delete(peer)) {
      if (peer.tunnel && seat.door?.uses(peer.tunnel)) {
        const hadSessionMcp = seat.door.sessionMcp;
        seat.door.use(carrierOf(seat));
        if (hadSessionMcp !== seat.door.sessionMcp) refreshRunMcps(seat.device);
      }
      if (!seat.peers.size) {
        markBgDeviceAway(seat.device, peer.left);
        // Leaving on purpose stops what the computer does, as it does its runs; a lost connection does not.
        const waiting =
          [...runs.values()].some((run) => run.device === seat.device) ||
          [...terminals.values()].some((terminal) => terminal.device === seat.device);
        const gone = phrase(
          options.claude ? 'service:stopped.disconnectedNative' : 'service:stopped.disconnected',
        );
        if (peer.left || !waiting || !graceMs) vacate(seat, gone);
        else {
          seat.away = setTimeout(
            () =>
              vacate(
                seat,
                phrase('service:stopped.offline', { count: Math.round(graceMs / 1000) }),
              ),
            graceMs,
          );
          // A service that stops drops its connections as well: this must not keep its process waiting.
          seat.away.unref();
        }
      }
    }
    for (const sessionId of withdrawn) refreshRunMcp(runs.get(sessionId));
    if (peer.tunnel) track(peer.tunnel.close(), tunnelTasks);
    for (const socket of fileConnections.get(peer.id) ?? []) socket.terminate();
    fileConnections.delete(peer.id);
    announce();
  }

  wss.on(
    'connection',
    (
      socket: WebSocket,
      address: string,
      context?: { browser?: string; origin: string; proxied?: boolean },
    ) => {
      void releases.refresh();
      const peer: Peer = {
        socket,
        id: randomUUID(),
        address,
        authenticated: false,
        browser: context?.browser,
        origin: context?.origin,
        proxied: context?.proxied,
        name: '',
        registering: false,
        left: false,
        subscriptions: new Set(),
        responses: new Map(),
      };
      peers.add(peer);
      // Browsers wait for sign-in in places of their own, so that they cannot crowd out desktops.
      const gate = peer.browser ? web.throttle : throttle;
      if (peer.browser && !web.attach(peer.browser, socket)) {
        peers.delete(peer);
        gate.leave(address);
        socket.close(4001, 'Browser session unavailable');
        return;
      }
      const opened = Date.now();
      const authTimer = setTimeout(() => socket.close(4001, 'Authentication timeout'), 5000);
      // A long unattended run should survive a brief network stall: only two pings in a row without an answer,
      // about 45 seconds of silence, end the connection.
      let missed = 0;
      let timedOut = false;
      // Whether this connection still holds one of the places for those that have not signed in.
      let signedIn = false;
      let greeted = false;
      socket.on('pong', () => {
        missed = 0;
      });
      const heartbeat = setInterval(() => {
        if (missed >= 2) {
          timedOut = true;
          socket.terminate();
          return;
        }
        missed++;
        socket.ping();
      }, 15000);
      socket.on('error', () => socket.terminate());
      socket.on('message', (data, isBinary) => {
        let value: unknown;
        try {
          if (isBinary) throw new Error('Binary frame');
          value = JSON.parse(data.toString('utf8'));
        } catch {
          send(peer, {
            type: 'connection.error',
            code: 'invalid_json',
            ...said(phrase('service:connection.invalidJson')),
          });
          socket.close(4002, 'Invalid frame');
          return;
        }
        if (!peer.authenticated) {
          // Only the first frame signs in. What a refused client sent after it is not another attempt.
          if (greeted) return;
          greeted = true;
          const kind = !peer.browser && (value as { type?: unknown } | null)?.type;
          if (
            kind === 'tunnel.carrier'
              ? attachCarrier(peer, value)
              : kind === 'files.attach'
                ? attachFiles(peer, value)
                : authenticate(peer, value)
          ) {
            clearTimeout(authTimer);
            signedIn = true;
            gate.leave(address);
          }
          return;
        }
        if (peer.browser) {
          if (!web.active(peer.browser)) {
            socket.close(4001, 'Browser session ended');
            return;
          }
          if (webActivitySchema.safeParse(value).success) {
            web.touch(peer.browser);
            return;
          }
          const type = (value as { type?: unknown } | null)?.type;
          if (
            type === 'device' ||
            type === 'auth' ||
            type === 'web.auth' ||
            type === 'bg.offer' ||
            type === 'bg.answer' ||
            (typeof type === 'string' &&
              (type.startsWith('tunnel.') ||
                type.startsWith('forward.') ||
                type.startsWith('mcp.')))
          ) {
            socket.close(4003, 'Browser execution frames are not allowed');
            return;
          }
        }
        const credentials = tunnelCredentialsSchema.safeParse(value);
        if (credentials.success) {
          registerTunnel(peer, credentials.data);
          return;
        }
        const offer = forwardOfferSchema.safeParse(value);
        if (offer.success) {
          offerForwards(peer, offer.data.forwards);
          return;
        }
        const answer = forwardAnswerSchema.safeParse(value);
        if (answer.success) {
          const ask = forwardAsks.get(answer.data.requestId);
          if (ask?.peer === peer) ask.answer(answer.data.accepted);
          return;
        }
        const mcpOffer = mcpOfferSchema.safeParse(value);
        if (mcpOffer.success) {
          offerMcps(peer, mcpOffer.data.servers);
          return;
        }
        const remotes = projectRemotesSchema.safeParse(value);
        if (remotes.success) {
          reportRemotes(peer, remotes.data.remotes);
          return;
        }
        const bgOffer = bgOfferSchema.safeParse(value);
        if (bgOffer.success) {
          offerBg(peer, bgOffer.data.services);
          return;
        }
        const bgAnswer = bgAnswerSchema.safeParse(value);
        if (bgAnswer.success) {
          const ask = bgAsks.get(bgAnswer.data.requestId);
          if (ask?.peer === peer) ask.resolve(bgAnswer.data);
          return;
        }
        const identity = deviceIdentitySchema.safeParse(value);
        if (identity.success) {
          if (identity.data.id === serverDevice.id) {
            socket.close(4003, 'Reserved device');
            return;
          }
          peer.device = {
            id: identity.data.id,
            name: peer.name,
            ...(identity.data.platform ? { platform: identity.data.platform } : {}),
          };
          peer.forwardConsent = identity.data.forwardConsent === true;
          peer.desktop = identity.data.desktop === true;
          // With the line written when it closes, this tells which computer a connection was and how long it held.
          if (!closing)
            console.log(
              `Connection ${peer.id.slice(0, 8)} opened: device "${peer.name}" (${identity.data.id.slice(0, 8)}) from ${address}`,
            );
          for (const session of store.named(peer.device))
            broadcast({ type: 'session.updated', session });
          announceProjects();
          enter(peer);
          announce();
          track(adopt(peer), tunnelTasks);
          return;
        }
        if (leaveSchema.safeParse(value).success) {
          peer.left = true;
          return;
        }
        const control = terminalControlSchema.safeParse(value);
        if (control.success) {
          if (peer.browser && control.data.type === 'terminal.input') web.touch(peer.browser);
          controlTerminal(peer, control.data);
          return;
        }
        const historyControl = historyControlSchema.safeParse(value);
        if (historyControl.success) {
          if (historyControl.data.type === 'session.history.next')
            peer.history?.next(historyControl.data.requestId);
          else peer.history?.cancel(historyControl.data.requestId);
          return;
        }
        const command = commandSchema.safeParse(value);
        if (!command.success) {
          // A request is answered as one that failed, for whoever waits on it to know; what asked nothing is told
          // to the connection.
          const requestId = requestIdOf(value);
          const told = {
            code: 'invalid_command',
            ...said(phrase('service:connection.invalidCommand')),
          };
          send(
            peer,
            requestId
              ? { type: 'response', requestId, ok: false, ...told }
              : { type: 'connection.error', ...told },
          );
          return;
        }
        if (peer.browser) {
          if (!browserCommands.has(command.data.type)) {
            send(peer, {
              type: 'response',
              requestId: command.data.requestId,
              ok: false,
              code: 'web_forbidden',
              ...said(phrase('service:request.browserUnsupported')),
            });
            return;
          }
          if (browserActivity.has(command.data.type)) web.touch(peer.browser);
        }
        dispatch(peer, command.data);
      });
      socket.on('close', (code) => {
        clearTimeout(authTimer);
        clearInterval(heartbeat);
        if (!signedIn) gate.leave(address);
        // Why a connection ended is the first thing needed when a run was cut short.
        const device = peer.device?.id;
        const before = [...runs.values()].filter((run) => run.device === device).length;
        release(peer);
        // A native run that is being ended takes a moment to go: what became of the runs is told by whether the
        // computer still has a place here.
        const seat = device ? seats.get(device) : undefined;
        if (peer.authenticated && !closing)
          console.log(
            `Connection ${peer.id.slice(0, 8)} closed after ${Math.round((Date.now() - opened) / 1000)} s: ${peer.left ? 'the client left' : timedOut ? 'no heartbeat answer for 45s' : `code ${code}`}; runs of its device: ${before}${!before ? '' : !seat ? ', ended' : seat.away ? `, kept for ${Math.round(graceMs / 1000)} s` : ', going on over another connection'}`,
          );
      });
    },
  );
  return {
    store,
    async listen(port = 8787): Promise<string> {
      if (options.claude)
        await store
          .pruneSubagentStops((session) =>
            listSubagents(session.id, {
              dir: nativeDirectory(store.directory, session.nativeRoot ?? session.id),
            }),
          )
          .catch((error: Error) =>
            console.warn(`Subagent cleanup deferred until restart: ${error.message}`),
          );
      await releases.refresh();
      await files?.start();
      updates?.start();
      plugins.start();
      if (usageReceiver)
        options.claude!.environment = {
          ...options.claude!.environment,
          ...telemetryEnvironment(await usageReceiver.listen()),
        };
      if (pool)
        poolTimer = setInterval(() => {
          if ([...peers].some((peer) => peer.poolClient) || runs.size)
            track(refreshPool([...runs.values()].some((run) => run.quotaWaiting)));
        }, 60_000);
      if (options.tunnel) {
        forwardRequests = await listenForwardRequests(
          forwardSocket(store.directory),
          askForward,
        ).catch((error: Error) => {
          console.warn(`Claude's forward requests are not taken: ${error.message}`);
          return undefined;
        });
        bgRequests = await listenBgRequests(bgSocket(store.directory), handleBgCommand).catch(
          (error: Error) => {
            console.warn(`Claude's background service requests are not taken: ${error.message}`);
            return undefined;
          },
        );
        sqlRequests = await listenSqlRequests(sqlSocket(store.directory), (sql, signal) =>
          sqlQueries.run(sql, signal),
        ).catch((error: Error) => {
          console.warn(`Claude's queries of the database are not taken: ${error.message}`);
          return undefined;
        });
      }
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, options.host ?? '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No listening address');
      return `${options.tls ? 'https' : 'http'}://${options.host ?? '127.0.0.1'}:${address.port}`;
    },
    async close() {
      closing = true;
      clearInterval(poolTimer);
      for (const item of poolLogins.values()) item.process.cancel();
      for (const controller of poolProbes.values()) controller.abort();
      plugins.close();
      web.close();
      updates?.stop();
      login?.process.cancel();
      const terminalCleanup = Promise.all(
        [...terminals.values()].map((terminal) => terminal.process?.close()),
      );
      for (const run of runs.values()) cancel(run, phrase('service:stopped.serviceStopped'));
      for (const seat of seats.values()) clearTimeout(seat.away);
      for (const ask of forwardAsks.values()) ask.answer();
      for (const ask of bgAsks.values()) ask.resolve(undefined);
      for (const waiter of [...bgWaiters])
        waiter.finish({ outcome: 'offline', computer: waiter.computer });
      const forwardsClosed = forwardRequests?.close();
      const bgClosed = bgRequests?.close();
      const sqlClosed = Promise.all([sqlRequests?.close(), sqlQueries.close()]);
      compactions.clear();
      const cleanup = [
        ...[...peers].map((peer) => peer.tunnel?.close()),
        ...[...seats.values()].map((seat) => seat.door?.close()),
      ];
      for (const peer of peers) peer.socket.terminate();
      for (const open of fileConnections.values()) for (const socket of open) socket.terminate();
      files?.close();
      await Promise.all([...tasks]);
      await poolRefresh;
      await terminalCleanup;
      await Promise.all([...tunnelTasks]);
      await Promise.all(cleanup);
      await usageReceiver?.close();
      await forwardsClosed;
      await bgClosed;
      await sqlClosed;
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    },
  };
}

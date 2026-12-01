const path = require('node:path');
const {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} = require('node:fs');
const { createHash, randomBytes } = require('node:crypto');
const net = require('node:net');
const { tmpdir } = require('node:os');
const { failure } = require('./failure.cjs');

// One computer can keep several connections, each to a service of its own. A connection is a process with
// its own profile directory: the first one's is the program's profile (`base`), the others live under it.
// What they have in common is under `shared` there, one file a value, so that a window replaces a value whole
// and never part of another window's.
const main = { id: '', name: '主连接' };
const idPattern = /^[a-z0-9]{8}$/;
const directory = (base, id) => (id ? path.join(base, 'connections', id) : base);
const sharedFile = (base, key) => path.join(base, 'shared', `${key}.json`);

function readShared(base, key) {
  try {
    return JSON.parse(readFileSync(sharedFile(base, key), 'utf8'));
  } catch {
    return undefined;
  }
}
// Another window may be reading the file at this moment, which Windows answers by refusing the rename.
function writeShared(base, key, value) {
  const target = sharedFile(base, key);
  mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value));
  for (let attempt = 0; ; attempt++) {
    try {
      return renameSync(temporary, target);
    } catch (error) {
      if (attempt === 4) throw error;
    }
  }
}

const settingsFile = (base, id) => path.join(directory(base, id), 'settings.json');
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}
const readSettings = (base, id) => readJson(settingsFile(base, id)) ?? {};
function writeSettings(base, id, values) {
  const target = settingsFile(base, id);
  mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ ...readSettings(base, id), ...values }));
  for (let attempt = 0; ; attempt++) {
    try {
      return renameSync(temporary, target);
    } catch (error) {
      if (attempt === 4) throw error;
    }
  }
}
function loginOf(base, id) {
  const login = readSettings(base, id).login;
  return login && typeof login.url === 'string' && login.url ? login : null;
}

const named = (name) => {
  const text = String(name ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || text.length > 24) throw failure('desktop:connections.nameTooLong', { max: 24 });
  return text;
};
// The first connection always leads the list, under its own name unless the user gave it another.
function list(base) {
  const saved = readShared(base, 'connections');
  const entries = (Array.isArray(saved) ? saved : []).filter(
    (entry) =>
      entry &&
      typeof entry.name === 'string' &&
      entry.name &&
      (entry.id === '' || idPattern.test(entry.id)),
  );
  const unique = entries.filter(
    (entry, index) => entries.findIndex((item) => item.id === entry.id) === index,
  );
  return [
    { ...main, ...unique.find((entry) => !entry.id) },
    ...unique.filter((entry) => entry.id),
  ].map(({ id, name }) => ({ id, name }));
}
function taken(entries, name, except) {
  if (entries.some((entry) => entry.id !== except && entry.name === name))
    throw failure('desktop:connections.nameTaken');
}
function create(base, name) {
  const entries = list(base);
  if (entries.length >= 12) throw failure('desktop:connections.tooMany', { max: 12 });
  const entry = { id: randomBytes(4).toString('hex'), name: named(name) };
  taken(entries, entry.name);
  mkdirSync(directory(base, entry.id), { recursive: true });
  writeShared(base, 'connections', [...entries, entry]);
  return entry;
}
function rename(base, id, name) {
  const entries = list(base);
  const entry = entries.find((item) => item.id === id);
  if (!entry) throw failure('desktop:error.connectionGone');
  entry.name = named(name);
  taken(entries, entry.name, id);
  writeShared(base, 'connections', entries);
}
// Each process writes its ID into its profile while it runs. An ID the system gave to another program since
// only makes a connection look open, which costs the user a second try.
const instanceFile = (base, id) => path.join(directory(base, id), 'instance.json');
function running(base, id) {
  try {
    process.kill(JSON.parse(readFileSync(instanceFile(base, id), 'utf8')).pid, 0);
    return true;
  } catch {
    return false;
  }
}
// While a connection's execution channel is up it says so, with its process and service, for ccdt of this computer:
// signed in to the same service, ccdt then opens no channel of its own and leaves Claude's commands to this one,
// until it is gone (see `desktopCarries` in apps/cli/src/online.mjs).
function carrying(base, id, url, on) {
  const file = path.join(directory(base, id), 'online.json');
  if (on) writeFileSync(file, JSON.stringify({ pid: process.pid, url }), { mode: 0o600 });
  else rmSync(file, { force: true });
}
// With it go the sessions the connection has running and the folders they work in.
function mark(base, id, on, runs = []) {
  if (on) writeFileSync(instanceFile(base, id), JSON.stringify({ pid: process.pid, runs }));
  else rmSync(instanceFile(base, id), { force: true });
}

// A running connection's window listens here for the program's other processes: to be shown, or to quit. Starting
// a process on its profile instead would have a second process write the profile's encryption key, which the
// system keeps only some seconds after a start: a token remembered in that time could not be read again.
function controlPath(base, id) {
  const hash = createHash('sha256').update(directory(base, id)).digest('hex').slice(0, 16);
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\cc-desk-tunnel-${hash}`
    : path.join(tmpdir(), `cc-desk-tunnel-${hash}.sock`);
}
function listen(base, id, commands) {
  const where = controlPath(base, id);
  if (process.platform !== 'win32') rmSync(where, { force: true });
  const server = net.createServer((socket) => {
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      text += chunk;
      if (text.length > 16) socket.destroy();
    });
    socket.on('end', () => {
      socket.end();
      if (Object.hasOwn(commands, text)) commands[text]();
    });
    socket.on('error', () => {});
  });
  server.on('error', () => {});
  server.listen(where);
  return server;
}
// Whether the window took the command.
function tell(base, id, command) {
  return new Promise((done) => {
    const socket = net.connect(controlPath(base, id));
    const timer = setTimeout(() => socket.destroy(), 3000);
    socket.on('connect', () => socket.end(command));
    socket.on('error', () => {});
    socket.on('close', (failed) => {
      clearTimeout(timer);
      done(!failed);
    });
  });
}

// Whether the connection has not signed in yet; see `create`.
const pending = (base, id) => !!readSettings(base, id).pending;

// The one connection that signs in by itself when the program is started with no window open. Earlier versions
// kept the choice with each connection's sign-in; the first such one is taken over.
function autoLogin(base) {
  const saved = readShared(base, 'autoLogin');
  const entries = list(base);
  const id =
    saved === undefined
      ? entries.find((entry) => loginOf(base, entry.id)?.autoLogin === true)?.id
      : saved?.id;
  return typeof id === 'string' &&
    entries.some((entry) => entry.id === id) &&
    loginOf(base, id)?.token
    ? id
    : null;
}
function setAutoLogin(base, id, on) {
  const current = autoLogin(base);
  const next = on ? id : current === id ? null : current;
  if (next !== current || readShared(base, 'autoLogin') === undefined)
    writeShared(base, 'autoLogin', { id: next });
}
// The connections, the latest signed in first. `url` is empty for one an earlier version made that has not kept
// its address, as those versions kept it only with a remembered token.
function accounts(base) {
  const auto = autoLogin(base);
  return list(base)
    .filter((entry) => !pending(base, entry.id))
    .map((entry) => {
      const login = loginOf(base, entry.id);
      return {
        ...entry,
        label: labelOf(base, entry),
        url: login?.url ?? '',
        fingerprint: String(login?.fingerprint ?? ''),
        mode: login?.mode === 'local' ? 'local' : 'remote',
        saved: !!login?.token,
        autoLogin: entry.id === auto,
        usedAt: Number(login?.usedAt) || 0,
      };
    })
    .sort((a, b) => b.usedAt - a.usedAt);
}
// The connection that has signed in to the service, if one has.
function owner(base, url) {
  const key = serviceKey(url);
  return accounts(base).find((entry) => entry.url && serviceKey(entry.url) === key) ?? null;
}

// What the other connections have running now, for a window to warn of two sessions in one folder.
function busy(base, except) {
  return list(base)
    .filter((entry) => entry.id !== except && running(base, entry.id))
    .map((entry) => {
      let runs = [];
      try {
        runs = JSON.parse(readFileSync(instanceFile(base, entry.id), 'utf8')).runs;
      } catch {}
      return {
        name: entry.name,
        runs: (Array.isArray(runs) ? runs : []).filter(
          (run) => typeof run?.id === 'string' && typeof run?.folder === 'string',
        ),
      };
    })
    .filter((entry) => entry.runs.length);
}
// Removing a connection removes what it kept on this computer: its saved sign-in, drafts, scheduled tasks and
// log. Sessions are the service's and stay there.
function remove(base, id) {
  const entries = list(base);
  if (!id || !entries.some((entry) => entry.id === id))
    throw failure('desktop:error.connectionGone');
  if (running(base, id)) throw failure('desktop:connections.stillOpen');
  if (autoLogin(base) === id) setAutoLogin(base, id, false);
  writeShared(
    base,
    'connections',
    entries.filter((entry) => entry.id !== id),
  );
  rmSync(directory(base, id), { recursive: true, force: true });
}
// The connection a command line asks for; one that is not in the list is the first connection.
function requested(argv, base) {
  const id = argv.find((item) => item.startsWith('--connection='))?.slice(13);
  return id && list(base).some((entry) => entry.id === id) ? id : '';
}

// Snapshot before the new renderer can save preferences without the old local project names.
function snapshotLegacyProjects(base) {
  const saved = readShared(base, 'personal-legacy-project-backup');
  if (saved) return saved;
  const legacy = readShared(base, 'legacy-projects');
  const projects = readShared(base, 'projects') ?? legacy?.projects;
  if (!Array.isArray(projects)) return null;
  const names = readShared(base, 'prefs')?.projectNames ?? legacy?.names ?? {};
  const snapshot = {
    projects: projects.filter((item) => typeof item === 'string' && item.trim()),
    names: Object.fromEntries(
      Object.entries(names).filter(([, value]) => typeof value === 'string'),
    ),
  };
  writeShared(base, 'personal-legacy-project-backup', snapshot);
  return snapshot;
}
// Keep the legacy list as a backup; each service/profile and history generation acknowledges its own copy.
function legacyProjects(base, key) {
  if (!key || (readShared(base, 'legacy-project-migrations') ?? []).includes(key)) return null;
  return snapshotLegacyProjects(base);
}
function projectsMoved(base, key) {
  if (!key) return;
  const previous = readShared(base, 'legacy-project-migrations');
  writeShared(base, 'legacy-project-migrations', [
    ...new Set([...(Array.isArray(previous) ? previous : []), key]),
  ]);
}

// What in the program's directory is this computer's; everything else there was the first connection's.
const computer = ['settings.json', 'shared', 'connections', 'launchers'];
const computerSettings = ['deviceId', 'closeToTray', 'trayHintShown', 'editor', 'workspaceRoots'];
// What an earlier version's first connection leaves in the program's directory, once it has been used.
const traces = ['Local Storage', 'logs', 'drafts.json', 'schedules.json'];
// Moves the first connection of an earlier version out of the program's directory into one of its own, with its
// profile as the system left it: its encryption key goes along, so its remembered token still reads. Only while
// its window is closed. Each step can be taken again: an interrupted move goes on at the next start.
function adopt(base) {
  const moving = path.join(base, 'shared', 'moving.json');
  const started = readJson(moving)?.id;
  const settings = readJson(path.join(base, 'settings.json')) ?? {};
  const saved = readShared(base, 'connections');
  const first = Array.isArray(saved) ? saved.find((entry) => entry?.id === '') : undefined;
  const used = traces.some((name) => existsSync(path.join(base, name)));
  if (!idPattern.test(started) && !used && !settings.login && !first) return null;
  if (alive(base)) return null;
  const id = idPattern.test(started) ? started : randomBytes(4).toString('hex');
  if (id !== started) writeShared(base, 'moving', { id });
  const target = directory(base, id);
  mkdirSync(target, { recursive: true });
  rmSync(instanceFile(base), { force: true });
  // What is there already was moved before; what an earlier version made again since stays where it is.
  for (const name of readdirSync(base).filter((item) => !computer.includes(item)))
    if (!existsSync(path.join(target, name)))
      renameSync(path.join(base, name), path.join(target, name));
  // Its sign-in goes with it; what is the computer's stays.
  const own = Object.entries(settings).filter(([key]) => !computerSettings.includes(key));
  if (own.length) {
    writeSettings(base, id, Object.fromEntries(own));
    replace(
      path.join(base, 'settings.json'),
      Object.fromEntries(
        Object.entries(settings).filter(([key]) => computerSettings.includes(key)),
      ),
    );
  }
  if (!list(base).some((entry) => entry.id === id)) {
    const others = Array.isArray(saved) ? saved.filter((entry) => entry?.id !== '') : [];
    const name =
      // 主连接 is the name earlier versions gave the first connection, which is no name of the user's.
      first && typeof first.name === 'string' && first.name !== '主连接' ? first.name : '';
    writeShared(base, 'connections', [{ id, name: named(name) }, ...others]);
  }
  if (readShared(base, 'autoLogin')?.id === '') writeShared(base, 'autoLogin', { id });
  rmSync(moving, { force: true });
  return id;
}

module.exports = {
  snapshotLegacyProjects,
  legacyProjects,
  projectsMoved,
  busy,
  carrying,
  create,
  directory,
  list,
  loginOf,
  mark,
  readSettings,
  readShared,
  remove,
  rename,
  requested,
  running,
  setAutoLogin,
  writeSettings,
  writeShared,
};

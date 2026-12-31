const {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  nativeImage,
  powerMonitor,
  powerSaveBlocker,
  safeStorage,
  session,
  ipcMain,
  dialog,
  shell,
  clipboard,
  ClipboardItem,
  net,
  nativeTheme,
  protocol,
} = require('electron');
const path = require('node:path');
const {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeSync,
} = require('node:fs');
const { copyFile, readFile, stat, writeFile } = require('node:fs/promises');
const { gitBranch } = require('./git-branch.cjs');
const { writeFiles, stillCopied } = require('./clipboard-files.cjs');
const fileLinks = require('./file-links.cjs');
const { asOnDisk } = require('./disk-path.cjs');
const { openLog } = require('./client-log.cjs');
const { loadProfiles, encodeProfiles, profileFile } = require('./connection-profiles.cjs');
const { hostname, tmpdir } = require('node:os');
const { randomUUID } = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { mkdir, readdir, rm, rmdir, unlink } = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { BridgePool } = require('./bridge-pool.cjs');
const bridges = new BridgePool((count) => keepAwake(count > 0));
const busyProfiles = new Map();
const { promisify } = require('node:util');
// Resident local MCP hub owned by this desktop process while connected; individual bridge reconnects borrow it
// so transient network drops never tear down stateful MCP upstreams.
let mcpLease = null;
let mcpIpcController = null;
const bgManagers = new Map();
let mainWindow;
let activeTray = null;
// Reload only the lost renderer in place; bridges close with notify=true so the server keeps running turns.
let recovering = false;
let lastRecovery = 0;
let recoveryPrompt = false;
let retryOnShow = false;
let rendererCleanup = Promise.resolve();
// Live credentials per profileId so a crashed renderer can reconnect even if "remember" was unchecked,
// while still respecting the latest remember/autoLogin settings saved on disk on reload.
const liveCredentials = new Map();
const recoveringProfiles = new Set();
function runningBgCount() {
  let count = 0;
  for (const manager of bgManagers.values()) count += manager.runningCount?.() ?? 0;
  return count;
}
function notifyBgFailed(info) {
  const window = shownWindow();
  if (window && !window.isDestroyed()) window.webContents.send('bg:failed', info);
}
async function releaseMcpHub() {
  const lease = mcpLease;
  mcpLease = null;
  mcpIpcController?.syncHub();
  await lease?.release();
}
async function closeBgManager() {
  const managers = [...bgManagers.values()];
  bgManagers.clear();
  await Promise.all(managers.map((manager) => manager?.close?.() ?? Promise.resolve()));
}
const connections = require('./connections.cjs');
const sharedDocument = require('./shared-document.cjs');
// See file-links.cjs: the address that pictures on this computer reach the page by.
protocol.registerSchemesAsPrivileged([
  { scheme: 'local-image', privileges: { standard: true, secure: true } },
]);
// See connections.cjs. The profile is chosen before anything is read from it, the instance lock included:
// each connection is then a single instance of its own.
const base = app.getPath('userData');
const connectionId = connections.requested(process.argv, base);
if (connectionId) {
  app.setPath('userData', connections.directory(base, connectionId));
  app.setPath('sessionData', connections.directory(base, connectionId));
}
// `--quit-connection` asks a connection's window to go the way the user's own "退出" does. Where that
// connection has no window, there is nothing to do.
const leaving = process.argv.includes('--quit-connection');
const ownsInstance = app.requestSingleInstanceLock({ leaving }) && !leaving;
// Duplicate starts and quit helpers draw no window. Avoid opening the running instance's
// Chromium shader cache even during their short startup; normal profiles remain isolated.
if (!ownsInstance) app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
if (!ownsInstance) app.quit();
if (process.platform === 'win32')
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

function currentWindow(window) {
  return window && mainWindow === window && !quitting && !window.isDestroyed();
}
function reloadConnection(window) {
  if (!currentWindow(window)) return;
  lastRecovery = Date.now();
  retryOnShow = false;
  recovering = true;
  window.webContents.reload();
}
async function retryConnection(window) {
  if (!currentWindow(window) || recoveryPrompt) return;
  recoveryPrompt = true;
  try {
    const answer = await dialog.showMessageBox(window, {
      type: 'warning',
      message: t('desktop:error.windowExited'),
      buttons: [t('common:retry'), t('common:cancel')],
      cancelId: 1,
    });
    if (answer.response === 0) reloadConnection(window);
    else if (currentWindow(window) && activeTray) {
      retryOnShow = true;
      window.hide();
    }
  } finally {
    recoveryPrompt = false;
  }
}
function showWindow() {
  const window = shownWindow();
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  if (!recoveryPrompt && (retryOnShow || window.webContents.isCrashed())) reloadConnection(window);
  window.focus();
}
app.on('second-instance', (_event, _argv, _directory, asked) =>
  asked?.leaving ? app.quit() : showWindow(),
);
// macOS: a click on the Dock icon while the window is hidden.
app.on('activate', showWindow);

// Window preferences and the optional saved sign-in live in the user's profile, outside the install directory.
// The programs that come with the client: beside it once installed, in the source tree while it is developed.
const vendorDirectory = () =>
  process.env.PROXY_VENDOR_DIR ??
  (app.isPackaged ? path.join(process.resourcesPath, 'vendor') : path.join(__dirname, '../vendor'));
const powershellPath = () =>
  app.isPackaged ? path.join(vendorDirectory(), 'pwsh/pwsh.exe') : 'pwsh.exe';
const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');
function readSettings(file = settingsPath()) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}
function writeSettings(values, file = settingsPath()) {
  const settings = { ...readSettings(file), ...values };
  writeFileSync(file, JSON.stringify(settings, null, 2));
  return settings;
}
// What is the computer's and not a connection's stays with the first connection's settings, where it was
// before there were several: which computer this is, the folders of plain sessions, how the window closes.
const computerPath = path.join(base, 'settings.json');
const readComputer = () => readSettings(computerPath);
const writeComputer = (values) => writeSettings(values, computerPath);

// See client-log.cjs. Opened on first use, once the profile directory is known.
let record;
function log(text) {
  record ??= openLog(path.join(app.getPath('userData'), 'logs'));
  record.write(text);
  return record.directory;
}

// A remote connection carries long unattended runs; the computer must not go to sleep underneath it.
// The display may still turn off.
let awake;
function keepAwake(on) {
  if (on && awake === undefined) awake = powerSaveBlocker.start('prevent-app-suspension');
  if (!on && awake !== undefined) {
    powerSaveBlocker.stop(awake);
    awake = undefined;
  }
}

// These channels answer only the application's own page.
// The words outside the page (words.mjs), in the window's language: loaded with the connection bridge, whose
// bundle holds them, before the first window opens.
let words = null;
const t = (...args) => words.t(...args);
// A request of the page. What a failure says reaches it in words: a phrase is said here.
function handle(channel, listener) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!event.senderFrame.url.startsWith('file://')) throw new Error('Untrusted renderer');
    try {
      return await listener(event, ...args);
    } catch (error) {
      if (!error?.phrase) throw error;
      throw Object.assign(new Error(words.failureText(error)), { cancelled: error.cancelled });
    }
  });
}

handle('project:choose', async (event) => {
  const window = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(window, {
    title: t('desktop:dialog.addProject'),
    properties: ['openDirectory'],
  });
  return result.canceled ? null : (result.filePaths[0] ?? null);
});
handle('project:spelling', (_event, written) => asOnDisk(String(written)));
// Which of these folders are on this computer: a session that names no computer is here when its folder is.
handle('folders:exist', (_event, folders) =>
  Promise.all(
    (Array.isArray(folders) ? folders : []).slice(0, 500).map((folder) =>
      stat(String(folder)).then(
        (found) => found.isDirectory(),
        () => false,
      ),
    ),
  ),
);
// Files the user wants to mention in a message: only their paths go to the page.
handle('files:choose', async (event) => {
  const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
    title: t('desktop:dialog.addFiles'),
    properties: ['openFile', 'multiSelections'],
  });
  return result.canceled ? [] : result.filePaths;
});
handle('document:load', () => sharedDocument.load(base));
handle('document:save', (_event, text, version) => sharedDocument.save(base, text, version));
handle('document:import', async (event) => {
  const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
    title: '导入共享 Markdown',
    properties: ['openFile'],
    filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }],
  });
  return result.canceled || !result.filePaths[0]
    ? null
    : sharedDocument.importFile(result.filePaths[0]);
});
// A picture that is only on the clipboard has no file Claude could be pointed at. It is written into the
// profile, from where Claude reads it like any other attached file; a week later it is removed at start. The types
// are those Claude Code's Read takes as pictures; `ccdt acp` saves the pictures of a prompt the same way (acp.mjs).
const pastedDirectory = () => path.join(app.getPath('userData'), 'pasted');
const pictureTypes = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};
handle('image:save', async (_event, type, bytes) => {
  const extension = pictureTypes[String(type)];
  if (!extension || !(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 20 << 20)
    throw new Error(t('desktop:error.imageTooLarge'));
  await mkdir(pastedDirectory(), { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const target = path.join(pastedDirectory(), `${stamp}-${randomUUID().slice(0, 6)}.${extension}`);
  await writeFile(target, bytes);
  return target;
});
async function clearPastedPictures() {
  for (const name of await readdir(pastedDirectory()).catch(() => [])) {
    const file = path.join(pastedDirectory(), name);
    const age = Date.now() - (await stat(file).catch(() => ({ mtimeMs: Date.now() }))).mtimeMs;
    if (age > 7 * 24 * 3600 * 1000) await unlink(file).catch(() => {});
  }
}
// Writes text the page produced (an exported session) where the user chooses.
handle('file:save', async (event, name, text) => {
  const result = await dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender), {
    title: t('desktop:dialog.export'),
    defaultPath: path.join(app.getPath('downloads'), path.basename(String(name))),
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  });
  if (result.canceled || !result.filePath) return false;
  await writeFile(result.filePath, String(text), 'utf8');
  return true;
});
handle('folder:open', async (_event, directory) => {
  const target = path.resolve(String(directory));
  if (!(await stat(target)).isDirectory()) throw new Error(t('desktop:error.notFolder'));
  const failure = await shell.openPath(target);
  if (failure) throw new Error(failure);
});
handle('log:open', async () => {
  const failure = await shell.openPath(log('The log folder was opened.'));
  if (failure) throw new Error(failure);
});
// The installed program has no menu that opens the developer tools, and none of the page's shortcuts does:
// they open from the settings page, in a window of their own, for looking into a problem of the interface.
handle('devtools:open', (event) => {
  log('The developer tools were opened.');
  event.sender.openDevTools({ mode: 'detach' });
});
handle('git:branch', (_event, directory) => gitBranch(directory));
// The file panel: this computer's files, and over SFTP those of the service and of the user's other computers
// (see files.mjs), through the connection this window has. A new connection is a new set of SFTP sessions.
const { FilePool } = require('./file-pool.cjs');
const panelFiles = new FilePool(bridges.entries);
async function panel(profileId = 'default') {
  const { createFiles } = await import(
    pathToFileURL(path.join(__dirname, 'proxy-bridge.mjs')).href
  );
  return panelFiles.get(String(profileId), (opts) =>
    createFiles({ powershell: powershellPath(), ...opts }),
  );
}
const closePanel = (profileId) => panelFiles.close(String(profileId));

const text = (value) => {
  if (typeof value !== 'string' || !value) throw new Error('Expected a path');
  return value;
};
const texts = (values) => {
  if (!Array.isArray(values) || !values.length) throw new Error('Expected paths');
  return values.map(text);
};
handle('panel:list', async (_event, target, directory, profileId) =>
  (await panel(profileId)).list(text(target), text(directory)),
);
handle('panel:home', async (_event, target, profileId) =>
  (await panel(profileId)).home(text(target)),
);
// Where to save what is downloaded from the panel.
handle('panel:choose-folder', async (event) => {
  const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
    title: t('desktop:dialog.saveWhere'),
    properties: ['openDirectory', 'createDirectory'],
  });
  return result.canceled ? null : (result.filePaths[0] ?? null);
});
handle('panel:stat', async (_event, target, file, profileId) =>
  (await panel(profileId)).stat(text(target), text(file)),
);
handle('panel:read', async (_event, target, file, limit, profileId) =>
  (await panel(profileId)).read(text(target), text(file), Number(limit) || undefined),
);
handle('panel:mkdir', async (_event, target, directory, profileId) =>
  (await panel(profileId)).mkdir(text(target), text(directory)),
);
handle('panel:rename', async (_event, target, from, to, profileId) =>
  (await panel(profileId)).rename(text(target), text(from), text(to)),
);
handle('panel:rename-local', async (_event, from, to, profileId) =>
  (await panel(profileId)).renameLocal('local', texts(from), texts(to)),
);
handle('panel:remove', async (_event, target, files, profileId) =>
  (await panel(profileId)).remove(text(target), texts(files)),
);
handle('panel:exists', async (_event, target, directory, names, profileId) =>
  (await panel(profileId)).exists(text(target), text(directory), texts(names)),
);
const transfers = new Map();
handle('panel:transfer', async (event, id, request, profileId = 'default') => {
  const controller = new AbortController();
  const key = JSON.stringify([String(profileId), text(id)]);
  transfers.set(key, controller);
  try {
    return await (
      await panel(profileId)
    ).transfer({
      from: { target: text(request?.from?.target), paths: texts(request?.from?.paths) },
      to: { target: text(request?.to?.target), dir: text(request?.to?.dir) },
      conflict: ['replace', 'skip', 'resume', 'exclusive'].includes(request?.conflict)
        ? request.conflict
        : 'exclusive',
      signal: controller.signal,
      progress: (report) => {
        if (!event.sender.isDestroyed())
          event.sender.send('panel:progress', id, report, String(profileId));
      },
    });
  } catch (error) {
    // A transfer the panel stopped did not fail.
    if (error?.cancelled) return { files: 0, bytes: 0, cancelled: true };
    throw error;
  } finally {
    transfers.delete(key);
  }
});
handle('panel:cancel', (_event, id, profileId = 'default') =>
  transfers.get(JSON.stringify([String(profileId), text(id)]))?.abort(),
);
handle('panel:changes', async (_event, directory) => {
  const { gitChanges } = await import(pathToFileURL(path.join(__dirname, 'proxy-bridge.mjs')).href);
  return gitChanges(text(directory));
});
handle('panel:committed', async (_event, file) => {
  const { gitCommitted } = await import(
    pathToFileURL(path.join(__dirname, 'proxy-bridge.mjs')).href
  );
  return gitCommitted(text(file));
});
// Dragging files and folders of this computer out of the panel, to the desktop, a folder window or another program,
// or onto a folder of the panel. It has to start while the drag does, so it is a message, not a request.
ipcMain.on('panel:drag', (event, files) => {
  if (
    !event.senderFrame.url.startsWith('file://') ||
    !Array.isArray(files) ||
    !files.length ||
    files.some((item) => typeof item !== 'string' || !path.isAbsolute(item))
  )
    return;
  event.sender.startDrag({
    file: files[0],
    files,
    icon: nativeImage.createFromPath(path.join(__dirname, 'icon.png')).resize({ width: 32 }),
  });
});
handle('clipboard:write', (_event, text) => {
  if (typeof text !== 'string') throw new Error('Expected clipboard text');
  return clipboard.writeText(text);
});
// Files of this computer copied in the panel: on the system clipboard as files, which a folder window, a chat program
// or the message box pastes.
handle('clipboard:files', async (_event, paths, options) => {
  if (
    !Array.isArray(paths) ||
    !paths.length ||
    paths.some((item) => typeof item !== 'string' || !path.isAbsolute(item))
  )
    throw new Error('Expected file paths');
  return writeFiles(paths, { clipboard, ClipboardItem, cut: options?.cut === true });
});
handle('clipboard:matches', (_event, receipt) => stillCopied(clipboard, receipt));
// Files of another computer copied in the panel are fetched first, each copy into a folder of its own; a week later
// the folder is removed at start.
const copiedDirectory = () => path.join(own(), 'copied');
handle('clipboard:folder', async () => {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const folder = path.join(copiedDirectory(), `${stamp}-${randomUUID().slice(0, 6)}`);
  await mkdir(folder, { recursive: true });
  return folder;
});
async function clearCopiedFiles() {
  for (const name of await readdir(copiedDirectory()).catch(() => [])) {
    const folder = path.join(copiedDirectory(), name);
    const age = Date.now() - (await stat(folder).catch(() => ({ mtimeMs: Date.now() }))).mtimeMs;
    if (age > 7 * 24 * 3600 * 1000)
      await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}
// The official sign-in page and this project's own page open in the user's browser; nothing else is handed to the
// system.
handle('external:open', async (event, target) => {
  const url = new URL(String(target));
  if (
    url.protocol !== 'https:' ||
    !/(^|\.)(claude\.com|claude\.ai|anthropic\.com)$|^github\.com$/.test(url.hostname)
  )
    throw new Error('Unexpected link');
  await shell.openExternal(url.toString());
});
// Links in replies, which the user clicked. A web address goes to the browser. A file is opened, shown in its
// folder or given to a code editor at its line, as file-links.cjs allows; what is said back is for the user.
handle('link:open', async (_event, target) => {
  const url = new URL(String(target));
  if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) throw new Error('Unexpected link');
  await shell.openExternal(url.href);
});
// The installed editors, the one chosen last from a link's menu first. Asking the system blocks (on Linux it runs
// xdg-mime for each), so the answer is kept a minute.
let installedEditors = { at: 0, editors: [] };
function linkEditors() {
  if (Date.now() - installedEditors.at > 60_000)
    installedEditors = {
      at: Date.now(),
      editors: fileLinks.editors.filter(({ scheme }) =>
        app.getApplicationNameForProtocol(`${scheme}://`),
      ),
    };
  const installed = installedEditors.editors;
  const chosen = installed.find(({ scheme }) => scheme === readComputer().editor);
  return chosen ? [chosen, ...installed.filter((editor) => editor !== chosen)] : installed;
}
async function linkedPath(target) {
  const file = fileLinks.localPath(target, path.isAbsolute);
  if (!file) throw new Error('Unexpected path');
  const found = await stat(file).catch(() => null);
  if (!found) return { file, kind: 'missing', runs: false, size: 0 };
  const directory = found.isDirectory();
  const runs = fileLinks.runs(file, {
    platform: process.platform,
    directory,
    mode: found.mode,
    pathext: process.env.PATHEXT,
  });
  return { file, kind: directory ? 'directory' : 'file', runs, size: found.size };
}
handle('path:inspect', async (_event, target) => {
  const { kind, runs } = await linkedPath(target);
  return {
    kind,
    runs,
    editors: linkEditors(),
    openWith: ['win32', 'darwin'].includes(process.platform),
  };
});
handle('path:act', async (event, action, target, options) => {
  const { file, kind, runs, size } = await linkedPath(target);
  const { line, column, editor } = options ?? {};
  const position = [line, column].map((value) =>
    Number.isInteger(value) && value > 0 ? value : undefined,
  );
  if (kind === 'missing') return t('desktop:open.missing');
  const open = async () => {
    const failure = await shell.openPath(file);
    return failure ? t('desktop:open.failed', { reason: failure }) : '';
  };
  const edit = async (chosen) => {
    await shell.openExternal(fileLinks.editorUrl(chosen.scheme, file, ...position));
    return '';
  };
  if (action === 'open') {
    const [first] = linkEditors();
    if (kind === 'file' && position[0] && first) return edit(first);
    if (!runs) return open();
    shell.showItemInFolder(file);
    return t('desktop:open.program');
  }
  if (action === 'reveal') {
    shell.showItemInFolder(file);
    return '';
  }
  if (kind !== 'file') throw new Error('Not a file');
  if (action === 'editor') {
    const chosen = linkEditors().find(({ scheme }) => scheme === editor);
    if (!chosen) throw new Error('Unknown editor');
    writeComputer({ editor: chosen.scheme });
    return edit(chosen);
  }
  if (action === 'content') {
    if (size > 1024 * 1024) return t('desktop:open.tooLarge');
    const bytes = await readFile(file);
    if (bytes.includes(0)) return t('desktop:open.notText');
    await clipboard.writeText(bytes.toString('utf8'));
    return t('desktop:open.copied');
  }
  if (action === 'save') {
    const result = await dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender), {
      title: t('desktop:dialog.saveAs'),
      defaultPath: path.join(app.getPath('downloads'), path.basename(file)),
    });
    if (result.canceled || !result.filePath) return '';
    await copyFile(file, result.filePath);
    return t('desktop:open.saved');
  }
  if (runs) throw new Error('Refused to run');
  if (action === 'default') return open();
  if (action === 'with' && process.platform === 'darwin') {
    const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
      title: t('desktop:dialog.openWith', { name: path.basename(file) }),
      defaultPath: '/Applications',
      properties: ['openFile'],
      filters: [{ name: t('desktop:dialog.applications'), extensions: ['app'] }],
    });
    if (result.canceled || !result.filePaths.length) return '';
    await promisify(execFile)('/usr/bin/open', ['-a', result.filePaths[0], file]);
    return '';
  }
  if (action === 'with' && process.platform === 'win32') {
    const chooser = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenWith.exe');
    spawn(chooser, [file], { detached: true, stdio: 'ignore' })
      .on('error', () => {})
      .unref();
    return '';
  }
  throw new Error('Unexpected action');
});
// Only an address announced by the currently authenticated service may leave the application here.
handle('web:open', async (_event, target) => {
  const url = new URL(String(target));
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    ![...bridges.entries.values()].some((bridge) => bridge.webUrl() === url.href)
  )
    throw new Error('Unexpected Web address');
  await shell.openExternal(url.href);
});
// Sessions without a project still need a working directory on this computer; they get one under Documents, grouped by
// day, unless the user chose another folder. Folders used before are remembered: their sessions are still
// sessions without a project.
const defaultRoot = () => path.join(app.getPath('documents'), 'CC Desk Tunnel');
function workspaceRoots() {
  const saved = readComputer().workspaceRoots;
  const roots = [...(Array.isArray(saved) ? saved : []), defaultRoot()].filter(
    (root) => typeof root === 'string' && root,
  );
  // Windows and macOS take a path in any case; Linux tells the cases apart.
  const key = (root) => (process.platform === 'linux' ? root : root.toLowerCase());
  return roots.filter(
    (root, index) => roots.findIndex((item) => key(item) === key(root)) === index,
  );
}
handle('workspace:roots', () => workspaceRoots());
handle('workspace:choose', async (event, reset) => {
  let chosen = defaultRoot();
  if (reset !== true) {
    const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
      title: t('desktop:dialog.plainFolder'),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return workspaceRoots();
    chosen = result.filePaths[0];
  }
  writeComputer({ workspaceRoots: [chosen, ...workspaceRoots()] });
  return workspaceRoots();
});
handle('workspace:create', async (event) => {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const day = path.join(
    workspaceRoots()[0],
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
  );
  await mkdir(day, { recursive: true });
  const name = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  for (let attempt = 0; ; attempt++) {
    const directory = path.join(day, attempt ? `${name}-${attempt}` : name);
    try {
      await mkdir(directory);
      return directory;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
});
handle('workspace:remove', async (event, directory) => {
  const target = path.resolve(String(directory));
  if (
    !workspaceRoots().some((root) =>
      /^\d{4}-\d{2}-\d{2}[\\/][^\\/]+$/.test(path.relative(root, target)),
    )
  )
    return;
  // rmdir only removes empty directories, so anything the session produced stays.
  try {
    await rmdir(target);
    await rmdir(path.dirname(target));
  } catch {}
});
let unwatchForwards;
// The user's forwards (forward-rules.mjs), for the settings page and for the window that asks the user about one
// Claude requests. The window hears of every change, made here or by ccdt.
const forwardRules = async () =>
  (await import(pathToFileURL(path.join(__dirname, 'proxy-bridge.mjs')).href)).forwardRules;
let forwardsWatched;
handle('forwards:load', async (_event, url) => {
  const rules = await forwardRules();
  forwardsWatched ??= rules.watchForwards(base, () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('forwards:changed');
  });
  return {
    enabled: rules.readForwards(base).enabled,
    forwards: rules.forwardsOf(base, String(url)),
  };
});
handle('forwards:enable', async (_event, on) =>
  (await forwardRules()).setForwarding(base, on === true),
);
handle('forwards:save', async (_event, url, forward) => {
  const rules = await forwardRules();
  const value = forward && typeof forward === 'object' ? forward : {};
  return rules.saveForward(base, String(url), {
    ...value,
    id: value.id || rules.newForwardId(base, String(url), value.name),
  });
});
handle('forwards:remove', async (_event, url, id) =>
  (await forwardRules()).removeForward(base, String(url), String(id)),
);
// Local MCP servers on this computer (`mcp-ipc.mjs`), for the settings page: all secrets stay in the main process
// and only redacted definitions plus live hub statuses cross IPC.
async function mcpIpc() {
  if (!mcpIpcController) {
    const { createMcpIpc } = await import(
      pathToFileURL(path.join(__dirname, 'proxy-bridge.mjs')).href
    );
    mcpIpcController = createMcpIpc({
      base,
      getHub: () => mcpLease?.hub ?? null,
      knownServices,
      onChanged: () => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('mcp:changed');
      },
      shouldNotify: () => connections.isPrimaryDesktop(base, connectionId),
      onFailed: (failureInfo) => {
        if (mainWindow && !mainWindow.isDestroyed())
          mainWindow.webContents.send('mcp:failed', failureInfo);
      },
    });
  }
  return mcpIpcController;
}
// The services this computer signs in to, by the desktop client's connections or by ccdt.
function knownServices() {
  const urls = connections.accounts(base).map((entry) => entry.url);
  try {
    const saved = JSON.parse(
      readFileSync(path.join(connections.ccdtConfigDir(), 'config.json'), 'utf8'),
    );
    if (Array.isArray(saved.servers))
      for (const server of saved.servers)
        if (typeof server?.url === 'string') urls.push(server.url);
  } catch {}
  return urls.filter(Boolean);
}
// Each call names the window's service (`url`): what the page shows and changes is the entries as it has them.
handle('mcp:load', async (_event, url) => (await mcpIpc()).load(String(url)));
handle('mcp:save', async (_event, url, name, server) =>
  (await mcpIpc()).save(String(url), name, server),
);
handle('mcp:preview', async (_event, text, singleName) =>
  (await mcpIpc()).previewJson(text, singleName),
);
handle('mcp:import', async (_event, url, text, singleName) =>
  (await mcpIpc()).importJson(String(url), text, singleName),
);
handle('mcp:open', async (_event, url, name, open) =>
  (await mcpIpc()).setOpen(String(url), name, open),
);
handle('mcp:remove', async (_event, name) => (await mcpIpc()).remove(name));
handle('proxy:connect', async (event, config) => {
  if (!config || typeof config.url !== 'string' || typeof config.fingerprint !== 'string')
    throw new Error('Invalid proxy configuration');
  const profileId = String(config.profileId ?? 'default');
  const wasRecovering = recoveringProfiles.delete(profileId);
  await rendererCleanup;
  const {
    openProxyBridge,
    mcpHub: mcpHubModule,
    BgServiceManager,
  } = await import(pathToFileURL(path.join(__dirname, 'proxy-bridge.mjs')).href);
  const vendor = vendorDirectory();
  const openssh = process.env.PROXY_OPENSSH_DIR ?? path.join(vendor, 'openssh');
  const id = connectionId;
  const powershell = powershellPath();
  const scriptDirectory = app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar.unpacked/electron')
    : undefined;
  const ensureBgManager = (serviceUrl) => {
    if (quitting) return undefined;
    const key = String(serviceUrl || 'default');
    let manager = bgManagers.get(key);
    if (!manager) {
      manager = new BgServiceManager({
        baseDir: base,
        serviceUrl,
        binaries: {
          powershell,
          scriptDirectory,
          environment: {
            CC_DESK_TUNNEL_SCHEDULES: schedulesPath(config.profileId),
          },
        },
        allowStart: () => readComputer().allowBackgroundServices !== false,
      });
      manager.onUnexpectedExit((info) => notifyBgFailed(info));
      void manager.init().catch((error) => {
        log(`Background service initialization failed: ${error.message}`);
      });
      bgManagers.set(key, manager);
    }
    return manager;
  };
  const rules = await forwardRules();
  const connection = await bridges.connect(
    profileId,
    (closed) =>
      openProxyBridge(
        config,
        {
          openssh,
          powershell,
          scriptDirectory,
          // Where Claude finds the scheduled tasks to edit; the service names the variable, not the path.
          environment: {
            CC_DESK_TUNNEL_SCHEDULES: schedulesPath(config.profileId),
            CC_DESK_TUNNEL_SHARED_DOCUMENT: sharedDocument.documentPath(base),
          },
          log,
          // The system's proxy settings (manual, script or automatic detection) as Chromium reads them.
          resolveProxy: (url) => session.defaultSession.resolveProxy(url),
          // The user's forwards for this service, while forwarding is on (see forward-rules.mjs).
          forwards: () => rules.offeredFor(base, config.url),
          // Local MCP hub owned by the desktop process (borrowed by each bridge so reconnects keep upstreams alive).
          mcp: {
            base,
            getHub: () => {
              if (quitting) return undefined;
              if (!mcpLease) {
                mcpLease = mcpHubModule.acquireMcpHub(base, { eager: true, log });
                void mcpIpc().then(
                  (controller) => controller.syncHub(),
                  () => {},
                );
              }
              return mcpLease.hub;
            },
          },
          // Background services owned by this desktop process across transient network drops and server restarts.
          bg: { getManager: ensureBgManager },
          // This window asks the user about the forwards Claude requests.
          forwardConsent: true,
          carrying: (on) => {
            try {
              connections.carrying(base, id ?? '', config.url, on);
            } catch (error) {
              log(`Could not mark the execution channel ${on ? 'up' : 'down'}: ${error.message}`);
            }
          },
        },
        closed,
      ),
    () => {
      busyProfiles.delete(profileId);
      endingProfiles.delete(profileId);
      if (!event.sender.isDestroyed()) event.sender.send('proxy:closed', profileId);
    },
    wasRecovering,
  );
  if (typeof config.token === 'string' && config.token) {
    liveCredentials.set(profileId, {
      url: config.url,
      fingerprint: config.fingerprint,
      mode: config.mode === 'local' ? 'local' : 'remote',
      token: config.token,
    });
  }
  if (wasRecovering) log(`Connection renderer recovered (${profileId}).`);
  if (!recoveringProfiles.size) recovering = false;
  unwatchForwards?.();
  unwatchForwards = rules.watchForwards(base, () => {
    connection.offerForwards?.();
  });
  connection.offerForwards?.();
  return { url: connection.url };
});
// A service older than this client refuses it at sign-in; it is asked to upgrade over a connection of its own.
handle('service:upgrade', async (event, config) => {
  const { upgradeService } = await import(
    pathToFileURL(path.join(__dirname, 'proxy-bridge.mjs')).href
  );
  return upgradeService(config, {
    resolveProxy: (url) => session.defaultSession.resolveProxy(url),
    onUpdate: (update) => {
      if (!event.sender.isDestroyed()) event.sender.send('service:upgrade-progress', update);
    },
  }).then(
    (version) => ({ version }),
    (error) => ({ error: error.message, phrase: error.phrase, code: error.code }),
  );
});
// The ccdt this client's package carries.
const ownCcdt = () =>
  app.isPackaged
    ? path.join(
        process.resourcesPath,
        'ccdt',
        process.platform === 'win32' ? 'ccdt.cmd' : path.join('bin', 'ccdt'),
      )
    : undefined;
handle('ccdt:open', async (_event, request) => {
  const { openSession } = await import(pathToFileURL(path.join(__dirname, 'ccdt.mjs')).href);
  return openSession(request, { version: app.getVersion(), own: ownCcdt() });
});
// Each token uses the current OS account's secure storage. The old single login becomes the default profile.
handle('profiles:load', () => {
  const loaded = loadProfiles(readSettings(), safeStorage);
  if (!recovering) return loaded;
  const reconnectIds = [...recoveringProfiles];
  if (!loaded) return null;
  // Reuse live tokens on reload after a renderer crash, while respecting the latest
  // remember and autoLogin settings saved on disk.
  const profiles = loaded.profiles.map((profile) => {
    const live = liveCredentials.get(profile.id);
    if (!live || profile.token || live.url !== profile.url) return profile;
    return { ...profile, token: live.token };
  });
  return { ...loaded, profiles, ...(reconnectIds.length ? { reconnectIds } : {}) };
});
handle('profiles:save', (_event, profiles) => {
  writeSettings({ connectionProfiles: encodeProfiles(profiles, safeStorage), login: undefined });
});
handle('profiles:quota', async (_event, id) => {
  const profile = loadProfiles(readSettings(), safeStorage)?.profiles.find(
    (item) => item.id === id,
  );
  if (!profile?.token) throw new Error('请先为此账号保存服务凭据。');
  const { probeQuota } = await import(pathToFileURL(path.join(__dirname, 'quota-probe.mjs')).href);
  return probeQuota(profile, (url) => session.defaultSession.resolveProxy(url));
});
handle('profiles:pool', async (_event, id, command) => {
  const profile = loadProfiles(readSettings(), safeStorage)?.profiles.find(
    (item) => item.id === id,
  );
  if (!profile?.token) throw new Error('请先为此代理保存连接凭据。');
  const { probePool, poolQuota } = await import(
    pathToFileURL(path.join(__dirname, 'quota-probe.mjs')).href
  );
  // A full recheck runs `claude auth status` and an SDK probe per account; give it time to finish so a slow
  // but healthy server is not reported as failed.
  const state = await probePool(
    profile,
    (url) => session.defaultSession.resolveProxy(url),
    command,
    command?.type === 'pool.status' && command.refresh ? 60_000 : 25_000,
  );
  return { state, limits: poolQuota(state) };
});
handle('profiles:sessions', async (_event, id) => {
  const profile = loadProfiles(readSettings(), safeStorage)?.profiles.find(
    (item) => item.id === id,
  );
  if (!profile?.token) throw new Error('请先为此代理保存连接凭据。');
  const { probeSessions } = await import(
    pathToFileURL(path.join(__dirname, 'quota-probe.mjs')).href
  );
  return probeSessions(profile, (url) => session.defaultSession.resolveProxy(url));
});
// Replies translated with the user's own OpenAI-compatible API (see translation.cjs): a choice of this computer, kept
// with its settings, the key encrypted like the connection tokens. Answers carry `error` rather than throwing, so the
// window shows the reason itself instead of Electron's wrapping of it.
const translation = require('./translation.cjs');
const translations = translation.cache(path.join(base, 'translations.json'));
const translationTurn = translation.limiter(2);
const translationFetch = (url, init) => net.fetch(url, init);
const translationConfig = () => translation.loadConfig(readComputer().translation, safeStorage);
// What the settings page has typed but not saved yet, for its test and model list.
function draftConfig(draft) {
  const saved = translationConfig();
  return {
    ...saved,
    baseUrl: typeof draft?.baseUrl === 'string' ? draft.baseUrl : saved.baseUrl,
    model: typeof draft?.model === 'string' && draft.model.trim() ? draft.model : saved.model,
    key: typeof draft?.key === 'string' && draft.key.trim() ? draft.key.trim() : saved.key,
  };
}
const answer = (work) =>
  Promise.resolve()
    .then(work)
    .then(
      (value) => ({ value }),
      (error) => ({ error: String(error?.message ?? error) }),
    );
handle('translation:settings', () => translation.publicConfig(translationConfig(), safeStorage));
handle('translation:save', (_event, change) =>
  answer(() => {
    writeComputer({
      translation: translation.encodeConfig(change, readComputer().translation, safeStorage),
    });
    return translation.publicConfig(translationConfig(), safeStorage);
  }),
);
handle('translation:models', (_event, draft) =>
  answer(() => translation.listModels(draftConfig(draft), { fetch: translationFetch })),
);
handle('translation:test', (_event, draft) =>
  answer(async () => {
    const started = Date.now();
    const text = await translation.translate(draftConfig(draft), translation.sample, {
      fetch: translationFetch,
    });
    return { source: translation.sample, text, ms: Date.now() - started };
  }),
);
handle('translation:cached', (_event, text) => translations.get(String(text ?? '')));
handle('translation:translate', (_event, text) =>
  answer(() => {
    const source = String(text ?? '');
    return (
      translations.get(source) ??
      translationTurn(async () => {
        const known = translations.get(source);
        if (known) return known;
        const result = await translation.translate(translationConfig(), source, {
          fetch: translationFetch,
        });
        translations.set(source, result);
        return result;
      })
    );
  }),
);
handle('bg:confirmLeave', (event) =>
  allowQuitWithBackgroundServices(
    BrowserWindow.fromWebContents(event.sender),
    t('desktop:bg.leaveConfirm'),
  ),
);
// Replaces a file whole through a flushed temporary file, so a crash or power loss in the middle of a write
// leaves the previous content in place.
function replaceFile(target, text) {
  const temporary = `${target}.tmp`;
  const file = openSync(temporary, 'w');
  try {
    writeSync(file, text);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(temporary, target);
}
// Unsent message text, per session.
const draftsPath = (id) => profileFile(app.getPath('userData'), 'drafts', id);
handle('drafts:load', (_event, id) => {
  try {
    return JSON.parse(readFileSync(draftsPath(id), 'utf8'));
  } catch {
    return {};
  }
});
handle('drafts:save', (_event, drafts, id) => replaceFile(draftsPath(id), JSON.stringify(drafts)));
// Scheduled tasks are one JSON file that the window, the user and Claude over SSH may all edit. The window
// decides what the text means; here it is only read, written and watched. An editor's byte-order mark is
// dropped.
const schedulesPath = (id) => profileFile(app.getPath('userData'), 'schedules', id);
const readSchedules = (id) => readFileSync(schedulesPath(id), 'utf8').replace(/^\uFEFF/, '');
const schedules = new Map();
let scheduleWatcher;
handle('schedules:load', (_event, initial, id = 'default') => {
  if (!existsSync(schedulesPath(id))) replaceFile(schedulesPath(id), String(initial));
  // An edit made outside the window is noticed by looking at the file every two seconds.
  if (!scheduleWatcher) {
    scheduleWatcher = setInterval(() => {
      for (const [scope, previous] of schedules) {
        try {
          const text = readSchedules(scope);
          if (text === previous) continue;
          schedules.set(scope, text);
          BrowserWindow.getAllWindows()[0]?.webContents.send('schedules:changed', text, scope);
        } catch {}
      }
    }, 2000);
  }
  const text = readSchedules(id);
  schedules.set(id, text);
  return { path: schedulesPath(id), text };
});
handle('schedules:save', (_event, text, id = 'default') => {
  replaceFile(schedulesPath(id), String(text));
  schedules.set(id, String(text));
});
handle('app:version', () => app.getVersion());
// The notes of a release as its page on GitHub has them, for a version newer than this program, whose notes
// it cannot carry itself.
handle('release:notes', async (_event, version) => {
  if (!/^\d+\.\d+\.\d+$/.test(String(version))) throw new Error('Unexpected version');
  const response = await net.fetch(
    `https://api.github.com/repos/rubyangxg/cc-desk-tunnel/releases/tags/v${version}`,
    { headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15000) },
  );
  if (!response.ok) throw new Error(`GitHub ${response.status}`);
  return String((await response.json()).body ?? '').slice(0, 100_000);
});
// Which of the user's computers this is to the service: an ID made once and kept, under the computer's name.
// If ccdt ran here before the desktop client's first launch, adopt its UUID so both share one device record.
handle('device:get', () => ({
  id:
    readComputer().deviceId ??
    writeComputer({ deviceId: connections.readCcdtDeviceId() ?? randomUUID() }).deviceId,
  name: hostname(),
}));
// A connection is named in its window, on its tray icon and in its notifications once there are several.
function label() {
  const entries = connections.list(base);
  return entries.length > 1 ? (entries.find((entry) => entry.id === connectionId)?.name ?? '') : '';
}
const titled = () => (label() ? `CC Desk Tunnel · ${label()}` : 'CC Desk Tunnel');
const others = () => connections.list(base).filter((entry) => entry.id !== connectionId);
const listed = () =>
  connections.list(base).map((entry) => ({
    ...entry,
    current: entry.id === connectionId,
    open: entry.id === connectionId || connections.running(base, entry.id),
  }));
const programArguments = () => [
  ...(app.isPackaged ? [] : [app.getAppPath()]),
  ...process.argv.filter(
    (item) =>
      item.startsWith('--user-data-dir=') || item === '--smoke-test' || item === '--no-sandbox',
  ),
];
// Starts a connection's process. One that is open already shows its window instead: see `second-instance`.
function launch(id, ...flags) {
  spawn(
    process.execPath,
    [...programArguments(), ...(id ? [`--connection=${id}`] : []), ...flags],
    { detached: true, stdio: 'ignore' },
  ).unref();
}
function dismissOthers() {
  for (const entry of others())
    if (connections.running(base, entry.id)) launch(entry.id, '--quit-connection');
}
// The page's choices that are the computer's (see prefs.ts) and the list of connections, as last read. Every
// connection's window looks at the files every two seconds and takes what another one wrote.
connections.snapshotLegacyProjects(base);
const sharedKeys = ['prefs', 'projects'];
const snapshot = (key) =>
  key === 'connections'
    ? connections.list(base).map((entry) => ({
        ...entry,
        label: connections.labelOf(base, entry),
        identity: connections.identityOf(base, entry.id),
      }))
    : key === 'busy'
      ? connections.busy(base, connectionId)
      : connections.readShared(base, key);
const seen = Object.fromEntries(
  [...sharedKeys, 'connections', 'busy'].map((key) => [key, JSON.stringify(snapshot(key))]),
);
let renamed = () => {};
function takeShared() {
  for (const key of Object.keys(seen)) {
    const value = snapshot(key);
    const text = JSON.stringify(value);
    if (text === seen[key]) continue;
    seen[key] = text;
    if (key === 'connections') renamed();
    if (key === 'prefs') {
      followTheme(value);
      followLanguage(value);
    }
    for (const window of BrowserWindow.getAllWindows())
      window.webContents.send('shared:changed', key, value);
  }
}
// The system's languages, most preferred first, which the window's language follows unless one is chosen in
// the settings (packages/i18n `resolveLanguage`). Chromium's `--lang` sets the language for one run.
const systemLanguages = () => {
  const chosen = app.commandLine.getSwitchValue('lang');
  return chosen ? [chosen] : app.getPreferredSystemLanguages();
};
// What the page needs before it draws anything.
ipcMain.on('boot', (event) => {
  event.returnValue = event.senderFrame.url.startsWith('file://')
    ? {
        connection: connectionId,
        shared: Object.fromEntries(Object.keys(seen).map((key) => [key, snapshot(key)])),
        languages: systemLanguages(),
      }
    : null;
});
handle('shared:save', (_event, key, value) => {
  if (!sharedKeys.includes(key)) throw new Error('Unexpected shared value');
  const text = JSON.stringify(value);
  if (text === seen[key]) return;
  if (text.length > 1 << 20) throw new Error('Shared value too large');
  connections.writeShared(base, key, value);
  seen[key] = text;
  if (key === 'prefs') {
    followTheme(value);
    followLanguage(value);
  }
});
// The project list from before the service kept them, for this connection to hand over (see connections.cjs).
function legacyProjectKey(profileId = 'default', historyId = '') {
  const profile = loadProfiles(readSettings(), safeStorage)?.profiles.find(
    (item) => item.id === profileId,
  );
  if (!profile) return null;
  return JSON.stringify([
    connectionId,
    profile.id,
    profile.url,
    profile.fingerprint ?? '',
    String(historyId).slice(0, 128),
  ]);
}
handle('projects:legacy', (_event, profileId, historyId) => {
  const key = legacyProjectKey(profileId, historyId);
  const legacy = connections.legacyProjects(base, key);
  return legacy ? { ...legacy, key } : null;
});
handle('projects:moved', (_event, profileId, historyId, expectedKey) => {
  const key = legacyProjectKey(profileId, historyId);
  if (expectedKey && key !== expectedKey)
    throw new Error('服务配置已改变，项目迁移将在下次连接时重试。');
  connections.projectsMoved(base, key);
});
// The window's own parts, its ground before the page draws and the system's buttons over the title bar, take
// the colours the page chose (`theme` in prefs.ts); the system's menus and dialogs follow the same choice.
// The colours are the title bar's in style.css: `--chrome` and `--text`.
const windowColours = () =>
  nativeTheme.shouldUseDarkColors
    ? { color: '#141518', symbolColor: '#e4e6ea' }
    : { color: '#edf0f6', symbolColor: '#22262e' };
function followTheme(prefs) {
  const theme = prefs?.theme;
  nativeTheme.themeSource = theme === 'light' || theme === 'dark' ? theme : 'system';
}
followTheme(seen.prefs && JSON.parse(seen.prefs));
// The language of the menus, dialogs and failures follows the window's (see words.mjs); what is already built
// is built again in it.
function followLanguage(prefs) {
  if (!words?.followLanguage(prefs?.language, systemLanguages())) return;
  applicationMenu();
  refreshTray();
}
// Shortcuts are the page's, where the user can change them or turn them off; Electron's default menu would
// add its own on top (zoom, reload, close). A run from source keeps reload and the developer tools.
// macOS has one menu bar for every program and takes the keys of copying, pasting, hiding and quitting from
// what is in it: without these entries they do nothing. The page's own menus stay in its title bar.
function applicationMenu() {
  const development = app.isPackaged
    ? []
    : [
        {
          label: t('desktop:menu.develop'),
          submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }],
        },
      ];
  Menu.setApplicationMenu(
    process.platform === 'darwin'
      ? Menu.buildFromTemplate([
          {
            label: app.name,
            submenu: [
              { role: 'about', label: t('desktop:menu.about') },
              { type: 'separator' },
              { role: 'hide', label: t('desktop:menu.hide') },
              { role: 'hideOthers', label: t('desktop:menu.hideOthers') },
              { role: 'unhide', label: t('desktop:menu.unhide') },
              { type: 'separator' },
              { role: 'quit', label: t('desktop:menu.quit') },
            ],
          },
          {
            label: t('desktop:menu.edit'),
            submenu: [
              { role: 'undo', label: t('desktop:menu.undo') },
              { role: 'redo', label: t('desktop:menu.redo') },
              { type: 'separator' },
              { role: 'cut', label: t('desktop:menu.cut') },
              { role: 'copy', label: t('desktop:menu.copy') },
              { role: 'paste', label: t('desktop:menu.paste') },
              { role: 'selectAll', label: t('desktop:menu.selectAll') },
            ],
          },
          { role: 'windowMenu', label: t('desktop:menu.window') },
          ...development,
        ])
      : development.length
        ? Menu.buildFromTemplate(development)
        : null,
  );
}
nativeTheme.on('updated', () => {
  const colours = windowColours();
  for (const window of BrowserWindow.getAllWindows()) {
    window.setBackgroundColor(colours.color);
    if (process.platform !== 'darwin') window.setTitleBarOverlay({ ...colours, height: 40 });
  }
});
// The sessions this connection has running, with their folders: see `busy` in connections.cjs.
handle('busy:set', (_event, runs, profileId = 'default', ending) => {
  busyProfiles.set(String(profileId), Array.isArray(runs) ? runs : []);
  endingProfiles.set(String(profileId), {
    working: Number(ending?.working) || 0,
    waiting: Number(ending?.waiting) || 0,
  });
  connections.mark(
    base,
    connectionId,
    true,
    [...busyProfiles.values()]
      .flat()
      .slice(0, 200)
      .map((run) => ({ id: String(run?.id), folder: String(run?.folder) })),
  );
});
handle('connections:list', listed);
handle('connections:create', (_event, name) => {
  launch(connections.create(base, name).id);
  takeShared();
  return listed();
});
handle('connections:open', (_event, id) => {
  if (!connections.list(base).some((entry) => entry.id === id))
    throw new Error(t('desktop:error.connectionGone'));
  launch(id);
});
handle('connections:rename', (_event, id, name) => {
  connections.rename(base, String(id), name);
  takeShared();
  return listed();
});
handle('connections:remove', (_event, id) => {
  if (id === connectionId) throw new Error(t('desktop:error.connectionInUse'));
  connections.remove(base, String(id));
  takeShared();
  return listed();
});
handle('identity:set', (_event, identity) => {
  if (!connectionId) return;
  connections.saveIdentity(base, connectionId, identity ?? null);
  takeShared();
});
handle('app:quit', (_event, all) => {
  void (async () => {
    if (!(await allowQuitWithBackgroundServices(shownWindow()))) return;
    if (all === true) dismissOthers();
    quitConfirmed = true;
    app.quit();
  })();
});
let refreshTray = () => {};
handle('window:settings', () => {
  const saved = readComputer();
  return {
    closeToTray: saved.closeToTray !== false,
    allowBackgroundServices: saved.allowBackgroundServices !== false,
  };
});
handle('window:settings:set', (_event, values) => {
  const next = {};
  if (values && typeof values === 'object') {
    if ('closeToTray' in values) next.closeToTray = values.closeToTray !== false;
    if ('allowBackgroundServices' in values)
      next.allowBackgroundServices = values.allowBackgroundServices !== false;
  }
  if (Object.keys(next).length) writeComputer(next);
  refreshTray();
});
// What the user should know while the window is not in front goes through the system's own notifications.
// A notification is kept until it closes, or it could be collected before it is clicked.
const toasts = new Set();
handle('notify:show', (event, notice) => {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || !Notification.isSupported()) return;
  const inFront = window.isVisible() && window.isFocused() && !window.isMinimized();
  if (inFront && notice?.always !== true) return;
  const toast = new Notification({
    title: `${label() ? `${label()} · ` : ''}${String(notice?.title ?? '')}`.slice(0, 80),
    body: String(notice?.body ?? '').slice(0, 300),
    silent: notice?.silent === true,
    icon: path.join(__dirname, 'icon.png'),
  });
  toasts.add(toast);
  toast.on('close', () => toasts.delete(toast));
  toast.on('click', () => {
    toasts.delete(toast);
    showWindow();
    if (!event.sender.isDestroyed())
      event.sender.send(
        'notify:clicked',
        notice?.sessionId ? String(notice.sessionId) : null,
        notice?.profileId ?? 'default',
        notice?.settingsSection ? String(notice.settingsSection) : null,
        notice?.bgService && typeof notice.bgService.name === 'string'
          ? {
              ...(notice.bgService.deviceId ? { deviceId: String(notice.bgService.deviceId) } : {}),
              name: String(notice.bgService.name),
            }
          : null,
      );
  });
  toast.show();
  // What waits for the user also asks for attention in the taskbar or the Dock, from a window left open
  // behind others. The rest is said by the notification alone: an icon that flashes long after the
  // notification went away, or where the system shows none, points at nothing.
  if (notice?.attention === true && window.isVisible() && !inFront) {
    window.flashFrame(true);
    window.once('focus', () => window.flashFrame(false));
  }
});
const updater = require('./desktop-updater.cjs').applicationUpdater({
  app,
  net,
  Notification,
  dialog,
  profile: base,
  otherConnections: others,
  programArguments,
  t,
});
handle('update:cancel', (_event, _profileId = 'default') => {
  updater.cancel();
});
handle('update:install', async (event, version, profileId = 'default') => {
  if (!(await allowQuitWithBackgroundServices(BrowserWindow.fromWebContents(event.sender)))) {
    return { cancelled: true };
  }
  let installed;
  try {
    installed = await updater.install(version, {
      bridge: bridges.last.get(String(profileId)),
      report(step) {
        if (event.sender.isDestroyed()) return;
        if (step.reason !== undefined) step = { ...step, reason: words.say(step.reason) };
        event.sender.send('update:progress', { profileId: String(profileId), ...step });
      },
    });
    return installed;
  } finally {
    // Without the upgrade the program stays, and quitting it later is asked about anew.
    if (!installed || installed.cancelled) quitConfirmed = false;
  }
});
ipcMain.on('update:ready', (event) => {
  if (BrowserWindow.fromWebContents(event.sender)) updater.onRendererReady?.();
});
// The sign-in window asks a service that refused this client what it says now (see probeService), with the token
// its sign-in used.
handle('service:probe', async (_event, config) => {
  const { probeService } = await import(
    pathToFileURL(path.join(__dirname, 'proxy-bridge.mjs')).href
  );
  return probeService(config, { resolveProxy: (url) => session.defaultSession.resolveProxy(url) });
});
ipcMain.handle('proxy:disconnect', async (_event, profileId = 'default') => {
  const id = String(profileId);
  busyProfiles.delete(id);
  endingProfiles.delete(id);
  liveCredentials.delete(id);
  recoveringProfiles.delete(id);
  closePanel(id);
  await bridges.disconnect(id);
  if (!bridges.generations.size) await releaseMcpHub();
});

// Windows files notifications under this identity; the installer gives the shortcut the same one.
if (process.platform === 'win32')
  app.setAppUserModelId(app.isPackaged ? 'io.github.ccdesktunnel.desktop' : process.execPath);
app.whenReady().then(async () => {
  if (!ownsInstance) return;
  updater.onAppReady?.();
  words = await import(pathToFileURL(path.join(__dirname, 'proxy-bridge.mjs')).href);
  followLanguage(seen.prefs && JSON.parse(seen.prefs));
  log(`Client ${app.getVersion()} started${connectionId ? ` as connection ${connectionId}` : ''}.`);
  void clearPastedPictures();
  connections.mark(base, connectionId, true);
  // On macOS and Linux the ccdt this client carries becomes the user's ccdt (see linkCcdt); the Windows installer
  // puts it on the PATH instead.
  if (app.isPackaged && process.platform !== 'win32')
    import(pathToFileURL(path.join(__dirname, 'ccdt.mjs')).href)
      .then(({ linkCcdt }) => {
        const result = linkCcdt({
          own: ownCcdt(),
          application: path.resolve(process.resourcesPath, '..', '..'),
        });
        log(
          result.linked
            ? `ccdt command: ${result.path}`
            : `ccdt command not linked (${result.reason}${result.path ? `: ${result.path}` : ''})`,
        );
      })
      .catch((error) => log(`ccdt command not linked: ${error.message}`));
  setInterval(takeShared, 2000);
  // A system that shuts down is not held up by a question (macOS and Linux; Windows ends the program without asking it).
  powerMonitor.on('shutdown', () => (quitConfirmed = true));
  applicationMenu();
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  const window = (mainWindow = new BrowserWindow({
    width: 1240,
    height: 850,
    minWidth: 380,
    minHeight: 560,
    backgroundColor: windowColours().color,
    title: titled(),
    // The page draws the title bar; the system adds only its window buttons: over the bar's right end on
    // Windows, at its left end on macOS, where the page leaves them room (see `.titlebar` in style.css).
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...windowColours(), height: 40 },
    trafficLightPosition: { x: 14, y: 13 },
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    show: !process.argv.includes('--smoke-test'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      // A hidden window keeps its connection timers at full rate.
      backgroundThrottling: false,
      preload: path.join(__dirname, 'preload.cjs'),
      // Only a build run from the source tree offers the login page's simulation mode.
      additionalArguments: app.isPackaged ? [] : ['--cc-desk-tunnel-dev'],
    },
  }));
  // See file-links.cjs. Nothing but a picture of the right size is served, and nothing is kept.
  protocol.handle('local-image', async (request) => {
    const picture = fileLinks.pictureOf(request.url);
    const file = picture && fileLinks.localPath(picture.file, path.isAbsolute);
    const found = file && (await stat(file).catch(() => null));
    if (!found?.isFile() || found.size > fileLinks.pictureLimit)
      return new Response(null, { status: 404 });
    return new Response(await readFile(file), {
      headers: { 'Content-Type': picture.type, 'Cache-Control': 'no-store' },
    });
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Electron does not provide an editing menu by default. Native roles keep text selection, undo and paste
  // in the focused input, without exposing clipboard reads to the renderer.
  window.webContents.on('context-menu', (_event, params) => {
    if (!params.isEditable) {
      if (params.selectionText)
        Menu.buildFromTemplate([{ role: 'copy', label: t('desktop:menu.copy') }]).popup({ window });
      return;
    }
    Menu.buildFromTemplate([
      { role: 'undo', label: t('desktop:menu.undo'), enabled: params.editFlags.canUndo },
      { role: 'redo', label: t('desktop:menu.redo'), enabled: params.editFlags.canRedo },
      { type: 'separator' },
      { role: 'cut', label: t('desktop:menu.cut'), enabled: params.editFlags.canCut },
      { role: 'copy', label: t('desktop:menu.copy'), enabled: params.editFlags.canCopy },
      { role: 'paste', label: t('desktop:menu.paste'), enabled: params.editFlags.canPaste },
      { role: 'selectAll', label: t('desktop:menu.selectAll') },
    ]).popup({ window });
  });
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('render-process-gone', (_event, details) => {
    if (!currentWindow(window)) return;
    log(`Connection renderer exited (${details.reason}, ${details.exitCode}).`);
    if (details.reason === 'clean-exit') return;
    // Let the server keep running turns across a lost renderer. Closing normally sends leave.
    for (const id of bridges.entries.keys()) recoveringProfiles.add(id);
    busyProfiles.clear();
    endingProfiles.clear();
    panelFiles.closeAll();
    // Finish clearing old execution channels' online markers before opening new ones.
    rendererCleanup = bridges.close(true).catch(() => log('Lost renderer bridge cleanup failed.'));
    if (Date.now() - lastRecovery < 60_000) void retryConnection(window);
    else reloadConnection(window);
  });
  window.webContents.on('did-fail-load', (_event, code, _description, _url, mainFrame) => {
    if (!mainFrame || code === -3 || !currentWindow(window)) return;
    log(`Connection page load failed (${code}).`);
    void retryConnection(window);
  });
  window.loadFile(path.join(__dirname, '../dist/index.html'));
  void updater.onWindowReady?.();

  // Long tasks keep running with the window closed: closing hides it, and the tray icon brings it back or quits.
  const closeToTray = () => readComputer().closeToTray !== false;
  // The macOS menu bar takes a small shape in one colour, which it tints itself for light and dark.
  const tray = (activeTray = new Tray(
    process.platform === 'darwin'
      ? require('./tray-icon.cjs').terminalTemplate(nativeImage)
      : nativeImage
          .createFromPath(path.join(__dirname, 'icon.png'))
          .resize({ width: 32, height: 32 }),
  ));
  const buildMenu = () =>
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: t('desktop:tray.show'), click: showWindow },
        ...others().map((entry) => ({
          label: t('desktop:tray.openNamed', { name: entry.name }),
          click: () => launch(entry.id),
        })),
        {
          label: t('desktop:tray.stayInBackground'),
          type: 'checkbox',
          checked: closeToTray(),
          click: (item) => {
            writeComputer({ closeToTray: item.checked });
            buildMenu();
          },
        },
        { type: 'separator' },
        { label: t('desktop:tray.quit'), click: () => void confirmAndQuit() },
      ]),
    );
  tray.on('click', showWindow);
  // The page has a title of its own, which would replace the connection's name.
  window.on('page-title-updated', (event) => event.preventDefault());
  renamed = () => {
    window.setTitle(titled());
    tray.setToolTip(titled());
    buildMenu();
  };
  renamed();
  refreshTray = buildMenu;
  window.on('close', (event) => {
    if (quitting) return;
    if (!quitConfirmed && endedByQuitting().length) {
      event.preventDefault();
      void confirmAndQuit(window);
      return;
    }
    if (!closeToTray()) return;
    event.preventDefault();
    window.hide();
    if (!readComputer().trayHintShown) {
      writeComputer({ trayHintShown: true });
      // Balloons are a thing of the Windows tray.
      if (process.platform === 'win32')
        tray.displayBalloon({
          title: t('desktop:tray.backgroundTitle'),
          content: t('desktop:tray.backgroundBody'),
        });
    }
  });
});
let quitting = false;
let exiting = false;
let quitConfirmed = false;
let confirmingQuit = null;
// What each connection (profile) last said of the sessions that quitting ends (see `endedByLeaving` in shared.ts).
const endingProfiles = new Map();
function sessionsEnding() {
  const total = { working: 0, waiting: 0 };
  for (const ending of endingProfiles.values()) {
    total.working += ending.working;
    total.waiting += ending.waiting;
  }
  return total;
}
// What quitting ends, a line for each kind; nothing to ask about where there is none.
function endedByQuitting({ working, waiting } = sessionsEnding()) {
  const services = runningBgCount();
  return [
    services > 0 && t('desktop:bg.quitQuestion', { count: services }),
    working > 0 && t('desktop:bg.quitWorking', { count: working }),
    waiting > 0 && t('desktop:bg.quitWaiting', { count: waiting }),
  ].filter(Boolean);
}
function shownWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  return BrowserWindow.getAllWindows()[0];
}
async function allowQuitWithBackgroundServices(
  parentWindow = shownWindow(),
  confirmLabel = t('desktop:bg.quitConfirm'),
  sessions = sessionsEnding(),
) {
  const ended = endedByQuitting(sessions);
  if (quitConfirmed || !ended.length) return true;
  if (confirmingQuit) return confirmingQuit;
  confirmingQuit = (async () => {
    const targetWindow =
      parentWindow && !parentWindow.isDestroyed() && parentWindow.isVisible()
        ? parentWindow
        : undefined;
    const options = {
      type: 'warning',
      buttons: [confirmLabel, t('common:cancel')],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
      message: ended.join('\n'),
    };
    const { response } = targetWindow
      ? await dialog.showMessageBox(targetWindow, options)
      : await dialog.showMessageBox(options);
    if (response === 0) {
      quitConfirmed = true;
      return true;
    }
    return false;
  })().finally(() => {
    confirmingQuit = null;
  });
  return confirmingQuit;
}
async function confirmAndQuit(parentWindow = shownWindow(), sessions = sessionsEnding()) {
  if (await allowQuitWithBackgroundServices(parentWindow, undefined, sessions)) {
    quitConfirmed = true;
    app.quit();
    return true;
  }
  return false;
}
app.on('before-quit', (event) => {
  if (!quitConfirmed && endedByQuitting().length) {
    event.preventDefault();
    void confirmAndQuit();
    return;
  }
  quitting = true;
  if (connectionId) connections.mark(base, connectionId, false);
  mcpIpcController?.dispose();
  if (exiting || (!bridges.generations.size && !mcpLease && bgManagers.size === 0)) return;
  event.preventDefault();
  exiting = true;
  panelFiles.closeAll();
  Promise.resolve(bridges.close())
    .catch(() => {})
    .then(() => releaseMcpHub())
    .catch(() => {})
    .then(() => closeBgManager())
    .catch(() => {})
    .finally(() => app.quit());
});
app.on('window-all-closed', () => app.quit());
app.on('quit', () => {
  if (ownsInstance) connections.mark(base, connectionId, false);
});

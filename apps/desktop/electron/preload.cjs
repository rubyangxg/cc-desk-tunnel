const { contextBridge, ipcRenderer, webFrame, webUtils } = require('electron');

// A request to the main process. Electron puts "Error invoking remote method '…': Error: " before what a
// failure says; the page gets the words alone.
const invoke = (...args) =>
  ipcRenderer.invoke(...args).catch((error) => {
    throw new Error(
      String(error?.message ?? error).replace(
        /^Error invoking remote method '[^']+': (?:\w*Error: )?/,
        '',
      ),
    );
  });

const filesFor = (profileId = 'default') => ({
  list: (target, directory) => invoke('panel:list', target, directory, profileId),
  home: (target) => invoke('panel:home', target, profileId),
  chooseFolder: () => invoke('panel:choose-folder'),
  stat: (target, file) => invoke('panel:stat', target, file, profileId),
  read: (target, file, limit) => invoke('panel:read', target, file, limit, profileId),
  mkdir: (target, directory) => invoke('panel:mkdir', target, directory, profileId),
  rename: (target, from, to) => invoke('panel:rename', target, from, to, profileId),
  renameLocal: (from, to) => invoke('panel:rename-local', from, to, profileId),
  remove: (target, files) => invoke('panel:remove', target, files, profileId),
  exists: (target, directory, names) => invoke('panel:exists', target, directory, names, profileId),
  transfer: (id, request) => invoke('panel:transfer', id, request, profileId),
  cancel: (id) => invoke('panel:cancel', id, profileId),
  changes: (directory) => invoke('panel:changes', directory),
  committed: (file) => invoke('panel:committed', file),
  drag: (files) => ipcRenderer.send('panel:drag', files),
  toClipboard: (paths, options) => invoke('clipboard:files', paths, options),
  clipboardMatches: (receipt) => invoke('clipboard:matches', receipt),
  clipboardFolder: () => invoke('clipboard:folder'),
  onProgress: (callback) => {
    const listener = (_event, id, report, source = 'default') => {
      if (source === profileId) callback(id, report);
    };
    ipcRenderer.on('panel:progress', listener);
    return () => ipcRenderer.removeListener('panel:progress', listener);
  },
});
contextBridge.exposeInMainWorld('desktop', {
  dev: process.argv.includes('--cc-desk-tunnel-dev'),
  platform: process.platform,
  // Read once, before the page draws: see `boot` in main.cjs.
  boot: ipcRenderer.sendSync('boot'),
  saveShared: (key, value) => invoke('shared:save', key, value),
  legacyProjects: (profileId, historyId) => invoke('projects:legacy', profileId, historyId),
  legacyProjectsMoved: (profileId, historyId, key) =>
    invoke('projects:moved', profileId, historyId, key),
  onSharedChanged: (callback) => {
    const listener = (_event, key, value) => callback(key, value);
    ipcRenderer.on('shared:changed', listener);
    return () => ipcRenderer.removeListener('shared:changed', listener);
  },
  // `ending`: what quitting the program ends of this connection's sessions (see `endedByLeaving`).
  setBusy: (runs, profileId, ending) => invoke('busy:set', runs, profileId, ending),
  connections: () => invoke('connections:list'),
  createConnection: (name) => invoke('connections:create', name),
  openConnection: (id) => invoke('connections:open', id),
  renameConnection: (id, name) => invoke('connections:rename', id, name),
  removeConnection: (id) => invoke('connections:remove', id),
  setIdentity: (identity) => invoke('identity:set', identity),
  chooseProject: () => invoke('project:choose'),
  asOnDisk: (path) => invoke('project:spelling', path),
  foldersExist: (folders) => invoke('folders:exist', folders),
  chooseFiles: () => invoke('files:choose'),
  loadSharedDocument: () => invoke('document:load'),
  saveSharedDocument: (text, version) => invoke('document:save', text, version),
  importSharedDocument: () => invoke('document:import'),
  pathForFile: (file) => webUtils.getPathForFile(file),
  saveFile: (name, text) => invoke('file:save', name, text),
  saveImage: (type, bytes) => invoke('image:save', type, bytes),
  openFolder: (directory) => invoke('folder:open', directory),
  openLogs: () => invoke('log:open'),
  openDevTools: () => invoke('devtools:open'),
  gitBranch: (directory) => invoke('git:branch', directory),
  files: filesFor(),
  filesFor,
  copyText: (text) => invoke('clipboard:write', text),
  openExternal: (url) => invoke('external:open', url),
  openWeb: (url) => invoke('web:open', url),
  openLink: (url) => invoke('link:open', url),
  inspectPath: (path) => invoke('path:inspect', path),
  actOnPath: (action, path, options) => invoke('path:act', action, path, options),
  workspaceRoots: () => invoke('workspace:roots'),
  chooseWorkspace: (reset) => invoke('workspace:choose', reset),
  createWorkspace: () => invoke('workspace:create'),
  removeWorkspace: (directory) => invoke('workspace:remove', directory),
  loadProfiles: () => invoke('profiles:load'),
  saveProfiles: (profiles) => invoke('profiles:save', profiles),
  profilePool: (id, command) => invoke('profiles:pool', id, command),
  probeQuota: (id) => invoke('profiles:quota', id),
  profileSessions: (id) => invoke('profiles:sessions', id),
  loadLogin: () => invoke('login:load'),
  saveLogin: (login) => invoke('login:save', login),
  signOut: (error) => invoke('login:leave', error),
  loadDrafts: (id) => invoke('drafts:load', id),
  saveDrafts: (drafts, id) => invoke('drafts:save', drafts, id),
  loadSchedules: (initial, id) => invoke('schedules:load', initial, id),
  saveSchedules: (text, id) => invoke('schedules:save', text, id),
  onSchedulesChanged: (callback, id = 'default') => {
    const listener = (_event, text, scope) => {
      if (scope === id) callback(text);
    };
    ipcRenderer.on('schedules:changed', listener);
    return () => ipcRenderer.removeListener('schedules:changed', listener);
  },
  forwards: {
    load: (url) => invoke('forwards:load', url),
    enable: (on) => invoke('forwards:enable', on),
    save: (url, forward) => invoke('forwards:save', url, forward),
    remove: (url, id) => invoke('forwards:remove', url, id),
    onChanged: (callback) => {
      const listener = () => callback();
      ipcRenderer.on('forwards:changed', listener);
      return () => ipcRenderer.removeListener('forwards:changed', listener);
    },
  },
  mcp: {
    load: (url) => invoke('mcp:load', url),
    save: (url, name, server) => invoke('mcp:save', url, name, server),
    previewJson: (text, singleName) => invoke('mcp:preview', text, singleName),
    importJson: (url, text, singleName) => invoke('mcp:import', url, text, singleName),
    setOpen: (url, name, open) => invoke('mcp:open', url, name, open),
    remove: (name) => invoke('mcp:remove', name),
    onChanged: (callback) => {
      const listener = () => callback();
      ipcRenderer.on('mcp:changed', listener);
      return () => ipcRenderer.removeListener('mcp:changed', listener);
    },
    onFailed: (callback) => {
      const listener = (_event, failureInfo) => callback(failureInfo);
      ipcRenderer.on('mcp:failed', listener);
      return () => ipcRenderer.removeListener('mcp:failed', listener);
    },
  },
  bg: {
    confirmLeave: () => invoke('bg:confirmLeave'),
    onFailed: (callback) => {
      const listener = (_event, failureInfo) => callback(failureInfo);
      ipcRenderer.on('bg:failed', listener);
      return () => ipcRenderer.removeListener('bg:failed', listener);
    },
  },
  windowSettings: () => invoke('window:settings'),
  setWindowSettings: (values) => invoke('window:settings:set', values),
  notify: (notice) => invoke('notify:show', notice),
  onNotifyClicked: (callback, id = 'default') => {
    const listener = (_event, sessionId, scope, settingsSection, bgService) => {
      if (scope === id) callback(sessionId, settingsSection ?? null, bgService ?? null);
    };
    ipcRenderer.on('notify:clicked', listener);
    return () => ipcRenderer.removeListener('notify:clicked', listener);
  },
  zoom: (direction) =>
    webFrame.setZoomLevel(direction ? webFrame.getZoomLevel() + Math.sign(direction) * 0.5 : 0),
  quit: (all) => invoke('app:quit', all),
  version: () => invoke('app:version'),
  releaseNotes: (version) => invoke('release:notes', version),
  device: () => invoke('device:get'),
  installUpdate: (version, profileId) => invoke('update:install', version, profileId),
  cancelUpdate: (profileId) => invoke('update:cancel', profileId),
  probeService: (config) => invoke('service:probe', config),
  onUpdateProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('update:progress', listener);
    return () => ipcRenderer.removeListener('update:progress', listener);
  },
  upgradeService: (config) => invoke('service:upgrade', config),
  openInCcdt: (request) => invoke('ccdt:open', request),
  onServiceUpgrade: (callback) => {
    const listener = (_event, update) => callback(update);
    ipcRenderer.on('service:upgrade-progress', listener);
    return () => ipcRenderer.removeListener('service:upgrade-progress', listener);
  },
  connectProxy: (config) => invoke('proxy:connect', config),
  disconnectProxy: (profileId) => invoke('proxy:disconnect', profileId),
  onProxyClosed: (callback) => {
    const listener = (_event, profileId) => callback(profileId);
    ipcRenderer.on('proxy:closed', listener);
    return () => ipcRenderer.removeListener('proxy:closed', listener);
  },
});
// Kept apart from `desktop`: the replies' translation, with the user's own API (see translation.cjs in main).
contextBridge.exposeInMainWorld('translator', {
  settings: () => invoke('translation:settings'),
  save: (change) => invoke('translation:save', change),
  models: (draft) => invoke('translation:models', draft),
  test: (draft) => invoke('translation:test', draft),
  cached: (text) => invoke('translation:cached', text),
  translate: (text) => invoke('translation:translate', text),
});

// The update helper receives a receipt only after React has rendered the first application screen.
window.addEventListener('DOMContentLoaded', () => {
  const root = document.getElementById('root');
  if (!root) return;
  const announce = () => {
    if (!root.firstElementChild) return;
    observer.disconnect();
    ipcRenderer.send('update:ready');
  };
  const observer = new MutationObserver(announce);
  observer.observe(root, { childList: true });
  announce();
});

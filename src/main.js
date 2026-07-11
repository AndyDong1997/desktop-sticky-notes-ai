const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, safeStorage, screen, shell, Tray } = require('electron');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

let mainWindow;
let tray;
let isQuitting = false;
let dockEdge = null;
let edgeHideTimer;
let programmaticMove = false;
let edgeDetectionEnabled = false;
let syncServer;
let syncServerError = '';
let syncTimer;
const SYNC_PORT = 17321;
const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) app.quit();
else app.on('second-instance', () => showMainWindow());

const defaultState = {
  notes: [],
  deletedNotes: {},
  settings: {
    alwaysOnTop: false,
    storagePath: '',
    sync: { peers: [] },
    ai: {
      provider: 'openai',
      endpoint: 'https://api.openai.com/v1/chat/completions',
      model: 'gpt-4.1-mini',
      apiKey: ''
    }
  }
};

function storageConfigPath() {
  return path.join(app.getPath('userData'), 'storage-config.json');
}

function configuredStoragePath() {
  try {
    const config = JSON.parse(fs.readFileSync(storageConfigPath(), 'utf8'));
    if (config.storagePath && path.isAbsolute(config.storagePath)) return config.storagePath;
  } catch {}
  return app.getPath('userData');
}

function statePath(storagePath = configuredStoragePath()) {
  return path.join(storagePath, 'sticky-notes.json');
}

function readState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
    const state = {
      notes: Array.isArray(parsed.notes) ? parsed.notes : [],
      deletedNotes: parsed.deletedNotes && typeof parsed.deletedNotes === 'object' ? parsed.deletedNotes : {},
      settings: {
        alwaysOnTop: Boolean(parsed.settings?.alwaysOnTop),
        storagePath: configuredStoragePath(),
        sync: {
          peers: Array.isArray(parsed.settings?.sync?.peers) ? parsed.settings.sync.peers : []
        },
        ai: {
          provider: parsed.settings?.ai?.provider || (parsed.settings?.ai?.endpoint?.includes('deepseek.com')
            ? 'deepseek'
            : parsed.settings?.ai?.endpoint?.includes('api.openai.com') ? 'openai' : 'custom'),
          endpoint: parsed.settings?.ai?.endpoint || defaultState.settings.ai.endpoint,
          model: parsed.settings?.ai?.model || defaultState.settings.ai.model,
          apiKey: ''
        }
      }
    };

    const storedKey = parsed.settings?.ai?.apiKey;
    if (storedKey) {
      try {
        state.settings.ai.apiKey = parsed.settings.ai.keyEncrypted && safeStorage.isEncryptionAvailable()
          ? safeStorage.decryptString(Buffer.from(storedKey, 'base64'))
          : storedKey;
      } catch {
        state.settings.ai.apiKey = '';
      }
    }
    return state;
  } catch {
    const state = structuredClone(defaultState);
    state.settings.storagePath = configuredStoragePath();
    return state;
  }
}

function writeState(state) {
  const copy = JSON.parse(JSON.stringify(state));
  const requestedPath = copy.settings?.storagePath || configuredStoragePath();
  if (!path.isAbsolute(requestedPath)) throw new Error('数据保存位置必须是完整路径');
  fs.mkdirSync(requestedPath, { recursive: true });
  fs.accessSync(requestedPath, fs.constants.W_OK);
  copy.settings.storagePath = requestedPath;
  const key = copy.settings?.ai?.apiKey || '';
  copy.settings.ai.keyEncrypted = false;
  if (key && safeStorage.isEncryptionAvailable()) {
    copy.settings.ai.apiKey = safeStorage.encryptString(key).toString('base64');
    copy.settings.ai.keyEncrypted = true;
  }
  fs.writeFileSync(statePath(requestedPath), JSON.stringify(copy, null, 2), 'utf8');
  fs.writeFileSync(storageConfigPath(), JSON.stringify({ storagePath: requestedPath }, null, 2), 'utf8');
}

function normalizePeerIP(value) {
  return String(value || '').trim().replace(/^::ffff:/, '');
}

function isPrivateIPv4(value) {
  const parts = normalizePeerIP(value).split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return parts[0] === 10
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    || (parts[0] === 192 && parts[1] === 168)
    || parts[0] === 127;
}

function sanitizedPeers(state = readState()) {
  return [...new Set((state.settings?.sync?.peers || []).map(normalizePeerIP).filter(isPrivateIPv4))];
}

function localIPv4Addresses() {
  const addresses = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal && isPrivateIPv4(entry.address)) addresses.push(entry.address);
    }
  }
  return [...new Set(addresses)];
}

function syncPayload(state = readState()) {
  return {
    schemaVersion: 1,
    sentAt: Date.now(),
    notes: state.notes,
    deletedNotes: state.deletedNotes || {}
  };
}

function mergeRemotePayload(payload) {
  if (!payload || !Array.isArray(payload.notes)) throw new Error('同步数据格式不正确');
  const state = readState();
  const deletedNotes = { ...(state.deletedNotes || {}) };
  for (const [noteId, deletedAt] of Object.entries(payload.deletedNotes || {})) {
    if (typeof noteId === 'string' && Number.isFinite(Number(deletedAt))) {
      deletedNotes[noteId] = Math.max(Number(deletedNotes[noteId]) || 0, Number(deletedAt));
    }
  }

  const notesById = new Map(state.notes.map((note) => [note.id, note]));
  for (const remoteNote of payload.notes) {
    if (!remoteNote || typeof remoteNote.id !== 'string' || !Number.isFinite(Number(remoteNote.updatedAt))) continue;
    const deletedAt = Number(deletedNotes[remoteNote.id]) || 0;
    if (deletedAt >= Number(remoteNote.updatedAt)) {
      notesById.delete(remoteNote.id);
      continue;
    }
    const localNote = notesById.get(remoteNote.id);
    if (!localNote || Number(remoteNote.updatedAt) > Number(localNote.updatedAt || 0)) {
      notesById.set(remoteNote.id, remoteNote);
    }
  }

  state.deletedNotes = deletedNotes;
  state.notes = [...notesById.values()]
    .filter((note) => (Number(deletedNotes[note.id]) || 0) < Number(note.updatedAt || 0))
    .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
  writeState(state);
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('sync:updated');
  return syncPayload(state);
}

function isAllowedSyncAddress(address) {
  const normalized = normalizePeerIP(address);
  return normalized === '127.0.0.1' || sanitizedPeers().includes(normalized);
}

function readSyncBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > 50 * 1024 * 1024) {
        reject(new Error('同步数据超过 50MB 限制'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('同步数据无法解析')); }
    });
    request.on('error', reject);
  });
}

function startLanSyncServer() {
  if (syncServer) return;
  syncServer = http.createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (request.url === '/health' && request.method === 'GET') {
      response.end(JSON.stringify({ app: '拾光便签', port: SYNC_PORT }));
      return;
    }
    if (request.url !== '/sync' || request.method !== 'POST') {
      response.statusCode = 404;
      response.end(JSON.stringify({ error: 'Not found' }));
      return;
    }
    if (!isAllowedSyncAddress(request.socket.remoteAddress)) {
      response.statusCode = 403;
      response.end(JSON.stringify({ error: '此设备 IP 未加入同步白名单' }));
      return;
    }
    try {
      response.end(JSON.stringify(mergeRemotePayload(await readSyncBody(request))));
    } catch (error) {
      response.statusCode = 400;
      response.end(JSON.stringify({ error: error.message }));
    }
  });
  syncServer.on('error', (error) => { syncServerError = error.message; });
  syncServer.listen(SYNC_PORT, '0.0.0.0', () => { syncServerError = ''; });
}

async function syncWithPeers() {
  const peers = sanitizedPeers();
  const results = [];
  for (const ip of peers) {
    try {
      const response = await fetch(`http://${ip}:${SYNC_PORT}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(syncPayload()),
        signal: AbortSignal.timeout(7000)
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      mergeRemotePayload(data);
      results.push({ ip, ok: true });
    } catch (error) {
      results.push({ ip, ok: false, error: error.message });
    }
  }
  return { results, syncedAt: Date.now() };
}

function createAppIcon() {
  const size = 32;
  const bitmap = Buffer.alloc(size * size * 4);
  const setPixel = (x, y, r, g, b, a = 255) => {
    const offset = (y * size + x) * 4;
    bitmap[offset] = b;
    bitmap[offset + 1] = g;
    bitmap[offset + 2] = r;
    bitmap[offset + 3] = a;
  };
  for (let y = 3; y < 29; y += 1) {
    for (let x = 3; x < 29; x += 1) {
      const dx = Math.max(0, 7 - Math.min(x - 3, 28 - x));
      const dy = Math.max(0, 7 - Math.min(y - 3, 28 - y));
      if (dx * dx + dy * dy <= 49) setPixel(x, y, 185, 86, 53);
    }
  }
  for (const y of [10, 16, 22]) {
    for (let x = 9; x <= (y === 22 ? 19 : 23); x += 1) {
      for (let line = 0; line < 2; line += 1) setPixel(x, y + line, 255, 250, 239);
    }
  }
  return nativeImage.createFromBitmap(bitmap, { width: size, height: size });
}

function getAutoLaunch() {
  return app.getLoginItemSettings().openAtLogin;
}

function setAutoLaunch(enabled) {
  const settings = { openAtLogin: Boolean(enabled) };
  if (process.defaultApp) {
    settings.path = process.execPath;
    settings.args = [path.resolve(process.argv[1]), '--hidden'];
  } else {
    settings.path = process.execPath;
    settings.args = ['--hidden'];
  }
  app.setLoginItemSettings(settings);
  rebuildTrayMenu();
  return getAutoLaunch();
}

function showMainWindow() {
  if (!mainWindow) return;
  revealWindowFromEdge();
  mainWindow.show();
  mainWindow.focus();
}

function hideMainWindow() {
  mainWindow?.hide();
}

function rebuildTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示拾光便签', click: showMainWindow },
    { label: '隐藏拾光便签', click: hideMainWindow },
    { type: 'separator' },
    { label: '开机自动启动', type: 'checkbox', checked: getAutoLaunch(), click: (item) => setAutoLaunch(item.checked) },
    { type: 'separator' },
    { label: '退出', click: () => { isQuitting = true; app.quit(); } }
  ]));
}

function createTray() {
  if (tray) return;
  tray = new Tray(createAppIcon().resize({ width: 20, height: 20 }));
  tray.setToolTip('拾光便签');
  tray.on('click', () => {
    if (mainWindow?.isVisible()) hideMainWindow();
    else showMainWindow();
  });
  rebuildTrayMenu();
}

function normalizeAIEndpoint(endpoint) {
  let requestEndpoint = endpoint.trim().replace(/\/+$/, '');
  if (!/\/chat\/completions$/i.test(requestEndpoint)) {
    requestEndpoint += /\/v1$/i.test(requestEndpoint)
      ? '/chat/completions'
      : requestEndpoint.includes('api.openai.com') ? '/v1/chat/completions' : '/chat/completions';
  }
  return requestEndpoint;
}

function moveWindow(bounds) {
  if (!mainWindow) return;
  programmaticMove = true;
  mainWindow.setBounds(bounds, true);
  setTimeout(() => { programmaticMove = false; }, 350);
}

function hideWindowAtEdge() {
  if (!mainWindow || !dockEdge) return;
  const bounds = mainWindow.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;
  const visible = 8;
  if (dockEdge === 'left') moveWindow({ ...bounds, x: area.x - bounds.width + visible });
  if (dockEdge === 'right') moveWindow({ ...bounds, x: area.x + area.width - visible });
  if (dockEdge === 'top') moveWindow({ ...bounds, y: area.y - bounds.height + visible });
}

function revealWindowFromEdge() {
  if (!mainWindow || !dockEdge) return;
  clearTimeout(edgeHideTimer);
  const bounds = mainWindow.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;
  if (dockEdge === 'left') moveWindow({ ...bounds, x: area.x });
  if (dockEdge === 'right') moveWindow({ ...bounds, x: area.x + area.width - bounds.width });
  if (dockEdge === 'top') moveWindow({ ...bounds, y: area.y });
}

function createWindow() {
  const state = readState();
  const startHidden = process.argv.includes('--hidden');
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 760,
    minHeight: 580,
    backgroundColor: '#f3efe7',
    icon: createAppIcon(),
    show: false,
    skipTaskbar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#00000000',
      symbolColor: '#322e28',
      height: 48
    },
    alwaysOnTop: state.settings.alwaysOnTop,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.once('ready-to-show', () => {
    if (!startHidden) mainWindow.show();
    setTimeout(() => { edgeDetectionEnabled = true; }, 1200);
  });
  mainWindow.on('minimize', (event) => {
    event.preventDefault();
    hideMainWindow();
  });
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      hideMainWindow();
    }
  });
  mainWindow.on('move', () => {
    if (programmaticMove || !edgeDetectionEnabled || !mainWindow) return;
    clearTimeout(edgeHideTimer);
    if (mainWindow.isMaximized() || mainWindow.isFullScreen()) {
      dockEdge = null;
      return;
    }
    const bounds = mainWindow.getBounds();
    const area = screen.getDisplayMatching(bounds).workArea;
    if (bounds.width >= area.width - 20 || bounds.height >= area.height - 20) {
      dockEdge = null;
      return;
    }
    const threshold = 12;
    let candidate = null;
    if (bounds.x <= area.x + threshold) candidate = 'left';
    else if (bounds.x + bounds.width >= area.x + area.width - threshold) candidate = 'right';
    else if (bounds.y <= area.y + threshold) candidate = 'top';
    dockEdge = candidate;
    if (candidate) edgeHideTimer = setTimeout(hideWindowAtEdge, 650);
  });
}

ipcMain.handle('state:load', () => readState());
ipcMain.handle('state:save', (_event, state) => {
  state.settings.sync = { peers: sanitizedPeers(state) };
  writeState(state);
  return { ok: true };
});
ipcMain.handle('sync:info', () => ({
  localIps: localIPv4Addresses(),
  peers: sanitizedPeers(),
  port: SYNC_PORT,
  serverError: syncServerError
}));
ipcMain.handle('sync:validate-peer', (_event, ip) => {
  const normalized = normalizePeerIP(ip);
  if (!isPrivateIPv4(normalized) || normalized.startsWith('127.')) throw new Error('请输入有效的局域网 IPv4 地址');
  if (localIPv4Addresses().includes(normalized)) throw new Error('不能添加本机 IP 地址');
  return normalized;
});
ipcMain.handle('sync:run', () => syncWithPeers());
ipcMain.handle('window:always-on-top', (_event, enabled) => {
  mainWindow?.setAlwaysOnTop(Boolean(enabled));
  return mainWindow?.isAlwaysOnTop() ?? false;
});
ipcMain.handle('startup:get', () => getAutoLaunch());
ipcMain.handle('startup:set', (_event, enabled) => setAutoLaunch(enabled));
ipcMain.on('window:modal-appearance', (_event, enabled) => {
  mainWindow?.setTitleBarOverlay({
    color: '#00000000',
    symbolColor: enabled ? '#fffdf7' : '#322e28',
    height: 48
  });
});
ipcMain.on('window:edge-enter', revealWindowFromEdge);
ipcMain.on('window:edge-leave', () => {
  if (dockEdge) {
    clearTimeout(edgeHideTimer);
    edgeHideTimer = setTimeout(hideWindowAtEdge, 550);
  }
});
ipcMain.handle('storage:choose-directory', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择便签数据保存位置',
    defaultPath: configuredStoragePath(),
    properties: ['openDirectory', 'createDirectory']
  });
  return result.canceled ? null : result.filePaths[0];
});
ipcMain.handle('storage:open-directory', async (_event, requestedPath) => {
  const target = requestedPath || configuredStoragePath();
  if (!path.isAbsolute(target)) throw new Error('保存位置无效');
  fs.mkdirSync(target, { recursive: true });
  const error = await shell.openPath(target);
  if (error) throw new Error(error);
  return { ok: true };
});
ipcMain.handle('ai:validate', async (_event, ai) => {
  if (!ai?.apiKey) throw new Error('请先填写 API Key');
  if (!ai?.endpoint) throw new Error('请填写 API 地址');
  if (!ai?.model) throw new Error('请填写模型名称');
  const requestEndpoint = normalizeAIEndpoint(ai.endpoint);
  const response = await fetch(requestEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ai.apiKey}`
    },
    signal: AbortSignal.timeout(20000),
    body: JSON.stringify({
      model: ai.model,
      max_tokens: 8,
      messages: [{ role: 'user', content: '请只回复：连接成功' }]
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data?.error?.message || `连接失败（HTTP ${response.status}）`);
  }
  if (!data?.choices?.[0]?.message) throw new Error('接口已响应，但返回格式不兼容');
  return { ok: true, endpoint: requestEndpoint, model: ai.model };
});

ipcMain.handle('ai:run', async (_event, payload) => {
  const state = readState();
  const { provider, endpoint, model, apiKey } = state.settings.ai;
  if (!apiKey) throw new Error('请先在设置中填写 API Key');
  if (!endpoint) throw new Error('请填写 API 地址');

  const requestEndpoint = normalizeAIEndpoint(endpoint);

  const prompts = {
    summarize: '请提炼下面便签信息。输出：一句话结论、3-6条要点、如有则列出待办。保持准确简洁，不要编造。',
    polish: '请润色下面的便签内容，保留事实与原意，改善结构、语气和可读性。直接给出润色后的正文。',
    expand: '请根据下面的便签内容做有帮助的补充。明确区分原始信息与推测，补全背景、可能遗漏点和下一步建议。'
  };

  const userText = `${prompts[payload.action] || prompts.summarize}\n\n${payload.content}`;
  const supportsImages = provider !== 'deepseek' && !requestEndpoint.includes('api.deepseek.com');
  const images = supportsImages && Array.isArray(payload.images) ? payload.images.slice(0, 4) : [];
  const imageNotice = !supportsImages && payload.images?.length
    ? `\n\n注意：该便签附有 ${payload.images.length} 张图片，当前 DeepSeek 文本接口无法读取图片，请仅根据文字与链接处理。`
    : '';
  const userContent = images.length
    ? [
        { type: 'text', text: userText + imageNotice },
        ...images.map((url) => ({ type: 'image_url', image_url: { url, detail: 'auto' } }))
      ]
    : userText + imageNotice;

  const response = await fetch(requestEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      temperature: payload.action === 'summarize' ? 0.2 : 0.5,
      messages: [
        { role: 'system', content: '你是一个可靠的中文信息整理助手。使用清晰的 Markdown，但不要添加无关寒暄。' },
        { role: 'user', content: userContent }
      ]
    })
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 404 && requestEndpoint.includes('deepseek.com')) {
      throw new Error('DeepSeek 接口地址不正确，请在设置中重新选择 DeepSeek 预设');
    }
    throw new Error(data?.error?.message || `AI 请求失败（${response.status}）`);
  }
  const result = data?.choices?.[0]?.message?.content;
  if (!result) throw new Error('AI 没有返回可用内容');
  return result;
});

app.whenReady().then(() => {
  if (!hasSingleInstanceLock) return;
  createWindow();
  createTray();
  startLanSyncServer();
  syncTimer = setInterval(() => { syncWithPeers().catch(() => {}); }, 30000);
  syncTimer.unref?.();
  setTimeout(() => { syncWithPeers().catch(() => {}); }, 2500);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else showMainWindow();
  });
});

app.on('window-all-closed', () => {
  // Keep the application available from the system tray.
});

app.on('before-quit', () => {
  isQuitting = true;
  if (syncTimer) clearInterval(syncTimer);
  syncServer?.close();
});

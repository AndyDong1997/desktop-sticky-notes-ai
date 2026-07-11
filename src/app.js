const palette = [
  { bg: '#fff8e8', border: '#e5d2ab', accent: '#d49a3d' },
  { bg: '#edf5ee', border: '#bfd1c3', accent: '#5c8768' },
  { bg: '#f8eee9', border: '#dfc0b5', accent: '#b96147' },
  { bg: '#eef0f8', border: '#c7cce0', accent: '#66729d' },
  { bg: '#f4edf6', border: '#d5c1d9', accent: '#87618e' }
];

let state = null;
let filter = 'all';
let search = '';
let saveTimer;
let toastTimer;
let syncDraftPeers = [];

const aiPresets = {
  deepseek: {
    endpoint: 'https://api.deepseek.com/chat/completions',
    model: 'deepseek-v4-flash',
    hint: '推荐使用 V4 Flash；DeepSeek 当前文本接口不会读取图片附件。'
  },
  openai: {
    endpoint: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-4.1-mini',
    hint: '使用 OpenAI Chat Completions 兼容接口。'
  },
  custom: { hint: '手动填写完整的 Chat Completions 地址和模型名称。' }
};

const grid = document.querySelector('#notesGrid');
const allCount = document.querySelector('#allCount');
const settingsDialog = document.querySelector('#settingsDialog');
const noteViewerDialog = document.querySelector('#noteViewerDialog');
let viewingNoteId = null;

function id() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function escapeHTML(value = '') {
  return value.replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]);
}

function relativeTime(timestamp) {
  const diff = Date.now() - timestamp;
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  return new Date(timestamp).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
}

function toast(message, isError = false) {
  const el = document.querySelector('#toast');
  el.textContent = message;
  el.className = `toast show${isError ? ' error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.className = 'toast', 2400);
}

function cleanError(error) {
  return String(error?.message || error || '未知错误')
    .replace(/^Error invoking remote method '[^']+': Error:\s*/i, '')
    .replace(/^Error:\s*/i, '');
}

function renderSyncPeers() {
  const container = document.querySelector('#syncPeers');
  container.innerHTML = syncDraftPeers.length
    ? syncDraftPeers.map((ip) => `<span class="sync-peer" data-peer-ip="${escapeHTML(ip)}"><span>${escapeHTML(ip)}</span><button type="button" title="移除 ${escapeHTML(ip)}">×</button></span>`).join('')
    : '<span class="field-hint">尚未添加同步设备</span>';
}

async function loadSyncPanel() {
  const status = document.querySelector('#syncStatus');
  try {
    const info = await window.stickyAPI.getSyncInfo();
    syncDraftPeers = [...(state.settings.sync?.peers || info.peers || [])];
    renderSyncPeers();
    document.querySelector('#localIPHint').textContent = info.localIps.length
      ? `本机 IP：${info.localIps.join('、')} · 端口 ${info.port}`
      : `未检测到局域网 IPv4 地址 · 端口 ${info.port}`;
    status.textContent = info.serverError ? `同步服务启动失败：${info.serverError}` : '同步服务正在本机运行';
    status.className = `sync-status ${info.serverError ? 'error' : ''}`;
  } catch (error) {
    status.textContent = cleanError(error);
    status.className = 'sync-status error';
  }
}

function queueSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try { await window.stickyAPI.saveState(state); }
  catch (error) { toast(`保存失败：${cleanError(error)}`, true); }
  }, 350);
}

function createNote() {
  const note = {
    id: id(),
    title: '新的便签',
    content: '',
    collapsed: false,
    color: state.notes.length % palette.length,
    attachments: [],
    aiResult: '',
    aiCollapsed: false,
    updatedAt: Date.now()
  };
  state.notes.unshift(note);
  filter = 'all';
  document.querySelectorAll('.filter').forEach((item) => item.classList.toggle('active', item.dataset.filter === 'all'));
  render();
  queueSave();
  requestAnimationFrame(() => {
    const title = grid.querySelector(`[data-note-id="${note.id}"] .note-title`);
    title?.select();
  });
}

function filteredNotes() {
  return state.notes.filter((note) => {
    const matchesFilter = filter === 'all' || (filter === 'collapsed' ? note.collapsed : !note.collapsed);
    const haystack = [note.title, note.content, ...note.attachments.map((item) => item.name || item.value || '')].join(' ').toLowerCase();
    return matchesFilter && haystack.includes(search.toLowerCase());
  });
}

function mergeClientState(localState, diskState) {
  const deletedNotes = { ...(diskState.deletedNotes || {}), ...(localState.deletedNotes || {}) };
  for (const [noteId, deletedAt] of Object.entries(diskState.deletedNotes || {})) {
    deletedNotes[noteId] = Math.max(Number(deletedNotes[noteId]) || 0, Number(deletedAt) || 0);
  }
  const notes = new Map((diskState.notes || []).map((note) => [note.id, note]));
  for (const localNote of localState.notes || []) {
    const diskNote = notes.get(localNote.id);
    if (!diskNote || Number(localNote.updatedAt || 0) >= Number(diskNote.updatedAt || 0)) notes.set(localNote.id, localNote);
  }
  return {
    ...diskState,
    settings: localState.settings,
    deletedNotes,
    notes: [...notes.values()]
      .filter((note) => (Number(deletedNotes[note.id]) || 0) < Number(note.updatedAt || 0))
      .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
  };
}

function attachmentHTML(item) {
  if (item.type === 'image') {
    return `<div class="attachment image" data-attachment-id="${item.id}"><img src="${item.value}" alt="${escapeHTML(item.name)}"><button class="remove-attachment" type="button" title="移除">×</button></div>`;
  }
  if (item.type === 'url') {
    return `<div class="attachment" data-attachment-id="${item.id}"><span>↗</span><a href="${escapeHTML(item.value)}" title="${escapeHTML(item.value)}">${escapeHTML(item.name || item.value)}</a><button class="remove-attachment" type="button" title="移除">×</button></div>`;
  }
  return `<div class="attachment" data-attachment-id="${item.id}"><span>文</span><span>${escapeHTML(item.name)}</span><button class="remove-attachment" type="button" title="移除">×</button></div>`;
}

function noteHTML(note) {
  const color = palette[note.color % palette.length];
  return `<article class="note-card ${note.collapsed ? 'collapsed' : ''}" data-note-id="${note.id}" style="--note-bg:${color.bg};--note-border:${color.border};--note-accent:${color.accent}">
    <span class="note-accent"></span>
    <div class="note-head">
      <span class="drag-handle" title="便签">••</span>
      <input class="note-title" value="${escapeHTML(note.title)}" aria-label="便签标题">
      <span class="note-time">${relativeTime(note.updatedAt)}</span>
      <button class="note-menu fullscreen-btn" type="button" title="全屏查看">⛶</button>
      <button class="note-menu collapse-btn" type="button" title="${note.collapsed ? '展开' : '折叠'}">${note.collapsed ? '⌄' : '⌃'}</button>
      <button class="note-menu delete-btn" type="button" title="删除">×</button>
    </div>
    <div class="note-body">
      <textarea class="note-editor" placeholder="写下此刻的想法…">${escapeHTML(note.content)}</textarea>
      <div class="attachments">${note.attachments.map(attachmentHTML).join('')}</div>
      ${note.aiResult ? `<div class="ai-result ${note.aiCollapsed ? 'collapsed' : ''}"><div class="ai-result-head"><span>✦ AI 整理</span><div class="ai-result-actions"><button class="remove-attachment toggle-ai" type="button">${note.aiCollapsed ? '展开' : '收起'}</button><button class="remove-attachment clear-ai" type="button">清除</button></div></div><div class="ai-result-content">${escapeHTML(note.aiResult)}</div></div>` : ''}
      <div class="note-tools">
        <div class="attach-tools">
          <button class="tool-btn add-text" type="button" title="导入 .txt / .md">＋ 文字</button>
          <button class="tool-btn add-image" type="button">＋ 图片</button>
          <button class="tool-btn add-url" type="button">＋ 网址</button>
          <input class="file-text" type="file" accept=".txt,.md,text/plain,text/markdown" hidden>
          <input class="file-image" type="file" accept="image/*" hidden>
        </div>
        <div class="ai-tools">
          <button class="tool-btn ai" data-action="summarize" type="button">✦ 提炼</button>
          <button class="tool-btn ai" data-action="polish" type="button">润色</button>
          <button class="tool-btn ai" data-action="expand" type="button">补充</button>
        </div>
      </div>
    </div>
  </article>`;
}

function viewerAttachmentHTML(item) {
  if (item.type === 'image') {
    return `<div class="attachment image"><img src="${item.value}" alt="${escapeHTML(item.name)}"></div>`;
  }
  if (item.type === 'url') {
    return `<div class="attachment"><span>↗</span><span>${escapeHTML(item.value)}</span></div>`;
  }
  return `<div class="attachment"><span>文</span><span>${escapeHTML(item.name)}</span></div>`;
}

function resizeViewerContent() {
  const editor = document.querySelector('#viewerContent');
  editor.style.height = 'auto';
  editor.style.height = `${Math.max(260, editor.scrollHeight)}px`;
}

function openNoteViewer(note) {
  viewingNoteId = note.id;
  document.querySelector('#viewerTitle').value = note.title;
  document.querySelector('#viewerContent').value = note.content;
  document.querySelector('#viewerAttachments').innerHTML = note.attachments.map(viewerAttachmentHTML).join('');
  const ai = document.querySelector('#viewerAI');
  document.querySelector('#viewerAIContent').textContent = note.aiResult || '';
  document.querySelector('#viewerAIToggle').textContent = note.aiCollapsed ? '展开' : '收起';
  ai.classList.toggle('visible', Boolean(note.aiResult));
  ai.classList.toggle('collapsed', Boolean(note.aiCollapsed));
  window.stickyAPI.setModalAppearance(true);
  noteViewerDialog.showModal();
  requestAnimationFrame(() => {
    resizeViewerContent();
    document.querySelector('.viewer-shell').scrollTop = 0;
    document.querySelector('#viewerContent').focus();
  });
}

function render() {
  allCount.textContent = state.notes.length;
  const notes = filteredNotes();
  grid.innerHTML = notes.length
    ? notes.map(noteHTML).join('')
    : `<div class="empty-state"><div class="empty-mark">✦</div><strong>${state.notes.length ? '没有找到匹配的便签' : '桌面还很安静'}</strong><p>${state.notes.length ? '换个关键词或筛选条件试试。' : '点击“新建便签”，留住第一个想法。'}</p></div>`;
}

function findNote(target) {
  const card = target.closest('.note-card');
  return card ? state.notes.find((note) => note.id === card.dataset.noteId) : null;
}

function readFile(file, mode = 'text') {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    mode === 'data' ? reader.readAsDataURL(file) : reader.readAsText(file);
  });
}

function noteSource(note) {
  const extras = note.attachments
    .filter((item) => item.type !== 'image')
    .map((item) => `${item.type === 'url' ? '网址' : '附件'}：${item.value}`)
    .join('\n');
  return `标题：${note.title}\n\n${note.content}${extras ? `\n\n${extras}` : ''}`.trim();
}

grid.addEventListener('input', (event) => {
  const note = findNote(event.target);
  if (!note) return;
  if (event.target.matches('.note-title')) note.title = event.target.value;
  if (event.target.matches('.note-editor')) note.content = event.target.value;
  note.updatedAt = Date.now();
  queueSave();
});

grid.addEventListener('click', async (event) => {
  const note = findNote(event.target);
  if (!note) return;
  const card = event.target.closest('.note-card');

  if (event.target.closest('.note-head') && !event.target.closest('button, input, a')) {
    note.collapsed = !note.collapsed;
    note.updatedAt = Date.now();
    render(); queueSave(); return;
  }

  if (event.target.closest('.fullscreen-btn')) {
    openNoteViewer(note); return;
  }

  if (event.target.closest('.collapse-btn')) {
    note.collapsed = !note.collapsed;
    note.updatedAt = Date.now();
    render(); queueSave(); return;
  }
  if (event.target.closest('.delete-btn')) {
    state.deletedNotes = state.deletedNotes || {};
    state.deletedNotes[note.id] = Date.now();
    state.notes = state.notes.filter((item) => item.id !== note.id);
    render(); queueSave(); toast('便签已删除'); return;
  }
  if (event.target.closest('.add-text')) { card.querySelector('.file-text').click(); return; }
  if (event.target.closest('.add-image')) { card.querySelector('.file-image').click(); return; }
  if (event.target.closest('.add-url')) {
    const value = prompt('粘贴网址');
    if (!value) return;
    try {
      const normalized = /^https?:\/\//i.test(value) ? value : `https://${value}`;
      const url = new URL(normalized);
      note.attachments.push({ id: id(), type: 'url', value: url.href, name: url.hostname });
      note.updatedAt = Date.now(); render(); queueSave();
    } catch { toast('网址格式不正确', true); }
    return;
  }
  if (event.target.closest('.toggle-ai')) {
    note.aiCollapsed = !note.aiCollapsed;
    render(); queueSave(); return;
  }
  if (event.target.closest('.clear-ai')) { note.aiResult = ''; note.aiCollapsed = false; render(); queueSave(); return; }

  const remove = event.target.closest('.remove-attachment:not(.clear-ai):not(.toggle-ai)');
  if (remove) {
    const attachment = remove.closest('[data-attachment-id]');
    if (!attachment) return;
    const attachmentId = attachment.dataset.attachmentId;
    note.attachments = note.attachments.filter((item) => item.id !== attachmentId);
    render(); queueSave(); return;
  }

  const aiButton = event.target.closest('[data-action]');
  if (aiButton) {
    const content = noteSource(note);
    const images = note.attachments.filter((item) => item.type === 'image').map((item) => item.value);
    if ((!content || content === '标题：新的便签') && !images.length) { toast('先写点内容再让 AI 整理吧', true); return; }
    card.classList.add('loading');
    aiButton.textContent = '处理中…';
    try {
      note.aiResult = await window.stickyAPI.runAI({ action: aiButton.dataset.action, content, images });
      note.aiCollapsed = false;
      note.updatedAt = Date.now(); render(); queueSave(); toast('AI 整理完成');
    } catch (error) {
      card.classList.remove('loading');
      if (/API Key|API 地址/.test(error.message)) settingsDialog.showModal();
      toast(cleanError(error), true);
    }
  }
});

grid.addEventListener('change', async (event) => {
  const note = findNote(event.target);
  const file = event.target.files?.[0];
  if (!note || !file) return;
  try {
    if (event.target.matches('.file-text')) {
      const value = await readFile(file);
      note.attachments.push({ id: id(), type: 'text', value, name: file.name });
      note.content = `${note.content}${note.content ? '\n\n' : ''}${value}`;
    } else if (event.target.matches('.file-image')) {
      if (file.size > 5 * 1024 * 1024) throw new Error('图片请控制在 5MB 以内');
      note.attachments.push({ id: id(), type: 'image', value: await readFile(file, 'data'), name: file.name });
    }
    note.updatedAt = Date.now(); render(); queueSave();
  } catch (error) { toast(error.message || '文件读取失败', true); }
});

document.querySelector('#newNoteButton').addEventListener('click', createNote);
document.querySelector('#searchInput').addEventListener('input', (event) => { search = event.target.value; render(); });
document.querySelector('#filters').addEventListener('click', (event) => {
  const button = event.target.closest('[data-filter]');
  if (!button) return;
  filter = button.dataset.filter;
  document.querySelectorAll('.filter').forEach((item) => item.classList.toggle('active', item === button));
  render();
});

document.querySelector('#topToggle').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  state.settings.alwaysOnTop = !state.settings.alwaysOnTop;
  const enabled = await window.stickyAPI.setAlwaysOnTop(state.settings.alwaysOnTop);
  state.settings.alwaysOnTop = enabled;
  button.setAttribute('aria-pressed', String(enabled));
  button.querySelector('.pin-icon').textContent = enabled ? '◆' : '◇';
  queueSave(); toast(enabled ? '已保持在其他窗口上方' : '已取消置顶');
});

document.querySelector('#settingsButton').addEventListener('click', async () => {
  document.querySelector('#storagePath').value = state.settings.storagePath;
  document.querySelector('#apiProvider').value = state.settings.ai.provider || (state.settings.ai.endpoint.includes('deepseek.com') ? 'deepseek' : 'custom');
  document.querySelector('#apiEndpoint').value = state.settings.ai.endpoint;
  document.querySelector('#apiModel').value = state.settings.ai.model;
  document.querySelector('#apiKey').value = state.settings.ai.apiKey;
  document.querySelector('#providerHint').textContent = aiPresets[document.querySelector('#apiProvider').value].hint;
  const connectionStatus = document.querySelector('#connectionStatus');
  connectionStatus.textContent = '保存前可先验证地址、模型与 Key';
  connectionStatus.className = '';
  try {
    document.querySelector('#autoLaunchToggle').checked = await window.stickyAPI.getAutoLaunch();
  } catch { document.querySelector('#autoLaunchToggle').checked = false; }
  await loadSyncPanel();
  window.stickyAPI.setModalAppearance(true);
  settingsDialog.showModal();
});

document.querySelector('#addSyncPeer').addEventListener('click', async () => {
  const input = document.querySelector('#syncPeerInput');
  const status = document.querySelector('#syncStatus');
  try {
    const ip = await window.stickyAPI.validateSyncPeer(input.value);
    if (!syncDraftPeers.includes(ip)) syncDraftPeers.push(ip);
    input.value = '';
    renderSyncPeers();
    status.textContent = 'IP 已添加，保存设置后开始自动同步';
    status.className = 'sync-status';
  } catch (error) {
    status.textContent = cleanError(error);
    status.className = 'sync-status error';
  }
});

document.querySelector('#syncPeerInput').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    document.querySelector('#addSyncPeer').click();
  }
});

document.querySelector('#syncPeers').addEventListener('click', (event) => {
  const peer = event.target.closest('[data-peer-ip]');
  if (!peer || !event.target.closest('button')) return;
  syncDraftPeers = syncDraftPeers.filter((ip) => ip !== peer.dataset.peerIp);
  renderSyncPeers();
  document.querySelector('#syncStatus').textContent = 'IP 已移除，保存设置后生效';
  document.querySelector('#syncStatus').className = 'sync-status';
});

document.querySelector('#syncNow').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const status = document.querySelector('#syncStatus');
  if (!syncDraftPeers.length) {
    status.textContent = '请先添加另一台电脑的局域网 IP';
    status.className = 'sync-status error';
    return;
  }
  button.disabled = true;
  button.textContent = '同步中…';
  state.settings.sync = { peers: [...syncDraftPeers] };
  try {
    await window.stickyAPI.saveState(state);
    const result = await window.stickyAPI.runSync();
    const failed = result.results.filter((item) => !item.ok);
    if (failed.length) {
      status.textContent = failed.map((item) => `${item.ip}：${item.error}`).join('；');
      status.className = 'sync-status error';
    } else {
      status.textContent = `同步完成 · ${new Date(result.syncedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
      status.className = 'sync-status success';
    }
  } catch (error) {
    status.textContent = cleanError(error);
    status.className = 'sync-status error';
  } finally {
    button.disabled = false;
    button.textContent = '立即同步';
  }
});

document.querySelector('#autoLaunchToggle').addEventListener('change', async (event) => {
  const checkbox = event.currentTarget;
  checkbox.disabled = true;
  try {
    checkbox.checked = await window.stickyAPI.setAutoLaunch(checkbox.checked);
    toast(checkbox.checked ? '已开启开机自动启动' : '已关闭开机自动启动');
  } catch (error) {
    checkbox.checked = !checkbox.checked;
    toast(`启动项设置失败：${cleanError(error)}`, true);
  } finally { checkbox.disabled = false; }
});

document.querySelector('#apiProvider').addEventListener('change', (event) => {
  const preset = aiPresets[event.target.value];
  if (preset.endpoint) document.querySelector('#apiEndpoint').value = preset.endpoint;
  if (preset.model) document.querySelector('#apiModel').value = preset.model;
  document.querySelector('#providerHint').textContent = preset.hint;
  document.querySelector('#connectionStatus').textContent = '配置已改变，请重新测试连接';
  document.querySelector('#connectionStatus').className = '';
});

document.querySelector('#testAI').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const status = document.querySelector('#connectionStatus');
  button.disabled = true;
  button.textContent = '测试中…';
  status.textContent = '正在连接服务商，最长等待 20 秒';
  status.className = '';
  try {
    const result = await window.stickyAPI.validateAI({
      provider: document.querySelector('#apiProvider').value,
      endpoint: document.querySelector('#apiEndpoint').value.trim(),
      model: document.querySelector('#apiModel').value.trim(),
      apiKey: document.querySelector('#apiKey').value.trim()
    });
    status.textContent = `连接成功 · ${result.model}`;
    status.className = 'success';
  } catch (error) {
    status.textContent = cleanError(error);
    status.className = 'error';
  } finally {
    button.disabled = false;
    button.textContent = '测试连接';
  }
});

document.querySelector('#chooseStorage').addEventListener('click', async () => {
  try {
    const selected = await window.stickyAPI.chooseStorageDirectory();
    if (selected) document.querySelector('#storagePath').value = selected;
  } catch (error) { toast(`无法选择文件夹：${error.message}`, true); }
});

document.querySelector('#openStorage').addEventListener('click', async () => {
  try {
    await window.stickyAPI.openStorageDirectory(document.querySelector('#storagePath').value);
  } catch (error) { toast(`无法打开文件夹：${error.message}`, true); }
});

document.querySelector('#settingsForm').addEventListener('submit', async (event) => {
  if (event.submitter?.value === 'cancel') return;
  event.preventDefault();
  const previousStoragePath = state.settings.storagePath;
  state.settings.storagePath = document.querySelector('#storagePath').value.trim();
  state.settings.sync = { peers: [...syncDraftPeers] };
  state.settings.ai.provider = document.querySelector('#apiProvider').value;
  state.settings.ai.endpoint = document.querySelector('#apiEndpoint').value.trim();
  state.settings.ai.model = document.querySelector('#apiModel').value.trim();
  state.settings.ai.apiKey = document.querySelector('#apiKey').value.trim();
  try {
    await window.stickyAPI.saveState(state);
    settingsDialog.close();
    toast(previousStoragePath === state.settings.storagePath ? '设置已保存' : '数据已迁移到新位置');
  } catch (error) {
    state.settings.storagePath = previousStoragePath;
    toast(`保存失败：${error.message}`, true);
  }
});

document.querySelector('#closeViewer').addEventListener('click', () => noteViewerDialog.close());
document.querySelector('#viewerTitle').addEventListener('input', (event) => {
  const note = state.notes.find((item) => item.id === viewingNoteId);
  if (!note) return;
  note.title = event.target.value;
  note.updatedAt = Date.now();
  queueSave();
});
document.querySelector('#viewerContent').addEventListener('input', (event) => {
  const note = state.notes.find((item) => item.id === viewingNoteId);
  if (!note) return;
  note.content = event.target.value;
  note.updatedAt = Date.now();
  resizeViewerContent();
  queueSave();
});
document.querySelector('#viewerAIToggle').addEventListener('click', () => {
  const note = state.notes.find((item) => item.id === viewingNoteId);
  if (!note) return;
  note.aiCollapsed = !note.aiCollapsed;
  const ai = document.querySelector('#viewerAI');
  ai.classList.toggle('collapsed', note.aiCollapsed);
  document.querySelector('#viewerAIToggle').textContent = note.aiCollapsed ? '展开' : '收起';
  queueSave();
});
noteViewerDialog.addEventListener('close', () => {
  viewingNoteId = null;
  window.stickyAPI.setModalAppearance(false);
  render();
});

window.stickyAPI.onSyncUpdated(async () => {
  try {
    state = mergeClientState(state, await window.stickyAPI.loadState());
    render();
    queueSave();
    toast('已接收局域网便签更新');
  } catch {}
});

settingsDialog.addEventListener('close', () => window.stickyAPI.setModalAppearance(false));

document.addEventListener('mouseenter', () => window.stickyAPI.edgeEnter());
document.addEventListener('mouseleave', () => window.stickyAPI.edgeLeave());

async function init() {
  try {
    state = await window.stickyAPI.loadState();
    document.querySelector('#topToggle').setAttribute('aria-pressed', String(state.settings.alwaysOnTop));
    if (state.settings.alwaysOnTop) document.querySelector('.pin-icon').textContent = '◆';
    if (!state.notes.length) {
      state.notes = [
        { id: id(), title: '欢迎来到拾光', content: '这是一个只属于你的本地便签。\n\n写下灵感，添加图片或网址，再试试右下角的 AI 提炼。', collapsed: false, color: 0, attachments: [], aiResult: '', aiCollapsed: false, updatedAt: Date.now() },
        { id: id(), title: '今日清单', content: '□ 整理项目资料\n□ 回复重要邮件\n□ 留出半小时阅读', collapsed: false, color: 1, attachments: [], aiResult: '', aiCollapsed: false, updatedAt: Date.now() - 3600000 }
      ];
      queueSave();
    }
    render();
  } catch (error) {
    document.body.innerHTML = `<div class="empty-state"><strong>应用初始化失败</strong><p>${escapeHTML(error.message)}</p></div>`;
  }
}

init();

// 真实后端 API 封装：调后端薄代理。RAGFlow Key 由代理在服务端注入（前端只拿掩码）。
// P2-8（2026-12-03）：新增用户登录态——所有请求带 X-Auth-Token（localStorage），
// 401 时清 token 并广播 lingxi-auth-expired，App 切回登录页。

import { API_BASE } from './lib.js';

const TOKEN_KEY = 'lingxi_auth_token_v1';
const USER_KEY = 'lingxi_auth_user_v1';

export const getToken = () => localStorage.getItem(TOKEN_KEY) || '';
export const getSavedUser = () => {
  try { return JSON.parse(localStorage.getItem(USER_KEY) || 'null'); } catch { return null; }
};
export const setAuth = (token, user) => {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user || null));
};
export const clearAuth = () => {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
};

function authHeaders() {
  const t = getToken();
  return t ? { 'X-Auth-Token': t } : {};
}

function onUnauthorized() {
  clearAuth();
  window.dispatchEvent(new Event('lingxi-auth-expired'));
}

async function request(path, { method = 'GET', body, formData, timeout = 15000, base = API_BASE } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  const headers = { ...authHeaders() };
  let payload;
  if (formData) {
    payload = formData;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  try {
    const res = await fetch(`${base}${path}`, { method, headers, body: payload, signal: ctrl.signal });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = { raw: text }; }
    if (res.status === 401 && path !== '/rag/login') {
      onUnauthorized();
      throw new Error('登录已过期，请重新登录');
    }
    if (!res.ok) throw new Error(json?.message || json?.error || `HTTP ${res.status} ${res.statusText}`);
    if (json && typeof json.code === 'number' && json.code !== 0) {
      throw new Error(json.message || `API code ${json.code}`);
    }
    return json?.data !== undefined ? json.data : json;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`请求超时（${Math.round(timeout / 1000)}s）`);
    if (e instanceof TypeError) throw new Error(`无法连接后端代理（${base}）：请检查网络，或在设置页确认服务地址`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 登录 / 用户（P2-8） ----------
export const login = (username, password) =>
  request('/rag/login', { method: 'POST', body: { username, password }, timeout: 10000 });
export const logout = () => request('/rag/logout', { method: 'POST', body: {}, timeout: 8000 });
export const me = () => request('/rag/me', { timeout: 8000 });
export const changePassword = (old_password, new_password) =>
  request('/rag/change-password', { method: 'POST', body: { old_password, new_password }, timeout: 10000 });
export const listUsers = () => request('/rag/users', { timeout: 10000 });
export const createUser = (body) => request('/rag/users', { method: 'POST', body, timeout: 10000 });
export const updateUser = (body) => request('/rag/users-update', { method: 'POST', body, timeout: 10000 });
export const deleteUser = (id) => request('/rag/users-delete', { method: 'POST', body: { id }, timeout: 10000 });
export const revealPassword = (id) => request('/rag/users-reveal-password', { method: 'POST', body: { id }, timeout: 10000 });
export const kickUser = (id) => request('/rag/users-kick', { method: 'POST', body: { id }, timeout: 10000 });

// ---------- 源文件预览（引用溯源点文件名，2026-12-04） ----------
// 返回 blob URL（调用方负责 revoke）；txt/md/html 回 text 供文本渲染。
export async function fetchDocRaw(dsId, docId) {
  const res = await fetch(`${API_BASE}/rag/doc-raw?dataset_id=${encodeURIComponent(dsId)}&document_id=${encodeURIComponent(docId)}`, { headers: authHeaders() });
  if (res.status === 401) { onUnauthorized(); throw new Error('登录已过期，请重新登录'); }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { const j = await res.json(); msg = j.error || j.message || msg; } catch { /* ignore */ }
    throw new Error(msg);
  }
  const ctype = (res.headers.get('content-type') || '').split(';')[0].trim();
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  let text = null;
  if (/^text\/(plain|markdown)$/.test(ctype)) text = await blob.text();
  return { url, ctype, text, size: blob.size };
}

// ---------- 源文件下载（解析前的原始文件，走引擎 GET documents/{id}） ----------
// download=false 的账号后端会 403；前端也按权限藏按钮。
export async function downloadDocument(dsId, docId, name) {
  const res = await fetch(`${API_BASE}/api/v1/datasets/${dsId}/documents/${docId}`, { headers: authHeaders() });
  if (res.status === 401) { onUnauthorized(); throw new Error('登录已过期，请重新登录'); }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { const j = await res.json(); msg = j.message || j.error || msg; } catch { /* ignore */ }
    throw new Error(msg);
  }
  const blob = await res.blob();
  triggerBrowserDownload(blob, name || 'document');
}

// 统一浏览器下载触发（2026-12-07 修"下载列表里没有"）：
// 同步派发 MouseEvent（部分内核对 .click() 的下载属性处理不稳）；
// a 标签与 blob URL 长存活（120s），防大文件异步取流被掐成无名 download。
export function triggerBrowserDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 120000);
}

// 取源文件 Blob（供打包 zip / 预览用，2026-12-07）
export async function fetchDocBlob(dsId, docId) {
  const res = await fetch(`${API_BASE}/api/v1/datasets/${dsId}/documents/${docId}`, { headers: authHeaders() });
  if (res.status === 401) { onUnauthorized(); throw new Error('登录已过期，请重新登录'); }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { const j = await res.json(); msg = j.message || j.error || msg; } catch { /* ignore */ }
    throw new Error(msg);
  }
  return res.blob();
}

// 同步触发 zip 下载（2026-12-07）：必须在点击手势调用栈内调用，
// 异步回调里触发会被部分内核吞掉（不落下载列表）。服务端 attachment 供文件名。
export function triggerZipDownload(dsId, entries, zipName) {
  const url = `${API_BASE}/rag/doc-zip-get?dataset_id=${encodeURIComponent(dsId)}`
    + `&zip_name=${encodeURIComponent(zipName)}&ids=${encodeURIComponent(entries.map((e) => e.id).join(','))}`
    + `&paths=${encodeURIComponent(JSON.stringify(entries.map((e) => e.path || e.name || e.id)))}`
    + `&token=${encodeURIComponent(getToken() || '')}`;
  const a = document.createElement('a');
  a.href = url;
  a.download = zipName.endsWith('.zip') ? zipName : `${zipName}.zip`;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 10000);
}

// 多文档打包 zip 下载（2026-12-07 改服务端打包）：
// 浏览器 blob+a.click 在部分内核不落下载列表（实测 tmp 无名文件）；
// 改代理 /rag/doc-zip 服务端 zipfile 打包 + Content-Disposition attachment，
// 原生 HTTP 下载必进浏览器下载列表且文件名正确。保留目录结构。
export async function downloadDocsZip(dsId, entries, zipName, onProgress) {
  if (onProgress) onProgress(0, entries.length, null, null, 'fetching');
  // 关键（2026-12-07 实测两轮）：fetch→blob→a.click 仍走 blob 下载通道，
  // 该内核不落下载列表（Downloads 里只有无名 .tmp）。唯一可靠路径是
  // 隐藏 iframe 直接导航到 GET 下载地址：原生 HTTP attachment 响应由
  // 浏览器下载管理器接管，必进下载列表且文件名正确。服务端打包不预取。
  const url = `${API_BASE}/rag/doc-zip-get?dataset_id=${encodeURIComponent(dsId)}`
    + `&zip_name=${encodeURIComponent(zipName)}&ids=${encodeURIComponent(entries.map((e) => e.id).join(','))}`
    + `&paths=${encodeURIComponent(JSON.stringify(entries.map((e) => e.name || e.id)))}`
    + `&token=${encodeURIComponent(getToken() || '')}`;
  if (onProgress) onProgress(entries.length, entries.length, null, null, 'zipping');
  // 用户手势内同步点击真实 <a download>（2026-12-07 四轮实测）：
  // 异步回调里的 a.click / iframe / 顶层导航在该内核都被吞或落无名 tmp。
  // 唯一可靠：点击事件的同步调用栈里 append+click 带 download 属性的链接，
  // 浏览器按"用户发起的下载"接管进下载管理器；服务端 attachment 供文件名。
  const a = document.createElement('a');
  a.href = url;
  a.download = zipName.endsWith('.zip') ? zipName : `${zipName}.zip`;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 10000);
  return entries.length;
}

// ---------- 代理管理接口 ----------
export const health = () => request('/rag/health', { timeout: 8000 });
export const getConfig = () => request('/rag/config', { timeout: 8000 });
export const postConfig = (body) => request('/rag/config', { method: 'POST', body, timeout: 10000 });
export const postTest = (body) => request('/rag/test', { method: 'POST', body: body || {}, timeout: 25000 });

// ---------- 知识库 ----------
export const listDatasets = (page = 1, size = 30) =>
  request(`/api/v1/datasets?page=${page}&page_size=${size}`);

export const createDataset = (body) =>
  request('/api/v1/datasets', { method: 'POST', body, timeout: 20000 });

export const updateDataset = (id, body) =>
  request(`/api/v1/datasets/${id}`, { method: 'PUT', body, timeout: 20000 });

// 实测：单个路径删除 404，必须批量 DELETE 带 body
export const deleteDatasets = (ids) =>
  request('/api/v1/datasets', { method: 'DELETE', body: { ids }, timeout: 300000 });

// ---------- 文档 ----------
export const listDocuments = (dsId, page = 1, size = 30, keywords = '') =>
  // 60s + 失败自动重试1次（2026-12-10：偶发30s超时误报"文档加载失败"清空列表，实测正常0.2-0.5s）
  request(`/api/v1/datasets/${dsId}/documents?page=${page}&page_size=${size}${keywords ? `&keywords=${encodeURIComponent(keywords)}` : ''}`, { timeout: 60000 })
    .catch((e) => {
      if (/超时|HTTP 5/.test(String(e.message))) {
        return request(`/api/v1/datasets/${dsId}/documents?page=${page}&page_size=${size}${keywords ? `&keywords=${encodeURIComponent(keywords)}` : ''}`, { timeout: 60000 });
      }
      throw e;
    });

export const uploadDocuments = (dsId, files, paths = null) => {
  const fd = new FormData();
  files.forEach((f, i) => {
    fd.append('file', f);
    // 文件夹上传：保留相对路径（代理存 doc_id→路径 映射，2026-12-07）
    if (paths && paths[i]) fd.append('paths', paths[i]);
  });
  // 上传超时按文件数动态（2026-12-10 用户拍板）：基础60s + 每份0.5s。
  // 实测516份/168MB服务端需~136s，固定120s会误报"上传失败"（服务端实际入库成功）。
  const timeout = 60000 + files.length * 500;
  return request(`/api/v1/datasets/${dsId}/documents`, { method: 'POST', formData: fd, timeout });
};

export const parseDocuments = (dsId, documentIds) =>
  // 超时按份数动态（2026-12-10）：引擎同步建任务约0.4s/份，50份批~20s，留余量60s+0.5s/份
  request(`/api/v1/datasets/${dsId}/chunks`, { method: 'POST', body: { document_ids: documentIds }, timeout: 60000 + documentIds.length * 500 });

// 停止解析（2026-12-03 实测）：DELETE /chunks 带 delete:false 只停任务不删切片。
// 引擎对 RUNNING 中的文档拒绝重复提交（"stop it and wait for a terminal state"），
// 重新解析前需先停旧任务。停止是异步的：RUNNING → STOPPING → STOPPED（约 30s）。
export const stopParseDocuments = (dsId, documentIds) =>
  // 超时按份数动态（2026-12-10 审计：实测停14份RUNNING=10s，固定20s大批量会误报）
  request(`/api/v1/datasets/${dsId}/chunks`, { method: 'DELETE', body: { document_ids: documentIds, delete: false }, timeout: 30000 + documentIds.length * 1000 });

export const deleteDocuments = (dsId, ids) =>
  request(`/api/v1/datasets/${dsId}/documents`, { method: 'DELETE', body: { ids }, timeout: 300000 });

// 单文档配置更新（P1-5b：按文档改解析模板/切片参数，改完需重新解析才生效）
// 实测（2026-12-02）：PUT 404，正确端点是 PATCH 且必须带 parse_type:1
export const updateDocument = (dsId, docId, body) =>
  request(`/api/v1/datasets/${dsId}/documents/${docId}`, { method: 'PATCH', body: { parse_type: 1, ...body }, timeout: 60000 });

// ---------- 切片 ----------
export const listChunks = (dsId, docId, page = 1, size = 30, keywords = '') =>
  request(`/api/v1/datasets/${dsId}/documents/${docId}/chunks?page=${page}&page_size=${size}${keywords ? `&keywords=${encodeURIComponent(keywords)}` : ''}`);

export const updateChunk = (dsId, docId, chunkId, body) =>
  request(`/api/v1/datasets/${dsId}/documents/${docId}/chunks/${chunkId}`, { method: 'PUT', body });

// 实测（2026-12-02）：单切片路径 DELETE 404，正确端点是批量 DELETE 带 chunk_ids
export const deleteChunk = (dsId, docId, chunkId) =>
  request(`/api/v1/datasets/${dsId}/documents/${docId}/chunks`, { method: 'DELETE', body: { chunk_ids: [chunkId] } });

export const addChunk = (dsId, docId, content) =>
  request(`/api/v1/datasets/${dsId}/documents/${docId}/chunks`, { method: 'POST', body: { content } });

// ---------- 会话 ----------
export const listChats = (page = 1, size = 30) =>
  request(`/api/v1/chats?page=${page}&page_size=${size}`);

export const createChat = (body) =>
  request('/api/v1/chats', { method: 'POST', body, timeout: 20000 });

export const updateChat = (chatId, body) =>
  request(`/api/v1/chats/${chatId}`, { method: 'PUT', body, timeout: 20000 });

export const deleteChats = (ids) =>
  request('/api/v1/chats', { method: 'DELETE', body: { ids } });

// ---------- 检索调试 ----------
// 带 rerank + 大候选池时实测可达 30s+，超时放宽到 90s，避免把「慢」误判成「失败」
export const retrieval = (body) =>
  request('/api/v1/retrieval', { method: 'POST', body, timeout: 90000 });

// ---------- 增强检索（P1-4 查询改写 / P1-5 上下文扩窗） ----------
// 代理侧实现，不动引擎。返回结构与 retrieval 兼容，另带 queries/fusion/expand/stages。
export const retrieveEnhanced = (body) =>
  request('/rag/retrieve', { method: 'POST', body, timeout: 180000 });

// ---------- 源文件文本（P1-6 体检最终裁判：解析前的原文） ----------
export const docText = (dsId, docId, filename = '', locate = '') =>
  request(`/rag/doc-text?dataset_id=${encodeURIComponent(dsId)}&document_id=${encodeURIComponent(docId)}${filename ? `&filename=${encodeURIComponent(filename)}` : ''}${locate ? `&locate=${encodeURIComponent(locate.slice(0, 200))}` : ''}`, { timeout: 90000 });

// 出错位置小窗口定位（P1-6：一键查看解析丢了哪一块 + 溯源路径）
export const docLocate = (dsId, docId, filename, q) =>
  request(`/rag/doc-locate?dataset_id=${encodeURIComponent(dsId)}&document_id=${encodeURIComponent(docId)}&filename=${encodeURIComponent(filename || '')}&q=${encodeURIComponent(String(q).slice(0, 300))}`, { timeout: 120000 });

// ---------- 模型清单 ----------
export const listModels = () => request('/api/v1/models', { timeout: 15000 });

// ---------- 自动出题（测试文档 → 封存考卷，后台任务模式） ----------
// POST /rag/gen-testset 立即返回 job_id；服务端后台逐题型生成并落盘。
// 前端用 genTestsetStatus 轮询进度，刷新/切页后凭 job_id 恢复，不丢已生成题目。
export const genTestset = (body) =>
  request('/rag/gen-testset', { method: 'POST', body, timeout: 20000 });
// 上传文档出卷（八格式：PDF/DOCX/XLSX/PPTX/Markdown/HTML/TXT/图片），不建知识库
export const genTestsetUpload = (files, { count, qtypes, category }) => {
  const fd = new FormData();
  files.forEach((f) => fd.append('files', f));
  fd.append('count', String(count || 20));
  fd.append('qtypes', JSON.stringify(qtypes || ['fact']));
  if (category) fd.append('category', category);
  // 超时按份数动态（2026-12-10 审计：≤10份×30MB，固定120s大文件会误报）
  return request('/rag/gen-testset-upload', { method: 'POST', formData: fd, timeout: 60000 + files.length * 30000 });
};
export const genTestsetStatus = (jobId) =>
  request(`/rag/gen-testset-status?job_id=${encodeURIComponent(jobId)}`, { timeout: 10000 });
export const genTestsetCancel = (jobId) =>
  request('/rag/gen-testset-cancel', { method: 'POST', body: { job_id: jobId }, timeout: 10000 });
// 服务端当前最新任务（含运行中）：用于代理重启/多标签页后接管在跑任务
export const genTestsetLatest = () =>
  request('/rag/gen-testset-latest', { timeout: 10000 });
// 删除服务端出题任务记录（含上传原件）：「领回考卷」提示的删除按钮用
export const genTestsetDelete = (jobId) =>
  request('/rag/gen-testset-delete', { method: 'POST', body: { job_id: jobId }, timeout: 10000 });

// ---------- LLM 语义判分（AI 复核） ----------
// 走薄代理 /rag/llm-grade：一批最多 10 题，服务端调 chat 模型判卷。
export const llmGrade = (items) =>
  request('/rag/llm-grade', { method: 'POST', body: { items }, timeout: 190000 });

// ---------- 增强问答（SSE，走代理 /rag/answer） ----------
// 与 streamChat 相同的 onEvent 契约，跑分/问答可无缝切换。
// body: {question, dataset_ids, rewrite, window, top_n, rerank_id, ...}
export async function streamAnswer(body, onEvent, signal, timeout = 240000) {
  const ctrl = new AbortController();
  // 空闲超时语义（2026-12-10 审计）：每收到一帧重置计时器——排队/长生成只要有心跳就不掐断；
  // 连续 timeout 无任何帧才判超时（默认240s空闲，远宽于旧"总时长240s"）。
  let timer = setTimeout(() => ctrl.abort(), timeout);
  const bump = () => { clearTimeout(timer); timer = setTimeout(() => ctrl.abort(), timeout); };
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort);
  try {
    const res = await fetch(`${API_BASE}/rag/answer`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(body), signal: ctrl.signal,
    });
    if (res.status === 401) { onUnauthorized(); throw new Error('登录已过期，请重新登录'); }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let msg = `HTTP ${res.status}`;
      try { msg = JSON.parse(text)?.error || JSON.parse(text)?.message || msg; } catch { /* ignore */ }
      throw new Error(msg);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bump();
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        try {
          const j = JSON.parse(t.slice(5).trim());
          if (j.code && j.code !== 0) throw new Error(j.message || `code ${j.code}`);
          const d = j.data;
          if (!d || typeof d !== 'object') continue;
          const ref = d.reference?.chunks;
          onEvent({
            // 代理转发的是 RAGFlow 原生格式：answer 为「累计全文」，final 帧给完整答案
            delta: typeof d.answer === 'string' && !d.final ? d.answer : '',
            finalContent: d.final && typeof d.answer === 'string' ? d.answer : null,
            reference: Array.isArray(ref) ? ref.map((c) => ({ ...c, document_name: c.document_name || c.document_keyword })) : null,
            cumulative: true, // 标记：delta 是累计文本而非增量，调用方应整体替换
            enh: d.enh || null,
            queue: typeof d.queue === 'number' ? d.queue : null, // 同库排队：前方人数（0=轮到）
          });
        } catch (e) {
          if (e instanceof SyntaxError) continue; // 不完整帧
          throw e;
        }
      }
    }
  } catch (e) {
    if (e.name === 'AbortError') {
      if (signal?.aborted) return;
      throw new Error('生成超时（240s 无响应），请重试');
    }
    if (e instanceof TypeError) throw new Error('无法连接后端代理：请确认薄代理已启动');
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

// ---------- 问答（SSE 流式，核心） ----------
// onEvent({ delta, finalContent, reference })；signal 用于停止生成；超时 ≥180s。
export async function streamChat(chatId, question, onEvent, signal, timeout = 200000, history = [], evalCall = false, useCache = true) {
  const ctrl = new AbortController();
  // 空闲超时语义（2026-12-10 审计）：每帧重置，排队/长生成有心跳就不掐断
  let timer = setTimeout(() => ctrl.abort(), timeout);
  const bump = () => { clearTimeout(timer); timer = setTimeout(() => ctrl.abort(), timeout); };
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort);
  try {
    const res = await fetch(`${API_BASE}/api/v1/openai/${chatId}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({
        model: 'model',
        messages: [{ role: 'user', content: question }], // 多轮上下文由后端会话托管，只发本轮问题
        stream: true,
        extra_body: { reference: true },
        // 受限库改道分支的历史来源（2026-12-08）：引擎 openai 通道不落 session，
        // 代理改道时拉不到历史，由前端带上；原生引擎忽略该未知字段，行为不变。
        ...(history.length ? { history } : {}),
        // 跑分标记（2026-12-09）：评测活动成本账归 eval，管理员视角不计；引擎忽略未知字段。
        ...(evalCall ? { eval: true } : {}),
        // 跑分缓存开关（2026-12-09 用户要求）：默认不吃缓存每题真跑
        ...(evalCall && !useCache ? { use_cache: false } : {}),
      }),
      signal: ctrl.signal,
    });
    if (res.status === 401) { onUnauthorized(); throw new Error('登录已过期，请重新登录'); }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let msg = `HTTP ${res.status}`;
      try { msg = JSON.parse(text)?.message || msg; } catch { /* ignore */ }
      throw new Error(msg);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bump();
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const data = t.slice(5).trim();
        if (data === '[DONE]') return;
        try {
          const j = JSON.parse(data);
          // 双格式兼容（2026-12-08 修"缓存命中/受限改道秒回但空答案"）：
          // 原生引擎直透传 = OpenAI choices.delta；代理受限改道/缓存回放 = RAGFlow code/data
          // （answer 累计全文 + final）。此前只认 choices，code/data 帧被静默丢弃 → 空答案+0切片+拒答横幅。
          if (j && typeof j.code === 'number' && j.data && typeof j.data === 'object') {
            const d = j.data;
            const ref = d.reference?.chunks;
            onEvent({
              delta: typeof d.answer === 'string' && !d.final ? d.answer : '',
              finalContent: d.final && typeof d.answer === 'string' ? d.answer : null,
              reference: Array.isArray(ref) ? ref.map((c) => ({ ...c, document_name: c.document_name || c.document_keyword })) : null,
              cumulative: true,
              queue: typeof d.queue === 'number' ? d.queue : null,
              // 缓存回放标记（2026-12-11）：代理回放帧带 cache:true，
              // 前端据此显示「缓存命中」而不是把毫秒级的回放耗时当成回答耗时
              cache: d.cache === true ? true : null,
            });
            continue;
          }
          const d = j.choices?.[0]?.delta || {};
          onEvent({
            delta: typeof d.content === 'string' ? d.content : '',
            finalContent: typeof d.final_content === 'string' ? d.final_content : null,
            reference: Array.isArray(d.reference) ? d.reference : null,
            queue: typeof d.queue === 'number' ? d.queue : null, // 代理注入的同库排队帧
          });
        } catch { /* 忽略不完整帧 */ }
      }
    }
  } catch (e) {
    if (e.name === 'AbortError') {
      if (signal?.aborted) return; // 用户主动停止：保留已生成内容
      throw new Error('生成超时（200s 无响应），请重试');
    }
    if (e instanceof TypeError) throw new Error('无法连接后端代理：请确认薄代理已启动');
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

// ---------- 文档级 ACL / 组 / 同步（2026-12-07） ----------
export const getDocAcl = (dsId) => request(`/rag/doc-acl?dataset_id=${encodeURIComponent(dsId)}`);
export const setDocAcl = (body) => request('/rag/doc-acl', { method: 'POST', body });
export const listGroups = () => request('/rag/groups');
export const saveGroup = (body) => request('/rag/groups', { method: 'POST', body });
export const deleteGroup = (id) => request('/rag/groups-delete', { method: 'POST', body: { id } });
export const aclSync = (uid) => request('/rag/acl-sync', { method: 'POST', body: { uid }, timeout: 60000 });

// ---------- 目录路径/目录权限（2026-12-07 文件夹上传） ----------
export const getDocPaths = (dsId) => request(`/rag/doc-paths?dataset_id=${encodeURIComponent(dsId)}`);
export const setDirAcl = (body) => request('/rag/dir-acl', { method: 'POST', body });

// ---------- P2 成本看板（developer） ----------
export const llmStats = (days = 30) => request(`/rag/llm-stats?days=${days}`, { timeout: 30000 });
export const getPricing = () => request('/rag/pricing');
export const setPricing = (body) => request('/rag/pricing', { method: 'POST', body });

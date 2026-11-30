import React, { createContext, useContext, useEffect, useRef, useState, useCallback } from 'react';
import * as api from './api.js';
import {
  CHAT_DEFAULTS, EMBEDDING_MODEL, LLM_ID, RERANK_ID,
  buildParserConfig, displayName, uid,
} from './lib.js';
import { loadTestset, runEval } from './evalRunner.js';

const StoreCtx = createContext(null);
export const useStore = () => useContext(StoreCtx);

export function StoreProvider({ children }) {
  const [route, setRoute] = useState({ page: 'datasets', datasetId: null, tab: 'docs' });
  // 连接状态：checking | ok | down（真实探活，绝不回退模拟数据）
  const [conn, setConn] = useState({ status: 'checking', error: '' });
  const [config, setConfig] = useState(null); // { base_url, api_key_masked, has_key }
  const [datasets, setDatasets] = useState([]);
  const [datasetsLoading, setDatasetsLoading] = useState(false);
  const [datasetsError, setDatasetsError] = useState('');
  const [showLegacy, setShowLegacy] = useState(false);
  const [sessions, setSessions] = useState([]);
  const [activeSessionId, setActiveSessionId] = useState(null);
  const [messages, setMessages] = useState({}); // chatId -> []
  const [models, setModels] = useState([]);
  const [toasts, setToasts] = useState([]);
  const [generating, setGenerating] = useState(false);
  const abortRef = useRef(null);
  const connRef = useRef(conn.status);
  connRef.current = conn.status;

  const toast = useCallback((text, type = 'success') => {
    const id = uid('t');
    setToasts((p) => [...p, { id, text, type }]);
    setTimeout(() => setToasts((p) => p.filter((t) => t.id !== id)), 3600);
  }, []);

  const navigate = useCallback((page, extra = {}) => {
    setRoute({ page, datasetId: extra.datasetId || null, tab: extra.tab || 'docs' });
    window.scrollTo(0, 0);
  }, []);

  // ---------- 知识库 ----------
  const loadDatasets = useCallback(async () => {
    setDatasetsLoading(true);
    setDatasetsError('');
    try {
      const data = await api.listDatasets(1, 30); // GET /datasets 的 data 直接是数组
      setDatasets(Array.isArray(data) ? data : []);
    } catch (e) {
      setDatasetsError(e.message);
      setDatasets([]);
    } finally {
      setDatasetsLoading(false);
    }
  }, []);

  const createDataset = useCallback(async (form) => {
    // 不传 description（实测 extra inputs are not permitted）；language 必须 Chinese
    // 实测：Go 版后端要求 parse_type=1（BuiltIn）+ parser_id，缺 parse_type 报 "parse_type is required"
    const body = {
      name: form.name,
      language: 'Chinese',
      embedding_model: EMBEDDING_MODEL,
      parse_type: 1,
      parser_id: 'general',
      parser_config: buildParserConfig(form.chunkTokenSize, form.overlappedPercent),
    };
    const ds = await api.createDataset(body);
    toast(`知识库「${form.name}」创建成功`);
    await loadDatasets();
    return ds;
  }, [toast, loadDatasets]);

  const renameDataset = useCallback(async (id, name) => {
    await api.updateDataset(id, { name });
    toast('重命名成功');
    await loadDatasets();
  }, [toast, loadDatasets]);

  const deleteDataset = useCallback(async (id) => {
    await api.deleteDatasets([id]); // 批量 DELETE body，单个路径删除实测 404
    toast('知识库已删除');
    await loadDatasets();
  }, [toast, loadDatasets]);

  const saveDatasetSettings = useCallback(async (id, patch) => {
    await api.updateDataset(id, patch);
    toast('库设置已保存');
    await loadDatasets();
  }, [toast, loadDatasets]);

  // ---------- 会话 ----------
  const loadChats = useCallback(async () => {
    try {
      const data = await api.listChats(1, 30);
      const chats = Array.isArray(data?.chats) ? data.chats : [];
      setSessions(chats);
      setActiveSessionId((prev) => (prev && chats.some((c) => c.id === prev) ? prev : chats[0]?.id || null));
    } catch (e) {
      setSessions([]);
      toast(`会话加载失败：${e.message}`, 'error');
    }
  }, [toast]);

  const createSession = useCallback(async ({ name, datasetIds }) => {
    const ids = datasetIds?.length ? datasetIds : [];
    if (!ids.length) throw new Error('请至少选择一个知识库');
    const body = {
      name: name || '新会话',
      dataset_ids: ids,
      ...CHAT_DEFAULTS,
      rerank_id: RERANK_ID,
      llm_id: LLM_ID,
      do_refer: '1',
    };
    const chat = await api.createChat(body);
    toast('会话已创建');
    await loadChats();
    if (chat?.id) setActiveSessionId(chat.id);
    return chat;
  }, [toast, loadChats]);

  const deleteSession = useCallback(async (id) => {
    await api.deleteChats([id]);
    setMessages((p) => { const n = { ...p }; delete n[id]; return n; });
    toast('会话已删除');
    await loadChats();
  }, [toast, loadChats]);

  const updateSession = useCallback(async (id, patch) => {
    await api.updateChat(id, patch);
    toast('会话设置已保存');
    await loadChats();
  }, [toast, loadChats]);

  // ---------- 问答（SSE 流式） ----------
  const patchMsg = useCallback((chatId, msgId, fn) => {
    setMessages((p) => ({
      ...p,
      [chatId]: (p[chatId] || []).map((m) => (m.id === msgId ? fn(m) : m)),
    }));
  }, []);

  const runStream = useCallback(async (chatId, aiId, question) => {
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setGenerating(true);
    const t0 = performance.now();
    let acc = '';
    let refs = [];
    try {
      await api.streamChat(chatId, question, ({ delta, finalContent, reference }) => {
        if (reference) {
          refs = reference;
          patchMsg(chatId, aiId, (m) => ({ ...m, refs, meta: { ...m.meta, hits: refs.length } }));
        }
        if (finalContent != null) {
          acc = finalContent; // 最终全文覆盖，防止拼接口吃字
        } else if (delta) {
          acc += delta;
        }
        const text = acc;
        patchMsg(chatId, aiId, (m) => ({ ...m, content: text, meta: { ...m.meta, ms: Math.round(performance.now() - t0) } }));
      }, ctrl.signal);
      patchMsg(chatId, aiId, (m) => ({
        ...m,
        streaming: false,
        notFound: !m.content.trim() && !(m.refs || []).length,
        meta: { ...m.meta, ms: Math.round(performance.now() - t0) },
      }));
    } catch (e) {
      patchMsg(chatId, aiId, (m) => ({ ...m, streaming: false, error: e.message, retryQuestion: question }));
    } finally {
      abortRef.current = null;
      setGenerating(false);
    }
  }, [patchMsg]);

  const sendMessage = useCallback((chatId, question) => {
    if (!chatId || generating || connRef.current !== 'ok') return;
    const userMsg = { id: uid('m'), role: 'user', content: question, ts: Date.now() };
    const aiId = uid('m');
    const aiMsg = { id: aiId, role: 'assistant', content: '', refs: [], streaming: true, meta: { hits: 0, ms: 0 }, ts: Date.now() };
    setMessages((p) => ({ ...p, [chatId]: [...(p[chatId] || []), userMsg, aiMsg] }));
    runStream(chatId, aiId, question);
  }, [generating, runStream]);

  const retryMessage = useCallback((chatId, msgId) => {
    if (generating || connRef.current !== 'ok') return;
    const list = messages[chatId] || [];
    const msg = list.find((m) => m.id === msgId);
    if (!msg?.retryQuestion) return;
    patchMsg(chatId, msgId, () => ({ ...msg, content: '', refs: [], streaming: true, error: null, meta: { hits: 0, ms: 0 } }));
    runStream(chatId, msgId, msg.retryQuestion);
  }, [generating, messages, patchMsg, runStream]);

  const stopGeneration = useCallback(() => {
    abortRef.current?.abort(); // 中断后已生成内容保留
    abortRef.current = null;
    setGenerating(false);
    setMessages((p) => {
      const n = { ...p };
      Object.keys(n).forEach((sid) => {
        n[sid] = n[sid].map((m) => (m.streaming ? { ...m, streaming: false, stopped: true } : m));
      });
      return n;
    });
  }, []);

  const regenerate = useCallback((chatId) => {
    const list = messages[chatId] || [];
    const lastUser = [...list].reverse().find((m) => m.role === 'user');
    if (!lastUser || generating) return;
    setMessages((p) => {
      const arr = p[chatId] || [];
      const idx = arr.map((m) => m.id).lastIndexOf(lastUser.id);
      return { ...p, [chatId]: arr.slice(0, idx + 1) };
    });
    setTimeout(() => sendMessage(chatId, lastUser.content), 60);
  }, [messages, generating, sendMessage]);

  // ---------- 后台跑分：多任务队列（跨库串行）+ localStorage 永久保存 ----------
  // task: { id, cat, status: queued|running|done|stopped|error, rows, summary, error,
  //         createdAt, startedAt, finishedAt, total }
  // 每任务独立临时会话（参数照抄品类会话），跑完删除；结果逐题落盘，刷新不丢。
  const EVAL_KEY = 'lingxi_eval_tasks_v1';
  const loadTasks = () => {
    try {
      const arr = JSON.parse(localStorage.getItem(EVAL_KEY) || '[]');
      if (!Array.isArray(arr)) return [];
      // 刷新恢复：运行中/排队中的任务标记为中断（页面内存里的执行流已丢失）
      return arr.map((t) => (t.status === 'running' || t.status === 'queued')
        ? { ...t, status: 'stopped', error: t.error || '页面刷新导致中断，可重新发起' }
        : t);
    } catch { return []; }
  };
  const [evalTasks, setEvalTasks] = React.useState(loadTasks);
  const evalTasksRef = useRef(evalTasks);
  evalTasksRef.current = evalTasks;
  const evalAbortRef = useRef(null);
  const evalPumpRef = useRef(false); // 队列执行器是否在跑
  const generatingRef = useRef(false); // 智能问答是否在生成（跑分让路依据）
  generatingRef.current = generating;

  // 逐题/逐状态落盘（rows 里只存展示与导出所需字段，控制体积）
  const persistTasks = useCallback((tasks) => {
    try { localStorage.setItem(EVAL_KEY, JSON.stringify(tasks)); }
    catch { /* 存储满时静默降级：内存态仍在 */ }
  }, []);
  // 恢复时立即把"中断标记"落盘（loadTasks 只改了内存态）
  useEffect(() => { persistTasks(evalTasksRef.current); }, [persistTasks]);
  const patchTask = useCallback((id, fn) => {
    setEvalTasks((prev) => {
      const next = prev.map((t) => (t.id === id ? fn(t) : t));
      persistTasks(next);
      return next;
    });
  }, [persistTasks]);

  // 队列执行器：取最早的 queued 任务跑，跑完取下一个（跨库串行）
  const pumpEval = useCallback(async () => {
    if (evalPumpRef.current) return;
    evalPumpRef.current = true;
    try {
      for (;;) {
        const task = evalTasksRef.current.find((t) => t.status === 'queued');
        if (!task) break;
        if (connRef.current !== 'ok') {
          patchTask(task.id, (t) => ({ ...t, status: 'error', error: '后端未连接', finishedAt: Date.now() }));
          continue;
        }
        const ctrl = new AbortController();
        evalAbortRef.current = ctrl;
        patchTask(task.id, (t) => ({ ...t, status: 'running', startedAt: Date.now(), rows: [], summary: null, error: null }));
        let tempChatId = null;
        try {
          const items = await loadTestset(task.cat);
          const dsList = await api.listDatasets(1, 30);
          const ds = (Array.isArray(dsList) ? dsList : []).find((d) => d.name === task.cat);
          if (!ds) throw new Error(`未找到品类库 ${task.cat}`);
          const chat = await api.createChat({
            name: `评测临时_${task.cat}_${Date.now()}`,
            dataset_ids: [ds.id],
            ...CHAT_DEFAULTS,
            rerank_id: RERANK_ID,
            llm_id: LLM_ID,
            do_refer: '1',
          });
          tempChatId = chat?.id;
          if (!tempChatId) throw new Error('创建评测会话失败');
          const sum = await runEval({
            chatId: tempChatId, items, signal: ctrl.signal,
            shouldYield: () => generatingRef.current,
            onProgress: (rec) => patchTask(task.id, (t) => ({
              ...t,
              rows: [...t.rows, {
                id: rec.item.id, question: rec.item.question, expected: rec.item.expected_answer,
                evidence: rec.item.evidence || '', targetDoc: rec.item.target_doc || '',
                answer: rec.answer, grade: rec.grade, refsCount: rec.refsCount, ms: rec.ms, error: rec.error,
              }],
            })),
          });
          patchTask(task.id, (t) => ({
            ...t, status: sum.aborted ? 'stopped' : 'done', summary: { acc: sum.acc, cite: sum.cite, done: sum.done, aborted: sum.aborted }, finishedAt: Date.now(),
          }));
          if (!sum.aborted) toast(`跑分完成：${displayName(task.cat)} 正确率 ${Math.round(sum.acc * 100)}%`);
          else toast(`跑分已停止：${displayName(task.cat)} 完成 ${sum.done} 题`);
        } catch (e) {
          patchTask(task.id, (t) => ({ ...t, status: 'error', error: e.message, finishedAt: Date.now() }));
          toast(`跑分失败：${displayName(task.cat)} ${e.message}`, 'error');
        } finally {
          if (tempChatId) { try { await api.deleteChats([tempChatId]); } catch { /* 清理失败不影响结果 */ } }
          evalAbortRef.current = null;
        }
      }
    } finally {
      evalPumpRef.current = false;
    }
  }, [patchTask, toast]);

  // 入队（支持一次多个库；同库允许重复跑，历史结果各自保留）
  const enqueueEval = useCallback((cats) => {
    if (connRef.current !== 'ok') { toast('后端未连接，无法跑分', 'error'); return; }
    const arr = (Array.isArray(cats) ? cats : [cats]).filter(Boolean);
    if (!arr.length) return;
    const now = Date.now();
    const news = arr.map((cat, i) => ({
      id: `ev_${now}_${i}_${Math.random().toString(36).slice(2, 7)}`,
      cat, status: 'queued', rows: [], summary: null, error: null,
      createdAt: now + i, startedAt: null, finishedAt: null, total: 20,
    }));
    setEvalTasks((prev) => { const next = [...prev, ...news]; persistTasks(next); return next; });
    toast(arr.length > 1 ? `已加入 ${arr.length} 个跑分任务，将按顺序执行` : `跑分任务已加入队列：${displayName(arr[0])}`);
    // 等 state 落地后再启动执行器
    setTimeout(() => { pumpEval(); }, 50);
  }, [toast, persistTasks, pumpEval]);

  const stopEvalTask = useCallback((id) => {
    const t = evalTasksRef.current.find((x) => x.id === id);
    if (!t) return;
    if (t.status === 'running') { evalAbortRef.current?.abort(); return; }
    if (t.status === 'queued') patchTask(id, (x) => ({ ...x, status: 'stopped', error: '已取消', finishedAt: Date.now() }));
  }, [patchTask]);

  const deleteEvalTask = useCallback((id) => {
    const t = evalTasksRef.current.find((x) => x.id === id);
    if (t?.status === 'running') { toast('任务进行中，请先停止再删除', 'error'); return; }
    setEvalTasks((prev) => { const next = prev.filter((x) => x.id !== id); persistTasks(next); return next; });
    toast('跑分记录已删除');
  }, [toast, persistTasks]);

  // 兼容旧单任务接口（顶栏徽章等使用）：取"当前最相关"的任务
  const evalJob = React.useMemo(() => {
    const running = evalTasks.find((t) => t.status === 'running');
    if (running) return { ...running, phase: 'running' };
    const queued = evalTasks.find((t) => t.status === 'queued');
    if (queued) return { ...queued, phase: 'running' };
    const last = [...evalTasks].reverse().find((t) => t.status === 'done' || t.status === 'stopped' || t.status === 'error');
    return last ? { ...last, phase: last.status === 'error' ? 'error' : 'done' } : null;
  }, [evalTasks]);

  // ---------- 连接配置 ----------
  const refreshHealth = useCallback(async () => {
    try {
      const h = await api.health();
      if (h?.ok) {
        setConn({ status: 'ok', error: '' });
        return true;
      }
      setConn({ status: 'down', error: h?.error || `上游状态 ${h?.upstream_status ?? '未知'}` });
      return false;
    } catch (e) {
      setConn({ status: 'down', error: e.message });
      return false;
    }
  }, []);

  const loadConfig = useCallback(async () => {
    try {
      const c = await api.getConfig();
      setConfig(c);
      return c;
    } catch {
      setConfig(null);
      return null;
    }
  }, []);

  const saveConfig = useCallback(async ({ base_url, api_key }) => {
    const body = {};
    if (base_url) body.base_url = base_url;
    if (api_key) body.api_key = api_key; // 完整 Key 仅本次提交给服务端，前端不存储
    const r = await api.postConfig(body);
    toast('连接配置已保存到服务端');
    await loadConfig();
    await refreshHealth();
    return r;
  }, [toast, loadConfig, refreshHealth]);

  const testConnection = useCallback(async (temp) => {
    const body = {};
    if (temp?.base_url) body.base_url = temp.base_url;
    if (temp?.api_key) body.api_key = temp.api_key;
    return api.postTest(body); // { ok, status, error }
  }, []);

  const loadModels = useCallback(async () => {
    try {
      const data = await api.listModels();
      setModels(Array.isArray(data) ? data : []);
    } catch {
      setModels([]);
    }
  }, []);

  // ---------- 启动：先探活，ok 才拉真实数据；绝不回退模拟 ----------
  const boot = useCallback(async () => {
    setConn({ status: 'checking', error: '' });
    const ok = await refreshHealth();
    if (!ok) return;
    await Promise.all([loadDatasets(), loadChats(), loadConfig(), loadModels()]);
  }, [refreshHealth, loadDatasets, loadChats, loadConfig, loadModels]);

  useEffect(() => { boot(); }, []); // eslint-disable-line

  // 断开时每 10s 重探活（只做真实探活，不造假数据）
  useEffect(() => {
    if (conn.status !== 'down') return undefined;
    const t = setInterval(async () => {
      const ok = await refreshHealth();
      if (ok) boot();
    }, 10000);
    return () => clearInterval(t);
  }, [conn.status, refreshHealth, boot]);

  // 无对照表：所有真实库一视同仁；"历史实验库"仅按名称前缀识别（test-*/bank-*）
  const isLegacyName = (n) => /^(test-|bank-|_probe)/i.test(String(n || ''));
  const categoryDatasets = datasets.filter((d) => !isLegacyName(d.name));
  const legacyDatasets = datasets.filter((d) => isLegacyName(d.name));

  const value = {
    route, navigate, conn, config, boot, refreshHealth,
    datasets, categoryDatasets, legacyDatasets, showLegacy, setShowLegacy,
    datasetsLoading, datasetsError, loadDatasets,
    createDataset, renameDataset, deleteDataset, saveDatasetSettings,
    sessions, activeSessionId, setActiveSessionId, messages, loadChats,
    createSession, deleteSession, updateSession,
    sendMessage, stopGeneration, regenerate, retryMessage, generating,
    evalJob, evalTasks, enqueueEval, stopEvalTask, deleteEvalTask,
    models, loadModels, saveConfig, loadConfig, testConnection,
    toasts, toast, displayName,
  };

  return <StoreCtx.Provider value={value}>{children}</StoreCtx.Provider>;
}

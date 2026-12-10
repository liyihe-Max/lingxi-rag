import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Icon from '../../icons.jsx';
import { useStore } from '../../store.jsx';
import * as api from '../../api.js';
import { docStatus, isActiveDoc, fmtSize, fmtDateStr, parserLabel, PARSERS, displayName } from '../../lib.js';
import { Confirm, Pagination, StatusBadge, FileIcon, SearchBox, Banner, Modal, Loading } from '../../ui.jsx';
import { SourcePreviewModal } from '../Chat.jsx';

const ACCEPT = '.pdf,.docx,.doc,.xlsx,.xls,.pptx,.ppt,.md,.html,.txt,.png,.jpg,.jpeg';
const PAGE_SIZE = 30;

// 文档可见范围设置（2026-12-07 文档级 ACL）：继承库 / 指定可见（勾用户+组）
function DocAclModal({ ds, doc, acl, onClose, onSaved }) {
  const { toast } = useStore();
  const [mode, setMode] = useState(acl?.mode === 'restricted' ? 'restricted' : 'inherit');
  const [users, setUsers] = useState(acl?.users || []);
  const [groups, setGroups] = useState(acl?.groups || []);
  const [allUsers, setAllUsers] = useState([]);
  const [allGroups, setAllGroups] = useState([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.listUsers().then((r) => setAllUsers(r?.users || [])).catch(() => {});
    api.listGroups().then((r) => setAllGroups(r?.groups || [])).catch(() => {});
  }, []);
  const toggle = (arr, set, id) => set(arr.includes(id) ? arr.filter((x) => x !== id) : [...arr, id]);
  const submit = async () => {
    setBusy(true);
    toast('正在保存文档权限…');
    try {
      await api.setDocAcl({ dataset_id: ds.id, document_id: doc.id, mode, users, groups });
      toast(mode === 'restricted' ? '已设为指定可见' : '已恢复继承上级权限');
      onSaved();
    } catch (e) { toast(`保存失败：${e.message}`, 'error'); setBusy(false); }
  };
  return (
    <Modal title={`文档权限 · ${doc.name}`} onClose={onClose} footer={
      <>
        <button className="btn" onClick={onClose}>取消</button>
        <button className="btn btn-primary" disabled={busy} onClick={submit}>{busy ? '保存中…' : '保存'}</button>
      </>
    }>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }}>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, cursor: 'pointer' }}>
          <input type="radio" className="checkbox" checked={mode === 'inherit'} onChange={() => setMode('inherit')} />
          继承上级权限（库或父目录被授权者皆可见，现状默认）
        </label>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, cursor: 'pointer' }}>
          <input type="radio" className="checkbox" checked={mode === 'restricted'} onChange={() => setMode('restricted')} />
          指定可见（仅下列用户/组可见，检索与答案都不含本文档）
        </label>
      </div>
      {mode === 'restricted' && (
        <>
          <div className="field-label">可见组</div>
          <div className="ds-picker" style={{ marginBottom: 10 }}>
            {allGroups.length === 0 && <span className="muted" style={{ fontSize: 12 }}>暂无组，可在账号与权限页创建</span>}
            {allGroups.map((g) => (
              <label key={g.id} className={`ds-pick${groups.includes(g.id) ? ' on' : ''}`}>
                <input type="checkbox" checked={groups.includes(g.id)} onChange={() => toggle(groups, setGroups, g.id)} />
                <span>{g.name}</span>
              </label>
            ))}
          </div>
          <div className="field-label">可见用户</div>
          <div className="ds-picker">
            {allUsers.filter((u) => u.role !== 'admin' && u.role !== 'developer').map((u) => (
              <label key={u.id} className={`ds-pick${users.includes(u.id) ? ' on' : ''}`}>
                <input type="checkbox" checked={users.includes(u.id)} onChange={() => toggle(users, setUsers, u.id)} />
                <span>{u.username}</span>
              </label>
            ))}
          </div>
        </>
      )}
    </Modal>
  );
}

// 批量权限设置（2026-12-07 用户拍板）：勾选多文档一次设继承/指定可见
function BatchAclModal({ ds, ids, onClose, onSaved }) {
  const { toast } = useStore();
  const [mode, setMode] = useState('inherit');
  const [users, setUsers] = useState([]);
  const [groups, setGroups] = useState([]);
  const [allUsers, setAllUsers] = useState([]);
  const [allGroups, setAllGroups] = useState([]);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(0);
  useEffect(() => {
    api.listUsers().then((r) => setAllUsers(r?.users || [])).catch(() => {});
    api.listGroups().then((r) => setAllGroups(r?.groups || [])).catch(() => {});
  }, []);
  const toggle = (arr, set, id) => set(arr.includes(id) ? arr.filter((x) => x !== id) : [...arr, id]);
  const submit = async () => {
    setBusy(true);
    toast(`正在批量设置 ${ids.length} 份文档权限…`);
    let ok = 0;
    for (const id of ids) {
      try {
        await api.setDocAcl({ dataset_id: ds.id, document_id: id, mode, users, groups });
        ok++; setDone(ok);
      } catch { /* 单条失败继续，最后汇总 */ }
    }
    setBusy(false);
    if (ok === ids.length) { toast(`已批量设置 ${ok} 份文档权限`); onSaved(); }
    else toast(`成功 ${ok}/${ids.length} 份，其余失败请重试`, 'error');
  };
  return (
    <Modal title={`批量权限 · ${ids.length} 份文档`} onClose={onClose} footer={
      <>
        <button className="btn" onClick={onClose}>取消</button>
        <button className="btn btn-primary" disabled={busy} onClick={submit}>
          {busy ? `设置中 ${done}/${ids.length}…` : '应用到全部'}
        </button>
      </>
    }>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }}>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, cursor: 'pointer' }}>
          <input type="radio" className="checkbox" checked={mode === 'inherit'} onChange={() => setMode('inherit')} />
          全部恢复继承上级权限
        </label>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, cursor: 'pointer' }}>
          <input type="radio" className="checkbox" checked={mode === 'restricted'} onChange={() => setMode('restricted')} />
          全部设为指定可见（仅下列用户/组）
        </label>
      </div>
      {mode === 'restricted' && (
        <>
          <div className="field-label">可见组</div>
          <div className="ds-picker" style={{ marginBottom: 10 }}>
            {allGroups.length === 0 && <span className="muted" style={{ fontSize: 12 }}>暂无组</span>}
            {allGroups.map((g) => (
              <label key={g.id} className={`ds-pick${groups.includes(g.id) ? ' on' : ''}`}>
                <input type="checkbox" checked={groups.includes(g.id)} onChange={() => toggle(groups, setGroups, g.id)} />
                <span>{g.name}</span>
              </label>
            ))}
          </div>
          <div className="field-label">可见用户</div>
          <div className="ds-picker">
            {allUsers.filter((u) => u.role !== 'admin' && u.role !== 'developer').map((u) => (
              <label key={u.id} className={`ds-pick${users.includes(u.id) ? ' on' : ''}`}>
                <input type="checkbox" checked={users.includes(u.id)} onChange={() => toggle(users, setUsers, u.id)} />
                <span>{u.username}</span>
              </label>
            ))}
          </div>
        </>
      )}
    </Modal>
  );
}

export default function DocsTab({ ds }) {
  const { toast, parsePlan, startParsePlan, choosePlanParser, dismissParsePlan, applyParsePlan, showDlNotice } = useStore();
  const me = api.getSavedUser();
  const isViewer = me?.role === 'viewer';
  const canDownload = (me?.role === 'admin' || me?.role === 'developer') || (me?.role !== 'viewer' && me?.download !== false);
  const [downloading, setDownloading] = useState(false);
  const [docs, setDocs] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState([]);
  const [drag, setDrag] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [confirmDel, setConfirmDel] = useState(null);
  const [parsePrompt, setParsePrompt] = useState(null); // 上传返回的 doc ids
  // 文档级 ACL（2026-12-07）：权限列+设置弹窗，仅管理员/开发者可设
  const canAcl = me?.role === 'admin' || me?.role === 'developer';
  const [aclTable, setAclTable] = useState({});
  const [aclEdit, setAclEdit] = useState(null); // doc 对象
  const [rawPreview, setRawPreview] = useState(null); // 空内容文档源文件预览 cite 对象
  const [aclBatch, setAclBatch] = useState(null); // [docIds] 批量权限
  const loadAcl = useCallback(async () => {
    if (!canAcl) return;
    try {
      const r = await api.getDocAcl(ds.id);
      setAclTable(r?.table || {});
    } catch { /* ignore */ }
  }, [ds.id, canAcl]);
  useEffect(() => { loadAcl(); }, [loadAcl]);
  // P1-5b 1b 解析方案已移到全局 store（切页不丢，2026-12-02 bug 修复）；这里只取本库的方案
  const plan = parsePlan?.dsId === ds.id ? parsePlan : null;
  const fileRef = useRef(null);
  const dirRef = useRef(null);
  const dirFileRef = useRef(null); // 目录行「添加文件」选择器
  const [uploadDir, setUploadDir] = useState(''); // 目标目录（空=根）
  // 目录树（2026-12-07 文件夹上传）：路径映射+目录权限+当前过滤目录
  const [docPaths, setDocPaths] = useState({});
  const [dirAcl, setDirAcl] = useState({});
  const [curDir, setCurDir] = useState('');
  const [dirEdit, setDirEdit] = useState(null);
  const loadPaths = useCallback(async () => {
    try {
      const r = await api.getDocPaths(ds.id);
      setDocPaths(r?.paths || {});
      setDirAcl(r?.dir_acl || {});
    } catch { /* ignore */ }
  }, [ds.id]);
  useEffect(() => { loadPaths(); }, [loadPaths]);
  // 防线（2026-12-07）：列表里出现 paths 表没有的文档时补拉映射（上传响应存映射与列表渲染竞态）
  useEffect(() => {
    if (!docs.length) return;
    const missing = docs.some((d) => docPaths[d.id] === undefined);
    if (missing) {
      const t = setTimeout(() => loadPaths(), 800);
      return () => clearTimeout(t);
    }
  }, [docs, docPaths, loadPaths]);
  const dirTree = useMemo(() => {
    const set = new Set();
    Object.values(docPaths).forEach((p) => {
      const parts = String(p).split('/').filter(Boolean).slice(0, -1);
      for (let i = 1; i <= parts.length; i++) set.add(parts.slice(0, i).join('/'));
    });
    return [...set].sort();
  }, [docPaths]);
  const visibleDocs = useMemo(() => {
    if (!curDir) return docs;
    return docs.filter((d) => {
      const p = docPaths[d.id] || '';
      const dir = p.split('/').filter(Boolean).slice(0, -1).join('/');
      return dir === curDir || dir.startsWith(curDir + '/');
    });
  }, [docs, curDir, docPaths]);
  // 树形展示（2026-12-07 用户拍板）：文件夹作为一行可展开，进度=已解析文件数/总数
  const [expanded, setExpanded] = useState(() => new Set());
  const treeRows = useMemo(() => {
    const byDir = {};
    visibleDocs.forEach((d) => {
      const parts = String(docPaths[d.id] || '').split('/').filter(Boolean);
      const dir = parts.slice(0, -1).join('/');
      (byDir[dir] = byDir[dir] || []).push(d);
    });
    // 目录集合须含所有祖先级（文件只在深层时父级也要成行，2026-12-07 修）
    const dirSet = new Set();
    Object.keys(byDir).filter(Boolean).forEach((d) => {
      const parts = d.split('/');
      for (let i = 1; i <= parts.length; i++) dirSet.add(parts.slice(0, i).join('/'));
    });
    const dirs = [...dirSet].sort();
    const out = [];
    const emitted = new Set();
    const emitDir = (dir, depth) => {
      if (emitted.has(dir)) return;
      // 先_emit_父目录保证层级顺序
      const parts = dir.split('/');
      for (let i = 1; i < parts.length; i++) {
        const anc = parts.slice(0, i).join('/');
        if (!emitted.has(anc)) emitDir(anc, i - 1);
      }
      emitted.add(dir);
      const children = dirs.filter((x) => x.startsWith(dir + '/') && x.split('/').length === dir.split('/').length + 1);
      const files = byDir[dir] || [];
      const all = [...files];
      const collect = (dd) => { (byDir[dd] || []).forEach((f) => all.push(f)); dirs.filter((x) => x.startsWith(dd + '/')).forEach(collect); };
      children.forEach(collect);
      const done = all.filter((f) => docStatus(f) === 'done').length;
      // 文件夹字段现场聚合（2026-12-07 用户拍板）：大小=子文档求和；切片=已解析求和；
      // 上传时间=最早一份的 create_date（上传即有，不等解析完）
      const size = all.reduce((s, f) => s + (Number(f.size) || 0), 0);
      const chunks = all.reduce((s, f) => s + (docStatus(f) === 'done' ? (Number(f.chunk_count) || 0) : 0), 0);
      const dates = all.map((f) => f.create_date).filter(Boolean).sort();
      out.push({ kind: 'dir', dir, depth, files: files.length, total: all.length, done, children, allIds: all.map((f) => f.id), size, chunks, firstDate: dates[0] || null });
      if (expanded.has(dir)) {
        children.forEach((c) => emitDir(c, depth + 1));
        files.forEach((f) => out.push({ kind: 'file', doc: f, depth: depth + 1 }));
      }
    };
    dirs.filter((d) => !d.includes('/')).forEach((d) => emitDir(d, 0));
    (byDir[''] || []).forEach((f) => out.push({ kind: 'file', doc: f, depth: 0 }));
    return out;
  }, [visibleDocs, docPaths, expanded]);
  const pollRef = useRef(null);

  const load = useCallback(async (p = page, kw = q, silent = false) => {
    if (!silent) { setLoading(true); setError(''); }
    try {
      const data = await api.listDocuments(ds.id, p, PAGE_SIZE, kw.trim());
      const list = Array.isArray(data?.docs) ? data.docs : [];
      setDocs(list);
      setTotal(Number(data?.total) || list.length);
      return list;
    } catch (e) {
      if (!silent) { setError(e.message); setDocs([]); setTotal(0); }
      return [];
    } finally {
      if (!silent) setLoading(false);
    }
  }, [ds.id, page, q]);

  useEffect(() => { load(page, q); }, [page]); // eslint-disable-line

  // 解析是长任务：有 排队中/解析中 时每 5s 轮询；离开页面清定时器
  useEffect(() => {
    clearInterval(pollRef.current);
    const hasActive = docs.some(isActiveDoc);
    if (hasActive) {
      pollRef.current = setInterval(() => { load(page, q, true); loadPaths(); }, 5000);
    }
    return () => clearInterval(pollRef.current);
  }, [docs, page, q, load]);

  const rows = useMemo(
    () => visibleDocs.filter((d) => statusFilter === 'all' || docStatus(d) === statusFilter),
    [visibleDocs, statusFilter]
  );
  const doneCount = docs.filter((d) => docStatus(d) === 'done').length;
  const activeCount = docs.filter(isActiveDoc).length;
  const failedIds = docs.filter((d) => docStatus(d) === 'failed').map((d) => d.id);
  const allChecked = rows.length > 0 && rows.every((r) => selected.includes(r.id));
  const selStartable = selected.filter((id) => {
    const d = docs.find((x) => x.id === id);
    return d && ['pending', 'failed'].includes(docStatus(d));
  });

  // 拖拽文件夹：dataTransfer.files 对文件夹给 0 项，须走 items+webkitGetAsEntry 递归（2026-12-07 修）
  const readEntry = (entry, prefix, out) => new Promise((resolve) => {
    if (entry.isFile) {
      entry.file((f) => {
        try { Object.defineProperty(f, 'webkitRelativePath', { value: prefix + entry.name }); } catch { /* ignore */ }
        out.push(f);
        resolve();
      }, () => resolve());
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      const readBatch = () => reader.readEntries(async (entries) => {
        if (!entries.length) return resolve();
        for (const en of entries) await readEntry(en, prefix + entry.name + '/', out);
        readBatch();
      }, () => resolve());
      readBatch();
    } else resolve();
  });
  const handleDrop = async (dt) => {
    const items = Array.from(dt.items || []);
    const entries = items.map((it) => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null)).filter(Boolean);
    if (entries.length && entries.some((en) => en.isDirectory)) {
      const out = [];
      for (const en of entries) await readEntry(en, '', out);
      // 只收支持的扩展名
      const ok = out.filter((f) => ACCEPT.split(',').some((ext) => f.name.toLowerCase().endsWith(ext.trim())));
      if (!ok.length) { toast('文件夹内没有支持格式的文件', 'error'); return; }
      handleFiles(ok, true);
    } else {
      handleFiles(dt.files);
    }
  };

  const handleFiles = async (files, withPaths = false, targetDir = '') => {
    const arr = Array.from(files || []);
    if (!arr.length) return;
    setUploading(true);
    showDlNotice(`正在上传 ${arr.length} 份文件…`);
    try {
      // 文件夹上传保留相对路径（webkitRelativePath），代理存映射供目录树/目录权限
      // targetDir：目录行「添加文件」指定上传到该目录下（2026-12-07）
      const paths = (withPaths || targetDir)
        ? arr.map((f) => {
            const rel = withPaths ? (f.webkitRelativePath || f.name) : f.name;
            return targetDir ? `${targetDir}/${rel}` : rel;
          })
        : null;
      const data = await api.uploadDocuments(ds.id, arr, paths);
      const ids = (Array.isArray(data) ? data : []).map((d) => d.id).filter(Boolean);
      toast(`已上传 ${arr.length} 份文档`);
      // 先拉路径映射再拉文档列表（2026-12-07 修：上传后文件拍平不显示文件夹——
      // 列表先渲染时 docPaths 还是旧的，新文档无路径被当根级散文件）
      await loadPaths();
      await load(1, q);
      setPage(1);
      if (ids.length) setParsePrompt(ids); // 不自动触发解析，弹「立即解析 / 稍后」
      // P1-5b 1b：解析方案交全局 store 跑（探测+推荐），切页/切标签不丢
      startParsePlan(ds, Array.isArray(data) ? data : []);
    } catch (e) {
      toast(`上传失败：${e.message}`, 'error');
    } finally {
      setUploading(false);
    }
  };

  // 按方案解析：store 全局执行（写模板+提交解析），完成后刷新本页列表
  const applyPlanAndParse = async () => {
    showDlNotice('正在应用解析方案并提交解析任务…');
    const r = await applyParsePlan();
    if (r?.ok) {
      setSelected((p) => p.filter((id) => !plan?.items.some((x) => x.doc.id === id)));
      await load(page, q, true);
    }
  };

  const parse = async (ids) => {
    showDlNotice(`正在提交 ${ids.length} 份文档解析任务…`);
    try {
      // 分批提交（2026-12-10 修：517份一次提交引擎同步处理~195s被nginx掐断502/前端20s超时）。
      // 每批50份串行提交；单批失败不阻断其余批次，最后汇总报错。
      const BATCH = 50;
      const errs = [];
      for (let i = 0; i < ids.length; i += BATCH) {
        const chunk = ids.slice(i, i + BATCH);
        try {
          await api.parseDocuments(ds.id, chunk);
        } catch (eb) {
          // 批内混有 RUNNING 文档时引擎整批拒绝（2026-12-10 用户报障）：
          // 从报错认出卡住 id → 停旧任务 → 轮询终态 → 重试该批；认不出才记错。
          const msg = String(eb.message || eb);
          const stuck = chunk.filter((id) => msg.includes(id));
          if (/RUNNING/i.test(msg) && /stop/i.test(msg) && stuck.length) {
            try {
              await api.stopParseDocuments(ds.id, stuck);
              let landed = false;
              for (let k = 0; k < 15; k++) {
                await new Promise((r) => setTimeout(r, 4000));
                const list = await load(page, q, true);
                const still = list.filter((d) => stuck.includes(d.id)
                  && ['RUNNING', 'STOPPING', 'SCHEDULED'].includes(String(d.ingestion_status || '').toUpperCase()));
                if (!still.length) { landed = true; break; }
              }
              if (landed) { await api.parseDocuments(ds.id, chunk); }
              else errs.push(`第${i / BATCH + 1}批：旧任务停止超时`);
            } catch (e2) {
              errs.push(`第${i / BATCH + 1}批：${e2.message}`);
            }
          } else {
            errs.push(`第${i / BATCH + 1}批：${msg}`);
          }
        }
        if (ids.length > BATCH) showDlNotice(`正在提交解析 ${Math.min(i + BATCH, ids.length)}/${ids.length} 份…`);
      }
      if (errs.length) toast(`部分批次提交失败（${errs.length}）：${errs[0]}`, 'error');
      else toast(`已提交 ${ids.length} 份文档解析任务`);
      setSelected((p) => p.filter((id) => !ids.includes(id)));
      await load(page, q, true);
    } catch (e) {
      // 引擎拒绝重复提交（2026-12-03 用户报障）：文档已有 RUNNING 任务时 POST /chunks
      // 报 "stop it and wait for a terminal state before re-parsing"。自动处理：
      // 从报错里认出文档 id → 停旧任务 → 轮询等落地（STOPPING→STOPPED，约30s）→ 重新提交。
      const msg = String(e.message || e);
      const stuck = ids.filter((id) => msg.includes(id));
      if (/RUNNING/i.test(msg) && /stop/i.test(msg) && stuck.length) {
        toast(`有 ${stuck.length} 份文档存在未结束的解析任务，正在先停止再重新提交…`);
        try {
          await api.stopParseDocuments(ds.id, stuck);
          let landed = false;
          for (let i = 0; i < 15; i++) {
            await new Promise((r) => setTimeout(r, 4000));
            const list = await load(page, q, true);
            const still = list.filter((d) => stuck.includes(d.id)
              && ['RUNNING', 'STOPPING', 'SCHEDULED'].includes(String(d.ingestion_status || '').toUpperCase()));
            if (!still.length) { landed = true; break; }
          }
          if (!landed) {
            toast('旧解析任务停止超时，请稍后手动重试', 'error');
            return;
          }
          await api.parseDocuments(ds.id, stuck);
          toast(`已停止旧任务并重新提交 ${stuck.length} 份文档解析`);
          setSelected((p) => p.filter((id) => !ids.includes(id)));
          await load(page, q, true);
        } catch (e2) {
          toast(`停止旧任务失败：${e2.message}`, 'error');
        }
        return;
      }
      toast(`提交解析失败：${e.message}`, 'error');
    }
  };

  const doDelete = async (ids) => {
    // 批量删除含解析中/大文档时引擎要停任务+清索引，耗时可超分钟级（2026-12-07 修 15s 超时）
    showDlNotice(`正在删除 ${ids.length} 份文档（含切片与解析任务清理，可能需要一会儿）…`);
    try {
      await api.deleteDocuments(ds.id, ids);
      // 乐观移除（2026-12-07 修：删完文件夹行还在——引擎删除异步，立即重拉可能仍返回旧列表）
      setDocs((p) => p.filter((d) => !ids.includes(d.id)));
      setTotal((t) => Math.max(0, t - ids.length));
      setDocPaths((p) => { const n = { ...p }; ids.forEach((id) => delete n[id]); return n; });
      toast(`已删除 ${ids.length} 份文档`);
      setSelected((p) => p.filter((id) => !ids.includes(id)));
      // 延迟复核：引擎清索引完成后拉真实列表对齐（含失败回滚）
      setTimeout(async () => { await load(page, q, true); await loadPaths(); }, 2500);
    } catch (e) {
      toast(`删除失败：${e.message}`, 'error');
    }
  };

  // 源文件下载（2026-12-04 用户拍板：单文件在行操作、批量在工具栏）。
  // 批量逐个触发浏览器下载，间隔 400ms 防浏览器拦截多文件。
  const downloadDocs = (ids, zipBase = null) => {
    if (downloading) return;
    // 多文件：必须在点击手势同步栈内触发下载链接（异步后触发被内核吞）
    if (ids.length > 1) {
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const base = (zipBase || displayName(ds.name) || '知识库').replace(/[\\/:*?"<>|]/g, '_');
      const zipName = `${base}_下载_${stamp}.zip`;
      const entries = ids.map((id) => {
        const d = docs.find((x) => x.id === id);
        return { id, name: d?.name || id, path: docPaths[id] || d?.name || id };
      });
      api.triggerZipDownload(ds.id, entries, zipName); // 同步 append+click
      setDownloading(true);
      showDlNotice(`已开始下载 ${ids.length} 份源文件（服务端打包中，进度见浏览器下载列表）`);
      setTimeout(() => setDownloading(false), 8000);
      return;
    }
    setDownloading(true);
    showDlNotice('已开始下载源文件（进度见浏览器下载列表）');
    (async () => {
      try {
        const d = docs.find((x) => x.id === ids[0]);
        await api.downloadDocument(ds.id, ids[0], d?.name);
      } catch (e) {
        toast(`下载失败：${e.message}`, 'error');
      } finally {
        setDownloading(false);
      }
    })();
  };
  const toggleAll = () => {
    setSelected(allChecked ? selected.filter((id) => !rows.some((r) => r.id === id)) : [...new Set([...selected, ...rows.map((r) => r.id)])]);
  };
  const toggleOne = (id) => setSelected((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  // 全库未解析盘点（2026-12-02 报障根因一的防线）：
  // 实测有 11 篇文档 chunk_count=0 / run=null 从未提交解析，静默混在列表里，
  // 直到跑分才发现这些文档的题全错。原 Banner 只统计「本页」且无补救入口，故改为全库统计 + 一键补解析。
  const [unparsed, setUnparsed] = useState(null); // {total, ids, names}
  const [libProgress, setLibProgress] = useState(null); // {total, done, parsing, queued, pending, failed} 全库解析进度
  const scanUnparsed = useCallback(async () => {
    try {
      const ids = [], names = [];
      let tot = 0;
      // 全库解析进度（2026-12-10 用户要求页底显示）：顺带统计各状态份数
      const st = { done: 0, parsing: 0, queued: 0, pending: 0, failed: 0 };
      for (let p = 1; p <= 20; p++) {
        const data = await api.listDocuments(ds.id, p, 100, '');
        const list = Array.isArray(data?.docs) ? data.docs : [];
        tot = Number(data?.total) || list.length;
        for (const d of list) {
          const s = docStatus(d);
          if (s === 'done' && d.chunk_count) st.done += 1;
          else if (s === 'done') {
            // 解析完成但0切片=源文件无文本内容（空表/纯图幻灯片，2026-12-10 实测17份）。
            // 重解析永远0切片，不算"未解析"（否则一键解析死循环），单列"空内容"。
            st.empty = (st.empty || 0) + 1;
          }
          else if (s === 'parsing') st.parsing += 1;
          else if (s === 'queued') st.queued += 1;
          else if (s === 'failed') st.failed += 1;
          else { st.pending += 1; ids.push(d.id); names.push(d.name); }
        }
        if (ids.length + 1 > 2000 || list.length < 100 || p * 100 >= tot) break;
      }
      setUnparsed({ total: tot, ids, names });
      setLibProgress({ total: tot, ...st });
    } catch { setUnparsed(null); }
  }, [ds.id]);

  useEffect(() => { scanUnparsed(); }, [scanUnparsed, total, activeCount]);
  // 有解析中/排队中时全库进度也每 5s 刷新（页底进度条跟着动）
  useEffect(() => {
    if (!activeCount) return undefined;
    const t = setInterval(() => { scanUnparsed(); }, 5000);
    return () => clearInterval(t);
  }, [activeCount, scanUnparsed]);

  return (
    <div>
      {!isViewer && (
        <div
          className={`dropzone${drag ? ' drag' : ''}`}
          role="button"
          tabIndex={0}
          aria-label="上传文档"
          onClick={() => { /* 点主体不弹选择器：文件框选不了文件夹，易误导；用下方两个明确按钮 */ }}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') fileRef.current?.click(); }}
          onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
          onDragLeave={() => setDrag(false)}
          onDrop={(e) => { e.preventDefault(); setDrag(false); handleDrop(e.dataTransfer); }}
        >
          <div className="dz-icon"><Icon name={uploading ? 'refresh' : 'upload'} size={22} className={uploading ? 'spin' : ''} /></div>
          <b>{uploading ? '正在上传…' : '拖拽文件/文件夹到此处，或用下方按钮选择'}</b>
          <p>支持 PDF / DOCX / XLSX / PPTX / Markdown / HTML / TXT / 图片；文件夹上传保留目录结构</p>
          <div style={{ display: 'flex', gap: 10, marginTop: 8 }}>
            <button className="btn btn-sm" onClick={(e) => { e.stopPropagation(); fileRef.current?.click(); }}>
              <Icon name="doc" size={13} />选择文件上传
            </button>
            <button className="btn btn-sm" onClick={(e) => { e.stopPropagation(); dirRef.current?.click(); }}>
              <Icon name="folder" size={13} />选择文件夹上传
            </button>
          </div>
          <input ref={fileRef} type="file" multiple accept={ACCEPT} style={{ display: 'none' }}
            onChange={(e) => { handleFiles(e.target.files); e.target.value = ''; }} />
          <input ref={dirRef} type="file" webkitdirectory="" directory="" style={{ display: 'none' }}
            onChange={(e) => { handleFiles(e.target.files, true); e.target.value = ''; }} />
          <input ref={dirFileRef} type="file" multiple accept={ACCEPT} style={{ display: 'none' }}
            onChange={(e) => { handleFiles(e.target.files, false, uploadDir); e.target.value = ''; setUploadDir(''); }} />
        </div>
      )}

      {dirTree.length > 0 && (
        <div className="dir-tree-bar">
          <button className={`dir-chip${curDir === '' ? ' on' : ''}`} onClick={() => setCurDir('')}>
            <Icon name="database" size={12} />全部
          </button>
          {dirTree.map((d) => (
            <span key={d} className={`dir-chip${curDir === d ? ' on' : ''}`} style={{ cursor: 'pointer' }}
              onClick={() => setCurDir(d)} title={d}>
              <Icon name="folder" size={12} />{d.split('/').pop()}
              {dirAcl[d] && <span className="badge badge-amber" style={{ marginLeft: 4, fontSize: 10 }}>限</span>}
              {canAcl && (
                <button className="dir-set" title="设置目录权限" onClick={(e) => { e.stopPropagation(); setDirEdit(d); }}>
                  <Icon name="shield" size={11} />
                </button>
              )}
            </span>
          ))}
        </div>
      )}
      {dirEdit && (
        <DirAclModal ds={ds} dir={dirEdit} acl={dirAcl[dirEdit]} onClose={() => setDirEdit(null)}
          onSaved={() => { setDirEdit(null); loadPaths(); }} />
      )}
      {activeCount > 0 && (
        <Banner type="blue" icon="refresh">
          解析进行中：本页已完成 <b>{doneCount}</b> / <b>{docs.length}</b> 份（共 {total} 份），每 5 秒自动刷新状态
          {failedIds.length > 0 && !isViewer && (
            <button className="btn btn-sm" onClick={() => parse(failedIds)}>
              <Icon name="refresh" size={13} />重试 {failedIds.length} 份失败文档
            </button>
          )}
        </Banner>
      )}
      {/* 全库未解析警示：跑分前必须清零，否则这些文档的考题必然零召回全错 */}
      {unparsed?.ids?.length > 0 && (
        <Banner type="amber" icon="warn" action={isViewer ? undefined : (
          <button className="btn btn-sm btn-primary" onClick={async () => { await parse(unparsed.ids); await scanUnparsed(); }}>
            <Icon name="play" size={13} />一键解析这 {unparsed.ids.length} 份
          </button>
        )}>
          <b>全库有 {unparsed.ids.length} 份文档尚未解析</b>（共 {unparsed.total} 份），这些文档的内容<b>不在检索范围内</b>，
          相关考题会全部答错。跑分或问答前请先解析。
          <div className="hint" style={{ marginTop: 4 }}>
            {unparsed.names.slice(0, 5).join('、')}{unparsed.names.length > 5 ? ` 等 ${unparsed.names.length} 份` : ''}
          </div>
        </Banner>
      )}

      {error && (
        <Banner type="amber" icon="warn" action={<button className="btn btn-sm" onClick={() => load(page, q)}>重试</button>}>
          文档加载失败：{error}
        </Banner>
      )}

      <div className="toolbar">
        <SearchBox value={q} onChange={setQ} placeholder="按文件名搜索，回车查询…" />
        <button className="btn btn-sm" onClick={() => { setPage(1); load(1, q); }}>搜索</button>
        <select className="select" style={{ width: 140 }} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} aria-label="按解析状态筛选">
          <option value="all">全部状态</option>
          <option value="queued">排队中</option>
          <option value="pending">未开始</option>
          <option value="parsing">解析中</option>
          <option value="done">已完成</option>
          <option value="failed">失败</option>
        </select>
        {selected.length > 0 && (
          <>
            <span className="badge badge-blue">已选 {selected.length} 项</span>
            {!isViewer && (
              <button className="btn btn-sm btn-primary" disabled={!selStartable.length} onClick={() => parse(selStartable)}>
                <Icon name="play" size={13} />批量解析
              </button>
            )}
            {canDownload && (
              <button className="btn btn-sm" disabled={downloading} onClick={() => downloadDocs(selected)}>
                <Icon name={downloading ? 'refresh' : 'download'} size={13} className={downloading ? 'spin' : ''} />批量下载
              </button>
            )}
            {canAcl && (
              <button className="btn btn-sm" onClick={() => setAclBatch(selected)}>
                <Icon name="shield" size={13} />批量权限
              </button>
            )}
            {!isViewer && (
              <button className="btn btn-sm btn-danger" onClick={() => setConfirmDel(selected)}>
                <Icon name="trash" size={13} />批量删除
              </button>
            )}
          </>
        )}
      </div>

      {loading ? (
        <div className="card"><Loading text="正在加载文档列表…" /></div>
      ) : (
        <>
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th style={{ width: 40 }}>
                    <input type="checkbox" className="checkbox" checked={allChecked} onChange={toggleAll} aria-label="全选本页" />
                  </th>
                  <th>文件名</th>
                  <th>大小</th>
                  <th>解析状态</th>
                  <th>切片数</th>
                  {canAcl && <th>权限</th>}
                  <th>上传时间</th>
                  <th style={{ width: 150 }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 && (
                  <tr><td colSpan={7} style={{ textAlign: 'center', padding: 32, color: 'var(--text-3)' }}>暂无符合条件的文档</td></tr>
                )}
                {treeRows.map((row) => {
                  if (row.kind === 'dir') {
                    const pct = row.total ? Math.round((row.done / row.total) * 100) : 0;
                    const open = expanded.has(row.dir);
                    const allDone = row.total > 0 && row.done === row.total;
                    const dirChecked = row.allIds.length > 0 && row.allIds.every((id) => selected.includes(id));
                    return (
                      <tr key={'dir:' + row.dir} className="dir-row">
                        <td>
                          <input type="checkbox" className="checkbox" checked={dirChecked} aria-label={`选择目录 ${row.dir}`}
                            onChange={() => setSelected((p) => dirChecked ? p.filter((id) => !row.allIds.includes(id)) : [...new Set([...p, ...row.allIds])])} />
                        </td>
                        <td>
                          <div className="file-cell" style={{ paddingLeft: row.depth * 18 }}>
                            <button className="dir-toggle" onClick={() => setExpanded((p) => { const n = new Set(p); if (n.has(row.dir)) n.delete(row.dir); else n.add(row.dir); return n; })} aria-label={open ? '收起' : '展开'}>
                              <Icon name="chevron" size={12} style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }} />
                            </button>
                            <Icon name="folder" size={16} style={{ color: 'var(--primary)' }} />
                            <div>
                              <div className="file-name" style={{ fontWeight: 600 }}>{row.dir.split('/').pop()}</div>
                              <div className="file-sub">{row.total} 份文档 · 已解析 {row.done}</div>
                            </div>
                          </div>
                        </td>
                        <td className="nowrap muted">{fmtSize(row.size)}</td>
                        <td>
                          {allDone ? <StatusBadge status="done" /> : (
                            <div className="dir-progress" title={`已解析 ${row.done}/${row.total}`}>
                              <div className="dir-progress-fill" style={{ width: `${pct}%` }} />
                              <span>{pct}%</span>
                            </div>
                          )}
                        </td>
                        <td className="mono" title={`已解析文档切片合计（解析中随进度增长）`}>{row.chunks}</td>
                        {canAcl && (
                          <td>
                            <button className={`badge ${dirAcl[row.dir] ? 'badge-amber' : 'badge-gray'}`} style={{ cursor: 'pointer', border: 'none' }}
                              title="点击设置目录可见范围（其下继承）" onClick={() => setDirEdit(row.dir)}>
                              {dirAcl[row.dir] ? '指定可见' : '继承上级'}
                            </button>
                          </td>
                        )}
                        <td className="nowrap muted" title="目录内最早一份文档的上传时间">{row.firstDate ? fmtDateStr(row.firstDate) : '—'}</td>
                        <td className="nowrap">
                          {!isViewer && (
                            <button className="btn-link" onClick={() => { setUploadDir(row.dir); dirFileRef.current?.click(); }} title="上传文件到该目录下（保留目录结构，可立即解析）">添加文件</button>
                          )}
                          {!isViewer && allDone && (
                            <button className="btn-link" onClick={() => parse(row.allIds)} title="重新解析目录内全部文档">重新解析</button>
                          )}
                          {!isViewer && !allDone && (
                            <button className="btn-link" onClick={() => parse(row.allIds)}>解析</button>
                          )}
                          {canDownload && (
                            <button className="btn-link" disabled={downloading} onClick={() => downloadDocs(row.allIds, row.dir.split("/").pop())}>下载</button>
                          )}
                          {!isViewer && (
                            <button className="btn-link danger" onClick={() => setConfirmDel(row.allIds)}>删除</button>
                          )}
                        </td>
                      </tr>
                    );
                  }
                  const doc = row.doc;
                  const st = docStatus(doc);
                  return (
                    <tr key={doc.id}>
                      <td><input type="checkbox" className="checkbox" checked={selected.includes(doc.id)} onChange={() => toggleOne(doc.id)} aria-label={`选择 ${doc.name}`} /></td>
                      <td>
                        <div className="file-cell" style={{ paddingLeft: row.depth * 18 }}>
                          <FileIcon name={doc.name} />
                          <div>
                            {/* 空内容文档（解析完成但0切片）：点名字打开源文件核对（2026-12-10 用户要求） */}
                            {st === 'done' && !doc.chunk_count && canDownload ? (
                              <button
                                className="file-name btn-link"
                                style={{ padding: 0, textAlign: 'left' }}
                                title="解析完成但0切片：源文件无文本内容。点击打开源文件核对"
                                onClick={() => setRawPreview({ dataset_id: ds.id, document_id: doc.id, document_name: doc.name })}
                              >{doc.name}</button>
                            ) : (
                              <div className="file-name">{doc.name}</div>
                            )}
                            {st === 'done' && !doc.chunk_count && (
                              <div className="file-sub muted">空内容 · 点名字打开源文件</div>
                            )}
                            {st === 'failed' && doc.progress_msg && (
                              <div className="file-sub" style={{ color: 'var(--error)' }}>{String(doc.progress_msg).slice(-120)}</div>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="nowrap muted">{fmtSize(doc.size)}</td>
                      <td><StatusBadge status={st} progress={doc.progress} /></td>
                      <td className="mono">{st === 'done' ? (doc.chunk_count ?? 0) : '—'}</td>
                      {canAcl && (
                        <td>
                          <button className={`badge ${aclTable[doc.id] ? 'badge-amber' : 'badge-gray'}`} style={{ cursor: 'pointer', border: 'none' }}
                            title="点击设置文档可见范围" onClick={() => setAclEdit(doc)}>
                            {aclTable[doc.id] ? '指定可见' : '继承上级'}
                          </button>
                        </td>
                      )}
                      <td className="nowrap muted">{fmtDateStr(doc.create_date)}</td>
                      <td className="nowrap">
                        {!isViewer && ['pending', 'failed', 'done'].includes(st) && (
                          <button className="btn-link" onClick={() => parse([doc.id])} title={st === 'done' ? '重新解析将按当前参数重建切片' : '开始解析'}>
                            {st === 'done' ? '重新解析' : st === 'failed' ? '重试' : '解析'}
                          </button>
                        )}
                        {canDownload && (
                          <button className="btn-link" disabled={downloading} onClick={() => downloadDocs([doc.id])} title="下载解析前的源文件">下载</button>
                        )}
                        {!isViewer && (
                          <button className="btn-link danger" onClick={() => setConfirmDel([doc.id])}>删除</button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {/* 页底全库解析进度（2026-12-10 用户要求）：已完成/解析中/排队/未解析/失败 + 进度条 */}
          {libProgress && libProgress.total > 0 && (
            <div className="card" style={{ padding: '10px 14px', marginTop: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', fontSize: 12.5 }}>
                <b>全库解析进度</b>
                <span style={{ color: 'var(--success)' }}>已完成 {libProgress.done}</span>
                <span style={{ color: 'var(--primary)' }}>解析中 {libProgress.parsing}</span>
                <span style={{ color: 'var(--text-2)' }}>排队 {libProgress.queued}</span>
                <span style={{ color: 'var(--warning, #b45309)' }}>未解析 {libProgress.pending}</span>
                {(libProgress.empty || 0) > 0 && (
                  <span className="muted" title="源文件无文本内容（空表格/纯图片幻灯片），解析完成但0切片，重解析无效">空内容 {libProgress.empty}</span>
                )}
                {libProgress.failed > 0 && <span style={{ color: 'var(--danger)' }}>失败 {libProgress.failed}</span>}
                <span className="muted">共 {libProgress.total} 份</span>
                {/* 进度分母剔除空内容（2026-12-10 用户拍板：空内容无文本不可解析，不算进度缺口） */}
                <span style={{ marginLeft: 'auto', fontWeight: 700 }}>
                  {Math.round((libProgress.done / Math.max(1, libProgress.total - (libProgress.empty || 0))) * 100)}%
                </span>
              </div>
              <div style={{ height: 6, background: 'var(--bg-2, #e5e7eb)', borderRadius: 3, marginTop: 8, overflow: 'hidden' }}>
                <div style={{
                  height: '100%', borderRadius: 3, background: 'var(--success)',
                  width: `${(libProgress.done / Math.max(1, libProgress.total - (libProgress.empty || 0))) * 100}%`, transition: 'width .5s',
                }} />
              </div>
            </div>
          )}
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} onChange={setPage} />
        </>
      )}

      {rawPreview && <SourcePreviewModal cite={rawPreview} onClose={() => setRawPreview(null)} />}
      {aclEdit && (
        <DocAclModal ds={ds} doc={aclEdit} acl={aclTable[aclEdit.id]} onClose={() => setAclEdit(null)}
          onSaved={() => { setAclEdit(null); loadAcl(); }} />
      )}
      {aclBatch && (
        <BatchAclModal ds={ds} ids={aclBatch} onClose={() => setAclBatch(null)}
          onSaved={() => { setAclBatch(null); setSelected([]); loadAcl(); }} />
      )}
      {confirmDel && (
        <Confirm
          title="删除文档"
          message={`确定删除选中的 ${confirmDel.length} 份文档吗？其全部切片将同步移除，且无法恢复。`}
          onConfirm={() => doDelete(confirmDel)}
          onClose={() => setConfirmDel(null)}
        />
      )}
      {parsePrompt && !plan && (
        <Modal
          title="上传成功"
          onClose={() => setParsePrompt(null)}
          footer={
            <>
              <button className="btn" onClick={() => setParsePrompt(null)}>稍后解析</button>
              <button className="btn btn-primary" onClick={() => { parse(parsePrompt); setParsePrompt(null); }}>
                <Icon name="play" size={14} />立即解析
              </button>
            </>
          }
        >
          <p style={{ margin: 0, color: 'var(--text-2)', fontSize: 13.5 }}>
            已上传 <b>{parsePrompt.length}</b> 份文档。是否立即开始解析？解析按库串行执行，新文档会先进入「排队中」状态。
          </p>
        </Modal>
      )}
      {plan && (
        <Modal
          title="解析方案（已自动选择，可改）"
          movable
          onClose={() => { dismissParsePlan(); setParsePrompt(null); }}
          footer={
            <>
              <button className="btn" onClick={() => { dismissParsePlan(); setParsePrompt(null); }}>稍后解析</button>
              <button className="btn btn-primary" disabled={plan.probing || plan.applying} onClick={async () => { setParsePrompt(null); await applyPlanAndParse(); }}>
                {(plan.probing || plan.applying) ? <Icon name="refresh" size={14} className="spin" /> : <Icon name="play" size={14} />}
                {plan.probing ? '正在检测文件…' : plan.applying ? '正在应用…' : '按此方案解析'}
              </button>
            </>
          }
        >
          <p style={{ margin: '0 0 10px', color: 'var(--text-2)', fontSize: 13.5 }}>
            已按 <b>文件类型 + 库类别 + PDF 文字层检测</b> 自动为每份文档选择解析模板（参考 markitdown 的格式自动分发思路）。可逐份改选：
          </p>
          <div className="table-wrap" style={{ boxShadow: 'none' }}>
            <table className="data" style={{ minWidth: 0 }}>
              <thead><tr><th>文件</th><th>推荐解析模板</th><th>依据</th></tr></thead>
              <tbody>
                {plan.items.map((p, i) => (
                  <tr key={p.doc.id}>
                    <td><div className="file-cell"><FileIcon name={p.name} /><span className="file-name">{p.name}</span></div></td>
                    <td>
                      <select className="select" style={{ width: 190 }} value={p.chosen} aria-label={`为 ${p.name} 选择解析模板`}
                        onChange={(e) => choosePlanParser(i, e.target.value)}>
                        {PARSERS.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
                      </select>
                    </td>
                    <td className="muted" style={{ fontSize: 12.5 }}>
                      {p.sug.reason}
                      {p.sug.warn && <div style={{ color: 'var(--warning, #d97706)', marginTop: 3 }}>⚠ {p.sug.warn}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {plan.items.some((p) => p.chosen !== p.sug.id) && (
            <div className="hint" style={{ marginTop: 6 }}>已手动调整 {plan.items.filter((p) => p.chosen !== p.sug.id).length} 份，将按你改选的模板解析（推荐值：{plan.items.filter((p) => p.chosen !== p.sug.id).map((p) => parserLabel(p.sug.id)).join('、')}）</div>
          )}
        </Modal>
      )}
    </div>
  );
}

// 目录权限设置（2026-12-07）：其下子目录/文档默认继承
function DirAclModal({ ds, dir, acl, onClose, onSaved }) {
  const { toast } = useStore();
  const [mode, setMode] = useState(acl?.mode === 'restricted' ? 'restricted' : 'inherit');
  const [users, setUsers] = useState(acl?.users || []);
  const [groups, setGroups] = useState(acl?.groups || []);
  const [allUsers, setAllUsers] = useState([]);
  const [allGroups, setAllGroups] = useState([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.listUsers().then((r) => setAllUsers(r?.users || [])).catch(() => {});
    api.listGroups().then((r) => setAllGroups(r?.groups || [])).catch(() => {});
  }, []);
  const toggle = (arr, set, id) => set(arr.includes(id) ? arr.filter((x) => x !== id) : [...arr, id]);
  const submit = async () => {
    setBusy(true);
    toast('正在保存目录权限…');
    try {
      await api.setDirAcl({ dataset_id: ds.id, dir, mode, users, groups });
      toast(mode === 'restricted' ? `目录 ${dir} 已设指定可见` : `目录 ${dir} 已恢复继承`);
      onSaved();
    } catch (e) { toast(`保存失败：${e.message}`, 'error'); setBusy(false); }
  };
  return (
    <Modal title={`目录权限 · ${dir}`} onClose={onClose} footer={
      <>
        <button className="btn" onClick={onClose}>取消</button>
        <button className="btn btn-primary" disabled={busy} onClick={submit}>{busy ? '保存中…' : '保存'}</button>
      </>
    }>
      <p className="muted" style={{ fontSize: 12, marginBottom: 10 }}>其下子目录与文档默认继承本目录权限；文档仍可单独覆盖。</p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }}>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, cursor: 'pointer' }}>
          <input type="radio" className="checkbox" checked={mode === 'inherit'} onChange={() => setMode('inherit')} />
          继承上级（库或父目录）
        </label>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, cursor: 'pointer' }}>
          <input type="radio" className="checkbox" checked={mode === 'restricted'} onChange={() => setMode('restricted')} />
          指定可见（仅下列用户/组）
        </label>
      </div>
      {mode === 'restricted' && (
        <>
          <div className="field-label">可见组</div>
          <div className="ds-picker" style={{ marginBottom: 10 }}>
            {allGroups.length === 0 && <span className="muted" style={{ fontSize: 12 }}>暂无组</span>}
            {allGroups.map((g) => (
              <label key={g.id} className={`ds-pick${groups.includes(g.id) ? ' on' : ''}`}>
                <input type="checkbox" checked={groups.includes(g.id)} onChange={() => toggle(groups, setGroups, g.id)} />
                <span>{g.name}</span>
              </label>
            ))}
          </div>
          <div className="field-label">可见用户</div>
          <div className="ds-picker">
            {allUsers.filter((u) => u.role !== 'admin' && u.role !== 'developer').map((u) => (
              <label key={u.id} className={`ds-pick${users.includes(u.id) ? ' on' : ''}`}>
                <input type="checkbox" checked={users.includes(u.id)} onChange={() => toggle(users, setUsers, u.id)} />
                <span>{u.username}</span>
              </label>
            ))}
          </div>
        </>
      )}
    </Modal>
  );
}

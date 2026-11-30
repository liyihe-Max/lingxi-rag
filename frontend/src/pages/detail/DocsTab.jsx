import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Icon from '../../icons.jsx';
import { useStore } from '../../store.jsx';
import * as api from '../../api.js';
import { docStatus, isActiveDoc, fmtSize, fmtDateStr } from '../../lib.js';
import { Confirm, Pagination, StatusBadge, FileIcon, SearchBox, Banner, Modal, Loading } from '../../ui.jsx';

const ACCEPT = '.pdf,.docx,.doc,.xlsx,.xls,.pptx,.ppt,.md,.html,.txt,.png,.jpg,.jpeg';
const PAGE_SIZE = 30;

export default function DocsTab({ ds }) {
  const { toast } = useStore();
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
  const fileRef = useRef(null);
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
      pollRef.current = setInterval(() => load(page, q, true), 5000);
    }
    return () => clearInterval(pollRef.current);
  }, [docs, page, q, load]);

  const rows = useMemo(
    () => docs.filter((d) => statusFilter === 'all' || docStatus(d) === statusFilter),
    [docs, statusFilter]
  );
  const doneCount = docs.filter((d) => docStatus(d) === 'done').length;
  const activeCount = docs.filter(isActiveDoc).length;
  const failedIds = docs.filter((d) => docStatus(d) === 'failed').map((d) => d.id);
  const allChecked = rows.length > 0 && rows.every((r) => selected.includes(r.id));
  const selStartable = selected.filter((id) => {
    const d = docs.find((x) => x.id === id);
    return d && ['pending', 'failed'].includes(docStatus(d));
  });

  const handleFiles = async (files) => {
    const arr = Array.from(files || []);
    if (!arr.length) return;
    setUploading(true);
    try {
      const data = await api.uploadDocuments(ds.id, arr);
      const ids = (Array.isArray(data) ? data : []).map((d) => d.id).filter(Boolean);
      toast(`已上传 ${arr.length} 份文档`);
      await load(1, q);
      setPage(1);
      if (ids.length) setParsePrompt(ids); // 不自动触发解析，弹「立即解析 / 稍后」
    } catch (e) {
      toast(`上传失败：${e.message}`, 'error');
    } finally {
      setUploading(false);
    }
  };

  const parse = async (ids) => {
    try {
      await api.parseDocuments(ds.id, ids);
      toast(`已提交 ${ids.length} 份文档解析任务`);
      setSelected((p) => p.filter((id) => !ids.includes(id)));
      await load(page, q, true);
    } catch (e) {
      toast(`提交解析失败：${e.message}`, 'error');
    }
  };

  const doDelete = async (ids) => {
    try {
      await api.deleteDocuments(ds.id, ids);
      toast(`已删除 ${ids.length} 份文档`);
      setSelected((p) => p.filter((id) => !ids.includes(id)));
      await load(page, q);
    } catch (e) {
      toast(`删除失败：${e.message}`, 'error');
    }
  };

  const toggleAll = () => {
    setSelected(allChecked ? selected.filter((id) => !rows.some((r) => r.id === id)) : [...new Set([...selected, ...rows.map((r) => r.id)])]);
  };
  const toggleOne = (id) => setSelected((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  return (
    <div>
      <div
        className={`dropzone${drag ? ' drag' : ''}`}
        role="button"
        tabIndex={0}
        aria-label="上传文档"
        onClick={() => !uploading && fileRef.current?.click()}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') fileRef.current?.click(); }}
        onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => { e.preventDefault(); setDrag(false); handleFiles(e.dataTransfer.files); }}
      >
        <div className="dz-icon"><Icon name={uploading ? 'refresh' : 'upload'} size={22} className={uploading ? 'spin' : ''} /></div>
        <b>{uploading ? '正在上传…' : '拖拽文件到此处，或点击选择文件'}</b>
        <p>支持 PDF / DOCX / XLSX / PPTX / Markdown / HTML / TXT / 图片，上传后可选择立即解析</p>
        <input ref={fileRef} type="file" multiple accept={ACCEPT} style={{ display: 'none' }}
          onChange={(e) => { handleFiles(e.target.files); e.target.value = ''; }} />
      </div>

      {(activeCount > 0 || doneCount < total) && (
        <Banner type={activeCount ? 'blue' : 'amber'} icon={activeCount ? 'refresh' : 'info'}>
          {activeCount
            ? <>解析进行中：本页已完成 <b>{doneCount}</b> / <b>{docs.length}</b> 份（共 {total} 份），每 5 秒自动刷新状态</>
            : <>本页已完成 <b>{doneCount}</b> / <b>{docs.length}</b> 份，仍有文档未解析，解析后才能参与检索</>}
          {failedIds.length > 0 && (
            <button className="btn btn-sm" onClick={() => parse(failedIds)}>
              <Icon name="refresh" size={13} />重试 {failedIds.length} 份失败文档
            </button>
          )}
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
            <button className="btn btn-sm btn-primary" disabled={!selStartable.length} onClick={() => parse(selStartable)}>
              <Icon name="play" size={13} />批量解析
            </button>
            <button className="btn btn-sm btn-danger" onClick={() => setConfirmDel(selected)}>
              <Icon name="trash" size={13} />批量删除
            </button>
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
                  <th>上传时间</th>
                  <th style={{ width: 150 }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 && (
                  <tr><td colSpan={7} style={{ textAlign: 'center', padding: 32, color: 'var(--text-3)' }}>暂无符合条件的文档</td></tr>
                )}
                {rows.map((doc) => {
                  const st = docStatus(doc);
                  return (
                    <tr key={doc.id}>
                      <td><input type="checkbox" className="checkbox" checked={selected.includes(doc.id)} onChange={() => toggleOne(doc.id)} aria-label={`选择 ${doc.name}`} /></td>
                      <td>
                        <div className="file-cell">
                          <FileIcon name={doc.name} />
                          <div>
                            <div className="file-name">{doc.name}</div>
                            {st === 'failed' && doc.progress_msg && (
                              <div className="file-sub" style={{ color: 'var(--error)' }}>{String(doc.progress_msg).slice(-120)}</div>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="nowrap muted">{fmtSize(doc.size)}</td>
                      <td><StatusBadge status={st} progress={doc.progress} /></td>
                      <td className="mono">{st === 'done' ? (doc.chunk_count ?? 0) : '—'}</td>
                      <td className="nowrap muted">{fmtDateStr(doc.create_date)}</td>
                      <td className="nowrap">
                        {['pending', 'failed', 'done'].includes(st) && (
                          <button className="btn-link" onClick={() => parse([doc.id])} title={st === 'done' ? '重新解析将按当前参数重建切片' : '开始解析'}>
                            {st === 'done' ? '重新解析' : st === 'failed' ? '重试' : '解析'}
                          </button>
                        )}
                        <button className="btn-link danger" onClick={() => setConfirmDel([doc.id])}>删除</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} onChange={setPage} />
        </>
      )}

      {confirmDel && (
        <Confirm
          title="删除文档"
          message={`确定删除选中的 ${confirmDel.length} 份文档吗？其全部切片将同步移除，且无法恢复。`}
          onConfirm={() => doDelete(confirmDel)}
          onClose={() => setConfirmDel(null)}
        />
      )}
      {parsePrompt && (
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
    </div>
  );
}

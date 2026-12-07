import React, { useCallback, useEffect, useState } from 'react';
import Icon from '../../icons.jsx';
import { useStore } from '../../store.jsx';
import * as api from '../../api.js';
import { docStatus } from '../../lib.js';
import { Confirm, Pagination, Toggle, SearchBox, Modal, Field, Empty, Loading, Banner } from '../../ui.jsx';

const PAGE_SIZE = 30;

function EditModal({ chunk, onSave, onClose, isNew }) {
  const [text, setText] = useState(chunk?.content || '');
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    try { await onSave(text.trim()); onClose(); }
    finally { setSaving(false); }
  };
  return (
    <Modal
      title={isNew ? '手动新增切片' : '编辑切片'}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn btn-primary" disabled={!text.trim() || saving} onClick={save}>保存</button>
        </>
      }
    >
      <Field label="切片内容" required hint={`当前约 ${Math.round(text.length * 0.75)} token · 建议不超过库设置的切片大小`}>
        <textarea className="textarea" rows={8} value={text} onChange={(e) => setText(e.target.value)} placeholder="输入切片正文…" />
      </Field>
    </Modal>
  );
}

export default function ChunksTab({ ds }) {
  const { toast } = useStore();
  const isViewer = api.getSavedUser()?.role === 'viewer';
  const [docs, setDocs] = useState([]);
  const [docId, setDocId] = useState(null);
  const [chunks, setChunks] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(null);
  const [adding, setAdding] = useState(false);
  const [confirmDel, setConfirmDel] = useState(null);
  const [busyId, setBusyId] = useState(null);

  // 左侧文档列表：真实分页接口，仅展示已完成解析的文档
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const data = await api.listDocuments(ds.id, 1, PAGE_SIZE);
        const list = (Array.isArray(data?.docs) ? data.docs : []).filter((d) => docStatus(d) === 'done');
        if (!alive) return;
        setDocs(list);
        setDocId((prev) => (prev && list.some((d) => d.id === prev) ? prev : list[0]?.id || null));
      } catch (e) {
        if (alive) setError(e.message);
      }
    })();
    return () => { alive = false; };
  }, [ds.id]);

  const loadChunks = useCallback(async (p = page, kw = q) => {
    if (!docId) { setChunks([]); setTotal(0); setLoading(false); return; }
    setLoading(true); setError('');
    try {
      const data = await api.listChunks(ds.id, docId, p, PAGE_SIZE, kw.trim());
      setChunks(Array.isArray(data?.chunks) ? data.chunks : []);
      setTotal(Number(data?.total) || 0);
    } catch (e) {
      setError(e.message);
      setChunks([]); setTotal(0);
    } finally {
      setLoading(false);
    }
  }, [ds.id, docId, page, q]);

  useEffect(() => { loadChunks(page, q); }, [docId, page]); // eslint-disable-line

  const activeDoc = docs.find((d) => d.id === docId) || null;

  const toggleAvailable = async (ck) => {
    setBusyId(ck.id);
    toast(ck.available ? '正在停用切片…' : '正在启用切片…');
    try {
      await api.updateChunk(ds.id, docId, ck.id, { available: !ck.available });
      setChunks((p) => p.map((c) => (c.id === ck.id ? { ...c, available: !ck.available } : c)));
      toast(ck.available ? '切片已停用，不再参与检索' : '切片已启用');
    } catch (e) {
      toast(`操作失败：${e.message}`, 'error');
    } finally {
      setBusyId(null);
    }
  };

  const saveEdit = async (text) => {
    toast('正在保存切片修改…');
    try {
      await api.updateChunk(ds.id, docId, editing.id, { content: text });
      toast('切片已更新');
      await loadChunks(page, q);
    } catch (e) {
      toast(`保存失败：${e.message}`, 'error');
      throw e;
    }
  };

  const doDelete = async (ck) => {
    toast('正在删除切片…');
    try {
      await api.deleteChunk(ds.id, docId, ck.id);
      toast('切片已删除');
      await loadChunks(page, q);
    } catch (e) {
      toast(`删除失败：${e.message}`, 'error');
    }
  };

  const doAdd = async (text) => {
    toast('正在新增切片…');
    try {
      await api.addChunk(ds.id, docId, text);
      toast('已新增切片');
      await loadChunks(page, q);
    } catch (e) {
      toast(`新增失败：${e.message}`, 'error');
      throw e;
    }
  };

  if (!loading && docs.length === 0 && !error) {
    return (
      <div className="card">
        <Empty icon="layers" title="暂无可查看的切片" desc="请先在「文档」页上传并完成至少一份文档的解析" />
      </div>
    );
  }

  return (
    <div className="chunk-layout">
      <div className="chunk-doclist">
        <div className="cdl-head">已解析文档（{docs.length}）</div>
        <div style={{ maxHeight: 480, overflowY: 'auto' }}>
          {docs.map((d) => (
            <button
              key={d.id}
              className={`cdl-item${docId === d.id ? ' active' : ''}`}
              onClick={() => { setDocId(d.id); setQ(''); setPage(1); }}
            >
              {d.name}
              <span className="cdl-sub">{d.chunk_count ?? 0} 个切片</span>
            </button>
          ))}
        </div>
      </div>

      <div>
        <div className="toolbar">
          <SearchBox value={q} onChange={setQ} placeholder="搜索切片内容，回车查询…" />
          <button className="btn btn-sm" onClick={() => { setPage(1); loadChunks(1, q); }}>搜索</button>
          <span className="muted" style={{ fontSize: 12.5 }}>
            {activeDoc && <>「{activeDoc.name}」共 <b style={{ color: 'var(--text)' }}>{total}</b> 个切片</>}
          </span>
          {!isViewer && (
            <button className="btn btn-sm btn-primary" style={{ marginLeft: 'auto' }} disabled={!docId} onClick={() => setAdding(true)}>
              <Icon name="plus" size={13} />新增切片
            </button>
          )}
        </div>

        {error && (
          <Banner type="amber" icon="warn" action={<button className="btn btn-sm" onClick={() => loadChunks(page, q)}>重试</button>}>
            切片加载失败：{error}
          </Banner>
        )}

        {loading ? (
          <div className="card"><Loading text="正在加载切片…" /></div>
        ) : (
          <>
            {chunks.length === 0 && !error && (
              <div className="card"><Empty icon="search" title="没有匹配的切片" desc="换个关键词，或清空搜索条件" /></div>
            )}
            {chunks.map((ck, i) => {
              const pageNo = Array.isArray(ck.positions) && Array.isArray(ck.positions[0]) ? ck.positions[0][0] : null;
              const enabled = ck.available !== false;
              return (
                <div key={ck.id} className={`chunk-card${enabled ? '' : ' disabled'}`}>
                  <div className="chunk-head">
                    <span className="chunk-idx">#{(page - 1) * PAGE_SIZE + i + 1}</span>
                    <span className="chunk-meta">
                      <span>{ck.token_num ?? '—'} token</span>
                      {pageNo != null && <span>第 {pageNo} 页</span>}
                      {!enabled && <span style={{ color: 'var(--warning)' }}>已停用 · 不参与检索</span>}
                    </span>
                    <span className="right">
                      <Toggle on={enabled} disabled={busyId === ck.id} onChange={() => toggleAvailable(ck)} label={`启用切片 ${(page - 1) * PAGE_SIZE + i + 1}`} />
                      {!isViewer && (
                        <>
                          <button className="btn btn-ghost btn-icon" onClick={() => setEditing(ck)} aria-label="编辑切片"><Icon name="edit" size={14} /></button>
                          <button className="btn btn-ghost btn-icon" onClick={() => setConfirmDel(ck)} aria-label="删除切片" style={{ color: 'var(--error)' }}><Icon name="trash" size={14} /></button>
                        </>
                      )}
                    </span>
                  </div>
                  <div className="chunk-text">{ck.content}</div>
                </div>
              );
            })}
            <Pagination page={page} pageSize={PAGE_SIZE} total={total} onChange={setPage} />
          </>
        )}
      </div>

      {editing && <EditModal chunk={editing} onSave={saveEdit} onClose={() => setEditing(null)} />}
      {adding && <EditModal isNew onSave={doAdd} onClose={() => setAdding(false)} />}
      {confirmDel && (
        <Confirm
          title="删除切片"
          message="确定删除该切片吗？删除后该片段不再参与检索，重新解析文档会重建全部切片。"
          onConfirm={() => doDelete(confirmDel)}
          onClose={() => setConfirmDel(null)}
        />
      )}
    </div>
  );
}

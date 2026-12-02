import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Icon from '../../icons.jsx';
import { useStore } from '../../store.jsx';
import * as api from '../../api.js';
import { docStatus, isActiveDoc, fmtSize, fmtDateStr, suggestParser, parserLabel, PARSERS, buildParserConfig, chunkerConfig } from '../../lib.js';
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
  const [autoPlan, setAutoPlan] = useState(null); // P1-5b 1b：逐文档解析器推荐 [{doc,name,ext,sug,chosen}]
  const [probing, setProbing] = useState(false);
  const [applying, setApplying] = useState(false);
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
      // P1-5b 1b：自动选解析器——先按 后缀+库类别 出推荐，PDF 再探测文字层（扫描版识别）
      const uploaded = (Array.isArray(data) ? data : []).filter((d) => d.id);
      if (uploaded.length) {
        const plan = uploaded.map((d) => ({
          doc: d, name: d.name || '', sug: suggestParser(d.name, ds.name), chosen: null,
        }));
        plan.forEach((p) => { p.chosen = p.sug.id; });
        setAutoPlan(plan);
        setProbing(true);
        // 逐份探测源文本（/rag/doc-text）：PDF 判扫描版 + 全部内容信号判定（看正文结构选切法）
        // 探测失败不阻塞（退回 后缀+库名 推荐并注明）
        for (const p of plan) {
          if (!/\.(pdf|txt|md|markdown|docx|doc|html|htm|xlsx|xls|csv)$/i.test(p.name)) continue;
          try {
            const t = await api.docText(ds.id, p.doc.id, p.name);
            p.sug = suggestParser(p.name, ds.name, { scanned: !!t?.scanned, image: !!t?.image, chars: t?.chars ?? (t?.text || '').length, text: t?.text || '' });
          } catch {
            p.sug = { ...p.sug, reason: p.sug.reason + '（源文本探测失败，按库名推荐）' };
          }
          p.chosen = p.sug.id;
          setAutoPlan([...plan]);
        }
        setProbing(false);
      }
    } catch (e) {
      toast(`上传失败：${e.message}`, 'error');
    } finally {
      setUploading(false);
    }
  };

  // 按推荐（或用户改选）逐文档写入解析模板，然后提交解析
  const applyPlanAndParse = async () => {
    if (!autoPlan?.length) return;
    setApplying(true);
    const cfg = chunkerConfig(ds);
    const okIds = [];
    const failed = [];
    for (const p of autoPlan) {
      try {
        // 与库模板相同的文档不必单独写配置，直接沿用库级 parser_id
        if (p.chosen !== (ds.parser_id || 'general')) {
          await api.updateDocument(ds.id, p.doc.id, {
            parser_id: p.chosen,
            parser_config: buildParserConfig(cfg.chunk_token_size ?? 128, cfg.overlapped_percent ?? 0, p.chosen),
          });
        }
        okIds.push(p.doc.id);
      } catch (e) {
        failed.push(`${p.name}：${e.message}`);
      }
    }
    setApplying(false);
    setAutoPlan(null);
    if (failed.length) toast(`部分文档解析器设置失败（${failed.length} 份），其余继续：${failed[0]}`, 'error');
    if (okIds.length) await parse(okIds);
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
      {parsePrompt && !autoPlan && (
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
      {autoPlan && (
        <Modal
          title="解析方案（已自动选择，可改）"
          onClose={() => { setAutoPlan(null); setParsePrompt(null); }}
          footer={
            <>
              <button className="btn" onClick={() => { setAutoPlan(null); setParsePrompt(null); }}>稍后解析</button>
              <button className="btn btn-primary" disabled={probing || applying} onClick={async () => { setParsePrompt(null); await applyPlanAndParse(); }}>
                {(probing || applying) ? <Icon name="refresh" size={14} className="spin" /> : <Icon name="play" size={14} />}
                {probing ? '正在检测文件…' : applying ? '正在应用…' : '按此方案解析'}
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
                {autoPlan.map((p, i) => (
                  <tr key={p.doc.id}>
                    <td><div className="file-cell"><FileIcon name={p.name} /><span className="file-name">{p.name}</span></div></td>
                    <td>
                      <select className="select" style={{ width: 190 }} value={p.chosen} aria-label={`为 ${p.name} 选择解析模板`}
                        onChange={(e) => setAutoPlan((prev) => prev.map((x, j) => (j === i ? { ...x, chosen: e.target.value } : x)))}>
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
          {autoPlan.some((p) => p.chosen !== p.sug.id) && (
            <div className="hint" style={{ marginTop: 6 }}>已手动调整 {autoPlan.filter((p) => p.chosen !== p.sug.id).length} 份，将按你改选的模板解析（推荐值：{autoPlan.filter((p) => p.chosen !== p.sug.id).map((p) => parserLabel(p.sug.id)).join('、')}）</div>
          )}
        </Modal>
      )}
    </div>
  );
}

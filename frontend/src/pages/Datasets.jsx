import React, { useMemo, useState } from 'react';
import Icon from '../icons.jsx';
import { useStore } from '../store.jsx';
import * as api from '../api.js';
import { catInfo, displayName, shortModel, chunkerConfig, fmtTs, EMBEDDING_MODEL } from '../lib.js';
import { Modal, Confirm, Empty, SearchBox, Field, useClickOutside, Loading, Banner } from '../ui.jsx';

function CreateModal({ onClose }) {
  const { createDataset, navigate, toast } = useStore();
  const [form, setForm] = useState({ name: '', chunkTokenSize: 128, overlappedPercent: 0 });
  const [err, setErr] = useState('');
  const [saving, setSaving] = useState(false);
  const set = (k, v) => setForm((p) => ({ ...p, [k]: v }));
  const submit = async () => {
    if (!form.name.trim()) { setErr('请填写知识库名称'); return; }
    setSaving(true);
    try {
      const ds = await createDataset({ ...form, name: form.name.trim() });
      onClose();
      if (ds?.id) navigate('detail', { datasetId: ds.id });
    } catch (e) {
      toast(`创建失败：${e.message}`, 'error');
      setSaving(false);
    }
  };
  return (
    <Modal
      title="新建知识库"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn btn-primary" onClick={submit} disabled={saving}>
            {saving ? <Icon name="refresh" size={14} className="spin" /> : <Icon name="plus" size={14} />}创建知识库
          </button>
        </>
      }
    >
      <Field label="知识库名称" required hint={err || '例如：产品技术文档库、合规制度库'}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
          <div
            aria-label="自动匹配的图标预览"
            title="按名称自动匹配图标与配色"
            style={{
              width: 42, height: 42, borderRadius: 10, flexShrink: 0, display: 'grid', placeItems: 'center',
              fontSize: 21, background: catInfo(form.name).tint[0], transition: 'background .2s',
            }}
          >{catInfo(form.name).icon}</div>
          <input className="input" style={{ flex: 1 }} value={form.name} onChange={(e) => { set('name', e.target.value); setErr(''); }} placeholder="输入知识库名称" maxLength={40} />
        </div>
        <div className="hint" style={{ marginTop: 4 }}>图标按名称关键词自动生成（如"法律"→⚖️、"财报"→📊），创建后仍可随时改名</div>
      </Field>
      <div className="hint" style={{ marginBottom: 10 }}>分块策略不用在这里选：上传文档时会按 <b>文件类型 + 库类别 + PDF 文字层</b> 自动为每份文件推荐解析模板，可逐份改。</div>
      <div className="field-row">
        <Field label="Embedding 模型" hint="固定本地 bge-m3 · 本地推理，数据不出内网">
          <input className="input mono" value={shortModel(EMBEDDING_MODEL)} readOnly aria-label="Embedding 模型（固定）" />
        </Field>
        <Field label="语言" hint="固定 Chinese：实测 English 会导致兜底回答输出英文">
          <input className="input" value="中文（Chinese）" readOnly aria-label="语言（固定中文）" />
        </Field>
      </div>
      <div className="field-row">
        <Field label="切片大小 chunk_token_size" hint="实测推荐 128（答案正确率最优）；仅对「通用固定切片」的文件生效，结构模板按条款/标题切">
          <input className="input" type="number" min={32} max={2048} value={form.chunkTokenSize}
            onChange={(e) => set('chunkTokenSize', Math.max(32, Math.min(2048, Number(e.target.value) || 128)))} />
        </Field>
        <Field label="重叠比例 overlapped_percent" hint="实测推荐 0：加重叠会因重复切片挤占检索席位而降分（25% 实测掉到 78%）">
          <div className="range-row">
            <input type="range" min={0} max={0.9} step={0.05} value={form.overlappedPercent}
              onChange={(e) => set('overlappedPercent', Number(e.target.value))} aria-label="重叠比例" />
            <span className="range-val">{Math.round(form.overlappedPercent * 100)}%</span>
          </div>
        </Field>
      </div>
    </Modal>
  );
}

function RenameModal({ ds, onClose }) {
  const { renameDataset, toast } = useStore();
  const [name, setName] = useState(ds.name);
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    try { await renameDataset(ds.id, name.trim()); onClose(); }
    catch (e) { toast(`重命名失败：${e.message}`, 'error'); setSaving(false); }
  };
  return (
    <Modal
      title="重命名知识库"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn btn-primary" disabled={!name.trim() || saving} onClick={save}>保存</button>
        </>
      }
    >
      <Field label="新名称" required hint="改名后图标会按新名称自动重新匹配">
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} />
      </Field>
    </Modal>
  );
}

function DatasetCard({ ds }) {
  const { navigate, deleteDataset, toast } = useStore();
  const isViewer = api.getSavedUser()?.role === 'viewer';
  const [menu, setMenu] = useState(false);
  const [rename, setRename] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const menuRef = useClickOutside(() => setMenu(false));
  const cat = catInfo(ds.name);
  const [bg] = cat?.tint || ['#f8fafc', '#64748b'];
  const cfg = chunkerConfig(ds);
  const chunkSize = cfg.chunk_token_size ?? '—';
  const overlap = cfg.overlapped_percent != null ? Math.round(cfg.overlapped_percent * 100) : null;

  const doDelete = async () => {
    try { await deleteDataset(ds.id); }
    catch (e) { toast(`删除失败：${e.message}`, 'error'); }
  };

  return (
    <>
      <div
        className="ds-card"
        role="button"
        tabIndex={0}
        onClick={() => navigate('detail', { datasetId: ds.id })}
        onKeyDown={(e) => { if (e.key === 'Enter') navigate('detail', { datasetId: ds.id }); }}
        aria-label={`进入知识库 ${displayName(ds.name)}`}
      >
        <div className="ds-card-top">
          <div className="ds-icon" style={{ background: bg }}>{cat?.icon || '📚'}</div>
          <div>
            <div className="ds-name">{displayName(ds.name)}</div>
            <div className="ds-cat">{ds.language === 'Chinese' ? '中文' : ds.language} · {ds.document_count ?? 0} 份文档</div>
          </div>
          {!isViewer && (
            <div className="ds-menu" ref={menuRef} onClick={(e) => e.stopPropagation()}>
              <button className="btn btn-ghost btn-icon" onClick={() => setMenu((v) => !v)} aria-label="更多操作" aria-expanded={menu}>
                <Icon name="more" size={16} />
              </button>
              {menu && (
                <div className="menu-pop">
                  <button onClick={() => { setMenu(false); setRename(true); }}><Icon name="edit" size={14} />重命名</button>
                  <button className="danger" onClick={() => { setMenu(false); setConfirmDel(true); }}><Icon name="trash" size={14} />删除</button>
                </div>
              )}
            </div>
          )}
        </div>
        <div className="ds-stats">
          <div className="ds-stat"><b>{ds.document_count ?? 0}</b><span>文档</span></div>
          <div className="ds-stat"><b>{(ds.chunk_count ?? 0).toLocaleString()}</b><span>切片</span></div>
          <div className="ds-stat"><b>{chunkSize}{overlap != null ? ` / ${overlap}%` : ''}</b><span>切片 / 重叠</span></div>
        </div>
        <div className="ds-meta">
          <span className="model-tag"><Icon name="layers" size={12} />{shortModel(ds.embedding_model)}</span>
          <span>本地推理 · 数据不出内网 · 更新于 {fmtTs(ds.update_time)}</span>
        </div>
      </div>
      {rename && <RenameModal ds={ds} onClose={() => setRename(false)} />}
      {confirmDel && (
        <Confirm
          title="删除知识库"
          message={`确定删除「${displayName(ds.name)}」吗？该库下 ${ds.document_count ?? 0} 份文档与 ${ds.chunk_count ?? 0} 个切片将被永久移除，关联会话将无法继续检索此库。此操作不可恢复。`}
          onConfirm={doDelete}
          onClose={() => setConfirmDel(false)}
        />
      )}
    </>
  );
}

export default function DatasetsPage() {
  const {
    conn, datasets, categoryDatasets, legacyDatasets, showLegacy, setShowLegacy,
    datasetsLoading, datasetsError, loadDatasets, boot, navigate,
  } = useStore();
  const [q, setQ] = useState('');
  const [create, setCreate] = useState(false);
  const isViewer = api.getSavedUser()?.role === 'viewer';

  const visible = showLegacy ? [...categoryDatasets, ...legacyDatasets] : categoryDatasets;
  const filtered = useMemo(() => {
    const kw = q.trim().toLowerCase();
    return visible.filter((d) => displayName(d.name).toLowerCase().includes(kw) || d.name.toLowerCase().includes(kw));
  }, [visible, q]);

  const totalDocs = categoryDatasets.reduce((s, d) => s + (d.document_count || 0), 0);
  const totalChunks = categoryDatasets.reduce((s, d) => s + (d.chunk_count || 0), 0);

  if (conn.status !== 'ok') {
    return (
      <main className="page">
        <div className="card">
          {conn.status === 'checking'
            ? <Loading text="正在检测后端连接…" />
            : (
              <Empty
                icon="warn"
                title="后端未连接"
                desc="无法加载真实知识库数据。请确认薄代理已启动，或前往设置页配置服务地址与 API Key。"
                action={
                  <span style={{ display: 'flex', gap: 10, justifyContent: 'center' }}>
                    <button className="btn" onClick={boot}><Icon name="refresh" size={15} />重新检测</button>
                    <button className="btn btn-primary" onClick={() => navigate('settings')}>去配置连接</button>
                  </span>
                }
              />
            )}
        </div>
      </main>
    );
  }

  return (
    <main className="page">
      <div className="page-head">
        <div>
          <h1>知识库</h1>
          <div className="sub">构建可溯源的企业知识资产 · 128 token 精细切片 · 本地推理数据不出内网</div>
        </div>
        <div className="actions">
          <button className="btn" onClick={loadDatasets} disabled={datasetsLoading}>
            <Icon name="refresh" size={15} className={datasetsLoading ? 'spin' : ''} />刷新
          </button>
          {!isViewer && (
            <button className="btn btn-primary" onClick={() => setCreate(true)}>
              <Icon name="plus" size={15} />新建知识库
            </button>
          )}
        </div>
      </div>

      <div className="stat-grid">
        <div className="stat-card">
          <div className="stat-icon"><Icon name="database" size={17} /></div>
          <div className="stat-label">知识库</div>
          <div className="stat-value">{categoryDatasets.length}</div>
          <div className="stat-trend">名称自动匹配业务图标</div>
        </div>
        <div className="stat-card" style={{ '--tint': '#f0fdf4', '--icon': '#16a34a' }}>
          <div className="stat-icon"><Icon name="doc" size={17} /></div>
          <div className="stat-label">文档总量</div>
          <div className="stat-value">{totalDocs}</div>
          <div className="stat-trend">支持 PDF / Office / MD / HTML / 图片</div>
        </div>
        <div className="stat-card" style={{ '--tint': '#f5f3ff', '--icon': '#7c3aed' }}>
          <div className="stat-icon"><Icon name="layers" size={17} /></div>
          <div className="stat-label">切片总量</div>
          <div className="stat-value">{totalChunks.toLocaleString()}</div>
          <div className="stat-trend">平均 {totalDocs ? Math.round(totalChunks / totalDocs) : 0} 片/文档</div>
        </div>
        <div className="stat-card" style={{ '--tint': '#fffbeb', '--icon': '#d97706' }}>
          <div className="stat-icon"><Icon name="shield" size={17} /></div>
          <div className="stat-label">检索链路</div>
          <div className="stat-value" style={{ fontSize: 20 }}>本地推理</div>
          <div className="stat-trend">Embedding / Rerank 数据不出内网</div>
        </div>
      </div>

      {datasetsError && (
        <Banner type="amber" icon="warn" action={<button className="btn btn-sm" onClick={loadDatasets}>重试</button>}>
          知识库加载失败：{datasetsError}
        </Banner>
      )}

      <div className="toolbar">
        <SearchBox value={q} onChange={setQ} placeholder="按知识库名称搜索…" />
        <span className="muted" style={{ fontSize: 12.5 }}>共 {filtered.length} 个知识库</span>
        {legacyDatasets.length > 0 && (
          <button className="btn btn-sm btn-ghost" style={{ marginLeft: 'auto' }} onClick={() => setShowLegacy(!showLegacy)}>
            {showLegacy ? '隐藏历史实验库' : `显示历史实验库（${legacyDatasets.length}）`}
          </button>
        )}
      </div>

      {datasetsLoading && datasets.length === 0 ? (
        <div className="card"><Loading text="正在加载真实知识库…" /></div>
      ) : categoryDatasets.length === 0 && !datasetsLoading ? (
        <div className="card">
          <Empty
            icon="database"
            title="还没有知识库"
            desc="创建第一个知识库，上传文档后即可开始可溯源的智能问答"
            action={isViewer ? undefined : <button className="btn btn-primary" onClick={() => setCreate(true)}><Icon name="plus" size={15} />创建第一个知识库</button>}
          />
        </div>
      ) : filtered.length === 0 ? (
        <div className="card">
          <Empty icon="search" title="没有匹配的知识库" desc={`未找到名称包含「${q}」的知识库，换个关键词试试`} />
        </div>
      ) : (
        <div className="ds-grid">
          {filtered.map((ds) => <DatasetCard key={ds.id} ds={ds} />)}
        </div>
      )}

      {create && <CreateModal onClose={() => setCreate(false)} />}
    </main>
  );
}

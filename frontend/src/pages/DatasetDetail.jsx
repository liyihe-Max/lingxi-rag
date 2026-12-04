import React, { useState } from 'react';
import Icon from '../icons.jsx';
import * as api from '../api.js';
import { useStore } from '../store.jsx';
import { catInfo, displayName, shortModel, chunkerConfig, fmtTs } from '../lib.js';
import { Empty, Loading } from '../ui.jsx';
import DocsTab from './detail/DocsTab.jsx';
import ChunksTab from './detail/ChunksTab.jsx';
import SettingsTab from './detail/SettingsTab.jsx';

const TABS = [
  { id: 'docs', label: '文档', icon: 'doc' },
  { id: 'chunks', label: '切片', icon: 'layers' },
  { id: 'settings', label: '库设置', icon: 'settings' },
];

export default function DatasetDetailPage() {
  const { route, navigate, datasets, datasetsLoading, conn } = useStore();
  // 库设置仅管理员可见（2026-12-04 用户拍板）：非 admin 连 tab 都不显示
  const isAdmin = ['admin','developer'].includes(api.getSavedUser()?.role);
  const [tab, setTab] = useState(route.tab === 'settings' && !isAdmin ? 'docs' : (route.tab || 'docs'));
  const ds = datasets.find((d) => d.id === route.datasetId);

  if (!ds) {
    return (
      <main className="page">
        <div className="card">
          {conn.status === 'ok' && datasetsLoading ? (
            <Loading text="正在加载知识库…" />
          ) : (
            <Empty
              icon="database"
              title={conn.status === 'ok' ? '知识库不存在或已删除' : '后端未连接'}
              desc={conn.status === 'ok' ? '返回知识库列表查看其他知识库' : '请先在设置页配置连接后重试'}
              action={<button className="btn btn-primary" onClick={() => navigate(conn.status === 'ok' ? 'datasets' : 'settings')}>{conn.status === 'ok' ? '返回列表' : '去配置连接'}</button>}
            />
          )}
        </div>
      </main>
    );
  }

  const cat = catInfo(ds.name);
  const cfg = chunkerConfig(ds);
  const chunkSize = cfg.chunk_token_size ?? '—';
  const overlap = cfg.overlapped_percent != null ? Math.round(cfg.overlapped_percent * 100) : '—';

  return (
    <main className="page">
      <div className="breadcrumb">
        <button onClick={() => navigate('datasets')}>知识库</button>
        <span>/</span>
        <span style={{ color: 'var(--text)', fontWeight: 600 }}>{displayName(ds.name)}</span>
      </div>
      <div className="page-head">
        <div>
          <h1 style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 24 }}>{cat?.icon || '📚'}</span>{displayName(ds.name)}
          </h1>
          <div className="sub">
            {ds.language === 'Chinese' ? '中文' : ds.language} · {shortModel(ds.embedding_model)}（本地推理） · 切片 {chunkSize} token / 重叠 {overlap}% · 更新于 {fmtTs(ds.update_time)}
          </div>
        </div>
        <div className="actions">
          <button className="btn" onClick={() => navigate('chat')}><Icon name="chat" size={15} />去问答</button>
        </div>
      </div>

      <div className="tabs" role="tablist">
        {TABS.filter((t) => t.id !== 'settings' || isAdmin).map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            className={`tab${tab === t.id ? ' active' : ''}`}
            onClick={() => setTab(t.id)}
          >
            <Icon name={t.icon} size={15} />{t.label}
            {t.id === 'docs' && <span className="count">{ds.document_count ?? 0}</span>}
            {t.id === 'chunks' && <span className="count">{ds.chunk_count ?? 0}</span>}
          </button>
        ))}
      </div>

      {tab === 'docs' && <DocsTab ds={ds} />}
      {tab === 'chunks' && <ChunksTab ds={ds} />}
      {tab === 'settings' && isAdmin && <SettingsTab ds={ds} key={`${ds.id}_${ds.update_time}`} />}
    </main>
  );
}

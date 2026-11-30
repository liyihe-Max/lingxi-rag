import React, { useState } from 'react';
import Icon from './icons.jsx';
import { useStore } from './store.jsx';
import { Toasts, Banner } from './ui.jsx';
import DatasetsPage from './pages/Datasets.jsx';
import DatasetDetailPage from './pages/DatasetDetail.jsx';
import ChatPage from './pages/Chat.jsx';
import EvalPage from './pages/Eval.jsx';
import SettingsPage from './pages/Settings.jsx';

const NAV = [
  { id: 'datasets', label: '知识库', icon: 'database' },
  { id: 'chat', label: '智能问答', icon: 'chat' },
  { id: 'eval', label: '质量评测', icon: 'chart', badge: 'Pro' },
  { id: 'settings', label: '模型设置', icon: 'settings' },
];

const TITLES = { datasets: '知识库管理', detail: '知识库详情', chat: '智能问答', eval: '质量评测', settings: '模型设置' };

export default function App() {
  const { route, navigate, toasts, conn, boot, evalJob, evalTasks } = useStore();
  const evalQueueLeft = (evalTasks || []).filter((t) => t.status === 'queued').length;
  const [sideOpen, setSideOpen] = useState(false);
  const activeNav = route.page === 'detail' ? 'datasets' : route.page;

  const go = (id) => { navigate(id); setSideOpen(false); };

  const pill = conn.status === 'ok'
    ? { cls: 'live', text: '已连接后端' }
    : conn.status === 'checking'
      ? { cls: '', text: '连接检测中…' }
      : { cls: 'down', text: '后端未连接' };

  return (
    <div className="app">
      {sideOpen && <div className="sidebar-mask" onClick={() => setSideOpen(false)} />}
      <aside className={`sidebar${sideOpen ? ' open' : ''}`}>
        <div className="brand">
          <div className="brand-logo"><Icon name="logo" size={20} /></div>
          <div>
            <div className="brand-name">灵犀 RAG</div>
            <div className="brand-sub">企业级知识引擎</div>
          </div>
        </div>
        <nav className="nav" aria-label="主导航">
          <div className="nav-label">工作台</div>
          {NAV.map((n) => (
            <button
              key={n.id}
              className={`nav-item${activeNav === n.id ? ' active' : ''}`}
              onClick={() => go(n.id)}
              aria-current={activeNav === n.id ? 'page' : undefined}
            >
              <Icon name={n.icon} size={17} />
              {n.label}
              {n.badge && <span className="nav-badge">{n.badge}</span>}
            </button>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div className="upgrade-card">
            <h4><Icon name="spark" size={14} /> 本地推理 · 数据不出内网</h4>
            <p>Embedding 与 Rerank 均在内网本地运行，建库与检索数据不出内网。</p>
            <button onClick={() => go('settings')}>查看模型与连接</button>
          </div>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <button className="btn btn-ghost btn-icon mobile-menu-btn" onClick={() => setSideOpen(true)} aria-label="打开菜单">
            <Icon name="menu" size={18} />
          </button>
          <span className="topbar-title">{TITLES[route.page] || '灵犀 RAG'}</span>
          <div className="topbar-right">
            {evalJob && route.page !== 'eval' && (
              <button
                className={`demo-pill${evalJob.phase === 'done' ? ' live' : ''}`}
                style={{ cursor: 'pointer', border: '1px solid var(--border)' }}
                onClick={() => navigate('eval')}
                title="点击查看跑分任务"
              >
                {evalJob.phase === 'running'
                  ? <><span className="dot" />跑分 {evalJob.rows.length}/20{evalQueueLeft > 0 ? ` · 排队${evalQueueLeft}` : ''}</>
                  : evalJob.phase === 'done'
                    ? <><span className="dot" />跑分完成 {Math.round((evalJob.summary?.acc || 0) * 100)}%</>
                    : <><span className="dot" />跑分失败</>}
              </button>
            )}
            <span className={`demo-pill ${pill.cls}`} role="status">
              <span className="dot" />
              {pill.text}
            </span>
            <div className="avatar" title="管理员">管</div>
          </div>
        </header>

        {conn.status === 'down' && (
          <div style={{ padding: '16px 24px 0', maxWidth: 1280, width: '100%', margin: '0 auto' }}>
            <Banner
              type="amber"
              icon="warn"
              action={
                <span style={{ display: 'flex', gap: 8 }}>
                  <button className="btn btn-sm" onClick={boot}><Icon name="refresh" size={13} />重新检测</button>
                  <button className="btn btn-sm btn-primary" onClick={() => navigate('settings')}>去配置连接</button>
                </span>
              }
            >
              <b>后端未连接</b>：{conn.error || '无法访问后端代理'}。请确认后端服务可达，或在设置页配置服务地址与 API Key。页面不会显示模拟数据。
            </Banner>
          </div>
        )}

        {route.page === 'datasets' && <DatasetsPage />}
        {route.page === 'detail' && <DatasetDetailPage />}
        {route.page === 'chat' && <ChatPage />}
        {route.page === 'eval' && <EvalPage />}
        {route.page === 'settings' && <SettingsPage />}
      </div>

      <Toasts toasts={toasts} />
    </div>
  );
}

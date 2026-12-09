import React, { useEffect, useState } from 'react';
import Icon from '../icons.jsx';
import { useStore } from '../store.jsx';
import { API_BASE, shortModel, isLocalModel } from '../lib.js';
import { Field, Banner, Loading } from '../ui.jsx';
import * as api from '../api.js';
import UsersAdmin from './UsersAdmin.jsx';

const TYPE_LABEL = { chat: ['Chat', 'badge-blue'], embedding: ['Embedding', 'badge-green'], rerank: ['Rerank', 'badge-amber'] };

// P4 全局回答模型切换（2026-12-09 用户拍板）：公网/内网二选一，全库问答+增强同步；
// 评测类（出题/判分/复核/跑分）固定公网不受影响。
function AnswerModelCard() {
  const { config, loadConfig, toast } = useStore();
  const [switching, setSwitching] = useState(false);
  const cur = config?.answer_model || 'cloud';
  const models = config?.answer_models || {};
  const switchTo = async (v) => {
    if (v === cur || switching) return;
    setSwitching(true);
    try {
      await api.postConfig({ answer_model: v });
      await loadConfig();
      toast(v === 'local' ? '已切换到内网回答模型（全库问答同步生效）' : '已切换到公网回答模型', 'success');
    } catch (e) {
      toast(`切换失败：${e.message}`, 'error');
    } finally {
      setSwitching(false);
    }
  };
  const OPTS = [
    { v: 'cloud', title: '公网模型', desc: 'DeepSeek-V3.1（硅基流动）· 准确率基准', icon: 'link' },
    { v: 'local', title: '内网模型', desc: 'qwen3-8b-nothink（92 本地）· 数据不出内网 · 零调用成本', icon: 'shield' },
  ];
  return (
    <div className="card card-pad" style={{ marginBottom: 16 }}>
      <h3 className="card-title"><Icon name="bolt" size={16} />回答模型（全局）</h3>
      <p className="card-sub">切换后所有会话问答与增强链路同步生效；质量评测（出题/判分/复核/跑分）固定用公网模型保证准确</p>
      <div className="answer-model-opts">
        {OPTS.map((o) => (
          <button key={o.v} className={`answer-model-opt${cur === o.v ? ' active' : ''}`} onClick={() => switchTo(o.v)} disabled={switching}>
            <Icon name={o.icon} size={16} />
            <span className="answer-model-title">{o.title}</span>
            <span className="answer-model-desc">{o.desc}</span>
            {cur === o.v && <span className="answer-model-check"><Icon name="check" size={13} />使用中</span>}
          </button>
        ))}
      </div>
      <p className="muted" style={{ fontSize: 11.5, marginTop: 8 }}>
        当前：{cur === 'local' ? (models.local || '内网') : (models.cloud || '公网')}
      </p>
    </div>
  );
}

export default function SettingsPage() {
  const { conn, config, saveConfig, loadConfig, testConnection, models, loadModels, toast, boot } = useStore();
  const [baseUrl, setBaseUrl] = useState(API_BASE);
  const [apiKey, setApiKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [testResult, setTestResult] = useState(null); // { ok, status, error, ms }
  const [modelsLoading, setModelsLoading] = useState(false);

  useEffect(() => {
    // 服务端存的 base_url 可能是内网/回环地址（浏览器预览不可达），不用它覆盖公网默认值
    const u = config?.base_url || '';
    if (u && !/127\.0\.0\.1|localhost|192\.168\.|10\.\d|172\.(1[6-9]|2\d|3[01])\./.test(u)) setBaseUrl(u);
  }, [config?.base_url]);

  useEffect(() => {
    if (conn.status === 'ok' && models.length === 0) {
      setModelsLoading(true);
      loadModels().finally(() => setModelsLoading(false));
    }
  }, [conn.status]); // eslint-disable-line

  const masked = config?.api_key_masked || '';
  const hasKey = !!config?.has_key;
  // 仅当用户真的改过地址时才随请求提交，避免把公网隧道地址写回服务端配置
  const urlChanged = baseUrl.trim() && baseUrl.trim() !== API_BASE && baseUrl.trim() !== config?.base_url;

  const save = async () => {
    setSaving(true);
    try {
      // 不做空值拦截：即使都没填也发 POST /rag/config，由后端决定返回什么
      const body = {};
      if (urlChanged) body.base_url = baseUrl.trim();
      if (apiKey.trim()) body.api_key = apiKey.trim();
      await saveConfig(body);
      setApiKey('');
      setTestResult(null);
    } catch (e) {
      toast(`保存失败：${e.message}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setTesting(true);
    setTestResult(null);
    const t0 = performance.now();
    try {
      // 可带当前表单里未保存的 url/key 做临时测试（不落盘）；为空则测已存配置，同样真实发请求
      const temp = {};
      if (urlChanged) temp.base_url = baseUrl.trim();
      if (apiKey.trim()) temp.api_key = apiKey.trim();
      const r = await testConnection(temp);
      setTestResult({ ...r, ms: Math.round(performance.now() - t0) });
    } catch (e) {
      setTestResult({ ok: false, error: e.message, ms: Math.round(performance.now() - t0) });
    } finally {
      setTesting(false);
    }
  };

  const refreshConfig = async () => {
    setRefreshing(true);
    try {
      const c = await loadConfig();
      if (c) toast('配置回显已刷新');
      else toast('刷新失败：无法读取服务端配置，请检查后端连接', 'error');
    } finally {
      setRefreshing(false);
    }
  };

  const reloadModels = async () => {
    setModelsLoading(true);
    await loadModels();
    setModelsLoading(false);
  };

  return (
    <main className="page">
      <div className="page-head">
        <div>
          <h1>模型设置</h1>
          <div className="sub">后端连接配置 + 模型清单只读展示 · 密钥保存在服务端，前端仅显示掩码</div>
        </div>
        <div className="actions">
          <button className="btn" onClick={boot}><Icon name="refresh" size={15} />重新检测连接</button>
        </div>
      </div>

      {conn.status === 'down' && (
        <Banner type="amber" icon="warn">
          <b>后端未连接</b>：{conn.error || '无法访问薄代理'}。请确认代理已启动（默认 {API_BASE}），保存正确配置后页面会自动恢复。
        </Banner>
      )}

      <div className="settings-grid">
        <div>
          <div className="card card-pad" style={{ marginBottom: 16 }}>
            <h3 className="card-title"><Icon name="link" size={16} />后端连接</h3>
            <p className="card-sub">配置保存到服务端配置文件；完整 Key 只存服务端，前端任何请求响应都拿不到完整 Key</p>
            <Field label="服务地址 Base URL" hint={`后端薄代理（公网 HTTPS），路径与 RAGFlow 官方 API 一致，默认 ${API_BASE}`}>
              <input className="input mono" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder={API_BASE} />
            </Field>
            <Field label="API Key" hint={hasKey ? `已配置（服务端掩码）：${masked} · 在下方输入新 Key 后点保存即可替换；留空保存则保持原 Key` : '尚未配置：填写后点保存，Key 将写入服务端'}>
              <input
                className="input mono"
                type="text"
                value={apiKey}
                placeholder={hasKey ? masked : '输入 API Key'}
                autoComplete="off"
                onChange={(e) => setApiKey(e.target.value)}
                aria-label="API Key"
              />
            </Field>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <button className="btn btn-primary" onClick={save} disabled={saving}>
                {saving ? <Icon name="refresh" size={14} className="spin" /> : <Icon name="check" size={14} />}保存
              </button>
              <button className="btn" onClick={test} disabled={testing}>
                {testing ? <><Icon name="refresh" size={14} className="spin" />测试中…</> : <><Icon name="bolt" size={14} />测试连接</>}
              </button>
              <button className="btn btn-ghost btn-sm" onClick={refreshConfig} disabled={refreshing}>
                <Icon name="refresh" size={13} className={refreshing ? 'spin' : ''} />刷新回显
              </button>
              {testResult && (
                testResult.ok
                  ? <span className="test-result ok"><Icon name="check" size={14} />连接成功 · HTTP {testResult.status} · {testResult.ms} ms</span>
                  : <span className="test-result fail"><Icon name="warn" size={14} />{testResult.error || `失败（HTTP ${testResult.status ?? '—'}）`}</span>
              )}
            </div>
            {testResult && !testResult.ok && (
              <div style={{ marginTop: 8 }}>
                <Banner type="amber" icon="warn">{testResult.error || '连接测试失败，请检查服务地址与 API Key'}</Banner>
              </div>
            )}
          </div>

          <AnswerModelCard />

          <div className="card card-pad">
            <h3 className="card-title"><Icon name="shield" size={16} />安全说明</h3>
            <p className="card-sub" style={{ margin: 0, lineHeight: 1.8 }}>
              · API Key 保存在服务端配置文件，前端仅显示掩码（前 5 位 + * + 后 5 位）<br />
              · 业务请求不带鉴权头，由代理在服务端注入 Key<br />
              · Embedding 与 Rerank 均为内网本地推理，建库与检索数据不出内网
            </p>
          </div>
        </div>

        <div>
          <div className="card card-pad" style={{ marginBottom: 16 }}>
            <h3 className="card-title">
              <Icon name="layers" size={16} />模型清单（只读）
              <button className="btn btn-sm btn-ghost" style={{ marginLeft: 'auto' }} onClick={reloadModels} disabled={modelsLoading}>
                <Icon name="refresh" size={13} className={modelsLoading ? 'spin' : ''} />刷新
              </button>
            </h3>
            <p className="card-sub">检索链路本地推理，建库与检索数据不出内网（实测属实）</p>
            {conn.status !== 'ok' ? (
              <p className="muted" style={{ fontSize: 13 }}>后端未连接，无法加载模型清单。</p>
            ) : modelsLoading && models.length === 0 ? (
              <Loading text="正在加载模型清单…" />
            ) : models.length === 0 ? (
              <p className="muted" style={{ fontSize: 13 }}>暂无模型数据，点击刷新重试。</p>
            ) : (
              models.map((m) => {
                const type = Array.isArray(m.model_type) ? m.model_type[0] : m.model_type;
                const [label, cls] = TYPE_LABEL[type] || [type || '模型', 'badge-gray'];
                const local = isLocalModel(m);
                return (
                  <div key={m.name} className="model-row">
                    <span className={`m-type badge ${cls}`}>{label}</span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div className="mono" style={{ fontWeight: 600, wordBreak: 'break-all' }}>{shortModel(m.name)}</div>
                      <div className="muted" style={{ fontSize: 11.5 }}>实例 {m.instance_name || '—'} · 状态 {m.instance_status || '—'}</div>
                    </div>
                    <span className={`badge ${local ? 'badge-green' : 'badge-gray'}`}>{local ? '内网' : '云端'}</span>
                  </div>
                );
              })
            )}
          </div>

          <div className="card card-pad">
            <h3 className="card-title"><Icon name="info" size={16} />默认检索参数</h3>
            <p className="card-sub" style={{ margin: 0, lineHeight: 1.9 }}>
              · top_n：原生链路 = <b>20</b> · 检索增强链路 = <b>8</b>（2026-12-09 内网精喂实测）· 相似度阈值 = <b>0</b> · 关键词权重 = <b>0.7</b><br />
              · 切片：<b>128 token / 0 重叠</b>（实测最优，加重叠会降分）<br />
              · 生成模型：跟随上方「回答模型」全局开关（云端 DeepSeek-V3.1 / 内网 qwen3-8b-nothink）
            </p>
          </div>
        </div>
      </div>

      {/* P2-8：用户与权限（仅管理员可见；后端同样强制 admin 校验） */}
      {['admin','developer'].includes(api.getSavedUser()?.role) && <UsersAdmin />}
    </main>
  );
}

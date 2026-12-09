import React, { useEffect, useMemo, useState } from 'react';
import Icon from '../icons.jsx';
import { useStore } from '../store.jsx';
import { shortModel } from '../lib.js';
import { Empty, Loading } from '../ui.jsx';
import * as api from '../api.js';

// 用途中文标签 + 配色（与既有 badge 色系一致）
const PURPOSE = {
  answer: { label: '回答生成', color: '#2563eb', soft: '#eff6ff' },
  rewrite: { label: '查询改写', color: '#7c3aed', soft: '#f5f3ff' },
  grade: { label: '语义判分', color: '#0891b2', soft: '#ecfeff' },
  gen: { label: '自动出题', color: '#16a34a', soft: '#f0fdf4' },
  review_blind: { label: '双盲复核', color: '#ca8a04', soft: '#fefce8' },
  review_judge: { label: '复核裁判', color: '#ea580c', soft: '#fff7ed' },
  ocr: { label: '视觉 OCR', color: '#db2777', soft: '#fdf2f8' },
  bailian: { label: '百炼调用', color: '#64748b', soft: '#f8fafc' },
};
const pinfo = (p) => PURPOSE[p] || { label: p || '其他', color: '#64748b', soft: '#f8fafc' };
const fmtMoney = (n) => `¥${(Number(n) || 0).toFixed(4)}`;
const fmtInt = (n) => (Number(n) || 0).toLocaleString('zh-CN');
const fmtMs = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`);

// 轻量 SVG 面积趋势图（不引第三方图表库，保持 bundle 小）
function TrendChart({ daily }) {
  const W = 720, H = 180, PAD = { l: 44, r: 12, t: 14, b: 26 };
  const pts = daily || [];
  const max = Math.max(0.0001, ...pts.map((d) => d.cost));
  const iw = W - PAD.l - PAD.r, ih = H - PAD.t - PAD.b;
  const x = (i) => PAD.l + (pts.length <= 1 ? iw / 2 : (i / (pts.length - 1)) * iw);
  const y = (v) => PAD.t + ih - (v / max) * ih;
  const line = pts.map((d, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(d.cost).toFixed(1)}`).join(' ');
  const area = pts.length ? `${line} L${x(pts.length - 1).toFixed(1)},${(PAD.t + ih).toFixed(1)} L${x(0).toFixed(1)},${(PAD.t + ih).toFixed(1)} Z` : '';
  const ticks = [0, 0.5, 1].map((t) => ({ v: max * t, y: y(max * t) }));
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="cost-trend" role="img" aria-label="每日成本趋势">
      <defs>
        <linearGradient id="costArea" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#2563eb" stopOpacity="0.22" />
          <stop offset="100%" stopColor="#2563eb" stopOpacity="0.02" />
        </linearGradient>
      </defs>
      {ticks.map((t, i) => (
        <g key={i}>
          <line x1={PAD.l} x2={W - PAD.r} y1={t.y} y2={t.y} stroke="#e2e8f0" strokeDasharray="3 4" />
          <text x={PAD.l - 6} y={t.y + 4} textAnchor="end" fontSize="10" fill="#94a3b8">¥{t.v.toFixed(2)}</text>
        </g>
      ))}
      {area && <path d={area} fill="url(#costArea)" />}
      {pts.length > 0 && <path d={line} fill="none" stroke="#2563eb" strokeWidth="2" strokeLinejoin="round" />}
      {pts.map((d, i) => (
        <g key={d.day}>
          <circle cx={x(i)} cy={y(d.cost)} r="3" fill="#fff" stroke="#2563eb" strokeWidth="2">
            <title>{`${d.day} · ${fmtMoney(d.cost)} · ${d.calls}次`}</title>
          </circle>
          {(i === 0 || i === pts.length - 1 || pts.length <= 8) && (
            <text x={x(i)} y={H - 8} textAnchor="middle" fontSize="10" fill="#94a3b8">{d.day.slice(5)}</text>
          )}
        </g>
      ))}
      {pts.length === 0 && <text x={W / 2} y={H / 2} textAnchor="middle" fontSize="12" fill="#94a3b8">暂无调用记录</text>}
    </svg>
  );
}

// 水平占比条
function ShareBar({ rows, total, colorOf, labelOf, valueOf }) {
  return (
    <div className="cost-share">
      {rows.map((r) => {
        const v = valueOf(r);
        const pct = total > 0 ? (v / total) * 100 : 0;
        return (
          <div className="cost-share-row" key={labelOf(r)}>
            <div className="cost-share-head">
              <span className="cost-share-label">{labelOf(r)}</span>
              <span className="cost-share-val">{fmtMoney(v)} · {pct.toFixed(1)}%</span>
            </div>
            <div className="cost-share-track">
              <div className="cost-share-fill" style={{ width: `${Math.max(1.5, pct)}%`, background: colorOf(r) }} />
            </div>
          </div>
        );
      })}
      {rows.length === 0 && <div className="cost-share-empty">暂无数据</div>}
    </div>
  );
}

export default function CostPage() {
  const { toast } = useStore();
  const [days, setDays] = useState(30);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);

  const load = async (d = days) => {
    setLoading(true);
    try {
      const r = await api.llmStats(d);
      setData(r);
    } catch (e) {
      toast(`加载成本数据失败：${e.message}`, 'error');
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(days); }, [days]); // eslint-disable-line

  const ov = data?.overview || {};
  const cache = data?.cache || {};
  const hitRate = cache.lookup > 0 ? (cache.hit / cache.lookup) * 100 : 0;
  const pricing = data?.pricing || { models: {} };
  // 角色口径（2026-12-09）：developer 全量账可编辑价格；admin 仅非评测账、价格只读
  const canEdit = !!data?.can_edit_pricing;
  const nonEval = data?.scope === 'non_eval';

  const startEdit = () => {
    setDraft(JSON.parse(JSON.stringify(pricing)));
    setEditing(true);
  };
  const saveEdit = async () => {
    setSaving(true);
    try {
      await api.setPricing({ models: draft.models, daily_alert_cny: draft.daily_alert_cny });
      toast('价格表已保存，即时生效', 'success');
      setEditing(false);
      load(days);
    } catch (e) {
      toast(`保存失败：${e.message}`, 'error');
    } finally {
      setSaving(false);
    }
  };
  const setModelField = (mid, field, val) => {
    setDraft((p) => ({ ...p, models: { ...p.models, [mid]: { ...p.models[mid], [field]: val } } }));
  };

  const modelRows = useMemo(() => data?.by_model || [], [data]);
  const purposeRows = useMemo(() => data?.by_purpose || [], [data]);
  const totalCost = ov.cost || 0;

  return (
    <div className="cost-page">
      {/* 头部 */}
      <div className="cost-head">
        <div>
          <h2 className="cost-title"><Icon name="chart" size={20} /> 调用追踪 · 成本看板</h2>
          <p className="cost-sub">每次 LLM 调用的 token / 成本 / 耗时全记录。百炼取 API 真实用量可对账；引擎生成无 usage 返回，按字符估算（标 <span className="cost-est-tag">估</span>）。{nonEval && <span className="cost-scope-tag">管理员视角：不含质量评测产生的调用</span>}</p>
        </div>
        <div className="cost-head-actions">
          <select className="input cost-days" value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="统计范围">
            <option value={7}>近 7 天</option>
            <option value={30}>近 30 天</option>
            <option value={90}>近 90 天</option>
          </select>
          <button className="btn" onClick={() => load(days)} disabled={loading}><Icon name="refresh" size={14} /> 刷新</button>
        </div>
      </div>

      {loading && !data ? <Loading /> : !data ? <Empty icon="chart" title="暂无数据" desc="发起一次问答或出题后这里就有记录" /> : (
        <>
          {/* 告警条 */}
          {ov.alert && (
            <div className="cost-alert">
              <Icon name="warn" size={16} />
              <span>今日估算花费 <b>{fmtMoney(ov.today_cost)}</b> 已达告警阈值 {fmtMoney(ov.daily_alert_cny)}。百炼余额无查询接口，请前往控制台核对。</span>
            </div>
          )}

          {/* 概览卡 */}
          <div className="cost-cards">
            <div className="cost-card cost-card-primary">
              <div className="cost-card-label">累计成本（{days}天）</div>
              <div className="cost-card-value">{fmtMoney(totalCost)}</div>
              <div className="cost-card-foot">今日 {fmtMoney(ov.today_cost)}</div>
            </div>
            <div className="cost-card">
              <div className="cost-card-label">调用次数</div>
              <div className="cost-card-value">{fmtInt(ov.calls)}</div>
              <div className="cost-card-foot">估算 {fmtInt(ov.estimated_calls)} 次</div>
            </div>
            <div className="cost-card">
              <div className="cost-card-label">Token 用量</div>
              <div className="cost-card-value">{fmtInt((ov.tin || 0) + (ov.tout || 0))}</div>
              <div className="cost-card-foot">入 {fmtInt(ov.tin)} · 出 {fmtInt(ov.tout)}</div>
            </div>
            <div className="cost-card">
              <div className="cost-card-label">P90 耗时</div>
              <div className="cost-card-value">{fmtMs(ov.p90_ms)}</div>
              <div className="cost-card-foot">单次调用</div>
            </div>
            <div className="cost-card cost-card-cache">
              <div className="cost-card-label">缓存命中率</div>
              <div className="cost-card-value">{hitRate.toFixed(1)}%</div>
              <div className="cost-card-foot">命中 {fmtInt(cache.hit)} / 查 {fmtInt(cache.lookup)}</div>
            </div>
          </div>

          {/* 趋势 + 分布 */}
          <div className="cost-grid">
            <div className="card cost-panel">
              <div className="cost-panel-head"><h3>每日成本趋势</h3><span className="cost-panel-note">¥ / 天</span></div>
              <TrendChart daily={data.daily} />
            </div>
            <div className="card cost-panel">
              <div className="cost-panel-head"><h3>按用途分布</h3><span className="cost-panel-note">成本占比</span></div>
              <ShareBar rows={purposeRows} total={totalCost}
                colorOf={(r) => pinfo(r.purpose).color}
                labelOf={(r) => pinfo(r.purpose).label}
                valueOf={(r) => r.cost} />
            </div>
          </div>

          <div className="card cost-panel">
            <div className="cost-panel-head"><h3>按模型分布</h3><span className="cost-panel-note">成本 / token / 调用数</span></div>
            <div className="cost-table-wrap">
              <table className="cost-table">
                <thead><tr><th>模型</th><th>调用</th><th>输入 token</th><th>输出 token</th><th>成本</th><th>占比</th></tr></thead>
                <tbody>
                  {modelRows.map((m) => (
                    <tr key={m.model}>
                      <td><span className="cost-model">{shortModel(m.model)}</span></td>
                      <td>{fmtInt(m.calls)}</td>
                      <td>{fmtInt(m.tin)}</td>
                      <td>{fmtInt(m.tout)}</td>
                      <td className="cost-money">{fmtMoney(m.cost)}</td>
                      <td>
                        <div className="cost-mini-track"><div className="cost-mini-fill" style={{ width: `${totalCost > 0 ? Math.max(2, (m.cost / totalCost) * 100) : 0}%` }} /></div>
                      </td>
                    </tr>
                  ))}
                  {modelRows.length === 0 && <tr><td colSpan={6} className="cost-share-empty">暂无数据</td></tr>}
                </tbody>
              </table>
            </div>
          </div>

          {/* 价格表 */}
          <div className="card cost-panel">
            <div className="cost-panel-head">
              <h3>模型价格表</h3>
              <div className="cost-panel-actions">
                <span className="cost-panel-note">¥ / 百万 token · 折扣手动维护（百炼无实时折扣接口）</span>
                {!canEdit ? <span className="cost-readonly-tag">只读</span>
                  : !editing ? <button className="btn btn-sm" onClick={startEdit}><Icon name="edit" size={13} /> 编辑</button>
                  : <><button className="btn btn-sm" onClick={() => setEditing(false)} disabled={saving}>取消</button>
                    <button className="btn btn-sm btn-primary" onClick={saveEdit} disabled={saving}>{saving ? '保存中…' : '保存'}</button></>}
              </div>
            </div>
            <div className="cost-table-wrap">
              <table className="cost-table">
                <thead><tr><th>模型</th><th>输入</th><th>输出</th><th>缓存命中输入</th><th>折扣</th><th>计费</th></tr></thead>
                <tbody>
                  {Object.entries(editing ? draft.models : pricing.models).map(([mid, m]) => (
                    <tr key={mid}>
                      <td><span className="cost-model">{m.label || shortModel(mid)}</span></td>
                      {['input', 'output', 'cached_input', 'discount'].map((f) => (
                        <td key={f}>
                          {editing
                            ? <input className="input cost-price-input" type="number" step="0.1" min="0"
                                value={draft.models[mid][f] ?? 0}
                                onChange={(e) => setModelField(mid, f, Number(e.target.value))} />
                            : <span>{f === 'discount' ? `${(m[f] ?? 1) * 10}折` : `¥${m[f] ?? 0}`}</span>}
                        </td>
                      ))}
                      <td><span className={`cost-billing ${m.billing === 'token_plan' ? 'plan' : 'pay'}`}>{m.billing === 'token_plan' ? '订阅套餐' : '按量付费'}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {editing && (
              <div className="cost-alert-field">
                <label>当日花费告警阈值（¥）</label>
                <input className="input cost-price-input" type="number" step="1" min="0"
                  value={draft.daily_alert_cny ?? 20}
                  onChange={(e) => setDraft((p) => ({ ...p, daily_alert_cny: Number(e.target.value) }))} />
              </div>
            )}
          </div>

          {/* 最近调用明细 */}
          <div className="card cost-panel">
            <div className="cost-panel-head"><h3>最近调用</h3><span className="cost-panel-note">最新 200 条</span></div>
            <div className="cost-table-wrap cost-recent-wrap">
              <table className="cost-table">
                <thead><tr><th>时间</th><th>用途</th><th>模型</th><th>入/出 token</th><th>耗时</th><th>成本</th><th>口径</th><th>状态</th></tr></thead>
                <tbody>
                  {(data.recent || []).map((r, i) => {
                    const pi = pinfo(r.purpose);
                    return (
                      <tr key={i}>
                        <td className="cost-time">{new Date(r.ts * 1000).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })}</td>
                        <td><span className="cost-purpose" style={{ color: pi.color, background: pi.soft }}>{pi.label}</span></td>
                        <td><span className="cost-model">{shortModel(r.model)}</span></td>
                        <td>{fmtInt(r.tin)} / {fmtInt(r.tout)}</td>
                        <td>{fmtMs(r.ms)}</td>
                        <td className="cost-money">{fmtMoney(r.cost)}</td>
                        <td>{r.estimated ? <span className="cost-est-tag">估</span> : <span className="cost-real-tag">实</span>}</td>
                        <td>{r.ok ? <span className="cost-ok">✓</span> : <span className="cost-fail">✕</span>}</td>
                      </tr>
                    );
                  })}
                  {(data.recent || []).length === 0 && <tr><td colSpan={8} className="cost-share-empty">暂无调用</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

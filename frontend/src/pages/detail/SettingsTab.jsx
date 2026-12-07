import React, { useState } from 'react';
import Icon from '../../icons.jsx';
import { useStore } from '../../store.jsx';
import { chunkerConfig, buildParserConfig, shortModel } from '../../lib.js';
import { Field, Banner } from '../../ui.jsx';
import * as api from '../../api.js';

export default function SettingsTab({ ds }) {
  const { saveDatasetSettings, toast } = useStore();
  const isViewer = api.getSavedUser()?.role === 'viewer';
  const cfg = chunkerConfig(ds);
  const [form, setForm] = useState({
    chunkTokenSize: cfg.chunk_token_size ?? 128,
    overlappedPercent: cfg.overlapped_percent ?? 0,
    similarityThreshold: ds.similarity_threshold ?? 0,
  });
  const [saving, setSaving] = useState(false);
  const set = (k, v) => setForm((p) => ({ ...p, [k]: v }));
  const chunkChanged = form.chunkTokenSize !== (cfg.chunk_token_size ?? 128) || form.overlappedPercent !== (cfg.overlapped_percent ?? 0);

  const save = async () => {
    setSaving(true);
    toast('正在保存库设置…');
    try {
      await saveDatasetSettings(ds.id, {
        parser_config: buildParserConfig(form.chunkTokenSize, form.overlappedPercent),
        similarity_threshold: form.similarityThreshold,
      });
      if (chunkChanged) toast('切片参数已保存：需对文档重新解析后才生效', 'success');
    } catch (e) {
      toast(`保存失败：${e.message}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="settings-grid">
      <div className="card card-pad">
        <h3 className="card-title"><Icon name="layers" size={16} />切片参数</h3>
        <p className="card-sub">决定文档如何被切分为检索单元（parser_config 嵌套配置）</p>
        {chunkChanged && (
          <Banner type="amber" icon="warn">
            切片参数已修改：<b>需对文档重新解析后才生效</b>，旧切片不会自动更新。
          </Banner>
        )}
        <div className="hint" style={{ marginBottom: 10 }}>此处参数是库默认（供「通用固定切片」的文件用）。每份文档的解析模板在<b>上传时的「解析方案」表</b>里自动分配，也可在评测体检里按建议重入库。</div>
        <div className="field-row">
          <Field label="切片大小 chunk_token_size" hint="实测推荐 128（答案正确率最优）；仅对通用固定切片的文件生效">
            <input className="input" type="number" min={32} max={2048} value={form.chunkTokenSize}
              onChange={(e) => set('chunkTokenSize', Math.max(32, Math.min(2048, Number(e.target.value) || 128)))} />
          </Field>
          <Field label="重叠比例 overlapped_percent" hint="实测推荐 0：加重叠会因重复切片挤占检索席位而降分">
            <div className="range-row">
              <input type="range" min={0} max={0.9} step={0.05} value={form.overlappedPercent}
                onChange={(e) => set('overlappedPercent', Number(e.target.value))} aria-label="重叠比例" />
              <span className="range-val">{Math.round(form.overlappedPercent * 100)}%</span>
            </div>
          </Field>
        </div>

        <div className="section-title">模型与语言（只读）</div>
        <div className="toggle-row">
          <div className="tr-text"><b>Embedding 模型</b><span className="mono">{shortModel(ds.embedding_model)} · 本地推理，数据不出内网</span></div>
          <span className="badge badge-green">本地</span>
        </div>
        <div className="toggle-row">
          <div className="tr-text"><b>语言</b><span>{ds.language}（建库固定 Chinese，保证兜底回答为中文）</span></div>
          <span className="badge badge-gray">固定</span>
        </div>
        <div className="toggle-row">
          <div className="tr-text"><b>库默认解析器</b><span className="mono">{ds.parser_id || 'general'}（逐份文档的模板以上传时自动分配为准）</span></div>
          <span className="badge badge-gray">自动分配</span>
        </div>
      </div>

      <div>
        <div className="card card-pad" style={{ marginBottom: 16 }}>
          <h3 className="card-title"><Icon name="search" size={16} />检索默认值</h3>
          <p className="card-sub">会话级默认：top_n=20 · 阈值 0 · 关键词权重 0.7（参数调优最终结论）</p>
          <Field label={`相似度阈值 similarity_threshold：${Number(form.similarityThreshold).toFixed(2)}`} hint="低于阈值的切片将被过滤，0 表示不过滤（实测推荐）">
            <input type="range" min={0} max={1} step={0.05} value={form.similarityThreshold}
              onChange={(e) => set('similarityThreshold', Number(e.target.value))} style={{ width: '100%', accentColor: 'var(--primary)' }} aria-label="相似度阈值" />
          </Field>
          <div className="toggle-row">
            <div className="tr-text"><b>top_n = 20</b><span>每次检索返回的最大切片数（会话级配置）</span></div>
            <span className="badge badge-blue">实测最优</span>
          </div>
          <div className="toggle-row">
            <div className="tr-text"><b>关键词权重 = 0.7</b><span>混合检索中关键词得分占比（会话级配置）</span></div>
            <span className="badge badge-blue">实测最优</span>
          </div>
        </div>

        <div className="card card-pad">
          <h3 className="card-title"><Icon name="shield" size={16} />元数据字段</h3>
          <p className="card-sub">待知识库品类确定后再启用</p>
          <div className="table-wrap" style={{ boxShadow: 'none' }}>
            <table className="data" style={{ minWidth: 0 }}>
              <thead><tr><th>字段</th><th>说明</th><th>状态</th></tr></thead>
              <tbody>
                <tr><td className="mono">region</td><td className="muted">地域</td><td><span className="badge badge-gray">待启用</span></td></tr>
                <tr><td className="mono">is_old</td><td className="muted">是否旧版</td><td><span className="badge badge-gray">待启用</span></td></tr>
              </tbody>
            </table>
          </div>
        </div>

        {!isViewer && (
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 16, gap: 10 }}>
            <button className="btn btn-primary" onClick={save} disabled={saving}>
              {saving ? <Icon name="refresh" size={15} className="spin" /> : <Icon name="check" size={15} />}保存设置
            </button>
          </div>
        )}
        {isViewer && (
          <p className="muted" style={{ fontSize: 12.5, marginTop: 14 }}>当前账号为只读，库设置仅可查看。</p>
        )}
      </div>
    </div>
  );
}

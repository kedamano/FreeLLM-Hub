import { useState } from 'react';
import { useIPC, getFreellmApi } from '../hooks/useIPC';
import { ErrorState, LoadingState, EmptyState } from '../components/ErrorBoundary';
import PageHeader from '../components/PageHeader';
import type { RoutingGroupView } from '../../../shared/types/observability.js';

const MODES: Array<{ id: string; label: string; hint: string }> = [
  { id: 'smart', label: '智能', hint: '在仍有额度的成员里，选额度窗口最快重置的那个' },
  { id: 'order', label: '顺序', hint: '严格按列表顺序，前面的成员不可用才滑向下一个' },
  { id: 'rotate', label: '轮询', hint: '逐次轮换，同一会话锁定在同一成员（利于提示缓存）' },
  { id: 'usage', label: '均衡', hint: '把请求分给当前用量最少的成员' },
  { id: 'pace', label: '续航', hint: '选额度窗口重置最晚、剩余时间最长的成员' },
  {
    id: 'weighted',
    label: '加权',
    hint: '按权重随机：权重越高被选中的概率越大，成员可写成 provider/model#权重（默认 1）',
  },
];

function modeLabel(mode: string): string {
  return MODES.find((m) => m.id === mode)?.label ?? mode;
}

function modeHint(mode: string): string {
  return MODES.find((m) => m.id === mode)?.hint ?? '';
}

/**
 * Magpie-style routing groups.
 *
 * A group is a named list of `provider/model` members plus one selection mode. Clients
 * send `group/<name>` as the OpenAI `model` and the gateway picks a concrete member per
 * the mode — so a project can point at one stable id while the free pool behind it rotates.
 */
export default function RoutingPage() {
  const { data: groups, loading, error, refetch } = useIPC<RoutingGroupView[]>(async () => {
    const api = getFreellmApi();
    if (!api) return [];
    return api.routing.list();
  }, []);

  const [name, setName] = useState('');
  const [mode, setMode] = useState('smart');
  const [members, setMembers] = useState('');
  const [proxy, setProxy] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: 'ok' | 'err' } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);

  const parsedMembers = members
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  const resetForm = () => {
    setName('');
    setMode('smart');
    setMembers('');
    setProxy('');
    setEditing(null);
  };

  const submit = async () => {
    if (!name.trim()) {
      setMessage({ text: '请输入路由组名称', tone: 'err' });
      return;
    }
    if (parsedMembers.length === 0) {
      setMessage({ text: '至少填写一个成员（provider/model）', tone: 'err' });
      return;
    }
    setBusy(true);
    const api = getFreellmApi();
    let result: { ok: boolean; error?: string } = { ok: false, error: '不可用' };
    if (api) {
      result = editing
        ? await api.routing.update(editing, { mode, members: parsedMembers, proxy })
        : await api.routing.create({ name: name.trim(), mode, members: parsedMembers, proxy });
    }
    setBusy(false);
    if (result.ok) {
      setMessage({ text: editing ? '路由组已更新' : '路由组已创建', tone: 'ok' });
      resetForm();
      void refetch();
    } else {
      setMessage({ text: result.error ?? '保存失败', tone: 'err' });
    }
  };

  const startEdit = (group: RoutingGroupView) => {
    setEditing(group.name);
    setName(group.name);
    setMode(group.mode);
    setMembers(group.members.join('\n'));
    setProxy(group.proxy ?? '');
    setMessage(null);
  };

  const remove = async (group: RoutingGroupView) => {
    if (!window.confirm(`确定删除路由组「${group.name}」？引用它的客户端会回落到自动调度。`)) return;
    const api = getFreellmApi();
    if (!api) return;
    const result = await api.routing.remove(group.name);
    setMessage(result.ok ? { text: '路由组已删除', tone: 'ok' } : { text: result.error ?? '删除失败', tone: 'err' });
    if (result.ok) {
      if (editing === group.name) resetForm();
      void refetch();
    }
  };

  const list = groups ?? [];
  const bodyLoading = loading && list.length === 0;

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader
        title="路由组"
        description="把多个免费模型编成一个组，客户端只需请求 group/组名。五种模式决定每次落到哪个成员：额度快重置、严格顺序、轮询（会话锁定）、用量均衡、剩余续航最长。"
      />

      {error ? (
        <ErrorState message={error} onRetry={() => void refetch()} />
      ) : bodyLoading ? (
        <LoadingState />
      ) : (
        <>
          <div className="card mb-6">
            <h3 className="text-sm font-semibold text-surface-800 mb-3">
              {editing ? `编辑「${editing}」` : '新建路由组'}
            </h3>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <input
                className="input-field"
                placeholder="名称，例如「日常免费池」"
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={64}
                disabled={!!editing}
              />
              <select className="input-field" value={mode} onChange={(event) => setMode(event.target.value)}>
                {MODES.map((m) => (
                  <option key={m.id} value={m.id}>
                    模式：{m.label}
                  </option>
                ))}
              </select>
              <div className="text-[11px] text-surface-400 self-center">{modeHint(mode)}</div>
            </div>
            <textarea
              className="input-field mt-3 font-mono text-xs"
              rows={5}
              placeholder={'每行一个成员，格式 provider/model，例如：\ngroq/llama-3.3-70b-versatile\nopenrouter/meta-llama/llama-3.3-70b-instruct:free'}
              value={members}
              onChange={(event) => setMembers(event.target.value)}
            />
            <input
              className="input-field mt-3 font-mono text-xs"
              placeholder="出口代理（可选），例如 http://127.0.0.1:7890，多个用逗号分隔"
              value={proxy}
              onChange={(event) => setProxy(event.target.value)}
            />
            <div className="mt-3 flex items-center gap-3">
              <button type="button" className="btn-primary text-xs" disabled={busy} onClick={() => void submit()}>
                {busy ? '保存中…' : editing ? '保存修改' : '创建'}
              </button>
              {editing && (
                <button type="button" className="btn-ghost text-xs" onClick={resetForm}>
                  取消编辑
                </button>
              )}
              <span className="text-[11px] text-surface-400">已识别 {parsedMembers.length} 个成员</span>
              {message && (
                <span className={`text-xs ${message.tone === 'ok' ? 'text-green-600' : 'text-red-600'}`}>
                  {message.text}
                </span>
              )}
            </div>
          </div>

          <div className="space-y-3">
            {list.map((group) => (
              <div key={group.name} className={`card ${editing === group.name ? 'ring-1 ring-primary-200' : ''}`}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold text-surface-800">group/{group.name}</h3>
                      <span className="badge-blue">{modeLabel(group.mode)}</span>
                      <span className="badge-gray">{group.members.length} 个成员</span>
                      {group.proxy ? (
                        <span className="badge-yellow" title={`该组请求统一经出口代理：${group.proxy}`}>
                          代理出口
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-2 flex flex-wrap gap-1">
                      {group.members.map((member) => (
                        <code key={member} className="rounded bg-surface-100 px-1.5 py-0.5 text-[11px] text-surface-600">
                          {member}
                        </code>
                      ))}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <button type="button" className="btn-secondary text-xs" onClick={() => startEdit(group)}>
                      编辑
                    </button>
                    <button type="button" className="btn-danger text-xs" onClick={() => void remove(group)}>
                      删除
                    </button>
                  </div>
                </div>
                <p className="mt-2 text-[11px] text-surface-400">{modeHint(group.mode)}</p>
              </div>
            ))}
            {list.length === 0 && <EmptyState message="还没有路由组" />}
          </div>

          <div className="card mt-6 text-[11px] text-surface-500 leading-relaxed">
            <div className="text-sm font-semibold text-surface-800 mb-2">怎么用</div>
            <ul className="list-disc space-y-1 pl-4">
              <li>在任意 OpenAI 兼容客户端把 model 填成 <code>group/组名</code>，网关会按模式挑选真实成员。</li>
              <li>成员不可用（额度耗尽、熔断、被禁用）时自动跳过；全部不可用则回落到普通自动调度。</li>
              <li>轮询模式对同一会话锁定成员，命中服务商侧的提示缓存；换会话才轮换。</li>
              <li>给路由组配置出口代理后，该组所有请求（含流式）都经该代理出网，可绕开按 IP 的限流；留空则使用各成员自身的代理设置。</li>
            </ul>
          </div>
        </>
      )}
    </div>
  );
}

import { useEffect, useRef, useState } from 'react';
import { getFreellmApi } from '../hooks/useIPC';
import PageHeader from '../components/PageHeader';
import { formatDuration, formatTokens } from '../lib/format';
import type {
  ChatDialect,
  PlaygroundChatMessage,
  PlaygroundChatResult,
} from '../../../shared/types/observability.js';

const DIALECTS: Array<{ value: ChatDialect; label: string }> = [
  { value: 'chat', label: 'Chat Completions' },
  { value: 'anthropic', label: 'Anthropic Messages' },
  { value: 'responses', label: 'OpenAI Responses' },
];

interface Turn {
  user: string;
  result: PlaygroundChatResult;
}

interface PlaygroundSession {
  id: string;
  name: string;
  dialect: ChatDialect;
  model: string;
  temperature: string;
  maxTokens: string;
  stream: boolean;
  turns: Turn[];
  savedAt: number;
}

const CURRENT_SESSION_KEY = 'freellm.playground.current';
const NAMED_SESSIONS_KEY = 'freellm.playground.sessions';

function makeSessionId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // fall through to manual id
  }
  return `pg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function safeRead<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function safeWrite(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage disabled or quota exceeded: keep working in memory only
  }
}

function loadNamedSessions(): PlaygroundSession[] {
  const list = safeRead<unknown[]>(NAMED_SESSIONS_KEY, []);
  if (!Array.isArray(list)) return [];
  return list.filter(
    (item): item is PlaygroundSession =>
      !!item && typeof item === 'object' && typeof (item as PlaygroundSession).id === 'string'
  );
}

export default function PlaygroundPage() {
  const api = getFreellmApi();
  const [dialect, setDialect] = useState<ChatDialect>('chat');
  const [model, setModel] = useState('');
  const [temperature, setTemperature] = useState('');
  const [maxTokens, setMaxTokens] = useState('');
  const [stream, setStream] = useState(true);
  const [input, setInput] = useState('');
  const [turns, setTurns] = useState<Turn[]>([]);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sessions, setSessions] = useState<PlaygroundSession[]>([]);
  const [currentSessionName, setCurrentSessionName] = useState('');
  const bottomRef = useRef<HTMLDivElement | null>(null);

  // Restore the current session (config + turns) on first mount.
  useEffect(() => {
    const current = safeRead<PlaygroundSession | null>(CURRENT_SESSION_KEY, null);
    if (current && Array.isArray(current.turns)) {
      setDialect(current.dialect);
      setModel(current.model);
      setTemperature(current.temperature);
      setMaxTokens(current.maxTokens);
      setStream(current.stream);
      setTurns(current.turns);
      setCurrentSessionName(current.name);
    }
    setSessions(loadNamedSessions());
  }, []);

  // Autosave the current session whenever the conversation or config changes.
  const current = {
    dialect,
    model,
    temperature,
    maxTokens,
    stream,
    turns,
  };
  useEffect(() => {
    safeWrite(CURRENT_SESSION_KEY, {
      id: safeRead<PlaygroundSession | null>(CURRENT_SESSION_KEY, null)?.id ?? makeSessionId(),
      name: currentSessionName,
      ...current,
      savedAt: Date.now(),
    });
  }, [currentSessionName, current]);

  const persistNamedSessions = (next: PlaygroundSession[]) => {
    setSessions(next);
    safeWrite(NAMED_SESSIONS_KEY, next);
  };

  const saveCurrentAs = () => {
    if (turns.length === 0 && !currentSessionName.trim()) return;
    const session: PlaygroundSession = {
      id: makeSessionId(),
      name: currentSessionName.trim() || `会话 ${new Date().toLocaleString()}`,
      ...current,
      savedAt: Date.now(),
    };
    persistNamedSessions([session, ...loadNamedSessions().filter((s) => s.id !== session.id)]);
  };

  const loadSession = (session: PlaygroundSession) => {
    setDialect(session.dialect);
    setModel(session.model);
    setTemperature(session.temperature);
    setMaxTokens(session.maxTokens);
    setStream(session.stream);
    setTurns(session.turns);
    setCurrentSessionName(session.name);
    setError(null);
    scrollToBottom();
  };

  const deleteSession = (id: string) => {
    persistNamedSessions(loadNamedSessions().filter((s) => s.id !== id));
  };

  const history: PlaygroundChatMessage[] = turns.flatMap((turn) =>
    turn.result.ok ? [{ role: 'assistant' as const, content: turn.result.content }] : []
  );

  const scrollToBottom = () => {
    requestAnimationFrame(() => bottomRef.current?.scrollIntoView({ behavior: 'smooth' }));
  };

  const submit = async () => {
    if (!api || running) return;
    const message = input.trim();
    if (!message) return;
    setRunning(true);
    setError(null);
    try {
      const result = await api.playground.chat({
        history,
        message,
        dialect,
        model: model.trim() || undefined,
        maxTokens:
          maxTokens.trim() && Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0
            ? Number(maxTokens)
            : undefined,
        temperature:
          temperature.trim() && Number.isFinite(Number(temperature))
            ? Number(temperature)
            : undefined,
        stream,
      });
      setTurns((prev) => [...prev, { user: message, result }]);
      setInput('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '请求失败');
    } finally {
      setRunning(false);
      scrollToBottom();
    }
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  };

  const reset = () => {
    setTurns([]);
    setError(null);
    setInput('');
    setCurrentSessionName('');
  };

  return (
    <div>
      <PageHeader
        title="Playground"
        description="直接向本地网关发送多轮对话，实时验证路由、模型与协议翻译表现。"
        actions={
          <div className="flex items-center gap-1.5">
            <input
              className="input-field w-36 py-1 text-[11px]"
              placeholder="会话名称"
              value={currentSessionName}
              onChange={(event) => setCurrentSessionName(event.target.value)}
              disabled={running}
            />
            <button type="button" className="btn-ghost" onClick={saveCurrentAs} disabled={running}>
              保存会话
            </button>
            <select
              className="input-field w-40 py-1 text-[11px]"
              defaultValue=""
              disabled={sessions.length === 0}
              onChange={(event) => {
                const id = event.target.value;
                const session = sessions.find((s) => s.id === id);
                if (session) loadSession(session);
                event.target.value = '';
              }}
            >
              <option value="" disabled>
                载入会话
              </option>
              {sessions.map((session) => (
                <option key={session.id} value={session.id}>
                  {session.name}
                </option>
              ))}
            </select>
            <button type="button" className="btn-ghost" onClick={reset} disabled={running}>
              清空对话
            </button>
          </div>
        }
      />

      {sessions.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-2 rounded-lg border border-surface-100 bg-white p-3">
          <span className="text-[11px] text-surface-500">已保存会话：</span>
          {sessions.map((session) => (
            <span
              key={session.id}
              className="inline-flex items-center gap-1.5 rounded-full border border-surface-100 bg-surface-50 py-1 pl-2 pr-1 text-[11px] text-surface-600"
            >
              {session.name}
              <button
                type="button"
                className="rounded-full px-1.5 text-[10px] text-surface-400 hover:bg-surface-100 hover:text-surface-700"
                onClick={() => loadSession(session)}
              >
                载入
              </button>
              <button
                type="button"
                className="rounded-full px-1.5 text-[10px] text-red-400 hover:bg-red-50 hover:text-red-600"
                onClick={() => deleteSession(session.id)}
              >
                删除
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="mb-4 rounded-lg border border-surface-100 bg-white p-3">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          <label className="text-[11px] text-surface-500">
            协议
            <select
              className="input-field mt-1 w-full"
              value={dialect}
              onChange={(event) => setDialect(event.target.value as ChatDialect)}
            >
              {DIALECTS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="text-[11px] text-surface-500">
            模型
            <input
              className="input-field mt-1 w-full font-mono"
              placeholder="自动选择"
              value={model}
              onChange={(event) => setModel(event.target.value)}
            />
          </label>
          <label className="text-[11px] text-surface-500">
            温度
            <input
              className="input-field mt-1 w-full"
              inputMode="decimal"
              placeholder="默认"
              value={temperature}
              onChange={(event) => setTemperature(event.target.value)}
            />
          </label>
          <label className="text-[11px] text-surface-500">
            最大 Tokens
            <input
              className="input-field mt-1 w-full"
              inputMode="numeric"
              placeholder="默认"
              value={maxTokens}
              onChange={(event) => setMaxTokens(event.target.value)}
            />
          </label>
          <label className="flex items-end gap-1.5 text-[11px] text-surface-600">
            <input
              type="checkbox"
              className="mt-3"
              checked={stream}
              onChange={(event) => setStream(event.target.checked)}
            />
            流式响应
          </label>
        </div>
      </div>

      <div className="flex h-[calc(100vh-360px)] min-h-80 flex-col rounded-lg border border-surface-100 bg-white">
        <div className="flex-1 space-y-4 overflow-y-auto p-4">
          {turns.length === 0 && (
            <div className="flex h-full flex-col items-center justify-center text-center text-surface-400">
              <p className="text-sm">发送第一条消息开始测试</p>
              <p className="mt-1 text-[11px]">对话历史会作为后续请求的上下文累积传递</p>
            </div>
          )}

          {turns.map((turn, index) => (
            <TurnBlock key={index} turn={turn} />
          ))}

          {error && <div className="rounded-md bg-red-50 p-3 text-[11px] text-red-600">{error}</div>}
          <div ref={bottomRef} />
        </div>

        <div className="border-t border-surface-100 p-3">
          <textarea
            className="input-field min-h-20 w-full resize-y"
            placeholder="输入消息，Enter 发送，Shift+Enter 换行"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={onKeyDown}
            disabled={running}
          />
          <div className="mt-2 flex items-center justify-between">
            <span className="text-[10px] text-surface-400">
              {turns.length > 0 && `已累积 ${turns.length} 轮上下文`}
            </span>
            <button type="button" className="btn-primary" onClick={submit} disabled={running || !input.trim()}>
              {running ? '发送中…' : '发送'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function TurnBlock({ turn }: { turn: Turn }) {
  const { result } = turn;
  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-surface-900 px-4 py-2 text-sm text-white">
          {turn.user}
        </div>
      </div>

      <div className="flex justify-start">
        <div className="max-w-[85%] rounded-2xl rounded-bl-sm border border-surface-100 bg-surface-50 px-4 py-2">
          {result.ok ? (
            result.content || <span className="text-surface-400">（空响应）</span>
          ) : (
            <span className="text-red-600">{result.error || '请求失败'}</span>
          )}
          {result.reasoningContent && (
            <details className="mt-2">
              <summary className="cursor-pointer text-[10px] text-surface-400">
                推理内容
              </summary>
              <pre className="mt-1 whitespace-pre-wrap rounded bg-surface-100 p-2 text-[11px] text-surface-600">
                {result.reasoningContent}
              </pre>
            </details>
          )}
          {result.ok && result.usage && (
            <div className="mt-2 flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-surface-400">
              <span>模型 {result.model ?? '—'}</span>
              <span>↑{formatTokens(result.usage.promptTokens)}</span>
              <span>↓{formatTokens(result.usage.completionTokens)}</span>
              {result.usage.cachedPromptTokens ? (
                <span>缓存命中 {formatTokens(result.usage.cachedPromptTokens)}</span>
              ) : null}
              <span>{formatDuration(result.durationMs)}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

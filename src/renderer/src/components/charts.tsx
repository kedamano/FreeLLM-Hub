import {
  Area,
  AreaChart,
  Cell,
  Bar,
  ComposedChart,
  Legend,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type {
  CostSeriesPoint,
  LatencyTrendSummary,
  ProviderDailyPoint,
  ProviderQuotaUsage,
  RoutingFunnelSummary,
} from '../../../shared/types/observability.js';
import { formatDuration, formatNumber, formatPercent, formatTokens, formatUsd } from '../lib/format';

/**
 * Chart primitives for the cost / quota panel.
 *
 * Colours are a fixed flat palette rather than generated gradients so the panel stays
 * readable in both the light UI and the packaged dark title bar screenshots.
 */
export const CHART_COLORS = [
  '#2563eb',
  '#0d9488',
  '#7c3aed',
  '#d97706',
  '#dc2626',
  '#0891b2',
  '#65a30d',
  '#db2777',
  '#4b5563',
  '#9333ea',
];

const AXIS_STYLE = { fontSize: 11, fill: '#94a3b8' };
const GRID_STYLE = { stroke: '#e2e8f0', strokeDasharray: '3 3' };

function shortDay(date: string): string {
  // `2026-10-16` -> `10/16`, keeping the axis readable at 30 days.
  const parts = date.split('-');
  return parts.length === 3 ? `${parts[1]}/${parts[2]}` : date;
}

function shortBucket(bucket: string): string {
  // `2026-10-16 14` -> `10/16 14`, `2026-10-16` -> `10/16`.
  if (bucket.includes(' ')) {
    const [datePart, timePart] = bucket.split(' ');
    return `${shortDay(datePart)} ${timePart}`;
  }
  return shortDay(bucket);
}

interface TooltipPayloadItem {
  name?: string | number;
  value?: number | string;
  color?: string;
  dataKey?: string | number;
}

function ChartTooltip({
  active,
  payload,
  label,
  formatters,
}: {
  active?: boolean;
  payload?: TooltipPayloadItem[];
  label?: string | number;
  formatters: Record<string, (value: number) => string>;
}) {
  if (!active || !payload || payload.length === 0) return null;
  return (
    <div className="rounded-lg border border-surface-100 bg-white px-3 py-2 text-xs shadow-sm">
      {label !== undefined && <div className="mb-1 font-semibold text-surface-700">{label}</div>}
      {payload.map((entry) => {
        const key = String(entry.dataKey ?? '');
        const value = typeof entry.value === 'number' ? entry.value : Number(entry.value ?? 0);
        const format = formatters[key] ?? ((input: number) => String(input));
        return (
          <div key={key} className="flex items-center gap-2 text-surface-600">
            <span className="inline-block h-2 w-2 rounded-full" style={{ background: entry.color }} />
            <span>{String(entry.name ?? key)}</span>
            <span className="ml-auto font-medium text-surface-800">{format(value)}</span>
          </div>
        );
      })}
    </div>
  );
}

/** Daily token volume against the money the free pool saved. */
export function TokenCostTrendChart({ series }: { series: CostSeriesPoint[] }) {
  const data = series.map((point) => ({
    ...point,
    day: shortDay(point.date),
  }));

  if (data.length === 0) {
    return <ChartEmpty />;
  }

  return (
    <div className="h-64 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -8 }}>
          <XAxis dataKey="day" tick={AXIS_STYLE} tickLine={false} axisLine={false} />
          <YAxis
            yAxisId="tokens"
            tick={AXIS_STYLE}
            tickLine={false}
            axisLine={false}
            tickFormatter={(value: number) => formatTokens(value)}
          />
          <YAxis
            yAxisId="money"
            orientation="right"
            tick={AXIS_STYLE}
            tickLine={false}
            axisLine={false}
            tickFormatter={(value: number) => formatUsd(value)}
            width={64}
          />
          <Tooltip
            content={
              <ChartTooltip
                formatters={{
                  tokens: (value) => `${formatNumber(value)} tokens`,
                  savedCostUsd: formatUsd,
                  costUsd: formatUsd,
                  requests: (value) => `${formatNumber(value)} 次`,
                }}
              />
            }
          />
          <Legend wrapperStyle={{ fontSize: 11 }} />
          <Bar
            yAxisId="tokens"
            dataKey="tokens"
            name="Token 用量"
            fill={CHART_COLORS[0]}
            radius={[3, 3, 0, 0]}
            maxBarSize={22}
          />
          <Line
            yAxisId="money"
            type="monotone"
            dataKey="savedCostUsd"
            name="节省成本"
            stroke={CHART_COLORS[1]}
            strokeWidth={2}
            dot={false}
          />
          <Line
            yAxisId="money"
            type="monotone"
            dataKey="costUsd"
            name="实际成本"
            stroke={CHART_COLORS[3]}
            strokeWidth={1.5}
            strokeDasharray="4 3"
            dot={false}
          />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Tokens per provider per day, stacked, to show which free tier is carrying the load. */
export function ProviderStackChart({
  points,
  providers,
}: {
  points: ProviderDailyPoint[];
  providers: string[];
}) {
  if (points.length === 0 || providers.length === 0) return <ChartEmpty />;

  const days = [...new Set(points.map((point) => point.date))].sort();
  const data = days.map((date) => {
    const row: Record<string, number | string> = { day: shortDay(date) };
    for (const provider of providers) row[provider] = 0;
    for (const point of points) {
      if (point.date === date) row[point.providerId] = (row[point.providerId] as number) + point.tokens;
    }
    return row;
  });

  return (
    <div className="h-64 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -8 }}>
          <XAxis dataKey="day" tick={AXIS_STYLE} tickLine={false} axisLine={false} />
          <YAxis
            tick={AXIS_STYLE}
            tickLine={false}
            axisLine={false}
            tickFormatter={(value: number) => formatTokens(value)}
          />
          <Tooltip
            content={<ChartTooltip formatters={{ default: (value) => `${formatNumber(value)} tokens` }} />}
          />
          <Legend wrapperStyle={{ fontSize: 11 }} />
          {providers.map((provider, index) => (
            <Area
              key={provider}
              type="monotone"
              dataKey={provider}
              name={provider}
              stackId="tokens"
              stroke={CHART_COLORS[index % CHART_COLORS.length]}
              fill={CHART_COLORS[index % CHART_COLORS.length]}
              fillOpacity={0.55}
            />
          ))}
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

/**
 * Token 细分构成图：缓存命中、推理（思考）、纯输入与输出在窗口内的占比。
 *
 * 免费模型（DeepSeek、GPT-o 系）常把思考 token 单独计费，只看总量会掩盖真实消耗，
 * 所以这里用堆叠面积把各分项摊开。
 */
export interface TokenBreakdownPoint {
  promptTokens: number;
  cachedPromptTokens: number;
  reasoningTokens: number;
  completionTokens: number;
}

export function TokenBreakdownChart({ data }: { data: TokenBreakdownPoint[] }) {
  const totals: TokenBreakdownPoint = {
    promptTokens: 0,
    cachedPromptTokens: 0,
    reasoningTokens: 0,
    completionTokens: 0,
  };
  for (const point of data) {
    totals.promptTokens += point.promptTokens;
    totals.cachedPromptTokens += point.cachedPromptTokens;
    totals.reasoningTokens += point.reasoningTokens;
    totals.completionTokens += point.completionTokens;
  }

  // 缓存命中是输入的子集、推理是输出的子集，直接并列会重复计数；
  // 拆成互不重叠的四段，总和即窗口内实际计费 token。
  const uncachedPrompt = Math.max(0, totals.promptTokens - totals.cachedPromptTokens);
  const uncachedCompletion = Math.max(0, totals.completionTokens - totals.reasoningTokens);
  const total =
    uncachedPrompt + totals.cachedPromptTokens + totals.reasoningTokens + uncachedCompletion;

  if (total <= 0) return <ChartEmpty text="窗口内还没有 token 消耗" />;

  const rows = [
    { key: 'uncachedPrompt', label: '纯输入', color: CHART_COLORS[0], value: uncachedPrompt },
    {
      key: 'cachedPromptTokens',
      label: '缓存命中输入',
      color: CHART_COLORS[1],
      value: totals.cachedPromptTokens,
    },
    { key: 'reasoningTokens', label: '推理 / 思考', color: CHART_COLORS[3], value: totals.reasoningTokens },
    {
      key: 'completionTokens',
      label: '输出',
      color: CHART_COLORS[2],
      value: uncachedCompletion,
    },
  ];

  return (
    <div className="space-y-3">
      <div className="h-52 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart
            layout="vertical"
            data={rows}
            margin={{ top: 4, right: 16, bottom: 4, left: 8 }}
          >
            <XAxis
              type="number"
              tick={AXIS_STYLE}
              tickLine={false}
              axisLine={false}
              tickFormatter={(value: number) => formatTokens(value)}
            />
            <YAxis
              type="category"
              dataKey="label"
              tick={AXIS_STYLE}
              tickLine={false}
              axisLine={false}
              width={96}
            />
            <Tooltip
              content={
                <ChartTooltip
                  formatters={{ promptTokens: (value) => formatTokens(value) }}
                />
              }
            />
            <Bar dataKey="value" radius={[0, 3, 3, 0]} maxBarSize={22}>
              {rows.map((row) => (
                <Cell key={row.key} fill={row.color} />
              ))}
            </Bar>
          </ComposedChart>
        </ResponsiveContainer>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-center">
        {rows.map((row) => (
          <div key={row.key} className="rounded-md bg-surface-50 px-2 py-1.5">
            <div className="text-[11px] text-surface-500">{row.label}</div>
            <div className="text-sm font-semibold text-surface-800 tabular-nums">
              {formatTokens(row.value)}
            </div>
            <div className="text-[10px] text-surface-400">{formatPercent(row.value / total, 1)}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * 路由决策漏斗：从收到请求到最终落定（完成/失败）经过的每个阶段，并附带被跳过候选的
 * 原因分布。横条按阶段数量降序，让「卡在哪个环节」一眼可见。
 */
const FUNNEL_STAGE_LABELS: Record<string, string> = {
  requests: '收到请求',
  skipped: '跳过候选',
  completed: '成功完成',
  failed: '失败',
};

export function RoutingFunnelChart({
  funnel,
  skippedByReason,
}: {
  funnel: RoutingFunnelSummary['funnel'];
  skippedByReason: RoutingFunnelSummary['skippedByReason'];
}) {
  if (funnel.length === 0) return <ChartEmpty text="窗口内还没有路由记录" />;

  const maxCount = Math.max(...funnel.map((entry) => entry.count), 1);
  const rows = funnel.map((entry) => ({
    label: FUNNEL_STAGE_LABELS[entry.stage] ?? entry.stage,
    value: entry.count,
  }));

  return (
    <div className="space-y-4">
      <div className="h-52 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart
            layout="vertical"
            data={rows}
            margin={{ top: 4, right: 20, bottom: 4, left: 4 }}
          >
            <XAxis
              type="number"
              tick={AXIS_STYLE}
              tickLine={false}
              axisLine={false}
              tickFormatter={(value: number) => formatNumber(value)}
            />
            <YAxis
              type="category"
              dataKey="label"
              tick={AXIS_STYLE}
              tickLine={false}
              axisLine={false}
              width={84}
            />
            <Tooltip
              content={
                <ChartTooltip
                  formatters={{ value: (value) => `${formatNumber(value)} 次` }}
                />
              }
            />
            <Bar dataKey="value" name="次数" radius={[0, 3, 3, 0]} maxBarSize={24}>
              {rows.map((row, index) => (
                <Cell key={row.label} fill={CHART_COLORS[index % CHART_COLORS.length]} />
              ))}
            </Bar>
          </ComposedChart>
        </ResponsiveContainer>
      </div>

      {skippedByReason.length > 0 && (
        <div>
          <div className="text-[11px] font-medium text-surface-500 mb-1.5">跳过原因分布</div>
          <div className="space-y-1.5">
            {skippedByReason.map((reason) => {
              const ratio = maxCount > 0 ? reason.count / maxCount : 0;
              return (
                <div key={reason.reason} className="flex items-center gap-2">
                  <span className="w-28 shrink-0 truncate text-[11px] text-surface-500" title={reason.reason}>
                    {reason.reason}
                  </span>
                  <div className="h-2 flex-1 overflow-hidden rounded-full bg-surface-100">
                    <div
                      className="h-full rounded-full"
                      style={{ width: `${(ratio * 100).toFixed(1)}%`, background: CHART_COLORS[6] }}
                    />
                  </div>
                  <span className="w-20 shrink-0 text-right text-[11px] tabular-nums text-surface-500">
                    {formatNumber(reason.count)} 次
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 延迟与成功率趋势：每根柱子是 p50/p95 延迟，折线是成功率。用双 Y 轴把量级差很大的
 * 「毫秒」和「比率」并排展示，观察路由质量与速度是否随时间漂移。
 */
export function LatencyTrendChart({ points }: { points: LatencyTrendSummary['points'] }) {
  if (points.length === 0) return <ChartEmpty text="窗口内还没有延迟数据" />;

  const data = points.map((point) => ({
    bucket: shortBucket(point.bucket),
    requests: point.requests,
    successRate: point.successRate,
    p50Ms: point.p50Ms,
    p95Ms: point.p95Ms,
    avgTTFTMs: point.avgTTFTMs,
  }));

  return (
    <div className="space-y-2">
      <div className="h-72 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -8 }}>
            <XAxis dataKey="bucket" tick={AXIS_STYLE} tickLine={false} axisLine={false} interval="preserveStartEnd" />
            <YAxis
              yAxisId="latency"
              tick={AXIS_STYLE}
              tickLine={false}
              axisLine={false}
              tickFormatter={(value: number) => formatDuration(value)}
              width={56}
            />
            <YAxis
              yAxisId="rate"
              orientation="right"
              tick={AXIS_STYLE}
              tickLine={false}
              axisLine={false}
              domain={[0, 1]}
              tickFormatter={(value: number) => formatPercent(value, 0)}
              width={48}
            />
            <Tooltip
              content={
                <ChartTooltip
                  formatters={{
                    p50Ms: (value) => formatDuration(value),
                    p95Ms: (value) => formatDuration(value),
                    avgTTFTMs: (value) => formatDuration(value),
                    successRate: (value) => formatPercent(value),
                    requests: (value) => `${formatNumber(value)} 次`,
                  }}
                />
              }
            />
            <Legend wrapperStyle={{ fontSize: 11 }} />
            <Bar yAxisId="latency" dataKey="p50Ms" name="P50 延迟" fill={CHART_COLORS[0]} radius={[3, 3, 0, 0]} maxBarSize={18} />
            <Bar yAxisId="latency" dataKey="p95Ms" name="P95 延迟" fill={CHART_COLORS[3]} radius={[3, 3, 0, 0]} maxBarSize={18} />
            <Line yAxisId="rate" type="monotone" dataKey="successRate" name="成功率" stroke={CHART_COLORS[1]} strokeWidth={2} dot={false} />
            <Line
              yAxisId="latency"
              type="monotone"
              dataKey="avgTTFTMs"
              name="平均 TTFT"
              stroke={CHART_COLORS[6]}
              strokeWidth={1.5}
              strokeDasharray="4 3"
              dot={false}
            />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
      <div className="text-[11px] text-surface-400">
        柱为延迟（左轴），折线为成功率（右轴）与平均 TTFT（左轴，虚线）。
      </div>
    </div>
  );
}

/**
 * Daily ceiling consumption. Recharts adds nothing here — the interesting part is the
 * ratio text and the colour change as a provider approaches its limit, which is clearer
 * as an accessible DOM progress bar.
 */
export function QuotaCeilingList({ rows }: { rows: ProviderQuotaUsage[] }) {
  if (rows.length === 0) return <ChartEmpty text="还没有配置每日额度，去服务商页面为当前配置档设置上限" />;

  return (
    <div className="space-y-3">
      {rows.map((row) => {
        const requestRate = row.requestUsageRate;
        const tokenRate = row.tokenUsageRate;
        return (
          <div key={row.providerId} className="rounded-lg border border-surface-100 px-3 py-2.5">
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-sm font-semibold text-surface-800">{row.providerId}</span>
              <span className="text-[11px] text-surface-400">
                {row.unbounded ? '未设上限' : `周期至 ${row.periodEnd ? new Date(row.periodEnd).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—'}`}
              </span>
            </div>
            <div className="mt-2 space-y-1.5">
              <CeilingBar
                label="请求数"
                used={row.usedRequests}
                limit={row.limitRequests}
                rate={requestRate}
                format={(value) => formatNumber(value)}
              />
              <CeilingBar
                label="Tokens"
                used={row.usedTokens}
                limit={row.limitTokens}
                rate={tokenRate}
                format={(value) => formatTokens(value)}
              />
            </div>
            <div className="mt-2 flex items-center gap-3 text-[11px] text-surface-400">
              <span>今日实际 {formatUsd(row.todayCostUsd)}</span>
              <span className="text-teal-600">今日节省 {formatUsd(row.todaySavedUsd)}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function CeilingBar({
  label,
  used,
  limit,
  rate,
  format,
}: {
  label: string;
  used: number;
  limit: number | null;
  rate: number | null;
  format: (value: number) => string;
}) {
  const ratio = rate === null ? 0 : Math.min(1, rate);
  const color = rate === null ? CHART_COLORS[8] : rate >= 0.9 ? '#dc2626' : rate >= 0.7 ? '#d97706' : CHART_COLORS[0];

  return (
    <div className="flex items-center gap-2">
      <span className="w-14 shrink-0 text-[11px] text-surface-500">{label}</span>
      <div className="h-2 flex-1 overflow-hidden rounded-full bg-surface-100">
        <div
          className="h-full rounded-full transition-all"
          style={{ width: `${(ratio * 100).toFixed(1)}%`, background: color }}
        />
      </div>
      <span className="w-32 shrink-0 text-right text-[11px] tabular-nums text-surface-500">
        {format(used)}
        {limit !== null ? ` / ${format(limit)}` : ''}
        {rate !== null ? ` (${formatPercent(rate, 0)})` : ''}
      </span>
    </div>
  );
}

export function ChartEmpty({ text = '暂无数据' }: { text?: string }) {
  return (
    <div className="flex h-64 w-full items-center justify-center rounded-lg bg-surface-50 text-xs text-surface-400">
      {text}
    </div>
  );
}

export { GRID_STYLE };

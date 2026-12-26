import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { ALL_SOURCES, passesFilter, SourceFilter } from "../features/sources/SourceFilter.tsx";
import { sourceLabel } from "../lib/request-source.ts";
import { getModelRoutes, getUsage } from "../lib/api.ts";
import type { ModelRouteConfig, ModelUsageEntry, RoutePricingConfig } from "../lib/types.ts";

type RangeKey = "1d" | "7d" | "30d" | "all";
type MetricKey = "responses" | "tokens" | "cost";
type UsageTier = "native" | "flex" | "standard";

interface AggregatedModelUsage {
  key: string;
  model: string;
  routeSlug?: string;
  tier: UsageTier;
  /** Responses by source label. */
  sources: Record<string, number>;
  responses: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number | null;
  savingsUsd: number | null;
  timedResponses: number;
  totalTtftMs: number;
  totalStreamMs: number;
  timedOutputTokens: number;
  ttftSamplesMs: number[];
  tpsSamples: number[];
}

interface TierPerformance {
  timedResponses: number;
  avgTtftMs: number | null;
  p90TtftMs: number | null;
  avgTps: number | null;
  p10Tps: number | null;
}

const TIER_META: Record<UsageTier, { label: string; colorClass: string; badgeClass: string }> = {
  native: {
    label: "Native",
    colorClass: "bg-accent",
    badgeClass: "bg-accent-dim text-accent",
  },
  flex: {
    label: "Routed Flex",
    colorClass: "bg-sky-500",
    badgeClass: "bg-sky-500/15 text-sky-400",
  },
  standard: {
    label: "Routed Standard",
    colorClass: "bg-amber-500",
    badgeClass: "bg-amber-500/15 text-amber-400",
  },
};

export function UsagePage() {
  const [range, setRange] = useState<RangeKey>("30d");
  const [metric, setMetric] = useState<MetricKey>("responses");

  const [source, setSource] = useState(ALL_SOURCES);

  const usageQuery = useQuery({
    queryKey: ["usage"],
    queryFn: getUsage,
    refetchInterval: 30_000,
  });
  const routesQuery = useQuery({
    queryKey: ["model-routes"],
    queryFn: getModelRoutes,
  });

  const pricingIndex = useMemo(
    () => buildPricingIndex(routesQuery.data?.routes ?? []),
    [routesQuery.data?.routes],
  );

  const seen = useMemo(
    () =>
      Object.values(usageQuery.data?.days ?? {}).flatMap((entries) =>
        Object.values(entries).map((entry) => entry.source),
      ),
    [usageQuery.data?.days],
  );

  const summary = useMemo(() => {
    const days = usageQuery.data?.days ?? {};
    const cutoff = cutoffDayFor(range);
    const byModel = new Map<string, AggregatedModelUsage>();

    for (const [day, entries] of Object.entries(days)) {
      if (cutoff !== undefined && day < cutoff) continue;
      for (const entry of Object.values(entries)) {
        if (!passesFilter(source, entry.source)) continue;
        const tier = classifyUsageTier(entry);
        const key = `${tier}:${entry.model}`;
        const existing = byModel.get(key) ?? {
          key,
          model: entry.model,
          routeSlug: entry.routeSlug,
          tier,
          sources: {},
          responses: 0,
          inputTokens: 0,
          cachedTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          costUsd: null,
          savingsUsd: null,
          timedResponses: 0,
          totalTtftMs: 0,
          totalStreamMs: 0,
          timedOutputTokens: 0,
          ttftSamplesMs: [],
          tpsSamples: [],
        };
        existing.responses += entry.responses;
        const label = sourceLabel(entry.source);
        existing.sources[label] = (existing.sources[label] ?? 0) + entry.responses;
        existing.inputTokens += entry.inputTokens;
        existing.cachedTokens += entry.cachedTokens;
        existing.outputTokens += entry.outputTokens;
        existing.reasoningTokens += entry.reasoningTokens;
        existing.totalTokens += entry.inputTokens + entry.outputTokens;
        existing.timedResponses += entry.timedResponses ?? 0;
        existing.totalTtftMs += entry.totalTtftMs ?? 0;
        existing.totalStreamMs += entry.totalStreamMs ?? 0;
        existing.timedOutputTokens += entry.timedOutputTokens ?? 0;
        if (Array.isArray(entry.ttftSamplesMs)) existing.ttftSamplesMs.push(...entry.ttftSamplesMs);
        if (Array.isArray(entry.tpsSamples)) existing.tpsSamples.push(...entry.tpsSamples);
        byModel.set(key, existing);
      }
    }

    const models: AggregatedModelUsage[] = [];
    const tierTotals: Record<UsageTier, { responses: number; tokens: number; costUsd: number }> = {
      native: { responses: 0, tokens: 0, costUsd: 0 },
      flex: { responses: 0, tokens: 0, costUsd: 0 },
      standard: { responses: 0, tokens: 0, costUsd: 0 },
    };
    const tierPerfAccum: Record<
      UsageTier,
      {
        timedResponses: number;
        totalTtftMs: number;
        totalStreamMs: number;
        timedOutputTokens: number;
        ttftSamplesMs: number[];
        tpsSamples: number[];
      }
    > = {
      native: {
        timedResponses: 0,
        totalTtftMs: 0,
        totalStreamMs: 0,
        timedOutputTokens: 0,
        ttftSamplesMs: [],
        tpsSamples: [],
      },
      flex: {
        timedResponses: 0,
        totalTtftMs: 0,
        totalStreamMs: 0,
        timedOutputTokens: 0,
        ttftSamplesMs: [],
        tpsSamples: [],
      },
      standard: {
        timedResponses: 0,
        totalTtftMs: 0,
        totalStreamMs: 0,
        timedOutputTokens: 0,
        ttftSamplesMs: [],
        tpsSamples: [],
      },
    };

    let totalResponses = 0;
    let totalInput = 0;
    let totalCached = 0;
    let totalOutput = 0;
    let totalCostUsd = 0;
    let totalSavingsUsd = 0;
    let pricedRouted = 0;
    let pricedNative = 0;

    for (const item of byModel.values()) {
      if (item.tier === "native") {
        const standardPricing = lookupStandardPricing(pricingIndex, item.model);
        if (standardPricing !== undefined) {
          item.savingsUsd = computeCostUsd(item, standardPricing);
          totalSavingsUsd += item.savingsUsd;
          pricedNative++;
        }
      } else {
        const pricing = lookupPricing(pricingIndex, item.model, item.routeSlug);
        if (pricing !== undefined) {
          item.costUsd = computeCostUsd(item, pricing);
          totalCostUsd += item.costUsd;
          tierTotals[item.tier].costUsd += item.costUsd;
          pricedRouted++;
        }
      }
      totalResponses += item.responses;
      totalInput += item.inputTokens;
      totalCached += item.cachedTokens;
      totalOutput += item.outputTokens;
      tierTotals[item.tier].responses += item.responses;
      tierTotals[item.tier].tokens += item.totalTokens;

      const perf = tierPerfAccum[item.tier];
      perf.timedResponses += item.timedResponses;
      perf.totalTtftMs += item.totalTtftMs;
      perf.totalStreamMs += item.totalStreamMs;
      perf.timedOutputTokens += item.timedOutputTokens;
      perf.ttftSamplesMs.push(...item.ttftSamplesMs);
      perf.tpsSamples.push(...item.tpsSamples);

      models.push(item);
    }

    models.sort((a, b) => metricValue(b, metric) - metricValue(a, metric));

    const tierPerf: Record<UsageTier, TierPerformance> = {
      native: summarizePerf(tierPerfAccum.native),
      standard: summarizePerf(tierPerfAccum.standard),
      flex: summarizePerf(tierPerfAccum.flex),
    };
    const timedModels = models
      .filter((m) => m.timedResponses > 0)
      .sort((a, b) => b.timedResponses - a.timedResponses);

    return {
      models,
      timedModels,
      tierTotals,
      tierPerf,
      totalResponses,
      totalTokens: totalInput + totalOutput,
      cacheHitRate: totalInput > 0 ? Math.round((totalCached / totalInput) * 100) : null,
      totalCostUsd,
      totalSavingsUsd,
      hasPricing: pricedRouted > 0,
      hasSavings: pricedNative > 0,
    };
  }, [usageQuery.data?.days, range, metric, source, pricingIndex]);

  const tierTotalValue =
    metric === "cost"
      ? summary.tierTotals.native.costUsd +
        summary.tierTotals.flex.costUsd +
        summary.tierTotals.standard.costUsd
      : metric === "tokens"
        ? summary.tierTotals.native.tokens +
          summary.tierTotals.flex.tokens +
          summary.tierTotals.standard.tokens
        : summary.tierTotals.native.responses +
          summary.tierTotals.flex.responses +
          summary.tierTotals.standard.responses;

  const maxModelValue = Math.max(1, ...summary.models.map((item) => metricValue(item, metric)));

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl p-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="section-label">Telemetry</p>
            <h1 className="mt-2 text-2xl font-semibold tracking-tight">Usage &amp; performance</h1>
            <p className="mt-2 max-w-xl text-sm leading-6 text-muted">
              Persisted daily usage across Native, Routed Standard, and Routed Flex tiers, with
              retroactive cost &amp; savings estimates and live streaming speed metrics.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <SourceFilter value={source} onChange={setSource} seen={seen} />
            <div className="inline-flex rounded-lg border border-line bg-panel p-0.5 text-xs">
              {(
                [
                  ["1d", "Today"],
                  ["7d", "7d"],
                  ["30d", "30d"],
                  ["all", "All"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setRange(key)}
                  className={`rounded-md px-2.5 py-1 font-medium ${
                    range === key ? "bg-accent-dim text-accent" : "text-muted hover:text-ink"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="inline-flex rounded-lg border border-line bg-panel p-0.5 text-xs">
              {(
                [
                  ["responses", "Responses"],
                  ["tokens", "Tokens"],
                  ["cost", "Est. Cost"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setMetric(key)}
                  className={`rounded-md px-2.5 py-1 font-medium ${
                    metric === key ? "bg-accent-dim text-accent" : "text-muted hover:text-ink"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {usageQuery.isError ? (
          <p role="alert" className="mt-6 rounded-lg bg-danger-dim px-3 py-2 text-xs text-danger">
            Could not load usage ledger: {usageQuery.error.message}
          </p>
        ) : null}

        <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <StatCard label="Responses" value={summary.totalResponses.toLocaleString()} />
          <StatCard label="Total tokens" value={formatTokens(summary.totalTokens)} />
          <StatCard
            label="Prompt cache hit"
            value={summary.cacheHitRate === null ? "—" : `${summary.cacheHitRate}%`}
          />
          <StatCard
            label="Est. routed cost"
            value={summary.hasPricing ? formatUsd(summary.totalCostUsd) : "—"}
            hint="Routed Flex + Standard"
          />
          <StatCard
            label="Est. native savings"
            value={summary.hasSavings ? formatUsd(summary.totalSavingsUsd) : "—"}
            hint="vs. standard API rates"
          />
        </div>

        <section className="mt-6 rounded-xl border border-line bg-panel p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="section-label">Tier split</p>
              <h2 className="mt-1 text-sm font-semibold">
                Native vs. Routed Standard vs. Routed Flex
              </h2>
            </div>
            <span className="text-xs text-muted">100% stacked by {metric}</span>
          </div>

          {tierTotalValue === 0 ? (
            <p className="mt-4 text-xs text-muted">No usage recorded in this time range.</p>
          ) : (
            <>
              <div className="mt-4 flex h-4 w-full overflow-hidden rounded-full bg-canvas">
                {(["native", "standard", "flex"] as const).map((tier) => {
                  const value =
                    metric === "cost"
                      ? summary.tierTotals[tier].costUsd
                      : metric === "tokens"
                        ? summary.tierTotals[tier].tokens
                        : summary.tierTotals[tier].responses;
                  const pct = tierTotalValue > 0 ? (value / tierTotalValue) * 100 : 0;
                  if (pct <= 0) return null;
                  return (
                    <div
                      key={tier}
                      style={{ width: `${pct}%` }}
                      title={`${TIER_META[tier].label}: ${pct.toFixed(1)}%`}
                      className={`${TIER_META[tier].colorClass} transition-all`}
                    />
                  );
                })}
              </div>
              <div className="mt-4 grid gap-3 sm:grid-cols-3">
                {(["native", "standard", "flex"] as const).map((tier) => {
                  const bucket = summary.tierTotals[tier];
                  const value =
                    metric === "cost"
                      ? bucket.costUsd
                      : metric === "tokens"
                        ? bucket.tokens
                        : bucket.responses;
                  const pct = tierTotalValue > 0 ? (value / tierTotalValue) * 100 : 0;
                  return (
                    <div key={tier} className="rounded-lg border border-line/70 bg-canvas/50 p-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-2 text-xs font-medium">
                          <span
                            className={`h-2.5 w-2.5 rounded-full ${TIER_META[tier].colorClass}`}
                          />
                          {TIER_META[tier].label}
                        </span>
                        <span className="font-mono text-xs font-semibold">{pct.toFixed(1)}%</span>
                      </div>
                      <p className="mt-1.5 font-mono text-[11px] text-muted">
                        {bucket.responses.toLocaleString()} resp · {formatTokens(bucket.tokens)} tok
                        {tier !== "native" && bucket.costUsd > 0
                          ? ` · ${formatUsd(bucket.costUsd)}`
                          : ""}
                      </p>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </section>

        <section className="mt-6 rounded-xl border border-line bg-panel p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="section-label">Performance</p>
              <h2 className="mt-1 text-sm font-semibold">
                Streaming speed — Latency (TTFT) &amp; Throughput (tok/s)
              </h2>
            </div>
            <span className="text-xs text-muted">Measured on streaming responses</span>
          </div>

          <div className="mt-4 grid gap-3 sm:grid-cols-3">
            {(["native", "standard", "flex"] as const).map((tier) => {
              const perf = summary.tierPerf[tier];
              return (
                <div key={tier} className="rounded-lg border border-line/70 bg-canvas/50 p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-2 text-xs font-semibold">
                      <span className={`h-2.5 w-2.5 rounded-full ${TIER_META[tier].colorClass}`} />
                      {TIER_META[tier].label}
                    </span>
                    <span className="font-mono text-[10px] text-muted">
                      {perf.timedResponses} sample{perf.timedResponses === 1 ? "" : "s"}
                    </span>
                  </div>
                  <div className="mt-3 grid grid-cols-2 gap-2 font-mono text-xs">
                    <div>
                      <p className="text-[10px] text-muted">TTFT avg / p90</p>
                      <p className="mt-0.5 font-semibold text-content">
                        {perf.avgTtftMs === null ? "—" : formatLatency(perf.avgTtftMs)}
                        <span className="text-muted">
                          {" / "}
                          {perf.p90TtftMs === null ? "—" : formatLatency(perf.p90TtftMs)}
                        </span>
                      </p>
                    </div>
                    <div>
                      <p className="text-[10px] text-muted">Speed avg / p10</p>
                      <p className="mt-0.5 font-semibold text-content">
                        {perf.avgTps === null ? "—" : `${perf.avgTps.toFixed(1)}`}
                        <span className="text-muted">
                          {" / "}
                          {perf.p10Tps === null ? "—" : `${perf.p10Tps.toFixed(1)}`} tok/s
                        </span>
                      </p>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {summary.timedModels.length === 0 ? (
            <p className="mt-4 text-xs text-muted">
              No timed streaming responses recorded yet in this range. Speed metrics populate
              automatically on new requests.
            </p>
          ) : (
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left font-mono text-[11px]">
                <thead>
                  <tr className="border-b border-line/70 text-[10px] text-muted">
                    <th className="py-2 pr-3 font-medium">Model</th>
                    <th className="py-2 pr-3 font-medium">Tier</th>
                    <th className="py-2 pr-3 text-right font-medium">Samples</th>
                    <th className="py-2 pr-3 text-right font-medium">TTFT avg</th>
                    <th className="py-2 pr-3 text-right font-medium">TTFT p90</th>
                    <th className="py-2 pr-3 text-right font-medium">Avg tok/s</th>
                    <th className="py-2 text-right font-medium">p10 tok/s</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line/40">
                  {summary.timedModels.map((item) => {
                    const perf = summarizePerf(item);
                    return (
                      <tr key={item.key}>
                        <td className="py-2 pr-3 font-semibold text-content">{item.model}</td>
                        <td className="py-2 pr-3">
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${TIER_META[item.tier].badgeClass}`}
                          >
                            {TIER_META[item.tier].label}
                          </span>
                        </td>
                        <td className="py-2 pr-3 text-right text-muted">{item.timedResponses}</td>
                        <td className="py-2 pr-3 text-right text-content">
                          {perf.avgTtftMs === null ? "—" : formatLatency(perf.avgTtftMs)}
                        </td>
                        <td className="py-2 pr-3 text-right text-muted">
                          {perf.p90TtftMs === null ? "—" : formatLatency(perf.p90TtftMs)}
                        </td>
                        <td className="py-2 pr-3 text-right font-semibold text-content">
                          {perf.avgTps === null ? "—" : `${perf.avgTps.toFixed(1)} tok/s`}
                        </td>
                        <td className="py-2 text-right text-muted">
                          {perf.p10Tps === null ? "—" : `${perf.p10Tps.toFixed(1)} tok/s`}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="mt-6 rounded-xl border border-line bg-panel p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="section-label">Models</p>
              <h2 className="mt-1 text-sm font-semibold">Most used models</h2>
            </div>
            <span className="text-xs text-muted">{summary.models.length} model(s)</span>
          </div>

          {summary.models.length === 0 ? (
            <p className="mt-4 text-xs text-muted">No model usage recorded in this time range.</p>
          ) : (
            <div className="mt-4 space-y-3">
              {summary.models.map((item) => {
                const value = metricValue(item, metric);
                const widthPct = Math.max(2, (value / maxModelValue) * 100);
                const cachePct =
                  item.inputTokens > 0
                    ? Math.round((item.cachedTokens / item.inputTokens) * 100)
                    : null;
                return (
                  <div key={item.key} className="space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-semibold text-content">{item.model}</span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${TIER_META[item.tier].badgeClass}`}
                        >
                          {TIER_META[item.tier].label}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-muted">
                        <span>{item.responses.toLocaleString()} resp</span>
                        <span>
                          {formatTokens(item.inputTokens)} in / {formatTokens(item.outputTokens)}{" "}
                          out
                        </span>
                        {cachePct === null ? null : <span>{cachePct}% cached</span>}
                        {item.costUsd === null ? null : (
                          <span className="font-semibold text-content">
                            {formatUsd(item.costUsd)}
                          </span>
                        )}
                        {item.savingsUsd === null ? null : (
                          <span className="font-semibold text-accent">
                            saved ~{formatUsd(item.savingsUsd)}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-canvas">
                      <div
                        style={{ width: `${widthPct}%` }}
                        className={`h-full rounded-full ${TIER_META[item.tier].colorClass}`}
                      />
                    </div>
                    <p className="font-mono text-[10px] text-muted">
                      {Object.entries(item.sources)
                        .sort(([, left], [, right]) => right - left)
                        .map(([label, count]) => `${label} ${count.toLocaleString()}`)
                        .join(" · ")}
                    </p>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function StatCard({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-xl border border-line bg-panel p-4">
      <p className="text-[11px] font-medium text-muted">{label}</p>
      <p className="mt-1 font-mono text-xl font-semibold text-content">{value}</p>
      {hint ? <p className="mt-1 text-[10px] text-muted">{hint}</p> : null}
    </div>
  );
}

function classifyUsageTier(entry: ModelUsageEntry): UsageTier {
  if (!entry.routeSlug) return "native";
  return entry.model.endsWith("-flex") ? "flex" : "standard";
}

function metricValue(item: AggregatedModelUsage, metric: MetricKey): number {
  if (metric === "tokens") return item.totalTokens;
  if (metric === "cost") return item.costUsd ?? item.savingsUsd ?? 0;
  return item.responses;
}

function cutoffDayFor(range: RangeKey): string | undefined {
  if (range === "all") return undefined;
  const daysBack = range === "1d" ? 0 : range === "7d" ? 6 : 29;
  const date = new Date(Date.now() - daysBack * 86_400_000);
  return date.toISOString().slice(0, 10);
}

interface PricingIndex {
  byKey: Map<string, RoutePricingConfig>;
  standardBySlug: Map<string, RoutePricingConfig>;
}

function buildPricingIndex(routes: readonly ModelRouteConfig[]): PricingIndex {
  const byKey = new Map<string, RoutePricingConfig>();
  const standardBySlug = new Map<string, RoutePricingConfig>();
  for (const route of routes) {
    if (route.pricing) {
      byKey.set(route.model.slug, route.pricing);
      if (route.upstream_model) byKey.set(route.upstream_model, route.pricing);
      if (!route.model.slug.endsWith("-flex") && !(route.upstream_model ?? "").endsWith("-flex")) {
        standardBySlug.set(route.model.slug, route.pricing);
        if (route.upstream_model) {
          standardBySlug.set(stripProvider(route.upstream_model), route.pricing);
        }
      }
    }
    for (const target of route.targets ?? []) {
      if (!target.pricing || !target.upstream_model) continue;
      byKey.set(target.upstream_model, target.pricing);
      byKey.set(`${route.model.slug}:${target.upstream_model}`, target.pricing);
      if (!target.upstream_model.endsWith("-flex")) {
        standardBySlug.set(route.model.slug, target.pricing);
        standardBySlug.set(stripProvider(target.upstream_model), target.pricing);
      }
    }
  }
  return { byKey, standardBySlug };
}

function stripProvider(model: string): string {
  const dot = model.indexOf(".");
  return dot >= 0 ? model.slice(dot + 1) : model;
}

function lookupPricing(
  index: PricingIndex,
  model: string,
  routeSlug?: string,
): RoutePricingConfig | undefined {
  if (routeSlug) {
    const exact = index.byKey.get(`${routeSlug}:${model}`);
    if (exact) return exact;
  }
  return index.byKey.get(model) ?? (routeSlug ? index.byKey.get(routeSlug) : undefined);
}

function lookupStandardPricing(index: PricingIndex, model: string): RoutePricingConfig | undefined {
  return index.standardBySlug.get(model) ?? index.standardBySlug.get(stripProvider(model));
}

function computeCostUsd(item: AggregatedModelUsage, pricing: RoutePricingConfig): number {
  const uncachedInput = Math.max(0, item.inputTokens - item.cachedTokens);
  const inputRate = pricing.input ?? 0;
  const cacheReadRate = pricing.cache_read ?? inputRate;
  const outputRate = pricing.output ?? 0;
  return (
    (uncachedInput * inputRate +
      item.cachedTokens * cacheReadRate +
      item.outputTokens * outputRate) /
    1_000_000
  );
}

function summarizePerf(data: {
  timedResponses: number;
  totalTtftMs: number;
  totalStreamMs: number;
  timedOutputTokens: number;
  ttftSamplesMs: number[];
  tpsSamples: number[];
}): TierPerformance {
  if (data.timedResponses === 0) {
    return {
      timedResponses: 0,
      avgTtftMs: null,
      p90TtftMs: null,
      avgTps: null,
      p10Tps: null,
    };
  }
  return {
    timedResponses: data.timedResponses,
    avgTtftMs: data.totalTtftMs / data.timedResponses,
    p90TtftMs: percentile(data.ttftSamplesMs, 0.9),
    avgTps:
      data.totalStreamMs >= 50 && data.timedOutputTokens > 0
        ? data.timedOutputTokens / (data.totalStreamMs / 1000)
        : null,
    p10Tps: percentile(data.tpsSamples, 0.1),
  };
}

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx] ?? null;
}

function formatLatency(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)} ms`;
}

function formatTokens(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

function formatUsd(value: number): string {
  if (value >= 100) return `$${value.toFixed(0)}`;
  if (value >= 1) return `$${value.toFixed(2)}`;
  return `$${value.toFixed(4)}`;
}

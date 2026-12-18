import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { getModelRoutes, getUsage } from "../lib/api.ts";
import type { ModelRouteConfig, ModelUsageEntry, RoutePricingConfig } from "../lib/types.ts";

type RangeKey = "1d" | "7d" | "30d" | "all";
type MetricKey = "responses" | "tokens" | "cost";
type UsageTier = "enterprise" | "flex" | "standard";

interface AggregatedModelUsage {
  key: string;
  model: string;
  routeSlug?: string;
  tier: UsageTier;
  responses: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number | null;
}

const TIER_META: Record<UsageTier, { label: string; colorClass: string; badgeClass: string }> = {
  enterprise: {
    label: "Enterprise (Native)",
    colorClass: "bg-accent",
    badgeClass: "bg-accent-dim text-accent",
  },
  flex: {
    label: "Gateway Flex",
    colorClass: "bg-sky-500",
    badgeClass: "bg-sky-500/15 text-sky-400",
  },
  standard: {
    label: "Gateway Standard",
    colorClass: "bg-amber-500",
    badgeClass: "bg-amber-500/15 text-amber-400",
  },
};

export function UsagePage() {
  const [range, setRange] = useState<RangeKey>("30d");
  const [metric, setMetric] = useState<MetricKey>("responses");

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

  const summary = useMemo(() => {
    const days = usageQuery.data?.days ?? {};
    const cutoff = cutoffDayFor(range);
    const byModel = new Map<string, AggregatedModelUsage>();

    for (const [day, entries] of Object.entries(days)) {
      if (cutoff !== undefined && day < cutoff) continue;
      for (const entry of Object.values(entries)) {
        const tier = classifyUsageTier(entry);
        const key = `${tier}:${entry.model}`;
        const existing = byModel.get(key) ?? {
          key,
          model: entry.model,
          routeSlug: entry.routeSlug,
          tier,
          responses: 0,
          inputTokens: 0,
          cachedTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          costUsd: null,
        };
        existing.responses += entry.responses;
        existing.inputTokens += entry.inputTokens;
        existing.cachedTokens += entry.cachedTokens;
        existing.outputTokens += entry.outputTokens;
        existing.reasoningTokens += entry.reasoningTokens;
        existing.totalTokens += entry.inputTokens + entry.outputTokens;
        byModel.set(key, existing);
      }
    }

    const models: AggregatedModelUsage[] = [];
    const tierTotals: Record<UsageTier, { responses: number; tokens: number; costUsd: number }> = {
      enterprise: { responses: 0, tokens: 0, costUsd: 0 },
      flex: { responses: 0, tokens: 0, costUsd: 0 },
      standard: { responses: 0, tokens: 0, costUsd: 0 },
    };

    let totalResponses = 0;
    let totalInput = 0;
    let totalCached = 0;
    let totalOutput = 0;
    let totalCostUsd = 0;
    let pricedEntries = 0;

    for (const item of byModel.values()) {
      const pricing = lookupPricing(pricingIndex, item.model, item.routeSlug);
      if (item.tier !== "enterprise" && pricing !== undefined) {
        item.costUsd = computeCostUsd(item, pricing);
        totalCostUsd += item.costUsd;
        tierTotals[item.tier].costUsd += item.costUsd;
        pricedEntries++;
      }
      totalResponses += item.responses;
      totalInput += item.inputTokens;
      totalCached += item.cachedTokens;
      totalOutput += item.outputTokens;
      tierTotals[item.tier].responses += item.responses;
      tierTotals[item.tier].tokens += item.totalTokens;
      models.push(item);
    }

    models.sort((a, b) => metricValue(b, metric) - metricValue(a, metric));

    return {
      models,
      tierTotals,
      totalResponses,
      totalTokens: totalInput + totalOutput,
      cacheHitRate: totalInput > 0 ? Math.round((totalCached / totalInput) * 100) : null,
      totalCostUsd,
      hasPricing: pricedEntries > 0,
    };
  }, [usageQuery.data?.days, range, metric, pricingIndex]);

  const tierTotalValue =
    metric === "cost"
      ? summary.tierTotals.enterprise.costUsd +
        summary.tierTotals.flex.costUsd +
        summary.tierTotals.standard.costUsd
      : metric === "tokens"
        ? summary.tierTotals.enterprise.tokens +
          summary.tierTotals.flex.tokens +
          summary.tierTotals.standard.tokens
        : summary.tierTotals.enterprise.responses +
          summary.tierTotals.flex.responses +
          summary.tierTotals.standard.responses;

  const maxModelValue = Math.max(1, ...summary.models.map((item) => metricValue(item, metric)));

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl p-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="section-label">Telemetry</p>
            <h1 className="mt-2 text-2xl font-semibold tracking-tight">Usage &amp; cost</h1>
            <p className="mt-2 max-w-xl text-sm leading-6 text-muted">
              Persisted daily usage across Enterprise (native), AI Gateway Flex, and AI Gateway
              Standard tiers, with cost estimates from route pricing metadata.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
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

        <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <StatCard label="Responses" value={summary.totalResponses.toLocaleString()} />
          <StatCard label="Total tokens" value={formatTokens(summary.totalTokens)} />
          <StatCard
            label="Prompt cache hit"
            value={summary.cacheHitRate === null ? "—" : `${summary.cacheHitRate}%`}
          />
          <StatCard
            label="Est. gateway cost"
            value={summary.hasPricing ? formatUsd(summary.totalCostUsd) : "—"}
            hint="Enterprise native excluded"
          />
        </div>

        <section className="mt-6 rounded-xl border border-line bg-panel p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="section-label">Tier split</p>
              <h2 className="mt-1 text-sm font-semibold">
                Enterprise vs. Gateway Flex vs. Gateway Standard
              </h2>
            </div>
            <span className="text-xs text-muted">100% stacked by {metric}</span>
          </div>

          {tierTotalValue === 0 ? (
            <p className="mt-4 text-xs text-muted">No usage recorded in this time range.</p>
          ) : (
            <>
              <div className="mt-4 flex h-4 w-full overflow-hidden rounded-full bg-canvas">
                {(["enterprise", "flex", "standard"] as const).map((tier) => {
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
                {(["enterprise", "flex", "standard"] as const).map((tier) => {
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
                        {tier !== "enterprise" && bucket.costUsd > 0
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
                      </div>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-canvas">
                      <div
                        style={{ width: `${widthPct}%` }}
                        className={`h-full rounded-full ${TIER_META[item.tier].colorClass}`}
                      />
                    </div>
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
  if (!entry.routeSlug) return "enterprise";
  return entry.model.endsWith("-flex") ? "flex" : "standard";
}

function metricValue(item: AggregatedModelUsage, metric: MetricKey): number {
  if (metric === "tokens") return item.totalTokens;
  if (metric === "cost") return item.costUsd ?? 0;
  return item.responses;
}

function cutoffDayFor(range: RangeKey): string | undefined {
  if (range === "all") return undefined;
  const daysBack = range === "1d" ? 0 : range === "7d" ? 6 : 29;
  const date = new Date(Date.now() - daysBack * 86_400_000);
  return date.toISOString().slice(0, 10);
}

function buildPricingIndex(routes: readonly ModelRouteConfig[]): Map<string, RoutePricingConfig> {
  const index = new Map<string, RoutePricingConfig>();
  for (const route of routes) {
    if (route.pricing) {
      index.set(route.model.slug, route.pricing);
      if (route.upstream_model) index.set(route.upstream_model, route.pricing);
    }
    for (const target of route.targets ?? []) {
      if (!target.pricing) continue;
      if (target.upstream_model) {
        index.set(target.upstream_model, target.pricing);
        index.set(`${route.model.slug}:${target.upstream_model}`, target.pricing);
      }
    }
  }
  return index;
}

function lookupPricing(
  index: ReadonlyMap<string, RoutePricingConfig>,
  model: string,
  routeSlug?: string,
): RoutePricingConfig | undefined {
  if (routeSlug) {
    const exact = index.get(`${routeSlug}:${model}`);
    if (exact) return exact;
  }
  return index.get(model) ?? (routeSlug ? index.get(routeSlug) : undefined);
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

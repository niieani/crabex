import { brotliDecompressSync } from "node:zlib";
import type { ModelAdjustment, ModelRoute, ModelRouteSetData } from "./model-routes.ts";
import { modelsFixture } from "./models-fixture.ts";

export type ModelDefinition = Record<string, unknown> & { slug: string };
export const NATIVE_SPAWN_MODEL_SLOT_COUNT = 5;

type ModelsResponse = Record<string, unknown> & { models: ModelDefinition[] };

/**
 * Fixture integration for the models list: `pins` are slugs served from the
 * baked-in fixture instead of the fetched upstream definition, and fixture
 * models act as template fallbacks for routes whose template slug is not in
 * the upstream list at all.
 */
export interface ModelsFixtureOptions {
  models: ModelDefinition[];
  pins?: readonly string[];
}

/** Check instruction edits against the same upstream/fixture template selected for /models. */
export function validateTemplateReplacements(
  set: ModelRouteSetData,
  upstreamResponse?: unknown,
  fixtureModels: ModelDefinition[] = modelsFixture(),
): void {
  const templates = resolveTemplates(upstreamResponse, {
    models: fixtureModels,
    pins: set.fixture_pins,
  });
  for (const [index, route] of set.routes.entries()) {
    const replacements = route.model.template_replacements ?? [];
    if (replacements.length === 0) continue;
    const template = templates.get(route.model.template_slug);
    if (!template) {
      throw new Error(
        `route[${index}].model.template_slug ${route.model.template_slug} cannot be resolved for template_replacements`,
      );
    }
    const messages = { ...template, ...route.model.overrides }.model_messages;
    if (!isRecord(messages) || typeof messages.instructions_template !== "string") {
      throw new Error(
        `route[${index}].model.template_replacements requires an instruction template`,
      );
    }
    applyInstructionReplacements(
      messages.instructions_template,
      replacements,
      `route[${index}].model.template_replacements`,
    );
  }
}

function resolveTemplates(
  response: unknown,
  fixture?: ModelsFixtureOptions,
): Map<string, ModelDefinition> {
  const fixtureBySlug = new Map((fixture?.models ?? []).map((model) => [model.slug, model]));
  const pins = new Set(fixture?.pins ?? []);
  const upstream =
    isRecord(response) && Array.isArray(response.models)
      ? modelDefinitions(response.models, "upstream /models response.models")
      : [];
  const templates = new Map(
    upstream.map((model) => [
      model.slug,
      pins.has(model.slug) ? (fixtureBySlug.get(model.slug) ?? model) : model,
    ]),
  );
  for (const model of fixture?.models ?? [])
    if (!templates.has(model.slug)) templates.set(model.slug, model);
  return templates;
}

function applyInstructionReplacements(
  source: string,
  replacements: readonly { find: string; replace: string }[],
  label: string,
): string {
  let instructions = source;
  for (const { find, replace } of replacements) {
    const first = instructions.indexOf(find);
    if (first < 0 || instructions.indexOf(find, first + find.length) >= 0) {
      throw new Error(`${label} find ${JSON.stringify(find)} must match exactly once`);
    }
    instructions = instructions.slice(0, first) + replace + instructions.slice(first + find.length);
  }
  return instructions;
}

export function transformModels(
  response: unknown,
  modelRoutes: readonly ModelRoute[],
  adjustments: readonly ModelAdjustment[] = [],
  fixture?: ModelsFixtureOptions,
): ModelsResponse {
  if (!isRecord(response)) {
    throw new Error("upstream /models response must be a JSON object");
  }

  const fixtureBySlug = new Map((fixture?.models ?? []).map((model) => [model.slug, model]));
  const pins = new Set(fixture?.pins ?? []);
  const upstreamModels = modelDefinitions(response.models, "upstream /models response.models").map(
    (model) => (pins.has(model.slug) ? (fixtureBySlug.get(model.slug) ?? model) : model),
  );
  const templates = resolveTemplates(response, fixture);
  const enabledRoutes = modelRoutes.filter((route) => route.enabled);
  const advertisedSlugs = new Set<string>();
  const advertisedModels = enabledRoutes.map((route) => {
    if (advertisedSlugs.has(route.model.slug)) {
      throw new Error(`duplicate routed model slug: ${route.model.slug}`);
    }
    advertisedSlugs.add(route.model.slug);

    const template = templates.get(route.model.templateSlug);
    if (!template) {
      throw new Error(
        `routed model ${route.model.slug} requires missing template ${route.model.templateSlug}`,
      );
    }
    for (const field of Object.keys(route.model.overrides)) {
      if (!Object.hasOwn(template, field)) {
        throw new Error(
          `routed model ${route.model.slug} overrides missing template field ${field}`,
        );
      }
    }
    const model: ModelDefinition = {
      ...template,
      ...route.model.overrides,
      description: route.model.description,
      display_name: route.model.displayName,
      priority: route.model.priority,
      slug: route.model.slug,
    };
    if (route.model.templateReplacements.length > 0) {
      const messages = model.model_messages;
      if (!isRecord(messages) || typeof messages.instructions_template !== "string") {
        throw new Error(`routed model ${route.model.slug} requires an instruction template`);
      }
      const instructions = applyInstructionReplacements(
        messages.instructions_template,
        route.model.templateReplacements,
        `routed model ${route.model.slug} requires exactly one instruction match:`,
      );
      model.model_messages = { ...messages, instructions_template: instructions };
      model.base_instructions = instructions;
    }
    if (route.api === "anthropic-messages" || route.api === "gemini") {
      const isGemini = route.api === "gemini";
      const thinking = isGemini ? route.gemini?.thinking : route.anthropic?.thinking;
      const thinkingRequired = isGemini
        ? route.gemini?.thinking_required
        : route.anthropic?.thinking_required;
      const defaultContextWindow = isGemini ? 1000000 : 200000;
      model.use_responses_lite = false;
      model.tool_mode = route.model.overrides.tool_mode ?? null;
      model.supports_reasoning_summary_parameter = false;
      model.support_verbosity = false;
      model.supports_search_tool = false;
      model.web_search_tool_type = "text";
      model.supports_image_detail_original = false;
      const hasFlexPair =
        isGemini &&
        route.targets.some((t) => t.enabled && t.upstreamModel?.endsWith("-flex") === true) &&
        route.targets.some(
          (t) => t.enabled && t.kind !== "native" && !(t.upstreamModel ?? "").endsWith("-flex"),
        );
      model.additional_speed_tiers = hasFlexPair ? ["fast"] : [];
      model.service_tiers = hasFlexPair
        ? [
            {
              id: "priority",
              name: "Fast",
              description: "Skip flex, use standard tier",
            },
          ]
        : [];
      model.available_access_programs = { cyber: [] };
      model.availability_nux = null;
      model.max_context_window = route.model.overrides.context_window ?? defaultContextWindow;
      model.context_window = route.model.overrides.context_window ?? defaultContextWindow;
      model.default_reasoning_level =
        route.model.overrides.default_reasoning_level ??
        (thinking === "disabled" ? "none" : "medium");
      const reasoningLevels =
        route.model.overrides.supported_reasoning_levels ??
        (thinking === "disabled"
          ? ["none"]
          : [
              ...(thinkingRequired ? [] : ["none"]),
              "low",
              "medium",
              "high",
              "xhigh",
              ...(isGemini ? [] : ["max"]),
            ]);
      model.supported_reasoning_levels = Array.isArray(reasoningLevels)
        ? reasoningLevels.map((effort: unknown) =>
            typeof effort === "string"
              ? {
                  effort,
                  description:
                    effort === "none" ? "Disable thinking" : `${effort} reasoning effort`,
                }
              : effort,
          )
        : reasoningLevels;
    }
    delete model.upgrade;
    return model;
  });

  const combined = prependModels({ ...response, models: upstreamModels }, advertisedModels);
  const routeBySlug = new Map(enabledRoutes.map((route) => [route.model.slug, route]));
  return {
    ...combined,
    models: combined.models.map((model) => {
      const adjustment = adjustments.find((item) => item.slug === model.slug);
      const adjusted =
        adjustment === undefined
          ? model
          : (deepMerge(model, adjustment.overrides) as ModelDefinition);
      const route = routeBySlug.get(model.slug);
      return route === undefined ? adjusted : gateModelCapabilities(adjusted, route);
    }),
  };
}

export interface TransformModelsResponseOptions {
  routes?: readonly ModelRoute[];
  adjustments?: readonly ModelAdjustment[];
  fixture?: ModelsFixtureOptions;
  observe?: (body: unknown) => Promise<void> | void;
  applyTransformations?: (models: ModelDefinition[]) => ModelDefinition[];
  preferNativeSpawnModels?: boolean;
}

export async function transformModelsResponse(
  response: Response,
  options: TransformModelsResponseOptions = {},
): Promise<Response> {
  if (!response.ok) {
    return response;
  }
  const routes = (options.routes ?? []).filter((route) => route.enabled);
  const adjustments = options.adjustments ?? [];
  const observe = options.observe;
  const applyTransformations = options.applyTransformations;
  const bytes = new Uint8Array(await response.arrayBuffer());
  const passthrough = () =>
    new Response(bytes, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  const hasListTransforms =
    routes.length > 0 || adjustments.length > 0 || (options.fixture?.pins?.length ?? 0) > 0;
  let body: unknown;
  try {
    const contentEncoding = response.headers.get("content-encoding")?.toLowerCase() ?? "identity";
    body = JSON.parse(new TextDecoder().decode(await decodeBody(bytes, contentEncoding)));
  } catch {
    // Not decodable JSON; only fail when list transforms were requested.
    return hasListTransforms
      ? new Response("Could not advertise routed models: upstream response is not decodable JSON", {
          status: 502,
        })
      : passthrough();
  }
  try {
    await observe?.(body);
  } catch {
    // observation is best-effort
  }
  let transformed: unknown = body;
  if (hasListTransforms) {
    try {
      transformed = transformModels(body, routes, adjustments, options.fixture);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "unknown error";
      return new Response(`Could not advertise routed models: ${detail}`, { status: 502 });
    }
  }
  if (applyTransformations !== undefined) {
    const models = modelsArrayOf(transformed);
    if (models === undefined) {
      if (!hasListTransforms) return passthrough();
    } else {
      const next = applyTransformations(models);
      if (next !== models) {
        transformed = { ...(transformed as Record<string, unknown>), models: next };
      } else if (!hasListTransforms) {
        // String transformations matched nothing; preserve the raw response.
        return passthrough();
      }
    }
  } else if (!hasListTransforms) {
    return passthrough();
  }
  if (routes.length > 0) {
    const models = modelsArrayOf(transformed);
    if (models !== undefined) {
      const routeBySlug = new Map(routes.map((route) => [route.model.slug, route]));
      transformed = {
        ...(transformed as Record<string, unknown>),
        models: models.map((model) => {
          const route = routeBySlug.get(model.slug);
          return route === undefined ? model : gateModelCapabilities(model, route);
        }),
      };
    }
  }
  if (options.preferNativeSpawnModels) {
    const models = modelsArrayOf(transformed);
    if (models !== undefined) {
      transformed = {
        ...(transformed as Record<string, unknown>),
        models: prioritizeNativeSpawnModels(models, routes),
      };
    }
  }
  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  headers.delete("etag");
  return Response.json(transformed, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

/** Codex sorts by priority before taking its first five picker-visible V2 models. */
export function nativeSpawnModelSlots(models: readonly ModelDefinition[]): string[] {
  return catalogPriorityOrder(models)
    .filter((model) => model.visibility === "list" && model.multi_agent_version !== "disabled")
    .slice(0, NATIVE_SPAWN_MODEL_SLOT_COUNT)
    .map((model) => model.slug);
}

/** Move plaintext routes behind all native-capable entries, including upstream models. */
export function prioritizeNativeSpawnModels(
  models: readonly ModelDefinition[],
  routes: readonly ModelRoute[],
): ModelDefinition[] {
  const plaintext = new Set(
    routes.filter((route) => route.handoffClass === "plaintext").map((route) => route.model.slug),
  );
  const ordered = catalogPriorityOrder(models);
  const native = ordered.filter((model) => !plaintext.has(model.slug));
  const routed = ordered.filter((model) => plaintext.has(model.slug));
  const partitioned = [...native, ...routed];
  if (partitioned.every((model, index) => model === ordered[index])) return ordered;
  return partitioned.map((model, index) => ({ ...model, priority: index + 1 }));
}

function catalogPriorityOrder(models: readonly ModelDefinition[]): ModelDefinition[] {
  return [...models].sort((left, right) => {
    const leftPriority =
      typeof left.priority === "number" ? left.priority : Number.MAX_SAFE_INTEGER;
    const rightPriority =
      typeof right.priority === "number" ? right.priority : Number.MAX_SAFE_INTEGER;
    return leftPriority - rightPriority;
  });
}

function gateModelCapabilities(model: ModelDefinition, route: ModelRoute): ModelDefinition {
  const searchAction = route.toolPolicy.tool_search;
  const customUnavailable =
    route.toolPolicy.custom === "reject" || route.toolPolicy.custom === "omit";
  const translatedCustom =
    (route.api ?? "responses") === "responses" && route.toolPolicy.custom === "translate";
  return {
    ...model,
    ...(searchAction === "translate"
      ? { supports_search_tool: true }
      : searchAction === "omit" || searchAction === "reject"
        ? { supports_search_tool: false }
        : {}),
    ...(customUnavailable ? { apply_patch_tool_type: null, tool_mode: "direct" } : {}),
    ...(translatedCustom ? { apply_patch_tool_type: "freeform" } : {}),
  };
}

function modelsArrayOf(body: unknown): ModelDefinition[] | undefined {
  if (!isRecord(body) || !Array.isArray(body.models)) return undefined;
  return body.models.every((model) => isRecord(model) && typeof model.slug === "string")
    ? (body.models as ModelDefinition[])
    : undefined;
}

export function deepMerge(base: unknown, overrides: unknown): unknown {
  if (!isRecord(base) || !isRecord(overrides)) {
    return overrides;
  }
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    merged[key] = key in merged ? deepMerge(merged[key], value) : value;
  }
  return merged;
}

export async function decodeBody(body: Uint8Array, contentEncoding: string): Promise<Uint8Array> {
  if (contentEncoding === "identity" || contentEncoding.length === 0) {
    return body;
  }
  if (contentEncoding === "zstd") {
    return new Uint8Array(await Bun.zstdDecompress(body));
  }
  if (contentEncoding === "br") return new Uint8Array(brotliDecompressSync(body));
  if (contentEncoding === "deflate" || contentEncoding === "gzip") {
    const stream = new Blob([body.buffer as ArrayBuffer])
      .stream()
      .pipeThrough(
        new DecompressionStream(
          contentEncoding as ConstructorParameters<typeof DecompressionStream>[0],
        ),
      );
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  throw new Error(`unsupported Content-Encoding: ${contentEncoding}`);
}

function prependModels(response: unknown, localModels: readonly ModelDefinition[]): ModelsResponse {
  if (!isRecord(response)) {
    throw new Error("upstream /models response must be a JSON object");
  }
  const upstreamModels = modelDefinitions(response.models, "upstream /models response.models");
  const seenSlugs = new Set<string>();
  const models = [...localModels, ...upstreamModels].filter((model) => {
    if (seenSlugs.has(model.slug)) {
      return false;
    }
    seenSlugs.add(model.slug);
    return true;
  });

  return { ...response, models };
}

function modelDefinitions(value: unknown, source: string): ModelDefinition[] {
  if (!Array.isArray(value)) {
    throw new Error(`${source} must be a JSON array`);
  }
  return value.map((model, index) => parseModelDefinition(model, `${source}[${index}]`));
}

function parseModelDefinition(value: unknown, source: string): ModelDefinition {
  if (!isRecord(value) || typeof value.slug !== "string" || value.slug.length === 0) {
    throw new Error(`${source} must be an object with a non-empty string slug`);
  }
  return value as ModelDefinition;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

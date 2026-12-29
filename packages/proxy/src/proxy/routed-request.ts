import type { ModelRoute } from "../routing/model-routes.ts";
import { authorizationFor, responseTargetUrl } from "../routing/model-routes.ts";
import { applyRouteToolPolicy, ToolPolicyError } from "../routing/tool-policy.ts";
import { preparePlaintextAgentMessages } from "./multi-agent-handoff.ts";
import { sanitizeMixedProviderHistory } from "./mixed-provider-history.ts";
import { NativeRoutedAgentsBridge, type RoutedAgentRegistry } from "./native-routed-agents.ts";
import { httpPayloadFor } from "./responses-bridge.ts";
import { createResponsesToolBridge, type ResponsesToolBridge } from "./responses-tool-bridge.ts";
import type { SearchBrokerConfig } from "../config/proxy-config-store.ts";
import {
  needsSearchBroker,
  resolveSearchBroker,
  type NativeSearchLogin,
  type SearchBroker,
} from "./search-broker.ts";
import {
  prepareStoredRequest,
  storedResponseKey,
  type PreparedStoredRequest,
  type StoredResponseState,
  type StoredResponseRegistry,
} from "./stored-response-continuation.ts";
import type { LoadedToolRegistry } from "./tool-search.ts";

type Payload = Record<string, unknown>;

export interface RoutedRequestContext {
  route: ModelRoute;
  routes: readonly ModelRoute[];
  payload: Payload;
  search: string;
  sessionKey?: string;
  sourceFamily?: string;
  targetFamily?: string;
  plaintextHandoffEnabled?: boolean;
  routedAgents?: {
    registry: RoutedAgentRegistry;
    scope: string;
    callerPath?: string;
    instructions?: string;
  };
  searchBroker?: {
    config?: SearchBrokerConfig;
    /** The request's own ChatGPT login, for the broker's native source only. */
    login?: NativeSearchLogin;
    observedModelsBody?: unknown;
  };
  localWarmup?: boolean;
  storedResponses: StoredResponseRegistry;
  fallbackStoredResponse?: StoredResponseState;
  loadedTools: LoadedToolRegistry;
}

interface Preflight {
  omittedTypes: string[];
  policyPayload: Payload;
  agentPayload: Payload;
}

export type RoutedRequestPreparation =
  | ({ kind: "warmup" } & Preflight)
  | ({
      kind: "ready";
      authorization: string;
      searchBroker?: SearchBroker;
      translatedPayload: Payload;
      translated: boolean;
      toolBridge?: ResponsesToolBridge;
      routedAgents?: NativeRoutedAgentsBridge;
      storedRequest?: PreparedStoredRequest;
      responseStateKey?: string;
    } & Preflight)
  | {
      kind: "failed";
      phase: "policy" | "preflight" | "upstream" | "translation";
      error: unknown;
      omittedTypes: string[];
      policyPayload?: Payload;
      agentPayload?: Payload;
    };

/** Shared request preparation for routed HTTP and WebSocket-to-HTTP creates. */
export function prepareRoutedRequest(context: RoutedRequestContext): RoutedRequestPreparation {
  const { route, payload } = context;
  let policy: ReturnType<typeof applyRouteToolPolicy>;
  try {
    const normalized =
      route.api === "anthropic-messages" || route.api === "gemini"
        ? normalizeResponsesTools(payload)
        : payload;
    policy = applyRouteToolPolicy(route, normalized);
  } catch (error) {
    return { kind: "failed", phase: "policy", error, omittedTypes: [] };
  }
  let agentPayload: Payload;
  try {
    const sanitized = sanitizeMixedProviderHistory(policy.payload, {
      target:
        route.api === "anthropic-messages"
          ? "anthropic"
          : route.api === "gemini"
            ? "gemini"
            : "responses",
      sourceFamily: context.sourceFamily,
      targetFamily: context.targetFamily,
    });
    agentPayload =
      route.handoffClass === "plaintext"
        ? preparePlaintextAgentMessages(
            sanitized,
            route.model.slug,
            context.plaintextHandoffEnabled,
          )
        : sanitized;
  } catch (error) {
    return {
      kind: "failed",
      phase: "preflight",
      error,
      omittedTypes: policy.omittedTypes,
      policyPayload: policy.payload,
    };
  }
  const preflight = {
    omittedTypes: policy.omittedTypes,
    policyPayload: policy.payload,
    agentPayload,
  };
  if (context.localWarmup && payload.generate === false) return { kind: "warmup", ...preflight };

  let authorization: string;
  let searchBroker: SearchBroker | undefined;
  try {
    authorization = authorizationFor(route, process.env);
    searchBroker = needsSearchBroker(route, agentPayload.tools)
      ? resolveSearchBroker({ route, routes: context.routes, ...context.searchBroker })
      : undefined;
  } catch (error) {
    return { kind: "failed", phase: "upstream", error, ...preflight };
  }

  try {
    const forwardedPayload = httpPayloadFor(agentPayload, {
      forwardAccessPrograms: route.forwardAccessPrograms,
      storeResponses: route.bridgeResponseState === "stored",
      stripCodexExtensions: route.handoffClass === "plaintext",
    });
    const routedAgents =
      context.routedAgents &&
      route.api !== "anthropic-messages" &&
      route.api !== "gemini" &&
      route.handoffClass === "native-encrypted"
        ? new NativeRoutedAgentsBridge(
            context.routes
              .filter(
                (candidate) =>
                  candidate.enabled &&
                  candidate.transport === "http" &&
                  candidate.handoffClass === "plaintext",
              )
              .map((candidate) => ({
                slug: candidate.model.slug,
                ...(candidate.agentGuidance ? { guidance: candidate.agentGuidance } : {}),
              })),
            context.routedAgents.scope,
            context.routedAgents.registry,
            context.routedAgents.callerPath,
            context.routedAgents.instructions,
          )
        : undefined;
    const scopedKey = storedResponseKey(
      context.sessionKey,
      route.model.slug,
      responseTargetUrl(route, context.search).toString(),
      route.targets[0]?.upstreamModel ?? route.model.slug,
      authorization,
    );
    const responseStateKey = route.bridgeResponseState === "stored" ? scopedKey : undefined;
    const storedRequest =
      route.bridgeResponseState === "stored"
        ? prepareStoredRequest(
            forwardedPayload,
            route.model.slug,
            responseStateKey === undefined
              ? context.fallbackStoredResponse
              : context.storedResponses.get(responseStateKey),
          )
        : undefined;
    // Observe full Codex-visible history before a stored continuation trims it.
    const observedPayload = routedAgents?.request(forwardedPayload) ?? forwardedPayload;
    const requestPayload = storedRequest?.payload ?? forwardedPayload;
    const searchPayload =
      route.toolPolicy.tool_search === "translate"
        ? context.loadedTools.prepare(route.model.slug, scopedKey, forwardedPayload, requestPayload)
        : requestPayload;
    const routedPayload =
      searchPayload === forwardedPayload
        ? observedPayload
        : (routedAgents?.request(searchPayload) ?? searchPayload);
    const toolBridge = createResponsesToolBridge(route, routedPayload.tools);
    const translatedPayload = toolBridge?.request(routedPayload) ?? routedPayload;
    return {
      kind: "ready",
      ...preflight,
      authorization,
      ...(searchBroker === undefined ? {} : { searchBroker }),
      translatedPayload,
      translated:
        toolBridge !== undefined ||
        searchPayload !== requestPayload ||
        routedPayload !== searchPayload,
      ...(toolBridge === undefined ? {} : { toolBridge }),
      ...(routedAgents === undefined ? {} : { routedAgents }),
      ...(storedRequest === undefined ? {} : { storedRequest }),
      ...(responseStateKey === undefined ? {} : { responseStateKey }),
    };
  } catch (error) {
    return { kind: "failed", phase: "translation", error, ...preflight };
  }
}

function isAdditionalTools(item: unknown): item is Payload {
  return (
    typeof item === "object" && item !== null && "type" in item && item.type === "additional_tools"
  );
}

function normalizeResponsesTools(payload: Payload): Payload {
  if (!Array.isArray(payload.input)) return payload;
  const additions = payload.input.filter(isAdditionalTools);
  if (additions.length === 0) return payload;
  if (payload.tools !== undefined && !Array.isArray(payload.tools))
    throw new ToolPolicyError("Responses tools requires a tools array");
  const tools = [...(payload.tools ?? [])];
  for (const addition of additions) {
    if (!Array.isArray(addition.tools))
      throw new ToolPolicyError("Responses additional_tools requires a tools array");
    mergeTools(tools, addition.tools);
  }
  // Anthropic flattens the `functions` namespace onto the wire. If Codex also
  // supplied a tool with that name at the top level, keep the newer namespace
  // declaration so the wire name remains unique and the call decodes correctly.
  const functions = tools.find(
    (tool) =>
      typeof tool === "object" &&
      tool !== null &&
      !Array.isArray(tool) &&
      tool.type === "namespace" &&
      tool.name === "functions",
  ) as Payload | undefined;
  const flattenedNames = new Set(
    (Array.isArray(functions?.tools) ? functions.tools : [])
      .map((tool) =>
        typeof tool === "object" && tool !== null && !Array.isArray(tool) ? tool.name : undefined,
      )
      .filter((name): name is string => typeof name === "string"),
  );
  const uniqueTools = tools.filter(
    (tool) =>
      typeof tool !== "object" ||
      tool === null ||
      Array.isArray(tool) ||
      tool.type === "namespace" ||
      !flattenedNames.has(tool.name as string),
  );
  return {
    ...payload,
    input: payload.input.filter((item) => !isAdditionalTools(item)),
    tools: uniqueTools,
  };
}

function mergeTools(target: unknown[], additions: unknown[]): void {
  for (const addition of additions) {
    if (typeof addition !== "object" || addition === null || Array.isArray(addition)) {
      target.push(addition);
      continue;
    }
    const tool = addition as Payload;
    const key = typeof tool.name === "string" ? tool.name : tool.type;
    const index = target.findIndex((candidate) => {
      if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate))
        return false;
      const existing = candidate as Payload;
      return (typeof existing.name === "string" ? existing.name : existing.type) === key;
    });
    if (index < 0) {
      target.push(tool);
    } else {
      const existing = target[index] as Payload;
      if (
        tool.type === "namespace" &&
        existing.type === "namespace" &&
        Array.isArray(tool.tools) &&
        Array.isArray(existing.tools)
      ) {
        const children = [...existing.tools];
        mergeTools(children, tool.tools);
        target[index] = { ...existing, ...tool, tools: children };
      } else {
        target[index] = tool;
      }
    }
  }
}

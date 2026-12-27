import type { ApprovedApp } from "../config/approved-apps.ts";

const WHOAMI_PATH = "/authapi/v1/user-auth-credential/whoami";
const BACKEND = "/backend-api";
const MCP_PATH = `${BACKEND}/ps/mcp`;
const INSTALLED_PATH = `${BACKEND}/ps/plugins/installed`;
const SIGNING_KEYS_PATH = `${BACKEND}/ps/plugins/signing-keys`;
const FILES_PATH = `${BACKEND}/files`;
const UPLOADED_PATH = /^\/backend-api\/files\/([A-Za-z0-9_-]{1,128})\/uploaded$/;

const INSTALLED_QUERY = [
  "scope",
  "limit",
  "includeDownloadUrls",
  "includeDisplayAssets",
  "pageToken",
];
/** Fields Codex sends to create a file (`upload_openai_file`). */
const FILE_FIELDS = new Set([
  "file_name",
  "file_size",
  "use_case",
  "codex_connector_id",
  "codex_action_name",
  "codex_model",
  "codex_thread_id",
]);
/** The headers upstream needs here. Turn metadata stays behind: it can repeat `_meta`. */
const FORWARDED_HEADERS = [
  "content-type",
  "mcp-protocol-version",
  "oai-product-sku",
  "originator",
  "user-agent",
  "version",
  "x-openai-product-sku",
];

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const CATALOG_TTL_MS = 5 * 60_000;
const MAX_CATALOG_PAGES = 20;
const MAX_UPLOADS_PER_KEY = 64;

const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

type Json = Record<string, unknown>;

export interface AppsRequest {
  method: string;
  path: string;
  search: URLSearchParams;
  headers: Headers;
  keyId: string;
  /** Reads the body; resolves to undefined unless it is a JSON object. */
  body: () => Promise<Json | undefined>;
}

/** Sends a request upstream with the host's login. */
export type AppsSender = (request: {
  method: string;
  path: string;
  headers: Headers;
  body?: string;
}) => Promise<Response>;

export interface AppsAnswer {
  response: Response;
  /** Set when the request was refused: why, for the host's log. */
  refused?: string;
}

export interface ApprovedAppsGate {
  /** Resolves to undefined for paths that have nothing to do with Apps. */
  handle(request: AppsRequest, send: AppsSender): Promise<AppsAnswer | undefined>;
}

interface AppTool {
  name: string;
  appId: string;
  /** Upstream's own `_codex_apps`, whose `resource_uri` decides which tool runs. */
  identity: Json;
  fileParams: string[];
  definition: Json;
}

interface Catalog {
  tools: AppTool[];
  /** Upstream's per-App entries (`_meta["openai/apps"]`). */
  apps: Json[];
}

/** Upstream could not answer; carries its status. */
class UpstreamAnswerError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`upstream answered ${status}`);
    this.status = status;
  }
}

/**
 * Lets clients use the ChatGPT Apps the host approved, and nothing else of its Apps, plugins or
 * files. The endpoints serve every App of the account, so answers are filtered, and calls are
 * rebuilt from upstream's own tool list: upstream runs the tool named by the request's
 * `_meta._codex_apps.resource_uri`, whatever its `name` says, so nothing of a client's `_meta`
 * may pass.
 */
export function createApprovedAppsGate(
  approvedApps: () => readonly ApprovedApp[],
  now: () => number = Date.now,
): ApprovedAppsGate {
  let cached: { catalog: Catalog; readAt: number } | undefined;
  /** Files each key uploaded, with their download URL once complete. */
  const uploads = new Map<string, Map<string, string | undefined>>();

  /** Every tool of the account, as upstream lists them. Shared: all keys use one account. */
  const readCatalog = async (request: AppsRequest, send: AppsSender): Promise<Catalog> => {
    if (cached !== undefined && now() - cached.readAt < CATALOG_TTL_MS) return cached.catalog;
    const headers = upstreamHeaders(request.headers);
    headers.set("content-type", "application/json");
    headers.set("accept", "application/json, text/event-stream");
    const catalog: Catalog = { tools: [], apps: [] };
    let cursor: string | undefined;
    for (let page = 0; page < MAX_CATALOG_PAGES; page += 1) {
      const response = await send({
        method: "POST",
        path: MCP_PATH,
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: page,
          method: "tools/list",
          ...(cursor === undefined ? {} : { params: { cursor } }),
        }),
      });
      const result = record((await readMcpAnswer(response)).result);
      if (!Array.isArray(result?.tools)) throw new UpstreamAnswerError(502);
      for (const definition of result.tools) {
        const tool = appTool(definition);
        if (tool !== undefined) catalog.tools.push(tool);
      }
      const apps = record(result._meta)?.["openai/apps"];
      if (Array.isArray(apps)) catalog.apps.push(...apps.filter(isRecord));
      cursor = typeof result.nextCursor === "string" ? result.nextCursor : undefined;
      if (cursor === undefined) break;
    }
    cached = { catalog, readAt: now() };
    return catalog;
  };

  const approvedTools = async (request: AppsRequest, send: AppsSender): Promise<AppTool[]> => {
    if (approvedApps().length === 0) return [];
    const { tools } = await readCatalog(request, send);
    // Read again: the list can change while the catalog is fetched.
    const approved = approvedApps();
    return tools.filter((tool) => isApprovedTool(tool, approved));
  };

  const installedPlugins = async (request: AppsRequest, send: AppsSender): Promise<AppsAnswer> => {
    // Codex removes plugins missing from this list, so revoking an App also removes its plugin.
    if (approvedApps().length === 0)
      return { response: Response.json({ plugins: [], pagination: { limit: 0 } }) };
    const query = new URLSearchParams();
    for (const name of INSTALLED_QUERY) {
      const value = request.search.get(name);
      if (value !== null) query.set(name, value);
    }
    const page = await readJson(
      await send({
        method: "GET",
        path: `${INSTALLED_PATH}${query.size === 0 ? "" : `?${query.toString()}`}`,
        headers: upstreamHeaders(request.headers),
      }),
    );
    if (!Array.isArray(page.plugins)) throw new UpstreamAnswerError(502);
    const approved = new Set(approvedApps().map(({ id }) => id));
    return {
      response: Response.json({
        plugins: page.plugins.filter((plugin) => isApprovedPlugin(plugin, approved)),
        pagination: page.pagination,
      }),
    };
  };

  const callTool = async (
    request: AppsRequest,
    send: AppsSender,
    id: unknown,
    params: Json,
  ): Promise<AppsAnswer> => {
    const refuse = (message: string, reason = message) => ({
      response: rpcError(id, INVALID_PARAMS, message),
      refused: `tools/call: ${reason}`,
    });
    const tool = (await approvedTools(request, send)).find(({ name }) => name === params.name);
    // The same answer whether or not the host has such a tool, so names cannot be probed.
    if (tool === undefined)
      return refuse("Unknown tool", `${JSON.stringify(params.name)?.slice(0, 80)} is not approved`);
    if (params.arguments !== undefined && !isRecord(params.arguments))
      return refuse("arguments must be an object");
    const args = withOwnFiles(params.arguments ?? {}, tool.fileParams, uploads.get(request.keyId));
    if (args === undefined)
      return refuse("File arguments must be files this client uploaded for the call");
    const { progressToken } = record(params._meta) ?? {};
    const headers = upstreamHeaders(request.headers);
    headers.set("accept", "application/json, text/event-stream");
    const response = await send({
      method: "POST",
      path: MCP_PATH,
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name: tool.name,
          arguments: args,
          _meta: {
            _codex_apps: tool.identity,
            ...(typeof progressToken === "string" || typeof progressToken === "number"
              ? { progressToken }
              : {}),
          },
        },
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new UpstreamAnswerError(response.status);
    }
    return { response };
  };

  const mcp = async (request: AppsRequest, send: AppsSender): Promise<AppsAnswer> => {
    const message = await request.body();
    if (message === undefined || message.jsonrpc !== "2.0" || typeof message.method !== "string")
      return {
        response: rpcError(null, INVALID_REQUEST, "Expected one JSON-RPC request"),
        refused: "mcp: not a JSON-RPC request",
      };
    const { id, method } = message;
    const params = record(message.params) ?? {};
    // Notifications need no answer, and upstream keeps no session to tell.
    if (id === undefined) return { response: new Response(null, { status: 202 }) };
    if (typeof id !== "string" && typeof id !== "number")
      return {
        response: rpcError(null, INVALID_REQUEST, "id must be a string or number"),
        refused: "mcp: invalid id",
      };
    switch (method) {
      case "initialize": {
        const asked = params.protocolVersion;
        return {
          response: rpcResult(id, {
            protocolVersion:
              PROTOCOL_VERSIONS.find((version) => version === asked) ?? PROTOCOL_VERSIONS[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "crabex-approved-apps", version: "1" },
          }),
        };
      }
      case "ping":
        return { response: rpcResult(id, {}) };
      case "tools/list": {
        const tools = await approvedTools(request, send);
        const ids = new Set(tools.map(({ appId }) => appId));
        return {
          response: rpcResult(id, {
            tools: tools.map(({ definition }) => definition),
            _meta: {
              "openai/apps": (cached?.catalog.apps ?? []).filter(
                ({ connectorId }) => typeof connectorId === "string" && ids.has(connectorId),
              ),
            },
          }),
        };
      }
      case "tools/call":
        return callTool(request, send, id, params);
      // Upstream's resources are the bundles of every plugin. Codex loads approved ones without.
      case "resources/list":
        return { response: rpcResult(id, { resources: [] }) };
      case "resources/templates/list":
        return { response: rpcResult(id, { resourceTemplates: [] }) };
      default:
        return {
          response: rpcError(id, METHOD_NOT_FOUND, "Method not available through Shared Login"),
          refused: `mcp: ${JSON.stringify(method.slice(0, 80))} is not available`,
        };
    }
  };

  const createFile = async (request: AppsRequest, send: AppsSender): Promise<AppsAnswer> => {
    const body = await request.body();
    if (
      body === undefined ||
      Object.keys(body).some((field) => !FILE_FIELDS.has(field)) ||
      typeof body.file_name !== "string" ||
      typeof body.file_size !== "number" ||
      body.use_case !== "codex"
    )
      return refusal(400, "payload_refused", "Not a file upload Codex sends");
    const tools = await approvedTools(request, send);
    if (!tools.some(({ fileParams }) => fileParams.length > 0))
      return refusal(403, "path_not_allowed", "No approved App takes files");
    const file = await readJson(
      await send({
        method: "POST",
        path: FILES_PATH,
        headers: upstreamHeaders(request.headers),
        body: JSON.stringify(body),
      }),
    );
    if (typeof file.file_id !== "string") throw new UpstreamAnswerError(502);
    const own = uploads.get(request.keyId) ?? new Map<string, string | undefined>();
    uploads.set(request.keyId, own);
    own.set(file.file_id, undefined);
    for (const oldest of own.keys()) {
      if (own.size <= MAX_UPLOADS_PER_KEY) break;
      own.delete(oldest);
    }
    return { response: Response.json(file) };
  };

  const finishFile = async (
    request: AppsRequest,
    send: AppsSender,
    fileId: string,
  ): Promise<AppsAnswer> => {
    const own = uploads.get(request.keyId);
    if (own === undefined || !own.has(fileId))
      return refusal(403, "file_not_allowed", "This client did not upload that file");
    const body = await request.body();
    if (body === undefined || Object.keys(body).length > 0)
      return refusal(400, "payload_refused", "Not a file upload Codex sends");
    const file = await readJson(
      await send({
        method: "POST",
        path: `${FILES_PATH}/${fileId}/uploaded`,
        headers: upstreamHeaders(request.headers),
        body: "{}",
      }),
    );
    if (typeof file.download_url === "string") own.set(fileId, file.download_url);
    return { response: Response.json(file) };
  };

  const route = async (request: AppsRequest, send: AppsSender): Promise<AppsAnswer | undefined> => {
    const { method, path } = request;
    // Answered whatever is approved, so that approving or revoking never breaks a client's login.
    if (method === "GET" && path === WHOAMI_PATH)
      return { response: Response.json(CLIENT_ACCOUNT) };
    if (method === "GET" && path === INSTALLED_PATH) return installedPlugins(request, send);
    if (method === "POST" && path === MCP_PATH) return mcp(request, send);
    if (approvedApps().length === 0) return undefined;
    // What MCP expects of a server without sessions or messages of its own.
    if (path === MCP_PATH)
      return { response: new Response(null, { status: 405, headers: { allow: "POST" } }) };
    if (method === "GET" && path === SIGNING_KEYS_PATH)
      return {
        response: Response.json(
          await readJson(await send({ method, path, headers: upstreamHeaders(request.headers) })),
        ),
      };
    if (method !== "POST") return undefined;
    if (path === FILES_PATH) return createFile(request, send);
    const fileId = UPLOADED_PATH.exec(path)?.[1];
    return fileId === undefined ? undefined : finishFile(request, send, fileId);
  };

  return {
    async handle(request, send) {
      try {
        return await route(request, send);
      } catch (error) {
        if (!(error instanceof UpstreamAnswerError)) throw error;
        // Upstream's own message may describe the host's account.
        return refusal(
          error.status >= 400 ? error.status : 502,
          "apps_unavailable",
          `Apps are unavailable: ${error.message}`,
        );
      }
    },
  };
}

/** What Codex is told about its login. Made up: a client learns nothing of the host's account. */
const CLIENT_ACCOUNT = {
  email: null,
  chatgpt_user_id: "crabex-client",
  chatgpt_account_id: "crabex-shared-login",
  chatgpt_plan_type: "unknown",
  chatgpt_account_is_fedramp: false,
};

/** Reads a tool upstream listed; undefined unless it states its App in both places it should. */
function appTool(definition: unknown): AppTool | undefined {
  if (!isRecord(definition) || typeof definition.name !== "string") return undefined;
  const meta = record(definition._meta);
  const identity = record(meta?._codex_apps);
  const appId = meta?.connector_id;
  if (typeof appId !== "string" || identity === undefined) return undefined;
  if (typeof identity.resource_uri !== "string") return undefined;
  if (!identity.resource_uri.startsWith(`/${appId}/`)) return undefined;
  const fileParams = meta?.["openai/fileParams"];
  return {
    name: definition.name,
    appId,
    identity,
    fileParams: Array.isArray(fileParams)
      ? fileParams.filter((name): name is string => typeof name === "string")
      : [],
    definition,
  };
}

function isApprovedTool(tool: AppTool, approved: readonly ApprovedApp[]): boolean {
  const app = approved.find(({ id }) => id === tool.appId);
  return app !== undefined && (app.tools === undefined || app.tools.includes(tool.name));
}

/** A plugin must belong to an approved App and use no other. */
function isApprovedPlugin(plugin: unknown, approved: ReadonlySet<string>): boolean {
  if (!isRecord(plugin)) return false;
  const isApproved = (id: unknown) => typeof id === "string" && approved.has(id);
  const appIds = record(plugin.release)?.app_ids;
  return (
    isApproved(plugin.canonical_app_id) &&
    Array.isArray(appIds) &&
    appIds.length > 0 &&
    appIds.every(isApproved)
  );
}

/**
 * Checks the arguments that name files in the host's ChatGPT account. Undefined unless each is a
 * file this client uploaded; its URL is replaced with the one upstream gave.
 */
function withOwnFiles(
  args: Json,
  fileParams: readonly string[],
  own: ReadonlyMap<string, string | undefined> | undefined,
): Json | undefined {
  const result = { ...args };
  const ownFile = (value: unknown): Json | undefined => {
    if (!isRecord(value) || typeof value.file_id !== "string") return undefined;
    const url = own?.get(value.file_id);
    return url === undefined ? undefined : { ...value, download_url: url };
  };
  for (const name of fileParams) {
    const value = args[name];
    if (value === undefined || value === null) continue;
    const files = (Array.isArray(value) ? value : [value]).map(ownFile);
    if (files.includes(undefined)) return undefined;
    result[name] = Array.isArray(value) ? files : files[0];
  }
  return result;
}

function upstreamHeaders(incoming: Headers): Headers {
  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = incoming.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

async function readJson(response: Response): Promise<Json> {
  const text = await response.text();
  if (!response.ok) throw new UpstreamAnswerError(response.status);
  return parseRecord(text) ?? fail();
}

/** Streamable HTTP lets the server answer with JSON or with an event stream. */
async function readMcpAnswer(response: Response): Promise<Json> {
  if (!response.headers.get("content-type")?.includes("text/event-stream"))
    return readJson(response);
  const text = await response.text();
  if (!response.ok) throw new UpstreamAnswerError(response.status);
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length))
      .join("\n");
    const message = parseRecord(data);
    if (message !== undefined && "result" in message) return message;
  }
  return fail();
}

function fail(): never {
  throw new UpstreamAnswerError(502);
}

function parseRecord(text: string): Json | undefined {
  try {
    return record(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function refusal(status: number, code: string, message: string): AppsAnswer {
  return { response: Response.json({ error: { message, code } }, { status }), refused: message };
}

function rpcResult(id: string | number, result: Json): Response {
  return Response.json({ jsonrpc: "2.0", id, result });
}

function rpcError(id: unknown, code: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message } });
}

function record(value: unknown): Json | undefined {
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

import type { ApprovedApp } from "../config/approved-apps.ts";
import type { EntranceSwitches } from "../config/entrance-switches.ts";
import { parseListen } from "../config/listen-address.ts";
import type { ProxyConfigStore } from "../config/proxy-config-store.ts";
import type { RequestPipeline } from "../proxy/request-pipeline.ts";
import type { ClientKeyStore } from "./client-keys.ts";
import { startSharedLoginListener, type SharedLoginListener } from "./listener.ts";
import type { LoginSource } from "./login.ts";
import { CHECK_INTERVAL_MS, type LoginRefresher, type RefresherState } from "./login-refresher.ts";

export interface SharedLoginStatus extends EntranceSwitches {
  enabled: boolean;
  listen: string;
  /** Whether Codex renews the login near expiry, or once upstream refuses it, while Shared Login is on. */
  refresh: boolean;
  /** ChatGPT Apps that clients may use. */
  approved_apps: ApprovedApp[];
  renewal: RefresherState;
  /** Set when the command line fixes the value; the UI cannot edit it until restart. */
  enabledOverride?: boolean;
  listenOverride?: string;
  running: boolean;
  origin?: string;
  /** Why the listener is not running although it is enabled. */
  error?: string;
  tls: boolean;
}

export interface SharedLoginService {
  readonly keys: ClientKeyStore;
  /** The login, with status marked `rejected` while the upstream refuses it. */
  readonly login: LoginSource;
  status(): SharedLoginStatus;
  /** Validates and saves settings, then applies them to the listener. */
  update(
    settings: {
      enabled?: boolean;
      listen?: string;
      refresh?: boolean;
      approved_apps?: ApprovedApp[];
    } & Partial<EntranceSwitches>,
  ): Promise<void>;
  close(): Promise<void>;
}

export interface SharedLoginServiceOptions {
  config: ProxyConfigStore;
  keys: ClientKeyStore;
  login: LoginSource;
  refresher: LoginRefresher;
  refreshIntervalMs?: number;
  pipeline: RequestPipeline;
  tls?: { cert: string; key: string };
  enabledOverride?: boolean;
  listenOverride?: string;
  log: (line: string) => void;
}

export async function startSharedLoginService(
  options: SharedLoginServiceOptions,
): Promise<SharedLoginService> {
  const { config, keys, refresher, log } = options;
  const login: LoginSource = {
    status: async () => refresher.annotate(await options.login.status()),
    credential: () => options.login.credential(),
  };
  const refreshIntervalMs = options.refreshIntervalMs ?? CHECK_INTERVAL_MS;
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  let listener: SharedLoginListener | undefined;
  let running: { listen: string; origin: string } | undefined;
  let error: string | undefined;
  let queue: Promise<void> = Promise.resolve();

  const desired = () => {
    const saved = config.get().shared_login;
    return {
      enabled: options.enabledOverride ?? saved.enabled,
      listen: options.listenOverride ?? saved.listen,
      refresh: saved.refresh,
    };
  };

  const applyRefresh = () => {
    const { enabled, refresh } = desired();
    if (enabled && refresh) {
      if (refreshTimer !== undefined) return;
      void refresher.check();
      refreshTimer = setInterval(() => void refresher.check(), refreshIntervalMs);
      refreshTimer.unref();
    } else {
      clearInterval(refreshTimer);
      refreshTimer = undefined;
    }
  };

  const stop = async () => {
    await listener?.close();
    listener = undefined;
    running = undefined;
  };

  const apply = async () => {
    applyRefresh();
    const { enabled, listen } = desired();
    if (enabled && running?.listen === listen) return;
    await stop();
    error = undefined;
    if (!enabled) return;
    try {
      const { host, port } = parseListen(listen, "shared_login.listen");
      listener = await startSharedLoginListener({
        host,
        port,
        pipeline: options.pipeline,
        keys,
        login,
        tls: options.tls,
        approvedApps: () => config.get().shared_login.approved_apps,
        onRejected: (report) =>
          refresher.rejected({ ...report, renew: report.renew !== false && desired().refresh }),
        log,
      });
      running = { listen, origin: listener.origin };
      log(`listening on ${listener.origin}`);
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
      log(`could not listen on ${listen}: ${error}`);
    }
  };

  // A failed step is logged and never blocks the steps queued after it.
  const enqueue = (step: () => Promise<void>) => {
    const run = queue.then(step);
    queue = run.catch((cause: unknown) => {
      log(`settings change failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    });
    return run;
  };
  const reconcile = () => enqueue(apply);

  await reconcile();

  return {
    keys,
    login,
    status() {
      const { enabled, listen, refresh } = desired();
      const { capture, transform, routes, approved_apps } = config.get().shared_login;
      return {
        enabled,
        listen,
        refresh,
        capture,
        transform,
        routes,
        approved_apps,
        renewal: refresher.state(),
        enabledOverride: options.enabledOverride,
        listenOverride: options.listenOverride,
        running: running !== undefined,
        origin: running?.origin,
        error,
        tls: options.tls !== undefined,
      };
    },
    async update(settings) {
      if (settings.enabled !== undefined && options.enabledOverride !== undefined)
        throw new Error(
          "Shared Login is set on the command line; restart without --shared-login or --no-shared-login to edit it",
        );
      if (settings.listen !== undefined && options.listenOverride !== undefined)
        throw new Error(
          "The listen address is set on the command line; restart without --shared-login-listen to edit it",
        );
      const changes = Object.fromEntries(
        Object.entries(settings).filter(([, value]) => value !== undefined),
      );
      // Read, merge, and write in the queue, so concurrent updates never drop one another.
      await enqueue(async () => {
        const current = config.get();
        await config.replace({
          ...current,
          shared_login: { ...current.shared_login, ...changes },
        });
      });
      await reconcile();
    },
    async close() {
      clearInterval(refreshTimer);
      refreshTimer = undefined;
      await enqueue(stop);
    },
  };
}

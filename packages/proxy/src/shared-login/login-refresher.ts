import type { LoginSource, LoginStatus } from "./login.ts";

/**
 * Codex renews a ChatGPT access token on its next request once the last refresh is 8 days old,
 * and access tokens last 10 days. Waiting until the last day leaves the host's own Codex a day
 * to renew first. Refresh tokens are single-use, so the login is reread right before asking:
 * once another Codex has renewed it, nothing is asked. Two processes can then only collide in
 * the second it takes app-server to start, the same risk as two Codex windows sharing a login.
 *
 * OpenAI can also revoke an access token before its expiry (a plan change did once). When the
 * upstream rejects the login, the listener reports it here and the login is renewed at once,
 * under the same rules.
 */
export const RENEW_BEFORE_EXPIRY_MS = 24 * 3_600_000;
export const RETRY_AFTER_FAILURE_MS = 3_600_000;
export const CHECK_INTERVAL_MS = 5 * 60_000;
/**
 * After renewing a rejected login, a rejection of the new one waits this long: an upstream that
 * refuses every fresh token must not turn each guest request into a refresh.
 */
export const RENEW_AFTER_REJECTION_INTERVAL_MS = 10 * 60_000;

export interface LoginRejection {
  /** When the upstream first refused this login. */
  at: string;
  /** The upstream's error code, such as `token_expired`. */
  code: string;
  /** The rejected login's expiry, which identifies it without the token. */
  expiresAt: string;
}

export interface RefresherState {
  lastRenewedAt?: string;
  lastFailedAt?: string;
  error?: string;
  /** Set while the login on disk is one the upstream refused. */
  rejected?: LoginRejection;
}

export interface LoginRefresher {
  /** Renews the login if it is close to expiry; never throws. */
  check(): Promise<void>;
  /**
   * Records that the upstream refused the login that expires at `expiresAt`, and unless
   * `renew` is false, renews it now. Concurrent reports share one renewal. Resolves true when
   * the login on disk is no longer the refused one, so a retry would use a different token.
   * Never throws.
   */
  rejected(report: { code: string; expiresAt: string; renew?: boolean }): Promise<boolean>;
  state(): RefresherState;
  /** Marks a refused login as `rejected`, so status never calls it ready. */
  annotate(status: LoginStatus): LoginStatus;
}

export interface LoginRefresherOptions {
  login: LoginSource;
  /** Asks Codex to refresh the login in its home; Codex skips it if another process already did. */
  renew: () => Promise<void>;
  now?: () => number;
  log: (line: string) => void;
}

export function createLoginRefresher(options: LoginRefresherOptions): LoginRefresher {
  const { login, renew, log } = options;
  const now = options.now ?? Date.now;
  let state: RefresherState = {};
  let failedAt: number | undefined;
  let renewedRejectedAt: number | undefined;
  let rejection: LoginRejection | undefined;
  let inFlight: Promise<void> | undefined;
  let again = false;

  const attempt = async () => {
    const before = await login.status();
    if (before.state !== "ready" && before.state !== "expired") return;
    if (before.expiresAt === undefined) return;
    const expiry = Date.parse(before.expiresAt);
    const forced = rejection?.expiresAt === before.expiresAt;
    if (!forced && expiry - now() > RENEW_BEFORE_EXPIRY_MS) return;
    if (failedAt !== undefined && now() - failedAt < RETRY_AFTER_FAILURE_MS) return;
    if (
      forced &&
      renewedRejectedAt !== undefined &&
      now() - renewedRejectedAt < RENEW_AFTER_REJECTION_INTERVAL_MS
    )
      return;

    try {
      // The login on disk is the verdict: app-server can renew it and still fail the read after.
      let renewError: unknown;
      await renew().catch((cause: unknown) => {
        renewError = cause;
      });
      const after = await login.status();
      const renewed =
        after.state === "ready" &&
        after.expiresAt !== undefined &&
        Date.parse(after.expiresAt) > expiry;
      if (!renewed)
        throw renewError instanceof Error
          ? renewError
          : new Error(
              `Codex did not renew ${after.path}. If this keeps happening, the refresh token is no longer valid: sign in to Codex again with that home.`,
            );
      if (renewError !== undefined)
        log(
          `Codex renewed the login but then reported: ${renewError instanceof Error ? renewError.message : JSON.stringify(renewError)}`,
        );
      failedAt = undefined;
      if (forced) renewedRejectedAt = now();
      rejection = undefined;
      state = { lastRenewedAt: new Date(now()).toISOString() };
      log(`renewed the login; access token valid until ${after.expiresAt}`);
    } catch (cause) {
      failedAt = now();
      const error = cause instanceof Error ? cause.message : String(cause);
      state = { ...state, lastFailedAt: new Date(failedAt).toISOString(), error };
      log(`could not renew the login: ${error}`);
    }
  };

  /** One attempt at a time; a rejection reported mid-attempt gets one more after it. */
  const run = () => {
    inFlight ??= (async () => {
      do {
        again = false;
        await attempt().catch((cause: unknown) => {
          log(`login check failed: ${cause instanceof Error ? cause.message : String(cause)}`);
        });
      } while (again);
    })().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };

  const current = async (expiresAt: string) => {
    const status = await login.status();
    return status.expiresAt === expiresAt;
  };

  return {
    check: run,
    async rejected(report) {
      try {
        // Another Codex may have renewed it since the request read the login.
        if (!(await current(report.expiresAt))) {
          if (rejection?.expiresAt === report.expiresAt) rejection = undefined;
          return true;
        }
        if (rejection?.expiresAt !== report.expiresAt) {
          rejection = {
            at: new Date(now()).toISOString(),
            code: report.code,
            expiresAt: report.expiresAt,
          };
          log(`upstream rejected the login (${report.code}); it expires ${report.expiresAt}`);
        }
        if (report.renew === false) return false;
        if (inFlight !== undefined) again = true;
        await run();
        return !(await current(report.expiresAt));
      } catch (cause) {
        log(
          `could not handle the rejected login: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
        return false;
      }
    },
    state: () =>
      rejection === undefined ? { ...state } : { ...state, rejected: { ...rejection } },
    annotate(status) {
      if (rejection === undefined || status.state !== "ready") return status;
      if (status.expiresAt !== rejection.expiresAt) return status;
      return {
        ...status,
        state: "rejected",
        detail: `The upstream rejected this access token (${rejection.code}) at ${rejection.at}, before it expires. Use this login with Codex to renew it, or sign in again.`,
      };
    },
  };
}

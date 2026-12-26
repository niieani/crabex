/** The ChatGPT login for one request. An API key arrives as `authorization` without an account. */
export interface NativeLogin {
  authorization?: string;
  accountId?: string;
  /** Tells a renewed login from the one it replaced, without the token. */
  expiresAt?: string;
}

/**
 * Supplies the login for requests that go to ChatGPT. Asked again for every upstream request, so
 * a login that changes while a WebSocket stays open is picked up.
 */
export type NativeLoginProvider = () => Promise<NativeLogin>;

/** The entrance has no usable login. The message may name the owner's files: log it, never send it. */
export class LoginUnavailableError extends Error {
  override readonly name = "LoginUnavailableError";
}

export interface LoginRefusal {
  login: NativeLogin;
  /** The upstream's error code, such as `token_expired`. */
  code: string;
  /** False when this login was already renewed for the same request: record it, do not renew. */
  renew: boolean;
}

/** Told when ChatGPT refuses a login; resolves to a different one to try, if there is one. */
export type LoginRefusalHandler = (refusal: LoginRefusal) => Promise<NativeLogin | undefined>;

export interface NativeLoginSource {
  nativeLogin: NativeLoginProvider;
  /** Omitted when the login belongs to the client, which renews it itself. */
  onLoginRefused?: LoginRefusalHandler;
}

/**
 * Sends with the current login and, when `refusalCode` says ChatGPT refused that login, once more
 * with a renewed one. A refused login means the request was not acted on, so repeating it is safe.
 */
export async function sendWithNativeLogin<T>(
  source: NativeLoginSource,
  send: (login: NativeLogin) => Promise<T>,
  refusalCode: (result: T) => string | undefined,
): Promise<T> {
  const login = await source.nativeLogin();
  const result = await send(login);
  const code = source.onLoginRefused === undefined ? undefined : refusalCode(result);
  if (code === undefined) return result;
  const renewed = await source.onLoginRefused?.({ login, code, renew: true });
  if (renewed === undefined) return result;
  const retried = await send(renewed);
  const again = refusalCode(retried);
  if (again !== undefined)
    await source.onLoginRefused?.({ login: renewed, code: again, renew: false });
  return retried;
}

/** Uses the login the client sent with its own request. */
export function loginFromRequest(incoming: Headers): NativeLoginProvider {
  const login: NativeLogin = {
    authorization: incoming.get("authorization") ?? undefined,
    accountId: incoming.get("chatgpt-account-id") ?? undefined,
  };
  return async () => login;
}

export function withoutNativeLogin(headers: Record<string, string>): Record<string, string> {
  const result = { ...headers };
  delete result.authorization;
  delete result["chatgpt-account-id"];
  return result;
}

/** Headers for a request to ChatGPT. The result must not be sent to any other upstream. */
export function withNativeLogin(
  headers: Record<string, string>,
  login: NativeLogin,
): Record<string, string> {
  const result = withoutNativeLogin(headers);
  if (login.authorization !== undefined) result.authorization = login.authorization;
  if (login.accountId !== undefined) result["chatgpt-account-id"] = login.accountId;
  return result;
}

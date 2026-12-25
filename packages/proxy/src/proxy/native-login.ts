/** The ChatGPT login for one request. An API key arrives as `authorization` without an account. */
export interface NativeLogin {
  authorization?: string;
  accountId?: string;
}

/**
 * Supplies the login for requests that go to ChatGPT. Asked again for every upstream request, so
 * a login that changes while a WebSocket stays open is picked up.
 */
export type NativeLoginProvider = () => Promise<NativeLogin>;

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

import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Per-request QuickBooks credentials for the hosted (HTTP) server.
 *
 * The HTTP entrypoint validates the caller's bearer token with Intuit and then
 * runs the request inside runWithAccessToken. Every QuickBooks call made
 * during that request uses that same access token and nothing else: the server
 * holds no refresh token and no session for the caller, so it can never act
 * with more than the caller's own token allows.
 *
 * The stdio entrypoint never calls runWithAccessToken and keeps using the
 * single-user refresh token from the environment.
 */
export interface RequestAuth {
  /** The caller's Intuit access token, already validated by the HTTP layer. */
  readonly accessToken: string;
  /** The QuickBooks company the HTTP layer checked the token against. */
  readonly realmId: string;
}

const storage = new AsyncLocalStorage<RequestAuth>();

/** Run `fn` with QuickBooks calls authenticated by `auth`. */
export function runWithAccessToken<T>(auth: RequestAuth, fn: () => Promise<T>): Promise<T> {
  if (!auth.accessToken || !auth.realmId) {
    return Promise.reject(new Error("runWithAccessToken needs an access token and a realm id"));
  }
  // Copy and freeze so nothing downstream can swap the token or the company.
  return storage.run(Object.freeze({ accessToken: auth.accessToken, realmId: auth.realmId }), fn);
}

/** The credentials of the request being handled, or undefined outside one. */
export function getRequestAuth(): RequestAuth | undefined {
  return storage.getStore();
}

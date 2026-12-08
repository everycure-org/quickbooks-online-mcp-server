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

let hostedMode = false;

/**
 * Called once by the hosted (HTTP) entrypoint before it listens. From then on
 * this process only ever calls QuickBooks with a caller's own access token:
 * the single-user refresh token path is closed and cannot be reopened.
 */
export function enableHostedMode(): void {
  hostedMode = true;
}

export function isHostedMode(): boolean {
  return hostedMode;
}

/**
 * Throws in the hosted server. Call it wherever the single-user (stdio)
 * credentials would otherwise be used because no request credentials exist.
 */
export function assertSingleUserMode(): void {
  if (hostedMode) {
    throw new Error(
      "No request credentials: the hosted server only calls QuickBooks with the caller's own access token"
    );
  }
}

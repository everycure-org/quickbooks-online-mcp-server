import { describe, expect, it } from '@jest/globals';
import {
  assertSingleUserMode,
  enableHostedMode,
  getRequestAuth,
  isHostedMode,
  runWithAccessToken,
} from '../../../src/clients/request-auth';

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('request-auth', () => {
  it('has no credentials outside a request', () => {
    expect(getRequestAuth()).toBeUndefined();
  });

  it('exposes the credentials inside the request and not after it', async () => {
    const seen = await runWithAccessToken({ accessToken: 'token-a', realmId: '111' }, async () => {
      await tick();
      return getRequestAuth();
    });
    expect(seen).toEqual({ accessToken: 'token-a', realmId: '111' });
    expect(getRequestAuth()).toBeUndefined();
  });

  it('keeps concurrent requests apart', async () => {
    const run = (accessToken: string) =>
      runWithAccessToken({ accessToken, realmId: '111' }, async () => {
        await tick();
        const first = getRequestAuth()?.accessToken;
        await tick();
        return [first, getRequestAuth()?.accessToken];
      });
    const [a, b] = await Promise.all([run('token-a'), run('token-b')]);
    expect(a).toEqual(['token-a', 'token-a']);
    expect(b).toEqual(['token-b', 'token-b']);
  });

  it('does not let a request change its own credentials', async () => {
    await runWithAccessToken({ accessToken: 'token-a', realmId: '111' }, async () => {
      const auth = getRequestAuth() as { accessToken: string };
      expect(() => {
        auth.accessToken = 'token-b';
      }).toThrow(TypeError);
      expect(getRequestAuth()?.accessToken).toBe('token-a');
    });
  });

  it('is not affected by later changes to the object passed in', async () => {
    const auth = { accessToken: 'token-a', realmId: '111' };
    await runWithAccessToken(auth, async () => {
      auth.accessToken = 'token-b';
      expect(getRequestAuth()?.accessToken).toBe('token-a');
    });
  });

  it.each([
    ['access token', { accessToken: '', realmId: '111' }],
    ['realm id', { accessToken: 'token-a', realmId: '' }],
  ])('refuses to run without the %s', async (_name, auth) => {
    let ran = false;
    await expect(
      runWithAccessToken(auth, async () => {
        ran = true;
      })
    ).rejects.toThrow('runWithAccessToken needs an access token and a realm id');
    expect(ran).toBe(false);
  });

  // Last: hosted mode cannot be turned off again in the same process.
  it('closes the single-user path for good once hosted mode is on', () => {
    expect(isHostedMode()).toBe(false);
    expect(() => assertSingleUserMode()).not.toThrow();

    enableHostedMode();

    expect(isHostedMode()).toBe(true);
    expect(() => assertSingleUserMode()).toThrow(
      "No request credentials: the hosted server only calls QuickBooks with the caller's own access token"
    );
  });
});

import { jest, describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals';
import net from 'net';
import { mockQuickbooksClient, resetAllMocks } from '../../mocks/quickbooks.mock';

/**
 * Socket-level test for upload_attachment_from_url.
 *
 * The other tests replace `https`, so they only show which options the
 * download is started with. Here `https`, `tls` and `net` are the real ones:
 * only DNS is scripted. The test watches the addresses the download's socket
 * actually tries to connect to and checks that they are the ones the address
 * check saw, and no others, even when DNS gives a different answer the next
 * time it is asked (DNS rebinding).
 *
 * No packet has anywhere to go: 192.0.2.0/24 and 2001:db8::/32 are
 * documentation ranges, public to the check and routed nowhere. Each download
 * is ended as soon as its first connection attempt has been seen.
 */
const dnsLookup = jest.fn();
jest.unstable_mockModule('dns', () => {
  const mod = { lookup: dnsLookup };
  return { ...mod, default: mod };
});
jest.unstable_mockModule('../../../src/clients/quickbooks-client', () => ({
  quickbooksClient: mockQuickbooksClient,
}));

const { uploadAttachmentFromUrl } = await import('../../../src/handlers/upload-attachment-from-url.handler');

jest.setTimeout(20_000);

type Address = { address: string; family: number };
const PUBLIC_V4: Address = { address: '192.0.2.1', family: 4 };
const PUBLIC_V6: Address = { address: '2001:db8::1', family: 6 };
const LOOPBACK_V4: Address = { address: '127.0.0.1', family: 4 };
const LOOPBACK_V6: Address = { address: '::1', family: 6 };
const REFUSED = 'Error: Host "files.example.com" does not resolve to a public address; refused';

/** Every address a socket tried to connect to, as "address:port". */
let attempts: string[] = [];
let sockets: net.Socket[] = [];
const realConnect = net.Socket.prototype.connect;

/** DNS answers in order; the last one repeats. Each call is answered asynchronously, as real DNS is. */
function dnsAnswers(...answers: Address[][]) {
  let call = 0;
  dnsLookup.mockImplementation((_host: any, options: any, cb: any) => {
    const answer = answers[Math.min(call++, answers.length - 1)];
    setImmediate(() => (options.all ? cb(null, answer) : cb(null, answer[0].address, answer[0].family)));
  });
}

/** Run one download until it settles or its first connection attempt is seen, then end it. */
async function download() {
  const before = attempts.length;
  let settled = false;
  const result = uploadAttachmentFromUrl({ file_url: 'https://files.example.com/a.pdf' });
  void result.then(() => { settled = true; });
  const deadline = Date.now() + 10_000;
  while (!settled && attempts.length === before && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  for (const socket of sockets) socket.destroy(new Error('test: connection attempt observed'));
  return result;
}

describe('upload_attachment_from_url at the socket', () => {
  beforeAll(() => {
    net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
      const record = (address: string, port: number) => attempts.push(`${address}:${port}`);
      // A started attempt, and one the system refused to start: both are
      // addresses the socket was told to connect to.
      this.on('connectionAttempt', record);
      this.on('connectionAttemptFailed', record);
      sockets.push(this);
      return (realConnect as any).apply(this, args);
    } as any;
  });
  afterAll(() => {
    net.Socket.prototype.connect = realConnect;
  });
  beforeEach(() => {
    resetAllMocks();
    dnsLookup.mockReset();
    attempts = [];
    sockets = [];
    process.env.QBO_UPLOAD_ALLOWED_HOSTS = 'files.example.com';
  });
  afterEach(() => {
    delete process.env.QBO_UPLOAD_ALLOWED_HOSTS;
  });

  it('connects only to the address that was checked when DNS answers differently afterwards', async () => {
    dnsAnswers([PUBLIC_V4], [LOOPBACK_V4]);

    const res = await download();

    expect(res.isError).toBe(true);
    // One lookup for the download: the socket did not resolve the host again.
    expect(dnsLookup).toHaveBeenCalledTimes(1);
    expect(dnsLookup).toHaveBeenCalledWith('files.example.com', { all: true }, expect.any(Function));
    expect(new Set(attempts)).toEqual(new Set(['192.0.2.1:443']));
    // Nothing was downloaded, so nothing was uploaded.
    expect(mockQuickbooksClient.authenticate).not.toHaveBeenCalled();
  });

  it('connects only to checked addresses when the host has several', async () => {
    dnsAnswers([PUBLIC_V4, PUBLIC_V6], [LOOPBACK_V4, LOOPBACK_V6]);

    await download();

    expect(dnsLookup).toHaveBeenCalledTimes(1);
    expect(attempts.length).toBeGreaterThan(0);
    const checked = ['192.0.2.1:443', '2001:db8::1:443'];
    expect(attempts.filter((a) => !checked.includes(a))).toEqual([]);
  });

  it('resolves and checks again for every download: a changed answer is refused, not connected to', async () => {
    dnsAnswers([PUBLIC_V4], [LOOPBACK_V4]);

    await download();
    // Ending the first download can report its one attempt a second time, as failed.
    expect(new Set(attempts)).toEqual(new Set(['192.0.2.1:443']));
    attempts = [];
    const second = await download();

    expect(dnsLookup).toHaveBeenCalledTimes(2);
    expect(second).toEqual({ result: null, isError: true, error: REFUSED });
    // The second download opened no connection at all.
    expect(attempts).toEqual([]);
  });

  it.each([
    ['loopback', LOOPBACK_V4],
    ['a private address', { address: '10.12.0.7', family: 4 }],
    ['the metadata address', { address: '169.254.169.254', family: 4 }],
    ['an IPv4-mapped address', { address: '::ffff:10.0.0.1', family: 6 }],
    ['a 6to4 address', { address: '2002:7f00:1::', family: 6 }],
    ['a Teredo address', { address: '2001:0:a00:1::', family: 6 }],
    ['an IPv4-compatible address', { address: '::127.0.0.1', family: 6 }],
    ['a public address next to a private one', PUBLIC_V4, { address: '192.168.1.10', family: 4 }],
  ] as Array<[string, ...Address[]]>)('opens no connection when the host resolves to %s', async (_name, ...addresses) => {
    dnsAnswers(addresses);

    const res = await download();

    expect(res).toEqual({ result: null, isError: true, error: REFUSED });
    expect(dnsLookup).toHaveBeenCalledTimes(1);
    expect(attempts).toEqual([]);
  });
});

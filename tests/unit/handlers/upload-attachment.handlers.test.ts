import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { EventEmitter } from 'events';
import { mockQuickbooksClient, resetAllMocks } from '../../mocks/quickbooks.mock';

/**
 * Fake node http(s) plumbing: no sockets are opened. Each download (GET) and the
 * QBO upload (POST) are answered by scripted steps queued per test.
 */
class FakeRequest extends EventEmitter {
  destroy = jest.fn();
  write = jest.fn();
  end = jest.fn();
}

type Callback = (res: any) => void;
type Step = (req: FakeRequest, cb: Callback) => void;

function fakeResponse(statusCode: number | undefined, headers: Record<string, string> = {}) {
  const res: any = new EventEmitter();
  res.statusCode = statusCode;
  res.headers = headers;
  res.resume = jest.fn();
  return res;
}

/** Responds with a status, headers and an optional body, then ends the stream. */
function reply(statusCode: number | undefined, headers: Record<string, string> = {}, body?: string | Buffer): Step {
  return (_req, cb) => {
    const res = fakeResponse(statusCode, headers);
    cb(res);
    if (body !== undefined) res.emit('data', Buffer.isBuffer(body) ? body : Buffer.from(body));
    res.emit('end');
  };
}

let downloadSteps: Step[] = [];
let uploadSteps: Step[] = [];
const downloadRequests: FakeRequest[] = [];
const uploadRequests: FakeRequest[] = [];

function fakeGet(transport: string) {
  return jest.fn((url: URL, _opts: unknown, cb: Callback) => {
    const req = new FakeRequest();
    downloadRequests.push(req);
    const step = downloadSteps.shift();
    if (!step) throw new Error(`Unexpected ${transport} GET ${url}`);
    setImmediate(() => step(req, cb));
    return req;
  });
}

const httpsGet = fakeGet('https');
const dnsLookup = jest.fn();
const httpsRequest = jest.fn((_opts: any, cb: Callback) => {
  const req = new FakeRequest();
  uploadRequests.push(req);
  req.end.mockImplementation(() => {
    const step = uploadSteps.shift();
    if (!step) throw new Error('Unexpected QBO upload');
    setImmediate(() => step(req, cb));
  });
  return req;
});

jest.unstable_mockModule('https', () => {
  const mod = { get: httpsGet, request: httpsRequest };
  return { ...mod, default: mod };
});
jest.unstable_mockModule('dns', () => {
  const mod = { lookup: dnsLookup };
  return { ...mod, default: mod };
});
jest.unstable_mockModule('../../../src/clients/quickbooks-client', () => ({
  quickbooksClient: mockQuickbooksClient,
}));

const { uploadAttachmentFromUrl, publicOnlyLookup, isPublicAddress } = await import(
  '../../../src/handlers/upload-attachment-from-url.handler'
);

const ALLOWED_HOSTS = 'files.example.com, Bucket.Example.com';

const QBO_OK = JSON.stringify({ AttachableResponse: [{ Attachable: { Id: '5000000000000001' } }] });

function uploadBody(): string {
  const body = uploadRequests[0].write.mock.calls[0][0] as Buffer;
  return body.toString('utf-8');
}

function uploadMetadata(): any {
  const match = uploadBody().match(/name="file_metadata_01"\r\nContent-Type: application\/json\r\n\r\n(.*)\r\n/);
  return JSON.parse(match![1]);
}

describe('uploadAttachmentFromUrl', () => {
  beforeEach(() => {
    resetAllMocks();
    downloadSteps = [];
    uploadSteps = [];
    downloadRequests.length = 0;
    uploadRequests.length = 0;
    httpsGet.mockClear();
    dnsLookup.mockReset();
    httpsRequest.mockClear();
    process.env.QBO_UPLOAD_ALLOWED_HOSTS = ALLOWED_HOSTS;
  });
  afterEach(() => {
    delete process.env.QBO_UPLOAD_ALLOWED_HOSTS;
  });

  it('downloads over https and uploads a multipart body with all metadata to the sandbox host', async () => {
    downloadSteps.push(reply(200, { 'content-type': 'application/pdf' }, '%PDF-1.7 fake'));
    uploadSteps.push(reply(200, {}, QBO_OK));

    const res = await uploadAttachmentFromUrl({
      file_url: 'https://files.example.com/receipts/r1.pdf',
      file_name: 'bad"name\r\n\\.pdf',
      note: 'March receipt',
      category: 'Receipt',
      attachable_ref: { entity_ref_type: 'Purchase', entity_ref_value: '90' },
    });

    expect(res).toEqual({ result: JSON.parse(QBO_OK), isError: false, error: null });
    expect(httpsGet).toHaveBeenCalledTimes(1);
    const [url, getOptions] = httpsGet.mock.calls[0];
    expect(String(url)).toBe('https://files.example.com/receipts/r1.pdf');
    // Its own connection, resolved through the public-address check.
    expect(getOptions).toEqual({ timeout: 30000, lookup: publicOnlyLookup, agent: false });
    expect(mockQuickbooksClient.authenticate).toHaveBeenCalledTimes(1);

    const opts = httpsRequest.mock.calls[0][0];
    expect(opts).toMatchObject({
      hostname: 'sandbox-quickbooks.api.intuit.com',
      path: '/v3/company/mock-realm-id/upload',
      method: 'POST',
    });
    expect(opts.headers.Authorization).toBe('Bearer mock-token');
    expect(opts.headers['Content-Type']).toMatch(/^multipart\/form-data; boundary=----QBOBoundary\d+$/);
    expect(opts.headers['Content-Length']).toBe((uploadRequests[0].write.mock.calls[0][0] as Buffer).length);

    expect(uploadMetadata()).toEqual({
      FileName: 'bad_name___.pdf',
      ContentType: 'application/pdf',
      Note: 'March receipt',
      Category: 'Receipt',
      AttachableRef: [{ EntityRef: { type: 'Purchase', value: '90' } }],
    });
    const body = uploadBody();
    expect(body).toContain('name="file_content_01"; filename="bad_name___.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7 fake\r\n');
    expect(uploadRequests[0].end).toHaveBeenCalled();
  });

  it('uploads to the production host, normalizes the header content type and derives the file name', async () => {
    (mockQuickbooksClient.getAuthCredentials as any).mockReturnValue({ accessToken: 'prod-token', realmId: '123', isSandbox: false });
    downloadSteps.push((_req, cb) => {
      const res = fakeResponse(200, { 'content-type': 'Image/PNG; charset=binary' });
      cb(res);
      res.emit('data', Buffer.from('part1-'));
      res.emit('data', Buffer.from('part2'));
      res.emit('end');
    });
    uploadSteps.push(reply(200, {}, QBO_OK));

    const res = await uploadAttachmentFromUrl({ file_url: 'https://FILES.example.com/img/my%20logo.png' });

    expect(res.isError).toBe(false);
    expect(httpsRequest.mock.calls[0][0]).toMatchObject({ hostname: 'quickbooks.api.intuit.com', path: '/v3/company/123/upload' });
    expect(uploadMetadata()).toEqual({ FileName: 'my logo.png', ContentType: 'image/png' });
    expect(uploadBody()).toContain('\r\n\r\npart1-part2\r\n');
  });

  it('lets an explicit content_type override an octet-stream download', async () => {
    downloadSteps.push(reply(200, { 'content-type': 'application/octet-stream' }, 'jpegbytes'));
    uploadSteps.push(reply(201, {}, QBO_OK));

    const res = await uploadAttachmentFromUrl({ file_url: 'https://bucket.example.com/', content_type: 'IMAGE/JPEG; q=1' });

    expect(res.isError).toBe(false);
    expect(uploadMetadata()).toEqual({ FileName: 'attachment', ContentType: 'image/jpeg' });
  });

  it('falls back to "attachment" when the URL path cannot be decoded', async () => {
    downloadSteps.push(reply(200, { 'content-type': 'application/pdf' }, 'x'));
    uploadSteps.push(reply(200, {}, QBO_OK));

    await uploadAttachmentFromUrl({ file_url: 'https://files.example.com/bad%E0%A4%A' });

    expect(uploadMetadata().FileName).toBe('attachment');
  });

  it('rejects unsupported content types before authenticating', async () => {
    downloadSteps.push(reply(200, {}, 'unknown'));

    const res = await uploadAttachmentFromUrl({ file_url: 'https://files.example.com/blob' });

    expect(res.isError).toBe(true);
    expect(res.error).toContain('Unsupported content type "application/octet-stream"');
    expect(res.error).toContain('application/pdf, image/png, image/jpeg');
    expect(mockQuickbooksClient.authenticate).not.toHaveBeenCalled();
    expect(httpsRequest).not.toHaveBeenCalled();
  });

  describe('what it refuses to download', () => {
    const refused = async (file_url: string) => {
      const res = await uploadAttachmentFromUrl({ file_url });
      expect(res.isError).toBe(true);
      expect(httpsGet).not.toHaveBeenCalled();
      expect(mockQuickbooksClient.authenticate).not.toHaveBeenCalled();
      return res.error;
    };

    it('is turned off while QBO_UPLOAD_ALLOWED_HOSTS is unset or empty', async () => {
      for (const value of [undefined, '', ' , ']) {
        if (value === undefined) delete process.env.QBO_UPLOAD_ALLOWED_HOSTS;
        else process.env.QBO_UPLOAD_ALLOWED_HOSTS = value;
        expect(await refused('https://files.example.com/a.pdf')).toBe(
          'upload_attachment_from_url is turned off: QBO_UPLOAD_ALLOWED_HOSTS is not set'
        );
      }
    });

    it('refuses to run with a malformed allowlist', async () => {
      for (const value of ['*.example.com', 'https://files.example.com', 'files.example.com:8443', '10.0.0.1', 'localhost', 'files.example.com,*']) {
        process.env.QBO_UPLOAD_ALLOWED_HOSTS = value;
        expect(await refused('https://files.example.com/a.pdf')).toContain(
          'QBO_UPLOAD_ALLOWED_HOSTS has an entry that is not a host name'
        );
      }
    });

    it('rejects an invalid URL', async () => {
      expect(await refused('not a url')).toBe('Error: Invalid URL: not a url');
    });

    it('rejects anything but https', async () => {
      expect(await refused('http://files.example.com/a.pdf')).toBe('Error: URL must use https, got: http:');
      expect(await refused('ftp://files.example.com/a.pdf')).toBe('Error: URL must use https, got: ftp:');
    });

    it('rejects a host that is not exactly on the allowlist', async () => {
      for (const host of [
        'evil.example.net',
        'sub.files.example.com',
        'files.example.com.evil.example.net',
        'example.com',
        'files.example.com.',
        '169.254.169.254',
        '[::1]',
        '0x7f.1',
      ]) {
        expect(await refused(`https://${host}/a.pdf`)).toContain('is not in QBO_UPLOAD_ALLOWED_HOSTS');
      }
    });

    it('rejects credentials or a port in the URL', async () => {
      for (const url of [
        'https://user@files.example.com/a.pdf',
        'https://:pw@files.example.com/a.pdf',
        'https://files.example.com:8443/a.pdf',
      ]) {
        expect(await refused(url)).toBe('Error: URL must not carry credentials or a port');
      }
    });
  });

  it('does not follow a redirect, even to an allowed host', async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      let redirect: any;
      downloadSteps.push((_req, cb) => {
        redirect = fakeResponse(status, { location: 'https://files.example.com/final.pdf' });
        cb(redirect);
      });

      const res = await uploadAttachmentFromUrl({ file_url: 'https://files.example.com/start' });

      expect(res).toEqual({ result: null, isError: true, error: `Error: Redirects are not followed (HTTP ${status})` });
      expect(redirect.resume).toHaveBeenCalled();
    }
    expect(httpsGet).toHaveBeenCalledTimes(5);
    expect(httpsRequest).not.toHaveBeenCalled();
  });

  describe('publicOnlyLookup', () => {
    const answer = (addresses: Array<{ address: string; family: number }> | Error) =>
      dnsLookup.mockImplementation((_host: any, _opts: any, cb: any) =>
        addresses instanceof Error ? cb(addresses) : cb(null, addresses)
      );
    const lookup = (options: { all?: boolean } = {}) =>
      new Promise<{ err: Error | null; address?: unknown; family?: number }>((resolve) =>
        publicOnlyLookup('files.example.com', options, (err, address, family) => resolve({ err, address, family }))
      );

    it('resolves every address of the host and hands back the ones it checked', async () => {
      const addresses = [
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
      ];
      answer(addresses);

      expect(await lookup({ all: true })).toEqual({ err: null, address: addresses, family: undefined });
      expect(await lookup()).toEqual({ err: null, address: '93.184.216.34', family: 4 });
      expect(dnsLookup).toHaveBeenCalledWith('files.example.com', { all: true }, expect.any(Function));
    });

    it('refuses a host when any address it resolves to is not public', async () => {
      for (const bad of [
        '10.1.2.3', '127.0.0.1', '169.254.169.254', '::1', 'fe80::1', 'fd00::5', '::ffff:10.0.0.1',
        '2002:7f00:1::', '2001:0:a00:1::', '::127.0.0.1',
      ]) {
        answer([{ address: '93.184.216.34', family: 4 }, { address: bad, family: bad.includes(':') ? 6 : 4 }]);
        const { err, address } = await lookup({ all: true });
        expect(err?.message).toBe('Host "files.example.com" does not resolve to a public address; refused');
        expect(address).toBeUndefined();
      }
    });

    it('refuses a host that resolves to nothing, and passes DNS errors on', async () => {
      answer([]);
      expect((await lookup()).err?.message).toContain('does not resolve to a public address');
      const failure = new Error('getaddrinfo ENOTFOUND');
      answer(failure);
      expect((await lookup()).err).toBe(failure);
    });
  });

  it('knows which addresses are public', () => {
    const notPublic = [
      '0.0.0.0', '10.0.0.1', '10.255.255.255', '100.64.0.1', '127.0.0.1', '127.255.255.254', '169.254.169.254',
      '172.16.0.1', '172.31.255.255', '192.0.0.1', '192.168.1.1', '198.18.0.1', '224.0.0.1', '255.255.255.255',
      '::', '::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', '64:ff9b::a00:1', 'fc00::1', 'fd12:3456::1', 'fe80::1',
      'febf::1', 'ff02::1', 'not-an-address', '',
    ];
    const isPublic = ['8.8.8.8', '93.184.216.34', '172.15.255.255', '172.32.0.1', '100.63.255.255', '169.253.0.1',
      '2606:4700:4700::1111', '2001:4860:4860::8888'];
    expect(notPublic.filter((a) => isPublicAddress(a))).toEqual([]);
    expect(isPublic.filter((a) => !isPublicAddress(a))).toEqual([]);
  });

  // IPv6 forms that carry or stand for an IPv4 address, so a private IPv4
  // target can hide behind an address that looks global.
  it('treats 6to4 addresses (2002::/16) as not public', () => {
    // 2002:AABB:CCDD:: embeds the IPv4 address AA.BB.CC.DD.
    for (const address of ['2002:7f00:1::', '2002:a00:1::', '2002:a9fe:a9fe::', '2002:c0a8:101::1', '2002:808:808::', '2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff']) {
      expect(isPublicAddress(address)).toBe(false);
    }
    // The neighbours on either side are ordinary global addresses.
    expect(isPublicAddress('2001:4860:4860::8888')).toBe(true);
    expect(isPublicAddress('2003::1')).toBe(true);
  });

  it('treats Teredo addresses (2001::/32) as not public', () => {
    for (const address of ['2001::1', '2001:0:4136:e378:8000:63bf:f5ff:fffe', '2001:0:a00:1::', '2001:0:ffff:ffff:ffff:ffff:ffff:ffff']) {
      expect(isPublicAddress(address)).toBe(false);
    }
    // 2001:1::/32 and up are not Teredo.
    expect(isPublicAddress('2001:1::1')).toBe(true);
  });

  it('treats IPv4-compatible addresses (::a.b.c.d) as not public', () => {
    for (const address of ['::127.0.0.1', '::10.0.0.1', '::a00:1', '::169.254.169.254', '::8.8.8.8', '::808:808', '0:0:0:0:0:0:7f00:1']) {
      expect(isPublicAddress(address)).toBe(false);
    }
  });

  it('treats every IPv6 address outside global unicast (2000::/3) as not public', () => {
    for (const address of ['64:ff9b:1::a00:1', 'fec0::1', '100::1', '1fff::1', '4000::1', 'fe80::1%eth0', '0:0:0:0:0:ffff:7f00:1']) {
      expect(isPublicAddress(address)).toBe(false);
    }
    expect(isPublicAddress('2000::1')).toBe(true);
    expect(isPublicAddress('3fff:ffff::1')).toBe(true);
  });

  it('treats a 3xx without a Location header as a redirect too', async () => {
    let res304: any;
    downloadSteps.push((_req, cb) => {
      res304 = fakeResponse(304);
      cb(res304);
    });

    const res = await uploadAttachmentFromUrl({ file_url: 'https://files.example.com/a.pdf' });

    expect(res).toEqual({ result: null, isError: true, error: 'Error: Redirects are not followed (HTTP 304)' });
    expect(res304.resume).toHaveBeenCalled();
  });

  it('fails on non-2xx and missing status codes', async () => {
    downloadSteps.push(reply(404));
    downloadSteps.push(reply(undefined));

    const notFound = await uploadAttachmentFromUrl({ file_url: 'https://files.example.com/a.pdf' });
    const noStatus = await uploadAttachmentFromUrl({ file_url: 'https://files.example.com/a.pdf' });

    expect(notFound.error).toBe('Error: Failed to download file: HTTP 404');
    expect(noStatus.error).toBe('Error: Failed to download file: HTTP undefined');
  });

  it('aborts downloads larger than 20 MB', async () => {
    downloadSteps.push(reply(200, { 'content-type': 'application/pdf' }, Buffer.alloc(20 * 1024 * 1024 + 1)));

    const res = await uploadAttachmentFromUrl({ file_url: 'https://files.example.com/huge.pdf' });

    expect(res).toEqual({ result: null, isError: true, error: 'Error: File exceeds maximum allowed size of 20 MB' });
    expect(downloadRequests[0].destroy).toHaveBeenCalled();
    expect(httpsRequest).not.toHaveBeenCalled();
  });

  it('surfaces stream errors while downloading', async () => {
    downloadSteps.push((_req, cb) => {
      const res = fakeResponse(200, { 'content-type': 'application/pdf' });
      cb(res);
      res.emit('error', new Error('socket hang up'));
    });

    const res = await uploadAttachmentFromUrl({ file_url: 'https://files.example.com/a.pdf' });

    expect(res).toEqual({ result: null, isError: true, error: 'Error: socket hang up' });
  });

  it('destroys the request and fails on download timeout', async () => {
    downloadSteps.push((req) => req.emit('timeout'));

    const res = await uploadAttachmentFromUrl({ file_url: 'https://files.example.com/a.pdf' });

    expect(res).toEqual({ result: null, isError: true, error: 'Error: Timed out while downloading file' });
    expect(downloadRequests[0].destroy).toHaveBeenCalled();
  });

  it('surfaces request errors while downloading', async () => {
    downloadSteps.push((req) => req.emit('error', new Error('getaddrinfo ENOTFOUND')));

    const res = await uploadAttachmentFromUrl({ file_url: 'https://files.example.com/a.pdf' });

    expect(res).toEqual({ result: null, isError: true, error: 'Error: getaddrinfo ENOTFOUND' });
  });

  it('returns an error when authentication fails after a good download', async () => {
    (mockQuickbooksClient.authenticate as any).mockRejectedValue(new Error('Auth failed'));
    downloadSteps.push(reply(200, { 'content-type': 'application/pdf' }, 'pdf'));

    const res = await uploadAttachmentFromUrl({ file_url: 'https://files.example.com/a.pdf' });

    expect(res).toEqual({ result: null, isError: true, error: 'Error: Auth failed' });
    expect(httpsRequest).not.toHaveBeenCalled();
  });

  describe('QBO upload failures', () => {
    beforeEach(() => {
      downloadSteps.push(reply(200, { 'content-type': 'application/pdf' }, 'pdf'));
    });

    it('rejects JSON error responses with the status code', async () => {
      const fault = JSON.stringify({ Fault: { Error: [{ Message: 'Invalid file' }] } });
      uploadSteps.push(reply(400, {}, fault));

      const res = await uploadAttachmentFromUrl({ file_url: 'https://files.example.com/a.pdf' });

      expect(res).toEqual({ result: null, isError: true, error: `Error: QBO upload failed (400): ${fault}` });
    });

    it('rejects non-JSON responses', async () => {
      uploadSteps.push(reply(502, {}, '<html>Bad Gateway</html>'));

      const res = await uploadAttachmentFromUrl({ file_url: 'https://files.example.com/a.pdf' });

      expect(res).toEqual({ result: null, isError: true, error: 'Error: QBO upload: unexpected response (502): <html>Bad Gateway</html>' });
    });

    it('accepts a JSON response without a status code', async () => {
      uploadSteps.push(reply(undefined, {}, QBO_OK));

      const res = await uploadAttachmentFromUrl({ file_url: 'https://files.example.com/a.pdf' });

      expect(res).toEqual({ result: JSON.parse(QBO_OK), isError: false, error: null });
    });

    it('surfaces response stream errors', async () => {
      uploadSteps.push((_req, cb) => {
        const res = fakeResponse(200);
        cb(res);
        res.emit('error', new Error('ECONNRESET'));
      });

      const res = await uploadAttachmentFromUrl({ file_url: 'https://files.example.com/a.pdf' });

      expect(res).toEqual({ result: null, isError: true, error: 'Error: ECONNRESET' });
    });

    it('surfaces request errors', async () => {
      uploadSteps.push((req) => req.emit('error', new Error('TLS handshake failed')));

      const res = await uploadAttachmentFromUrl({ file_url: 'https://files.example.com/a.pdf' });

      expect(res).toEqual({ result: null, isError: true, error: 'Error: TLS handshake failed' });
    });
  });
});

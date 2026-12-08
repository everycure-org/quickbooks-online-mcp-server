import https from "https";
import dns from "dns";
import net from "net";
import { URL } from "url";
import { quickbooksClient } from "../clients/quickbooks-client.js";
import { ToolResponse } from "../types/tool-response.js";
import { formatError } from "../helpers/format-error.js";
import { getUploadAllowedHosts } from "../helpers/qbo-config.js";

const ALLOWED_UPLOAD_CONTENT_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
]);

// 20 MB hard cap to prevent memory exhaustion
const MAX_FILE_SIZE_BYTES = 20 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 30_000;

// Addresses the download must never connect to: this server runs inside the
// cluster, so anything that is not a public unicast address is refused.
const NON_PUBLIC = new net.BlockList();
for (const [prefix, bits] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
] as const) {
  NON_PUBLIC.addSubnet(prefix, bits, "ipv4");
}
for (const [prefix, bits] of [
  ["::", 96], // unspecified, loopback and IPv4-compatible (::a.b.c.d)
  ["64:ff9b::", 96], // NAT64
  ["64:ff9b:1::", 48], // local-use NAT64
  ["2001::", 32], // Teredo: carries an IPv4 address
  ["2002::", 16], // 6to4: carries an IPv4 address
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
] as const) {
  NON_PUBLIC.addSubnet(prefix, bits, "ipv6");
}

// Every public IPv6 address is global unicast. Anything outside this block is
// refused whether or not it is named above, so a range nobody thought of is
// not public by default.
const GLOBAL_UNICAST_V6 = new net.BlockList();
GLOBAL_UNICAST_V6.addSubnet("2000::", 3, "ipv6");

/** True only for a public unicast address. Anything unrecognised is not public. */
export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 0) return false;
  if (family === 6) {
    // IPv4-mapped IPv6 (::ffff:a.b.c.d) is never a legitimate answer for a
    // public host and is a classic way around an IPv4 check.
    if (/^::ffff:/i.test(address)) return false;
    if (!GLOBAL_UNICAST_V6.check(address, "ipv6")) return false;
  }
  return !NON_PUBLIC.check(address, family === 6 ? "ipv6" : "ipv4");
}

type LookupCallback = (err: Error | null, address?: unknown, family?: number) => void;

/**
 * DNS lookup for the download socket. Resolves the host, refuses it if any
 * address it resolves to is not public, and hands the socket exactly the
 * addresses that were checked, so the check and the connection cannot see
 * different answers (DNS rebinding).
 */
export function publicOnlyLookup(hostname: string, options: { all?: boolean }, callback: LookupCallback): void {
  dns.lookup(hostname, { all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (addresses.length === 0 || !addresses.every((a) => isPublicAddress(a.address))) {
      return callback(new Error(`Host "${hostname}" does not resolve to a public address; refused`));
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

export interface UploadAttachmentFromUrlInput {
  file_url: string;
  file_name?: string;
  content_type?: string;
  note?: string;
  category?: string;
  attachable_ref?: {
    entity_ref_type: string;
    entity_ref_value: string;
  };
}

function sanitizeFilename(name: string): string {
  return name.replace(/[\r\n"\\]/g, "_");
}

function deriveFilenameFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split("/").filter(Boolean);
    const last = segments[segments.length - 1];
    return last ? decodeURIComponent(last) : "attachment";
  } catch {
    return "attachment";
  }
}

/**
 * Download a file for upload. Only https, only from a host on the allowlist
 * (exact match, default port, no credentials in the URL), only from a public
 * address, and a redirect is an error: it is never followed.
 */
function downloadUrl(
  rawUrl: string,
  allowedHosts: readonly string[]
): Promise<{ buffer: Buffer; contentType: string }> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return reject(new Error(`Invalid URL: ${rawUrl}`));
    }

    if (parsed.protocol !== "https:") {
      return reject(new Error(`URL must use https, got: ${parsed.protocol}`));
    }
    if (parsed.username || parsed.password || parsed.port) {
      return reject(new Error("URL must not carry credentials or a port"));
    }
    if (!allowedHosts.includes(parsed.hostname)) {
      return reject(new Error(`Host "${parsed.hostname}" is not in QBO_UPLOAD_ALLOWED_HOSTS`));
    }

    const req = https.get(
      parsed,
      // agent: false gives the download its own connection, so the lookup
      // (and its address check) runs for every download.
      { timeout: DOWNLOAD_TIMEOUT_MS, lookup: publicOnlyLookup as never, agent: false },
      (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400) {
          res.resume(); // discard body
          return reject(new Error(`Redirects are not followed (HTTP ${res.statusCode})`));
        }

        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          return reject(new Error(`Failed to download file: HTTP ${res.statusCode}`));
        }

        const rawContentType = res.headers["content-type"] ?? "application/octet-stream";
        // Strip parameters (e.g. "image/jpeg; charset=utf-8" → "image/jpeg")
        const contentType = rawContentType.split(";")[0].trim().toLowerCase();

        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on("data", (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_FILE_SIZE_BYTES) {
            req.destroy();
            reject(new Error(`File exceeds maximum allowed size of ${MAX_FILE_SIZE_BYTES / 1024 / 1024} MB`));
          } else {
            chunks.push(chunk);
          }
        });

        res.on("end", () => resolve({ buffer: Buffer.concat(chunks), contentType }));
        res.on("error", reject);
      }
    );

    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Timed out while downloading file"));
    });
    req.on("error", reject);
  });
}

async function uploadToQuickbooks(
  fileBuffer: Buffer,
  metadata: Record<string, unknown>,
  accessToken: string,
  realmId: string,
  isSandbox: boolean
): Promise<unknown> {
  const boundary = `----QBOBoundary${Date.now()}`;
  const metadataJson = JSON.stringify(metadata);
  const fileName = sanitizeFilename(metadata.FileName as string);
  const contentType = metadata.ContentType as string;

  const bodyParts: Buffer[] = [
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file_metadata_01"\r\n` +
        `Content-Type: application/json\r\n` +
        `\r\n` +
        `${metadataJson}\r\n`
    ),
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file_content_01"; filename="${fileName}"\r\n` +
        `Content-Type: ${contentType}\r\n` +
        `\r\n`
    ),
    fileBuffer,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ];

  const body = Buffer.concat(bodyParts);
  const host = isSandbox
    ? "sandbox-quickbooks.api.intuit.com"
    : "quickbooks.api.intuit.com";
  const path = `/v3/company/${realmId}/upload`;

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: host,
        path,
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": body.length,
          Accept: "application/json",
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const responseText = Buffer.concat(chunks).toString("utf-8");
          try {
            const json: unknown = JSON.parse(responseText);
            if (res.statusCode && res.statusCode >= 400) {
              reject(new Error(`QBO upload failed (${res.statusCode}): ${responseText}`));
            } else {
              resolve(json);
            }
          } catch {
            reject(new Error(`QBO upload: unexpected response (${res.statusCode}): ${responseText}`));
          }
        });
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

export async function uploadAttachmentFromUrl(
  data: UploadAttachmentFromUrlInput
): Promise<ToolResponse<any>> {
  try {
    // Off unless an operator has named the hosts it may download from.
    const allowedHosts = getUploadAllowedHosts();
    if (allowedHosts.length === 0) {
      return {
        result: null,
        isError: true,
        error: "upload_attachment_from_url is turned off: QBO_UPLOAD_ALLOWED_HOSTS is not set",
      };
    }

    // Download the file first (before authenticating to fail fast on bad URLs)
    const { buffer, contentType: detectedContentType } = await downloadUrl(data.file_url, allowedHosts);

    // Allow explicit override — S3/GCS presigned URLs often return application/octet-stream
    // regardless of the actual file type.
    const contentType = data.content_type
      ? data.content_type.split(";")[0].trim().toLowerCase()
      : detectedContentType;

    if (!ALLOWED_UPLOAD_CONTENT_TYPES.has(contentType)) {
      return {
        result: null,
        isError: true,
        error: `Unsupported content type "${contentType}". QuickBooks only accepts: ${[...ALLOWED_UPLOAD_CONTENT_TYPES].join(", ")}. ` +
          `The URL returned "${detectedContentType}" — if the file is a PDF/PNG/JPEG, pass the correct content_type explicitly.`,
      };
    }

    await quickbooksClient.authenticate();

    const fileName = sanitizeFilename(
      data.file_name ?? deriveFilenameFromUrl(data.file_url)
    );

    const metadata: Record<string, unknown> = {
      FileName: fileName,
      ContentType: contentType,
    };
    if (data.note) metadata.Note = data.note;
    if (data.category) metadata.Category = data.category;
    if (data.attachable_ref) {
      metadata.AttachableRef = [
        {
          EntityRef: {
            type: data.attachable_ref.entity_ref_type,
            value: data.attachable_ref.entity_ref_value,
          },
        },
      ];
    }

    const { accessToken, realmId, isSandbox } = quickbooksClient.getAuthCredentials();
    const uploadResult = await uploadToQuickbooks(buffer, metadata, accessToken, realmId, isSandbox);

    return { result: uploadResult, isError: false, error: null };
  } catch (error) {
    return { result: null, isError: true, error: formatError(error) };
  }
}

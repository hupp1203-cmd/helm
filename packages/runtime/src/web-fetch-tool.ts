import * as dns from "node:dns/promises";
import * as net from "node:net";
import type { Tool } from "@helm/core";
import { RiskLevel } from "@helm/core";

const DEFAULT_MAX_BYTES = 200 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
  if (a >= 224) return true; // multicast (224.0.0.0/4) & reserved/broadcast (240.0.0.0/4)
  return false;
}

function isPrivateIPv6(ip: string): boolean {
  const lower = ip.toLowerCase().split("%")[0]!;
  if (lower === "::1" || lower === "::") return true;
  if (/^(?:0+:){7}0*[01]$/.test(lower)) return true; // expanded :: or ::1
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // fc00::/7
  if (/^fe[89ab]/.test(lower)) return true; // fe80::/10
  if (lower.startsWith("ff")) return true; // ff00::/8 multicast
  const v4Mapped = lower.match(/^(?:::|(?:0+:){5})ffff:(.+)$/);
  if (v4Mapped) {
    const rest = v4Mapped[1]!;
    if (net.isIPv4(rest)) return isPrivateIPv4(rest);
    const hexMatch = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16);
      const lo = Number.parseInt(hexMatch[2]!, 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateIPv4(ipv4);
    }
    return true;
  }
  return false;
}

function extractNormalizedHost(parsed: URL): string {
  const rawHost = parsed.hostname.toLowerCase();
  const unwrapped =
    rawHost.startsWith("[") && rawHost.endsWith("]")
      ? rawHost.slice(1, -1)
      : rawHost;
  // Strip trailing DNS root dots (e.g. "localhost." -> "localhost") to prevent FQDN bypasses
  return unwrapped.replace(/\.+$/, "");
}

function isBlockedIpAddress(rawIp: string): string | null {
  const ip = rawIp.trim().split("%")[0]!.toLowerCase();
  const version = net.isIP(ip);
  if (version === 4) {
    return isPrivateIPv4(ip) ? `Private or loopback IPv4 address "${ip}" is blocked` : null;
  }
  if (version === 6) {
    return isPrivateIPv6(ip) ? `Private or loopback IPv6 address "${ip}" is blocked` : null;
  }
  return `Unrecognized IP address "${rawIp}" is blocked`;
}

/**
 * Returns a human-readable reason if the URL is blocked by SSRF protections,
 * or null if the URL is allowed.
 */
export function isBlockedUrl(urlStr: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return `Invalid URL: "${urlStr}"`;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `Unsupported protocol "${parsed.protocol}" (only http: and https: are allowed)`;
  }

  const host = extractNormalizedHost(parsed);

  if (!host) return "URL hostname is empty";
  if (host === "localhost" || host.endsWith(".localhost")) {
    return "Localhost URLs are blocked";
  }
  if (host.endsWith(".local") || host.endsWith(".internal")) {
    return `Internal hostname "${host}" is blocked`;
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4 && isPrivateIPv4(host)) {
    return `Private or loopback IPv4 address "${host}" is blocked`;
  }
  if (ipVersion === 6 && isPrivateIPv6(host)) {
    return `Private or loopback IPv6 address "${host}" is blocked`;
  }

  return null;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
}

/** Convert HTML markup to readable plain text. */
export function htmlToText(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "")
      .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface WebFetchToolOptions {
  fetcher?: typeof fetch;
  maxBytes?: number;
  timeoutMs?: number;
  /**
   * Resolve DNS before every HTTP request and redirect hop to block hostnames
   * resolving to private/loopback/link-local/reserved IPs.
   * Defaults to `opts.fetcher === undefined` (enabled in production; offline for
   * custom mock fetchers unless `resolveDns: true` or `dnsLookup` is provided).
   */
  resolveDns?: boolean;
  /** Injectable DNS resolver returning all resolved IPv4/IPv6 addresses for a hostname. */
  dnsLookup?: (hostname: string) => Promise<string[]>;
}

async function defaultDnsLookup(hostname: string): Promise<string[]> {
  const records = await dns.lookup(hostname, { all: true });
  return records.map((r) => r.address);
}

async function readBodyCapped(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) {
    const raw = await response.text();
    const buf = Buffer.from(raw, "utf-8");
    if (buf.byteLength > maxBytes) {
      return { text: buf.subarray(0, maxBytes).toString("utf-8"), truncated: true };
    }
    return { text: raw, truncated: false };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  return { text: Buffer.concat(chunks, total).toString("utf-8"), truncated };
}

export function createWebFetchTool(opts: WebFetchToolOptions = {}): Tool {
  const fetcher = opts.fetcher ?? globalThis.fetch;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const defaultTimeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const shouldResolveDns =
    opts.resolveDns ?? (opts.dnsLookup !== undefined || opts.fetcher === undefined);
  const lookupFn = opts.dnsLookup ?? defaultDnsLookup;

  const checkUrlWithDns = async (urlStr: string): Promise<string | null> => {
    const staticBlock = isBlockedUrl(urlStr);
    if (staticBlock) return staticBlock;
    if (!shouldResolveDns) return null;

    const host = extractNormalizedHost(new URL(urlStr));
    if (net.isIP(host) !== 0) {
      return null;
    }

    let addresses: string[];
    try {
      addresses = await lookupFn(host);
    } catch (err) {
      return `DNS lookup failed for "${host}": ${err instanceof Error ? err.message : String(err)}`;
    }

    if (!Array.isArray(addresses) || addresses.length === 0) {
      return `DNS lookup returned no addresses for "${host}"`;
    }

    for (const addr of addresses) {
      const ipBlock = isBlockedIpAddress(addr);
      if (ipBlock) {
        return `Hostname "${host}" resolved to blocked address (${ipBlock})`;
      }
    }

    return null;
  };

  return {
    name: "web_fetch",
    description:
      "Fetch a public HTTP/HTTPS URL with SSRF protections, manual redirect checks, size capping, and HTML-to-text conversion.",
    riskLevel: RiskLevel.MEDIUM,
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "HTTP/HTTPS URL to fetch" },
        timeoutMs: { type: "number", description: `Request timeout in ms (default ${defaultTimeoutMs})` },
      },
      required: ["url"],
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      const initialUrl = String(args.url ?? "").trim();
      if (!initialUrl) return "Error: url is required";

      let timeoutMs = defaultTimeoutMs;
      if (args.timeoutMs !== undefined) {
        const parsed = Number(args.timeoutMs);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          return "Error: timeoutMs must be a positive number";
        }
        timeoutMs = Math.min(parsed, 120_000);
      }

      let currentUrl = initialUrl;
      const initialBlock = await checkUrlWithDns(currentUrl);
      if (initialBlock) return `Error: blocked URL — ${initialBlock}`;

      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

      try {
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
          const response = await fetcher(currentUrl, {
            method: "GET",
            redirect: "manual",
            signal: effectiveSignal,
            headers: {
              "User-Agent": "Helm-Agent/1.0",
              Accept: "text/html,application/json,text/plain;q=0.9,*/*;q=0.1",
            },
          });

          if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get("location");
            // Always cancel 3xx body so sockets never leak on redirect or error exits
            await response.body?.cancel().catch(() => {});
            if (!location) {
              return `Error: redirect response (${response.status}) missing Location header`;
            }
            if (hop === MAX_REDIRECTS) {
              return `Error: exceeded maximum redirects (${MAX_REDIRECTS})`;
            }
            let nextUrl: string;
            try {
              nextUrl = new URL(location, currentUrl).toString();
            } catch {
              return `Error: invalid redirect Location "${location}"`;
            }
            const redirectBlock = await checkUrlWithDns(nextUrl);
            if (redirectBlock) {
              return `Error: blocked redirect URL — ${redirectBlock}`;
            }
            currentUrl = nextUrl;
            continue;
          }

          const finalUrl = response.url || currentUrl;
          const finalBlock =
            finalUrl !== currentUrl
              ? await checkUrlWithDns(finalUrl)
              : isBlockedUrl(finalUrl);
          if (finalBlock) {
            await response.body?.cancel().catch(() => {});
            return `Error: blocked final URL — ${finalBlock}`;
          }

          const contentType = response.headers.get("content-type") ?? "";
          const { text: rawText, truncated } = await readBodyCapped(response, maxBytes);
          const text = contentType.toLowerCase().includes("html") ? htmlToText(rawText) : rawText;

          return JSON.stringify({
            url: finalUrl,
            status: response.status,
            contentType,
            text,
            truncated,
          });
        }

        return `Error: exceeded maximum redirects (${MAX_REDIRECTS})`;
      } catch (err) {
        if (signal?.aborted) {
          const abortErr = err instanceof Error ? err : new Error("The operation was aborted");
          abortErr.name = "AbortError";
          throw abortErr;
        }
        return `Error: fetch failed — ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}

export function registerWebFetchTool(
  toolRuntime: { register(tool: Tool): void },
  opts?: WebFetchToolOptions,
): void {
  toolRuntime.register(createWebFetchTool(opts));
}

export const WEB_FETCH_TOOL_RISK_LEVEL: Record<string, RiskLevel> = {
  web_fetch: RiskLevel.MEDIUM,
};

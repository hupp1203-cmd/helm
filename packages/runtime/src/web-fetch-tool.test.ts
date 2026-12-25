import { describe, it, expect } from "vitest";
import { createWebFetchTool, htmlToText, isBlockedUrl } from "./web-fetch-tool.js";

describe("web-fetch-tool", () => {
  it("blocks non-http protocols, localhost, private IPv4/IPv6, and internal hosts", () => {
    expect(isBlockedUrl("file:///etc/passwd")).not.toBeNull();
    expect(isBlockedUrl("http://localhost:3000/")).not.toBeNull();
    expect(isBlockedUrl("http://127.0.0.1/admin")).not.toBeNull();
    expect(isBlockedUrl("http://10.0.0.1/")).not.toBeNull();
    expect(isBlockedUrl("http://172.16.5.4/")).not.toBeNull();
    expect(isBlockedUrl("http://192.168.1.1/")).not.toBeNull();
    expect(isBlockedUrl("http://169.254.169.254/latest/meta-data/")).not.toBeNull();
    expect(isBlockedUrl("http://100.64.0.1/")).not.toBeNull();
    expect(isBlockedUrl("http://[::1]/")).not.toBeNull();
    expect(isBlockedUrl("http://[::ffff:127.0.0.1]/")).not.toBeNull();
    expect(isBlockedUrl("http://service.internal/")).not.toBeNull();
    expect(isBlockedUrl("https://example.com/docs")).toBeNull();
  });

  it("converts HTML to readable text", () => {
    const text = htmlToText(
      "<html><head><style>body{color:red}</style></head><body><!--c--><script>alert(1)</script><h1>Hello &amp; Welcome</h1><p>Line 1<br>Line 2</p></body></html>",
    );
    expect(text).toContain("Hello & Welcome");
    expect(text).toContain("Line 1\nLine 2");
    expect(text).not.toContain("alert(1)");
    expect(text).not.toContain("color:red");
  });

  it("blocks SSRF redirects and caps response bytes", async () => {
    const redirectTool = createWebFetchTool({
      fetcher: async (url) => {
        if (String(url) === "https://example.com/start") {
          return new Response(null, {
            status: 302,
            headers: { location: "http://127.0.0.1/secret" },
          });
        }
        throw new Error("should never fetch blocked redirect");
      },
    });
    const blockedRes = await redirectTool.execute({ url: "https://example.com/start" });
    expect(blockedRes).toContain("blocked redirect URL");

    const okTool = createWebFetchTool({
      maxBytes: 20,
      fetcher: async () =>
        new Response("012345678901234567890123456789", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
    });
    const okRes = JSON.parse(await okTool.execute({ url: "https://example.com/big" }));
    expect(okRes.truncated).toBe(true);
    expect(okRes.text).toHaveLength(20);
  });

  it("blocks trailing-dot FQDN SSRF bypasses and multicast/reserved IPs", () => {
    expect(isBlockedUrl("http://localhost./")).not.toBeNull();
    expect(isBlockedUrl("http://sub.localhost./admin")).not.toBeNull();
    expect(isBlockedUrl("http://printer.local./")).not.toBeNull();
    expect(isBlockedUrl("http://metadata.google.internal./")).not.toBeNull();
    expect(isBlockedUrl("http://224.0.0.1/")).not.toBeNull();
    expect(isBlockedUrl("http://255.255.255.255/")).not.toBeNull();
    expect(isBlockedUrl("http://[ff02::1]/")).not.toBeNull();
  });

  it("blocks hostnames whose DNS resolves to private/loopback/link-local/v4-mapped IPs or mixed public+private answers", async () => {
    const blockedAnswers: Array<[string, string[]]> = [
      ["meta.attacker.test", ["169.254.169.254"]],
      ["loop.attacker.test", ["127.0.0.1"]],
      ["v6loop.attacker.test", ["::1"]],
      ["v4mapped.attacker.test", ["::ffff:127.0.0.1"]],
      ["zone.attacker.test", ["fe80::1%eth0"]],
      ["mixed.attacker.test", ["93.184.216.34", "10.0.0.5"]],
    ];

    for (const [host, ips] of blockedAnswers) {
      let fetchCalled = false;
      const tool = createWebFetchTool({
        dnsLookup: async () => ips,
        fetcher: async () => {
          fetchCalled = true;
          return new Response("secret", { status: 200 });
        },
      });
      const res = await tool.execute({ url: `https://${host}/path` });
      expect(res, `expected ${host} (${ips.join(",")}) to be blocked`).toContain("blocked URL");
      expect(fetchCalled).toBe(false);
    }
  });

  it("blocks redirect targets whose DNS resolves to private IPs and cancels redirect response bodies", async () => {
    let redirectBodyCancelled = false;
    let secondHopFetched = false;
    const tool = createWebFetchTool({
      dnsLookup: async (host) => {
        if (host === "public.example") return ["93.184.216.34"];
        if (host === "rebind.example") return ["169.254.169.254"];
        throw new Error(`unexpected host ${host}`);
      },
      fetcher: async (url) => {
        if (String(url) === "https://public.example/start") {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("redirect body"));
            },
            cancel() {
              redirectBodyCancelled = true;
            },
          });
          return new Response(stream, {
            status: 302,
            headers: { location: "https://rebind.example/latest/meta-data/" },
          });
        }
        secondHopFetched = true;
        return new Response("should not happen", { status: 200 });
      },
    });

    const res = await tool.execute({ url: "https://public.example/start" });
    expect(res).toContain("blocked redirect URL");
    expect(res).toContain("169.254.169.254");
    expect(redirectBodyCancelled).toBe(true);
    expect(secondHopFetched).toBe(false);
  });

  it("blocks on DNS lookup failures/empty answers and allows clean public IP resolution", async () => {
    // DNS failure blocks before calling fetch
    let fetchOnFail = false;
    const failTool = createWebFetchTool({
      dnsLookup: async () => {
        throw new Error("ENOTFOUND");
      },
      fetcher: async () => {
        fetchOnFail = true;
        return new Response("nope", { status: 200 });
      },
    });
    const failRes = await failTool.execute({ url: "https://nonexistent.example/" });
    expect(failRes).toContain("blocked URL");
    expect(failRes).toContain("DNS lookup failed");
    expect(fetchOnFail).toBe(false);

    // Empty DNS result blocks before calling fetch
    const emptyTool = createWebFetchTool({
      dnsLookup: async () => [],
      fetcher: async () => new Response("nope", { status: 200 }),
    });
    const emptyRes = await emptyTool.execute({ url: "https://empty.example/" });
    expect(emptyRes).toContain("blocked URL");
    expect(emptyRes).toContain("no addresses");

    // Clean public IPv4 + IPv6 answers pass through
    const okTool = createWebFetchTool({
      dnsLookup: async () => ["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"],
      fetcher: async () =>
        new Response("<h1>Public OK</h1>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    });
    const okRes = JSON.parse(await okTool.execute({ url: "https://example.com/" }));
    expect(okRes.status).toBe(200);
    expect(okRes.text).toBe("Public OK");
  });
});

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
});

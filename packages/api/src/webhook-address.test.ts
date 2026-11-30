import { describe, expect, test } from "vitest";
import {
  blockedAddress,
  checkWebhookUrl,
  guardedLookup,
  type Resolver,
} from "./webhook-address.js";

describe("blockedAddress", () => {
  test.each([
    ["127.0.0.1", "loopback"],
    ["127.255.0.9", "loopback"],
    ["10.1.2.3", "private"],
    ["172.16.0.1", "private"],
    ["172.31.255.255", "private"],
    ["192.168.1.1", "private"],
    ["169.254.169.254", "link-local"],
    ["100.64.0.1", "carrier-grade NAT"],
    ["100.127.255.255", "carrier-grade NAT"],
    ["198.18.0.1", "benchmarking"],
    ["198.19.255.255", "benchmarking"],
    ["224.0.0.1", "multicast"],
    ["239.255.255.250", "multicast"],
    ["0.0.0.0", "unspecified"],
    ["255.255.255.255", "broadcast"],
    ["240.0.0.1", "reserved"],
    ["::", "unspecified"],
    ["::1", "loopback"],
    ["fc00::1", "private"],
    ["fd12:3456::1", "private"],
    ["fe80::1", "link-local"],
    ["ff02::1", "multicast"],
    ["2001:db8::1", "documentation"],
    ["2001:2::1", "benchmarking"],
  ])("%s is %s", (ip, why) => {
    expect(blockedAddress(ip)).toBe(why);
  });

  test.each([
    ["::ffff:127.0.0.1", "loopback"],
    ["::ffff:7f00:1", "loopback"],
    ["::ffff:10.0.0.1", "private"],
    ["::ffff:192.168.0.1", "private"],
    ["::ffff:169.254.169.254", "link-local"],
    ["::ffff:100.64.0.1", "carrier-grade NAT"],
    ["::127.0.0.1", "loopback"],
    ["64:ff9b::10.0.0.1", "private"],
    ["64:ff9b::7f00:1", "loopback"],
    ["64:ff9b:1::10.0.0.1", "NAT64"],
    ["64:ff9b:1::8.8.8.8", "NAT64"],
    ["64:ff9b:1:ffff:ffff:ffff:ffff:ffff", "NAT64"],
    ["2002:c0a8:0101::1", "private"],
    ["2002:7f00:1::", "loopback"],
    ["2002:a9fe:a9fe:1::1", "link-local"],
    ["::ffff:0:127.0.0.1", "loopback"],
    ["::ffff:0:10.0.0.1", "private"],
    ["::ffff:0.0.0.0", "unspecified"],
    ["::0.0.0.2", "unspecified"],
    ["::a00:1", "private"],
    ["[::ffff:127.0.0.1]", "loopback"],
  ])("IPv4 inside IPv6: %s is %s", (ip, why) => {
    expect(blockedAddress(ip)).toContain(why);
  });

  test.each([
    "93.184.216.34",
    "8.8.8.8",
    "172.32.0.1",
    "100.128.0.1",
    "198.20.0.1",
    "2606:4700:4700::1111",
    "::ffff:8.8.8.8",
    "64:ff9b::8.8.8.8",
    "2002:808:808::1",
  ])("%s may be reached", (ip) => {
    expect(blockedAddress(ip)).toBeNull();
  });

  test("anything but an address is refused", () => {
    expect(blockedAddress("example.com")).toBe("not an IP address");
  });
});

/** A resolver answering from a fixed table. */
const table =
  (t: Record<string, string[]>): Resolver =>
  async (host) => {
    const all = t[host];
    if (!all) throw new Error("ENOTFOUND");
    return all.map((address) => ({
      address,
      family: address.includes(":") ? 6 : 4,
    }));
  };

describe("checkWebhookUrl", () => {
  const resolve = table({
    "public.example.com": ["93.184.216.34"],
    "mixed.example.com": ["93.184.216.34", "10.0.0.5"],
    "v6.example.com": ["2606:4700::1", "::ffff:192.168.1.1"],
    "loop.example.com": ["127.0.0.1"],
  });

  test("takes a public https URL", async () => {
    const r = await checkWebhookUrl("https://public.example.com/hook?x=1", {
      resolve,
    });
    expect("url" in r && r.url.host).toBe("public.example.com");
  });

  test.each([
    ["http://public.example.com/hook", /https/],
    ["ftp://public.example.com/", /https/],
    ["not a url", /isn't valid/],
    ["https://me:pw@public.example.com/", /username or password/],
    ["https://me@public.example.com/", /username or password/],
    ["https://api.internal/hook", /internal host/],
    ["https://app.flycast/hook", /internal host/],
    ["https://app.FLYCAST./hook", /internal host/],
    ["https://loop.example.com/", /blocked address 127\.0\.0\.1 \(loopback\)/],
    ["https://mixed.example.com/", /blocked address 10\.0\.0\.5 \(private\)/],
    ["https://v6.example.com/", /::ffff:192\.168\.1\.1/],
    ["https://127.0.0.1/", /loopback/],
    ["https://[::1]/", /loopback/],
    ["https://[::ffff:10.0.0.1]/", /private/],
    ["https://169.254.169.254/latest", /link-local/],
    ["https://nowhere.example.com/", /doesn't resolve/],
  ])("refuses %s", async (url, why) => {
    const r = await checkWebhookUrl(url, { resolve });
    expect("error" in r && r.error).toMatch(why);
  });

  test("tests may allow private addresses", async () => {
    const r = await checkWebhookUrl("https://loop.example.com/", {
      resolve,
      allowPrivate: true,
    });
    expect("url" in r).toBe(true);
  });
});

describe("guardedLookup", () => {
  const lookup = guardedLookup({
    resolve: table({
      "ok.example.com": ["93.184.216.34", "2606:4700::1"],
      "bad.example.com": ["93.184.216.34", "10.0.0.1"],
    }),
  });
  const call = (host: string, options: { all?: boolean; family?: number }) =>
    new Promise<{ err: Error | null; address: unknown; family?: number }>((r) =>
      lookup(host, options as never, (err, address, family) =>
        r({ err, address, family }),
      ),
    );

  test("hands back a reachable address, one or all", async () => {
    expect(await call("ok.example.com", {})).toMatchObject({
      err: null,
      address: "93.184.216.34",
      family: 4,
    });
    expect((await call("ok.example.com", { all: true })).address).toHaveLength(
      2,
    );
    expect(await call("ok.example.com", { family: 6 })).toMatchObject({
      address: "2606:4700::1",
    });
  });

  test("refuses a host with any blocked address, naming it", async () => {
    const r = await call("bad.example.com", { all: true });
    expect(r.err?.message).toBe("blocked address 10.0.0.1 (private)");
  });
});

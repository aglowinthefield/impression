import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupFunction } from "node:net";
import { isIP } from "node:net";

/** A resolved address, as `dns.lookup(host, { all: true })` gives it. */
export interface Resolved {
  address: string;
  family: number;
}

/** Resolves a host name to every address it has. Tests swap in a fake. */
export type Resolver = (host: string) => Promise<Resolved[]>;

export const systemResolver: Resolver = (host) =>
  dnsLookup(host, { all: true, verbatim: true });

/** IPv4 ranges a webhook may never reach: [base address, prefix length, what it is]. */
const V4_BLOCKED: [string, number, string][] = [
  ["0.0.0.0", 8, "unspecified"],
  ["10.0.0.0", 8, "private"],
  ["100.64.0.0", 10, "carrier-grade NAT"],
  ["127.0.0.0", 8, "loopback"],
  ["169.254.0.0", 16, "link-local"],
  ["172.16.0.0", 12, "private"],
  ["192.0.0.0", 24, "reserved"],
  ["192.0.2.0", 24, "documentation"],
  ["192.168.0.0", 16, "private"],
  ["198.18.0.0", 15, "benchmarking"],
  ["198.51.100.0", 24, "documentation"],
  ["203.0.113.0", 24, "documentation"],
  ["224.0.0.0", 4, "multicast"],
  ["240.0.0.0", 4, "reserved"],
  ["255.255.255.255", 32, "broadcast"],
];

function v4Number(ip: string): number {
  return ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
}

function v4Blocked(ip: string): string | null {
  const n = v4Number(ip);
  // Most specific first, so broadcast isn't reported as merely reserved.
  for (const [base, bits, what] of [...V4_BLOCKED].sort(
    (a, b) => b[1] - a[1],
  )) {
    const size = 2 ** (32 - bits);
    const start = v4Number(base);
    if (n >= start && n < start + size) return what;
  }
  return null;
}

/** The 16 bytes of an IPv6 address, or null if it isn't one. */
export function v6Bytes(ip: string): number[] | null {
  let s = ip.replace(/^\[|\]$/g, "").split("%")[0] as string;
  if (isIP(s) !== 6) return null;
  // A trailing dotted quad (::ffff:1.2.3.4) becomes two hex groups.
  const quad = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (quad) {
    const n = v4Number(quad[1] as string);
    s = `${s.slice(0, -(quad[1] as string).length)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, tail] = s.includes("::") ? s.split("::") : [s, undefined];
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups =
    tail === undefined
      ? h
      : [...h, ...new Array<string>(8 - h.length - t.length).fill("0"), ...t];
  if (groups.length !== 8) return null;
  return groups.flatMap((g) => {
    const v = Number.parseInt(g, 16);
    return [v >> 8, v & 0xff];
  });
}

const v4Of = (b: number[]) => b.join(".");

function v6Blocked(b: number[]): string | null {
  const zero = (from: number, to: number) =>
    b.slice(from, to).every((x) => x === 0);
  if (zero(0, 16)) return "unspecified";
  if (zero(0, 15) && b[15] === 1) return "loopback";
  // IPv4 inside IPv6: mapped, compatible, NAT64, 6to4. The IPv4 rules apply to it.
  const embedded = (v4: number[], how: string) => {
    const why = v4Blocked(v4Of(v4));
    return why ? `${why} (IPv4 ${v4Of(v4)} ${how})` : null;
  };
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff)
    return embedded(b.slice(12), "mapped in IPv6");
  // ::ffff:0:0/96, IPv4-translated (RFC 2765).
  if (zero(0, 8) && b[8] === 0xff && b[9] === 0xff && zero(10, 12))
    return embedded(b.slice(12), "translated in IPv6");
  if (zero(0, 12)) return embedded(b.slice(12), "embedded in IPv6");
  const nat64 =
    b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b;
  // 64:ff9b::/96, the well-known NAT64 prefix (RFC 6052).
  if (nat64 && zero(4, 12)) return embedded(b.slice(12), "in NAT64");
  // 64:ff9b:1::/48, local-use NAT64 (RFC 8215): a network's own translator,
  // never reachable from the internet, so all of it is refused.
  if (nat64 && b[4] === 0x00 && b[5] === 0x01)
    return "local-use NAT64 (64:ff9b:1::/48)";
  if (b[0] === 0x20 && b[1] === 0x02) return embedded(b.slice(2, 6), "in 6to4");
  const first = b[0] as number;
  const second = b[1] as number;
  if (first === 0xff) return "multicast";
  if ((first & 0xfe) === 0xfc) return "private";
  if (first === 0xfe && (second & 0xc0) === 0x80) return "link-local";
  if (first === 0xfe && (second & 0xc0) === 0xc0) return "private";
  // 2001:db8::/32 documentation, 2001:2::/48 benchmarking, 2001::/32 Teredo.
  if (first === 0x20 && second === 0x01) {
    if (b[2] === 0x0d && b[3] === 0xb8) return "documentation";
    if (b[2] === 0x00 && b[3] === 0x02 && b[4] === 0 && b[5] === 0)
      return "benchmarking";
    if (b[2] === 0x00 && b[3] === 0x00) return "tunnelled (Teredo)";
  }
  if (first === 0x01 && zero(1, 8)) return "discard-only";
  return null;
}

/**
 * Why a webhook may not reach `ip`, or null if it may: loopback, private,
 * link-local, carrier-grade NAT, benchmarking, multicast, unspecified,
 * broadcast, and other reserved ranges, in IPv4, IPv6 and IPv4 inside IPv6.
 * Anything that isn't an IP address is refused too.
 */
export function blockedAddress(ip: string): string | null {
  const kind = isIP(ip.replace(/^\[|\]$/g, "").split("%")[0] as string);
  if (kind === 4) return v4Blocked(ip);
  if (kind === 6) return v6Blocked(v6Bytes(ip) as number[]);
  return "not an IP address";
}

export interface AddressPolicy {
  /** Lets webhooks reach private addresses. Tests only; production never sets it. */
  allowPrivate?: boolean;
  resolve?: Resolver;
}

export class BlockedAddress extends Error {
  constructor(
    readonly address: string,
    why: string,
  ) {
    super(`blocked address ${address} (${why})`);
  }
}

/** Throws BlockedAddress unless the policy lets a webhook reach `address`. */
function checkAddress(address: string, policy: AddressPolicy) {
  if (policy.allowPrivate) return;
  const why = blockedAddress(address);
  if (why) throw new BlockedAddress(address, why);
}

/**
 * Checks a webhook URL as it is registered. Returns why it is refused, or the
 * parsed URL. Every address its host resolves to must be one a webhook may reach.
 */
export async function checkWebhookUrl(
  raw: string,
  policy: AddressPolicy = {},
): Promise<{ error: string } | { url: URL }> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: "the URL isn't valid" };
  }
  if (url.protocol !== "https:") return { error: "the URL must use https" };
  if (url.username || url.password)
    return { error: "the URL can't hold a username or password" };
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (/(^|\.)(internal|flycast)$/.test(host))
    return { error: `${host} is an internal host name` };
  const literal = host.replace(/^\[|\]$/g, "");
  let addresses: string[];
  if (isIP(literal)) addresses = [literal];
  else {
    try {
      addresses = (await (policy.resolve ?? systemResolver)(host)).map(
        (a) => a.address,
      );
    } catch {
      return { error: `${host} doesn't resolve` };
    }
    if (addresses.length === 0) return { error: `${host} doesn't resolve` };
  }
  for (const a of addresses) {
    try {
      checkAddress(a, policy);
    } catch (err) {
      if (err instanceof BlockedAddress)
        return { error: `${host} resolves to a ${err.message}` };
      throw err;
    }
  }
  return { url };
}

/**
 * A `lookup` for `https.request` that resolves the host and refuses to connect
 * if any address it got is blocked, so a host that later points somewhere
 * private reaches nothing.
 */
export function guardedLookup(policy: AddressPolicy): LookupFunction {
  return (hostname, options, callback) => {
    (policy.resolve ?? systemResolver)(hostname).then(
      (all) => {
        try {
          if (all.length === 0) throw new Error(`${hostname} doesn't resolve`);
          for (const a of all) checkAddress(a.address, policy);
        } catch (err) {
          callback(err as NodeJS.ErrnoException, "", 0);
          return;
        }
        const family =
          options.family === 4 || options.family === 6 ? options.family : 0;
        const fit = family ? all.filter((a) => a.family === family) : all;
        if (options.all) callback(null, fit as never);
        else {
          const first = fit[0];
          if (!first)
            callback(
              new Error(`${hostname} has no IPv${family} address`),
              "",
              0,
            );
          else callback(null, first.address, first.family);
        }
      },
      (err: NodeJS.ErrnoException) => callback(err, "", 0),
    );
  };
}

/** Throws BlockedAddress if `host` is an IP literal a webhook may not reach. Named hosts go through `guardedLookup`. */
export function checkLiteralHost(host: string, policy: AddressPolicy) {
  const literal = host.replace(/^\[|\]$/g, "");
  if (isIP(literal)) checkAddress(literal, policy);
}

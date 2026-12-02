import { BlockList, isIP } from "net";
import type { Request } from "express";

// Works out the visitor's real IP for per-visitor rate limits, whatever sits
// in front of the gateway (Cloudflare → Nginx → Next.js rewrite → gateway, or
// any subset of those).
//
// Start from the address that actually connected to us and walk the
// X-Forwarded-For chain right to left, skipping only hops we trust: this
// machine/private networks (Nginx, the Next.js server) and Cloudflare's
// published edge ranges. The first untrusted address is the visitor. Anything
// a client writes into X-Forwarded-For itself sits to the left of a trusted
// hop's entry, so it is never reached unless every hop after it is trusted —
// and a client connecting directly is not trusted, so its headers are ignored.

const trusted = new BlockList();

// Loopback, private and link-local networks (this server, the VPC).
trusted.addSubnet("127.0.0.0", 8, "ipv4");
trusted.addSubnet("10.0.0.0", 8, "ipv4");
trusted.addSubnet("172.16.0.0", 12, "ipv4");
trusted.addSubnet("192.168.0.0", 16, "ipv4");
trusted.addSubnet("169.254.0.0", 16, "ipv4");
trusted.addAddress("::1", "ipv6");
trusted.addSubnet("fc00::", 7, "ipv6");
trusted.addSubnet("fe80::", 10, "ipv6");

// Cloudflare edge ranges (https://www.cloudflare.com/ips/). They change
// rarely; if Cloudflare adds a range, visitors behind it would just share a
// limit with that edge until it is listed here.
for (const cidr of [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22",
  "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
  "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
  "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
]) {
  const [net, bits] = cidr.split("/");
  trusted.addSubnet(net, Number(bits), "ipv4");
}
for (const cidr of [
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32",
  "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
]) {
  const [net, bits] = cidr.split("/");
  trusted.addSubnet(net, Number(bits), "ipv6");
}

function normalise(ip: string): string {
  const v = ip.trim().replace(/^\[|\]$/g, "");
  // IPv4 written as IPv6 (::ffff:1.2.3.4) → 1.2.3.4
  return v.toLowerCase().startsWith("::ffff:") && isIP(v.slice(7)) === 4 ? v.slice(7) : v;
}

function isTrusted(ip: string): boolean {
  const type = isIP(ip);
  if (type === 4) return trusted.check(ip, "ipv4");
  if (type === 6) return trusted.check(ip, "ipv6");
  return false;
}

export function resolveClientIp(req: Request): string {
  const peer = normalise(req.socket?.remoteAddress || "");
  if (!isTrusted(peer)) return peer || "unknown";

  const header = req.headers["x-forwarded-for"];
  const chain = (Array.isArray(header) ? header.join(",") : header || "")
    .split(",")
    .map(normalise)
    .filter((ip) => isIP(ip) !== 0);

  for (let i = chain.length - 1; i >= 0; i--) {
    if (!isTrusted(chain[i])) return chain[i];
  }

  // Every hop is internal: no visitor address was forwarded to us.
  return chain[0] || peer || "unknown";
}

// True when we could not find any outside address (all hops internal). The
// contact limiter logs this so a proxy that drops X-Forwarded-For is noticed.
export function isInternalAddress(ip: string): boolean {
  return isTrusted(ip);
}

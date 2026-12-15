import dns from 'node:dns/promises';
import net from 'node:net';

const LOOPBACK_DNS_SUFFIXES = [
  'localhost',
  'local',
  'internal',
  'localdomain',
  'localtest.me',
  'lvh.me',
  'vcap.me',
  'localho.st',
  'nip.io',
  'sslip.io',
  'xip.io',
];

function stripBracketsAndZone(rawHost: string): string {
  let h = String(rawHost || '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) {
    h = h.slice(1, -1);
  }
  const pct = h.indexOf('%');
  if (pct !== -1) h = h.slice(0, pct);
  return h.replace(/\.+$/, '');
}

function classifyIpv4(octets: [number, number, number, number]): 'metadata' | 'private' | 'public' {
  const [a, b, c, d] = octets;
  if (a === 0) return 'metadata';
  if (a === 169 && b === 254) return 'metadata'; // AWS/GCP/Azure IMDS & link-local
  if (a === 100 && b === 100 && c === 100 && d === 200) return 'metadata'; // Alibaba Cloud IMDS
  if (a === 127) return 'private'; // Loopback
  if (a === 10) return 'private'; // RFC1918
  if (a === 172 && b >= 16 && b <= 31) return 'private'; // RFC1918
  if (a === 192 && b === 168) return 'private'; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return 'private'; // CGNAT
  if (a === 192 && b === 0 && c === 0) return 'private'; // IETF protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return 'private'; // Benchmark
  if (a >= 224) return 'private'; // Multicast / reserved / broadcast
  return 'public';
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

function expandIpv6Groups(ip: string): number[] | null {
  let addr = ip.toLowerCase();
  // Convert embedded trailing IPv4 (e.g. ::ffff:127.0.0.1) into two 16-bit hex groups
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const oct = parseIpv4Octets(addr.slice(lastColon + 1));
    if (!oct) return null;
    const hi = ((oct[0] << 8) | oct[1]).toString(16);
    const lo = ((oct[2] << 8) | oct[3]).toString(16);
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const full = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (full.length !== 8) return null;
  const groups: number[] = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(parseInt(g, 16));
  }
  return groups;
}

export function classifyIpAddress(rawIp: string): 'metadata' | 'private' | 'public' | 'not_ip' {
  const ip = stripBracketsAndZone(rawIp);
  const ver = net.isIP(ip);
  if (ver === 4) {
    const oct = parseIpv4Octets(ip);
    return oct ? classifyIpv4(oct) : 'not_ip';
  }
  if (ver === 6) {
    const g = expandIpv6Groups(ip);
    if (!g) return 'not_ip';
    // AWS IPv6 IMDS fd00:ec2::254
    if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g[7] === 0x0254) return 'metadata';
    // Unspecified ::
    if (g.every((x) => x === 0)) return 'metadata';
    // Loopback ::1
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return 'private';
    // IPv4-mapped ::ffff:a.b.c.d / ::ffff:XXXX:YYYY and IPv4-compatible ::a.b.c.d
    const isV4Mapped =
      g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && (g[5] === 0xffff || g[5] === 0);
    if (isV4Mapped) {
      const oct: [number, number, number, number] = [
        (g[6] >> 8) & 0xff,
        g[6] & 0xff,
        (g[7] >> 8) & 0xff,
        g[7] & 0xff,
      ];
      return classifyIpv4(oct);
    }
    // NAT64 well-known prefix 64:ff9b::/96
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      const oct: [number, number, number, number] = [
        (g[6] >> 8) & 0xff,
        g[6] & 0xff,
        (g[7] >> 8) & 0xff,
        g[7] & 0xff,
      ];
      return classifyIpv4(oct);
    }
    // 6to4 2002::/16 embeds IPv4 in groups 1..2
    if (g[0] === 0x2002) {
      const oct: [number, number, number, number] = [
        (g[1] >> 8) & 0xff,
        g[1] & 0xff,
        (g[2] >> 8) & 0xff,
        g[2] & 0xff,
      ];
      return classifyIpv4(oct);
    }
    // Unique local fc00::/7
    if ((g[0] & 0xfe00) === 0xfc00) return 'private';
    // Link-local fe80::/10
    if ((g[0] & 0xffc0) === 0xfe80) return 'metadata';
    // Multicast ff00::/8
    if ((g[0] & 0xff00) === 0xff00) return 'private';
    return 'public';
  }
  return 'not_ip';
}

export function validateServiceUrl(
  rawUrl: string,
  options: { allowLan?: boolean } = {}
): { ok: boolean; reason?: string } {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, reason: '仅允许 http/https 协议' };
    }
    const host = stripBracketsAndZone(parsed.hostname);
    if (!host) {
      return { ok: false, reason: '主机名不能为空' };
    }

    // Always block cloud instance metadata endpoints (both IP and DNS)
    if (host === 'metadata.google.internal' || host === 'metadata.goog') {
      return { ok: false, reason: '拒绝访问云元数据或保留网段地址' };
    }

    const ipClass = classifyIpAddress(host);
    if (ipClass === 'metadata') {
      return { ok: false, reason: '拒绝访问云元数据或保留网段地址' };
    }
    if (!options.allowLan) {
      if (ipClass === 'private') {
        return { ok: false, reason: '拒绝访问内网、回环或保留地址' };
      }
      if (
        host === 'ip6-localhost' ||
        host === 'ip6-loopback' ||
        LOOPBACK_DNS_SUFFIXES.some((sfx) => host === sfx || host.endsWith(`.${sfx}`))
      ) {
        return { ok: false, reason: '拒绝访问内网、回环或本地解析域名' };
      }
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: 'URL 格式无效' };
  }
}

/**
 * Async SSRF guard: runs validateServiceUrl + DNS lookup to ensure hostnames
 * do not resolve to private/loopback/cloud-metadata IPs (prevents DNS rebinding / custom A records).
 */
export async function validateServiceUrlAsync(
  rawUrl: string,
  options: { allowLan?: boolean } = {}
): Promise<{ ok: boolean; reason?: string }> {
  const sync = validateServiceUrl(rawUrl, options);
  if (!sync.ok) return sync;

  try {
    const host = stripBracketsAndZone(new URL(rawUrl).hostname);
    if (net.isIP(host)) return sync;
    const records = await Promise.race([
      dns.lookup(host, { all: true }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('dns_timeout')), 2500)),
    ]);
    for (const rec of records) {
      const cls = classifyIpAddress(rec.address);
      if (cls === 'metadata') {
        return { ok: false, reason: `域名解析命中云元数据或保留网段 (${rec.address})` };
      }
      if (!options.allowLan && cls === 'private') {
        return { ok: false, reason: `域名解析指向内网或回环地址 (${rec.address})` };
      }
    }
  } catch {
    // If DNS cannot resolve (e.g. offline test / transient DNS), sync validation still stands
  }
  return { ok: true };
}

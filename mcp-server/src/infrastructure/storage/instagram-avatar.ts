import { lookup } from 'node:dns';
import type { IncomingMessage } from 'node:http';
import { get, type RequestOptions } from 'node:https';
import { BlockList, isIP } from 'node:net';

const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const CDN_HOSTS = /^(?:[a-z0-9-]+\.)*(?:cdninstagram\.com|fbcdn\.net)$/;
const publicV6 = new BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');
const blocked = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const)
  blocked.addSubnet(address, bits, 'ipv4');
for (const [address, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const)
  blocked.addSubnet(address, bits, 'ipv6');

function isPublicAddress(address: string, family: number): boolean {
  if (isIP(address) !== family) return false;
  if (family === 4) return !blocked.check(address, 'ipv4');
  return family === 6 && publicV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

function avatarResponse(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const options: RequestOptions & { autoSelectFamily: boolean } = {
      agent: false,
      autoSelectFamily: false,
      rejectUnauthorized: true,
      signal,
      // Resolve and validate inside the socket lookup so the connection uses that exact address.
      lookup: (hostname, options, callback) => {
        lookup(hostname, { ...options, all: true }, (error, records) => {
          if (error) return callback(error, '', 0);
          const address = records.find(record => isPublicAddress(record.address, record.family));
          if (!address) return callback(new Error('Instagram CDN did not resolve publicly'), '', 0);
          callback(null, address.address, address.family);
        });
      },
    };
    get(url, options, resolve).once('error', reject);
  });
}

function imageType(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]))) {
    return 'image/png';
  }
  if (/^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

export async function downloadInstagramAvatar(
  source: string,
  request = avatarResponse
): Promise<{ bytes: Buffer; contentType: string } | undefined> {
  if (typeof source !== 'string' || source.length > 4096) return undefined;
  const url = new URL(source);
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    !CDN_HOSTS.test(url.hostname)
  )
    return undefined;

  const response = await request(url, AbortSignal.timeout(10_000));
  try {
    const contentType = response.headers['content-type']?.split(';')[0].trim().toLowerCase();
    if (
      response.statusCode !== 200 ||
      !contentType ||
      !['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(contentType) ||
      Number(response.headers['content-length'] || 0) > MAX_AVATAR_BYTES
    )
      return undefined;
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of response) {
      total += chunk.length;
      if (total > MAX_AVATAR_BYTES) return undefined;
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks, total);
    if (imageType(bytes) === contentType) return { bytes, contentType };
    return undefined;
  } finally {
    response.destroy();
  }
}

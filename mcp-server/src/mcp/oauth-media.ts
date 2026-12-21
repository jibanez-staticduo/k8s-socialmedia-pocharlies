import { lookup } from 'node:dns';
import type { IncomingMessage } from 'node:http';
import { get, type RequestOptions } from 'node:https';
import { BlockList, isIP } from 'node:net';

const INLINE_MEDIA = /^data:([a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*);base64,([A-Za-z0-9+/]+={0,2})$/i;
const MIME_TYPE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i;
export const MAX_OAUTH_MEDIA_BYTES = 10 * 1024 * 1024;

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

function publicResponse(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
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
          const address = records[0];
          if (!address || records.some(record => !isPublicAddress(record.address, record.family))) {
            return callback(new Error('Media host must resolve publicly'), '', 0);
          }
          callback(null, address.address, address.family);
        });
      },
    };
    get(url, options, resolve).once('error', reject);
  });
}

export async function resolveOAuthMedia(
  reference: string,
  maximum: number,
  signal: AbortSignal,
  request = publicResponse
): Promise<{ bytes: Buffer; mimeType: string; filename?: string }> {
  if (reference.startsWith('data:')) {
    if (reference.length > 4 * Math.ceil(maximum / 3) + 128) throw new Error('Media exceeds the size limit');
    const inline = INLINE_MEDIA.exec(reference);
    if (!inline || inline[2].length % 4) throw new Error('Invalid inline media');
    const bytes = Buffer.from(inline[2], 'base64');
    if (!bytes.length || bytes.length > maximum || bytes.toString('base64') !== inline[2]) {
      throw new Error('Invalid inline media');
    }
    return { bytes, mimeType: inline[1].toLowerCase() };
  }

  if (reference.length > 4096) throw new Error('Media reference is too long');
  const url = new URL(reference);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(host);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
      (family ? !isPublicAddress(host, family) : !host.includes('.') || /\.(?:local|localhost|internal|test|invalid|onion)\.?$/i.test(host))) {
    throw new Error('Media requires a public HTTPS reference');
  }
  const response = await request(url, signal);
  try {
    const encoding = response.headers['content-encoding'];
    if (response.statusCode !== 200 || (encoding && encoding !== 'identity') ||
        Number(response.headers['content-length'] || 0) > maximum) {
      throw new Error('Media response unavailable or exceeds the size limit');
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of response) {
      total += chunk.length;
      if (total > maximum) throw new Error('Media exceeds the size limit');
      chunks.push(chunk);
    }
    if (!total) throw new Error('Media is empty');
    const provided = response.headers['content-type']?.split(';')[0].trim().toLowerCase();
    const mimeType = provided && MIME_TYPE.test(provided) ? provided : 'application/octet-stream';
    const filename = url.pathname.split('/').pop()?.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-128);
    return { bytes: Buffer.concat(chunks, total), mimeType, filename };
  } finally {
    response.destroy();
  }
}

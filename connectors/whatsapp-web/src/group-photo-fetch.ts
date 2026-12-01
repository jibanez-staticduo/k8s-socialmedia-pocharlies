import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { PROFILE_PHOTO_MAX_BYTES, ProfileError } from './profile-service';

const nonPublic = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) {
  nonPublic.addSubnet(address, bits);
}
const publicIPv6 = new BlockList();
publicIPv6.addSubnet('2000::', 3, 'ipv6');
const specialIPv6 = new BlockList();
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  specialIPv6.addSubnet(address, bits, 'ipv6');
}

function isPublic(address: string): boolean {
  return isIP(address) === 4 ? !nonPublic.check(address) :
    isIP(address) === 6 && publicIPv6.check(address, 'ipv6') && !specialIPv6.check(address, 'ipv6');
}

/** Pin the checked DNS answer for the connection and reject redirects. */
export async function fetchGroupPhoto(
  fileUrl: string,
  resolve: (hostname: string, options: { all: true }) => Promise<LookupAddress[]> = lookup
): Promise<{ imageBase64: string; mimeType: string }> {
  const invalid = () => new ProfileError('INVALID_PROFILE_INPUT', 'The group photo URL must serve an image from a public HTTP(S) address without redirects');
  const url = new URL(fileUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) throw invalid();
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const response = await new Promise<import('node:http').IncomingMessage>((accept, reject) => {
    if (isIP(host) && !isPublic(host)) { reject(invalid()); return; }
    const req = request(url, {
      agent: false,
      signal: AbortSignal.timeout(10_000),
      lookup: (hostname, options, callback) => {
        void resolve(hostname, { all: true }).then(addresses => {
          const first = addresses.find(item => isPublic(item.address));
          if (!first || addresses.some(item => !isPublic(item.address))) callback(invalid(), '', 0);
          else if (options.all) callback(null, [first]);
          else callback(null, first.address, first.family);
        }, error => callback(error, '', 0));
      },
    }, accept);
    req.once('error', reject);
    req.end();
  }).catch(() => { throw invalid(); });
  let size = 0;
  const chunks: Buffer[] = [];
  const tooLarge = () => new ProfileError('PHOTO_TOO_LARGE', 'Group photo exceeds 8 MB');
  try {
    if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) throw invalid();
    if (Number(response.headers['content-length']) > PROFILE_PHOTO_MAX_BYTES) throw tooLarge();
    for await (const chunk of response) {
      size += chunk.length;
      if (size > PROFILE_PHOTO_MAX_BYTES) throw tooLarge();
      chunks.push(chunk);
    }
    return {
      imageBase64: Buffer.concat(chunks, size).toString('base64'),
      mimeType: response.headers['content-type'] || '',
    };
  } catch (error) {
    throw error instanceof ProfileError ? error : invalid();
  } finally {
    response.destroy();
  }
}

import type { LookupAddress, LookupAllOptions } from 'node:dns';
import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { downloadInstagramAvatar } from './instagram-avatar';

const allowed = 'https://scontent.cdninstagram.com/example.jpg';
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

function response(chunks: Buffer[], options: { status?: number; type?: string } = {}) {
  const stream = Readable.from(chunks);
  return Object.assign(stream, {
    statusCode: options.status ?? 200,
    headers: { 'content-type': options.type ?? 'image/jpeg' },
  }) as unknown as IncomingMessage;
}

it.each([
  'http://scontent.cdninstagram.com/photo',
  'https://scontent.cdninstagram.com:444/photo',
  'https://scontent.cdninstagram.com.invalid/photo',
  'https://scontent.cdninstagram.com@127.0.0.1/photo',
  'https://public:password@scontent.cdninstagram.com/photo',
  'https://[::1]/photo',
])('rejects disallowed avatar destinations before making a request (%s)', async source => {
  const request = jest.fn();
  await expect(downloadInstagramAvatar(source, request)).resolves.toBeUndefined();
  expect(request).not.toHaveBeenCalled();
});

it('rejects redirects, unexpected formats and oversized chunked bodies', async () => {
  for (const stream of [
    response([], { status: 302 }),
    response([jpeg], { type: 'image/svg+xml' }),
    response([Buffer.from('not a jpeg')]),
    response([jpeg, Buffer.alloc(5 * 1024 * 1024)]),
  ]) {
    const request = jest.fn(async () => stream);
    await expect(downloadInstagramAvatar(allowed, request)).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
    expect(stream.destroyed).toBe(true);
  }
});

it('reads a bounded raster image and retains its media type', async () => {
  const request = jest.fn(async () => response([jpeg.subarray(0, 2), jpeg.subarray(2)]));
  await expect(downloadInstagramAvatar(allowed, request)).resolves.toEqual({
    bytes: jpeg,
    contentType: 'image/jpeg',
  });
});

it('pins the publicly resolved address and rejects nonpublic DNS answers', async () => {
  type LookupAll = (
    host: string,
    options: LookupAllOptions,
    callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void
  ) => void;
  const dns = jest.requireActual<{ lookup: LookupAll }>('node:dns');
  const https = jest.requireActual<typeof import('node:https')>('node:https');
  const lookup = jest.spyOn(dns, 'lookup');
  const get = jest.spyOn(https, 'get');
  let pinned: { address: string; family: number } | undefined;
  try {
    get.mockImplementation((_url, options, onResponse) => {
      const client = new EventEmitter();
      const resolve = options.lookup;
      if (!resolve || !onResponse)
        throw new Error('Expected the HTTPS lookup and response callbacks');
      queueMicrotask(() => {
        resolve('scontent.cdninstagram.com', {}, (error, address, family) => {
          if (error) client.emit('error', error);
          else if (typeof address === 'string' && family) {
            pinned = { address, family };
            onResponse(response([jpeg]));
          } else client.emit('error', new Error('Expected one pinned address'));
        });
      });
      return client as unknown as ClientRequest;
    });
    const nonpublic = [
      { address: '127.0.0.1', family: 4 },
      { address: '192.168.10.3', family: 4 },
      { address: '::ffff:8.8.8.8', family: 6 },
      { address: 'fd00::1', family: 6 },
    ];
    lookup.mockImplementationOnce((_host, options, callback) => {
      expect(options).toMatchObject({ all: true });
      callback(null, [...nonpublic, { address: '31.13.70.52', family: 4 }]);
    });
    await expect(downloadInstagramAvatar(allowed)).resolves.toMatchObject({ bytes: jpeg });
    expect(pinned).toEqual({ address: '31.13.70.52', family: 4 });
    lookup.mockImplementationOnce((_host, _options, callback) => callback(null, nonpublic));
    await expect(downloadInstagramAvatar(allowed)).rejects.toThrow('did not resolve publicly');
    expect(lookup).toHaveBeenCalledTimes(2);
  } finally {
    lookup.mockRestore();
    get.mockRestore();
  }
});

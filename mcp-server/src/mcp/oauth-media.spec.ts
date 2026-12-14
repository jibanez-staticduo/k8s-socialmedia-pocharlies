import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { resolveOAuthMedia } from './oauth-media';

const signal = new AbortController().signal;
const reference = 'https://media.example.org/image.png';

function response(chunks: Buffer[], options: { status?: number; length?: string } = {}) {
  return Object.assign(Readable.from(chunks), {
    statusCode: options.status ?? 200,
    headers: { 'content-type': 'image/png', 'content-length': options.length },
  }) as unknown as IncomingMessage;
}

it('resolves public media and returns bytes and filename without forwarding its reference', async () => {
  const request = jest.fn(async () => response([Buffer.from('abc')]));
  await expect(resolveOAuthMedia(reference, 3, signal, request)).resolves.toEqual({
    bytes: Buffer.from('abc'), mimeType: 'image/png', filename: 'image.png',
  });
  expect(request).toHaveBeenCalledWith(new URL(reference), signal);
});

it('rejects disallowed references before I/O, including oversized or malformed inline media', async () => {
  const request = jest.fn();
  for (const url of [
    'file:///fixture', 'http://media.example.org/image.png', 'https://127.0.0.1/image.png',
    'https://media.internal/image.png', 'https://user@media.example.org/image.png',
    'data:image/png;base64,AAAAAA==', 'data:image/png;base64,A===',
  ]) {
    await expect(resolveOAuthMedia(url, 3, signal, request)).rejects.toThrow();
  }
  expect(request).not.toHaveBeenCalled();
});

it('closes rejected responses without following redirects or buffering an oversized body', async () => {
  for (const upstream of [
    response([], { status: 302 }),
    response([], { length: '9' }),
    response([Buffer.from('abc'), Buffer.from('d')]),
  ]) {
    const request = jest.fn(async () => upstream);
    await expect(resolveOAuthMedia(reference, 3, signal, request)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
    expect(upstream.destroyed).toBe(true);
  }
});

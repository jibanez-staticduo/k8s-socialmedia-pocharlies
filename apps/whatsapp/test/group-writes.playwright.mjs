import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || '/app/node_modules/playwright/index.mjs');
const publicRoot = fileURLToPath(new URL('../public/', import.meta.url));
const groupId = '120363000000010@g.us';
const communityId = '120363000000020@g.us';
const account = 'secondary';
const chat = `${account}:${groupId}`;
const writes = [];
const errors = [];
let joined = false;
let confirmPhoto = false;
const mime = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.html': 'text/html', '.css': 'text/css' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  try {
    const bytes = await readFile(join(publicRoot, pathname === '/' ? 'index.html' : pathname));
    res.writeHead(200, { 'content-type': mime[extname(pathname === '/' ? 'index.html' : pathname)] || 'application/octet-stream' });
    res.end(bytes);
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH, headless: true });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/**', async route => {
    const req = route.request();
    const { pathname } = new URL(req.url());
    const community = { id: communityId, name: 'Comunidad de prueba', capabilities: {} };
    const json = data => route.fulfill({ json: data });
    if (pathname === '/api/accounts') return json({ accounts: [{ id: account, label: 'Secundaria' }], sendingEnabled: true });
    if (pathname === '/api/chats') return json({ chats: joined ? [{ id: chat, name: 'Grupo unido', isGroup: true }] : [] });
    if (pathname === '/api/communities') return json({ account, communities: [community] });
    if (pathname === `/api/communities/${encodeURIComponent(communityId)}`) {
      return json({ account, community, linkedGroups: [{ id: groupId, name: 'Grupo de prueba', joined, inviteCode: 'AbCd1234' }] });
    }
    if (pathname === '/api/groups/join') {
      writes.push(req.postDataJSON());
      joined = true;
      return json({ account, groupId, confirmed: true });
    }
    if (pathname === '/api/chat-details') return json({ account, chat, isGroup: true, name: 'Grupo unido', capabilities: { changePhoto: true } });
    if (pathname === '/api/groups/photo') {
      writes.push(req.postDataJSON());
      return json({ account, chat, groupId, confirmed: confirmPhoto });
    }
    if (pathname.endsWith('/avatar')) return route.fulfill({ body: png, contentType: 'image/png' });
    return json({ account, messages: [], items: [], lists: [] });
  });
  await page.goto(base);
  await page.getByRole('button', { name: 'Comunidades', exact: true }).click();
  await page.getByText('Comunidad de prueba', { exact: true }).click();
  await page.getByRole('button', { name: 'Unirse a Grupo de prueba' }).click();
  await page.getByRole('button', { name: 'Unirse', exact: true }).click();
  await page.waitForFunction(() => document.getElementById('chat-title')?.textContent === 'Grupo unido');
  assert.deepEqual(writes, [{ account, groupId, invite: 'AbCd1234' }]);
  await page.getByRole('button', { name: 'Información del chat' }).click();
  await page.getByRole('button', { name: 'Cambiar foto del grupo' }).click();
  await page.getByLabel('Foto del grupo', { exact: true }).setInputFiles({ name: 'group.png', mimeType: 'image/png', buffer: png });
  await page.getByRole('button', { name: 'Guardar foto' }).click();
  await page.getByText(/todavía no confirma el cambio/).waitFor();
  confirmPhoto = true;
  await page.getByRole('button', { name: 'Guardar foto' }).click();
  await page.getByText('Foto del grupo actualizada.').waitFor();
  await page.locator('.conversation-avatar img[src*="freshGroupPhoto=1"]').waitFor({ state: 'attached' });
  assert.deepEqual(writes.at(-1), { account, chat, data: png.toString('base64'), mimeType: 'image/png', confirm: true });
  assert.deepEqual(errors, []);
  console.log('PASS group writes: scoped invite, local photo and provider confirmation');
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}

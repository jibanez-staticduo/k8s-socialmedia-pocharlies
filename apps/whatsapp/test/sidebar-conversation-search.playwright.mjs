import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { connectDisposableDatabase } from './postgres-fixture.mjs';

const fixtureUrl = new URL('./fixtures/sidebar-conversation-search.sql', import.meta.url);
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || '/app/node_modules/playwright/index.mjs');
const username = 'fixture-user';
const password = 'fixture-password';
const labels = { alpha: 'Fixture A', beta: 'Fixture B' };
const db = await connectDisposableDatabase(process.env.WHATSAPP_TEST_DATABASE_URL);
const dataDir = await mkdtemp(join(tmpdir(), 'wa-sidebar-conversation-search-'));
let app;
let browser;
try {
  await db.query(await readFile(fixtureUrl, 'utf8'));
  app = await createApp({
    db,
    env: { DATA_DIR: dataDir, APP_PUBLIC_URL: 'http://127.0.0.1', UI_AUTH_USERNAME: username,
      UI_AUTH_PASSWORD: password, APP_REALTIME_ENABLED: 'false', APP_ENABLE_SENDING: 'false' },
    registry: Object.entries(labels).map(([accountId, label]) => ({ channel: 'whatsapp', accountId, label,
      connectorUrl: 'http://127.0.0.1:1', secretEnv: 'FIXTURE_SECRET' })),
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, httpCredentials: { username, password } });
  const home = `http://127.0.0.1:${app.server.address().port}/`;
  await page.goto(home);
  const count = (filter, expected) => page.waitForFunction(([key, label]) =>
    document.querySelector(`[data-feature-view="${key}"]`)?.getAttribute('aria-label') === label, [filter, expected]);
  const input = page.locator('#search');
  const chat = title => page.locator('#chats .chat-item').filter({ hasText: title });
  const search = async value => {
    const response = page.waitForResponse(item => {
      const url = new URL(item.url());
      return url.pathname === '/api/chats' && url.searchParams.get('q') === value;
    });
    await input.fill(value);
    const result = await response;
    assert.equal(result.status(), 200);
    return (await result.json()).chats;
  };
  await count('groups', 'Grupos: 121');
  assert.equal((await search('ALBUM FIXTURE')).length, 1);
  await chat('Álbum Fíxture').click();
  assert.equal(await page.locator('#chat-title').textContent(), 'Álbum Fíxture');
  await count('all', 'Todos: 1');
  await count('groups', 'Grupos: 0');
  assert.equal((await search('fixture room 120')).length, 1);
  await count('groups', 'Grupos: 1');
  assert.deepEqual(await search('fictional missing chat'), []);
  await count('all', 'Todos: 0');
  await count('groups', 'Grupos: 0');
  await count('unread', 'No leídos: 0');
  await count('favorites', 'Chats destacados: 0');
  await page.getByRole('tab', { name: 'Conversaciones' }).click();
  assert(await page.getByText('No se encontraron conversaciones.').isVisible());
  assert.equal(await page.locator('#chat-status').textContent(), '');
  assert.equal(await page.locator('#chat-title').textContent(), 'Álbum Fíxture');
  await input.press('Escape');
  await count('groups', 'Grupos: 121');
  for (const [needle, id, label] of [
    ['12025550103', 'qa:103@lid', 'Participant label'],
    ['2026-12-21', 'qa:108@g.us', '2026-12-21'],
    ['+12025550105', 'qa:12025550105@c.us', '+12025550105'],
  ]) {
    const result = await search(needle);
    assert.equal(result.find(item => item.id === id)?.name, label);
    const row = page.locator(`#chats .chat-item[data-chat-id="${id}"]`);
    assert.equal(await row.locator('.chat-name').innerText(), label);
    await row.click();
    assert.equal(await page.locator('#chat-title').textContent(), label);
  }
  await input.press('Escape');
  await page.getByRole('button', { name: 'Cuenta de WhatsApp: Fixture B', exact: true }).click();
  await count('all', 'Todos: 2');
  assert.deepEqual(await search('album fixture'), []);
  await count('all', 'Todos: 0');
  assert.equal((await search('other account contact')).length, 1);
  await chat('Other account contact').waitFor({ state: 'visible' });
  console.log('Sidebar conversation search passed in Chromium against the web app and PostgreSQL');
} finally {
  await browser?.close();
  await app?.close();
  await db.end();
  await rm(dataDir, { recursive: true, force: true });
}

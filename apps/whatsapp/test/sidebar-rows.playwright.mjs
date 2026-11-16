import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {startPublicFixture} from './browser-fixture.mjs';

const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || '/app/node_modules/playwright/index.mjs');
const artifacts = process.env.PLAYWRIGHT_ARTIFACT_DIR || '/tmp/sidebar-rows-qa';
await mkdir(artifacts, {recursive: true});
const server = await startPublicFixture();
const browser = await chromium.launch({headless: true, args: ['--no-sandbox'], ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? {executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH} : {})});
const chats = [
  {id:'long', name:'Daniel Fernandez y familia', preview:'Un mensaje largo que debe aprovechar el ancho disponible', pinned:true, timestamp:new Date().toISOString()},
  {id:'indicators', name:'Equipo de trabajo con un nombre largo', preview:'Informe de hoy', pinned:true, favorite:true, muted:true, unread:123, timestamp:new Date().toISOString()},
  {id:'selected', name:'Grupo de baile', preview:'Asistencia clase', unread:true, timestamp:new Date().toISOString()},
  {id:'hermes-text', name:'Hermes - respuesta con bloques', preview:'*Buscando pedido*\n```json\n{\n  "query": "pedido",\n  "urls": ["https://example.test/orders/12345678901234567890"]\n}\n```\n`web.extract`\n```\n{"status":"ok"}\n```', previewType:'TEXT', timestamp:new Date().toISOString()},
  {id:'hermes-image', name:'Foto con pie de Hermes', preview:'```json\n{\n  "caption": "revisar https://example.test/images/12345678901234567890"\n}\n```\n`image.inspect`\nhttps://example.test/a/very/long/image/caption/that/must/stay/inside/the/sidebar/row', previewType:'IMAGE', timestamp:new Date().toISOString()},
  {id:'long-url-text', name:'Mensaje con enlace largo', preview:'https://example.test/a/very/long/path/with/many/segments/that/could/spill/into/other/rows/and/overlap/the/chat/name/without/wrapping', previewType:'TEXT', timestamp:new Date().toISOString()},
  {id:'long-url-image', name:'Imagen con enlace largo', preview:'```json\n{"image":"https://example.test/a/very/long/image/path/with/many/segments/and/no-breaks"}\n``` https://example.test/caption/long/url/that/should/not/escape/the/row', previewType:'IMAGE', timestamp:new Date().toISOString()},
];
try {
  for (const width of [1440, 1000, 390, 320]) {
    const context = await browser.newContext({viewport:{width, height:900}, hasTouch:width < 760});
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (route.request().headers().accept?.includes('text/event-stream')) return route.fulfill({contentType:'text/event-stream', body:': fixture\n\n'});
      const body = path === '/api/accounts' ? {accounts:[{id:'personal',label:'Personal'}],sendingEnabled:true}
        : path === '/api/chats' ? {chats}
          : path === '/api/messages' ? {messages:[]}
            : path === '/api/models' ? {models:[]}
              : {};
      return route.fulfill({contentType:'application/json', body:JSON.stringify(body)});
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForFunction(expected => document.querySelectorAll('.chat-row').length === expected, chats.length);
    await page.waitForFunction(() => document.querySelector('#chat-selection-toggle') && document.querySelector('.chat-pin'));
    await page.locator('[data-chat-id="selected"]').evaluate(el => el.setAttribute('aria-current','true'));
    for (const theme of ['dark', 'light']) {
      await page.evaluate(theme => document.body.dataset.theme = theme, theme);
      const measure = () => page.locator('.chat-row').evaluateAll(rows => rows.map(row => {
        const box = selector => {const r=row.querySelector(selector).getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height};};
        return {row:row.getBoundingClientRect().toJSON(),name:box('.chat-name'),time:box('.chat-time'),preview:box('.chat-preview'),metadata:box('.chat-metadata'),menu:box('.chat-row-menu')};
      }));
      for (const row of await measure()) {
        assert.equal(row.row.height,76,'virtual row height stays stable');
        assert(row.name.right <= row.time.left && row.time.right <= row.row.right);
        assert(row.row.right - row.time.right <= 18,'timestamp uses right edge');
        assert(row.preview.right <= row.metadata.left + 1 || row.metadata.width === 0);
        assert(row.name.width >= row.row.width - 160,`long names reclaim former quick-action space: ${JSON.stringify(row)}`);
      }
      const previews = await page.locator('.chat-row').evaluateAll(rows => rows.map(row => {
        const preview = row.querySelector('.chat-preview');
        const label = preview.querySelector('.message-kind-label');
        const rect = element => {const r=element.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,height:r.height};};
        const style = getComputedStyle(label);
        return {
          id:row.querySelector('[data-chat-id]')?.dataset.chatId, row:rect(row), name:rect(row.querySelector('.chat-name')),
          preview:rect(preview), label:rect(label), padding:style.padding,
          overflowX:style.overflowX, overflowY:style.overflowY, whiteSpace:style.whiteSpace,
          invalidMarkup:preview.querySelector('pre, br, .message-code-block, .message-inline-code, code') !== null,
        };
      }));
      for (const preview of previews.filter(item => item.id.startsWith('hermes-') || item.id.startsWith('long-url-'))) {
        assert(preview.label.height <= 20,`preview stays within one 20px line: ${JSON.stringify(preview)}`);
        assert(preview.label.left >= preview.preview.left && preview.label.right <= preview.preview.right + 1,`label stays inside its preview: ${JSON.stringify(preview)}`);
        assert(preview.label.top >= preview.name.bottom - 1 && preview.label.bottom <= preview.row.bottom + 1,`preview does not overlap its title or row below: ${JSON.stringify(preview)}`);
        assert.equal(preview.padding, '0px',`preview label has no code-block padding: ${preview.id}`);
        assert(!['auto','scroll'].includes(preview.overflowX) && !['auto','scroll'].includes(preview.overflowY),`preview has no code-block scrollbars: ${preview.id}`);
        assert.equal(preview.whiteSpace, 'nowrap',`preview stays on one line: ${preview.id}`);
        assert.equal(preview.invalidMarkup, false,`preview has no block/code elements: ${preview.id}`);
      }
      for (let index = 0; index < previews.length - 1; index++) {
        assert(previews[index].row.bottom <= previews[index + 1].row.top,`neighboring fixed rows do not overlap: ${previews[index].id}/${previews[index + 1].id}`);
      }
      assert.equal(await page.locator('.chat-quick').count(),0);
      const indicatorRow = page.locator('.chat-row').filter({has:page.locator('[data-chat-id="indicators"]')});
      if (width >= 760) await indicatorRow.hover();
      const menu = indicatorRow.getByRole('button',{name:'Opciones de Equipo de trabajo con un nombre largo'});
      // Account refreshes replace rows. Measure focus in one browser task so the
      // test cannot compare a detached old row with its replacement.
      const focusGeometry = await menu.evaluate(el => {
        const row = el.closest('.chat-row');
        const rect = () => row.querySelector('.chat-time').getBoundingClientRect().toJSON();
        const before = rect(); el.focus(); return {before,after:rect()};
      });
      await page.waitForFunction(() => {const menu=document.querySelector('[aria-label="Opciones de Equipo de trabajo con un nombre largo"]');return menu && getComputedStyle(menu).opacity === '1';});
      assert.deepEqual(focusGeometry.after,focusGeometry.before,'focus never shifts title or timestamp');
      const boxes = await measure();
      assert(boxes[1].metadata.right <= boxes[1].menu.left + 1,'menu does not cover unread or status indicators');
      await menu.click();
      assert(await page.getByRole('menuitem',{name:'Archivar chat',exact:true}).isVisible());
      assert(await page.getByRole('menuitem',{name:'Desfijar chat',exact:true}).isVisible());
      await page.keyboard.press('Escape');
      const toggle = page.locator('#chat-selection-toggle');
      assert.equal(await toggle.evaluate(el => getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)');
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const fullMessage = await page.evaluate(async () => {
        const {renderMessage} = await import('/message-render.mjs');
        const container = document.createElement('div');
        container.id = 'full-message-render-check';
        container.append(renderMessage({id:'full-message-code', text:'Antes\n```json\n{\n  "query": "pedido"\n}\n```\nDespues'}));
        const result = {blocks:container.querySelectorAll('pre.message-code-block').length, code:container.querySelector('.message-code-block code')?.textContent, newlines:container.querySelector('.message-text')?.textContent.includes('\n')};
        container.remove();
        return result;
      });
      assert.equal(fullMessage.blocks, 1,'full message keeps its fenced code block');
      assert.match(fullMessage.code, /"query": "pedido"/);
      assert.equal(fullMessage.newlines, true,'full message preserves multiline content');
      await page.screenshot({path:`${artifacts}/sidebar-${theme}-${width}.png`});
    }
    assert.deepEqual(errors,[]);
    await context.close();
  }
  console.log('PASS sidebar rows: full-width titles/time, metadata, menu actions, keyboard, touch and light/dark at 320–1440px');
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}

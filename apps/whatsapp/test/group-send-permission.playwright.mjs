#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || '/app/node_modules/playwright/index.mjs');
const publicDir = path.resolve(process.env.UI_SOURCE_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public'));
const server = createServer(async (request, response) => {
  const name = new URL(request.url, 'http://localhost').pathname;
  const filename = path.resolve(publicDir, `.${name === '/' ? '/index.html' : name}`);
  if (!filename.startsWith(`${publicDir}${path.sep}`)) { response.writeHead(403).end(); return; }
  try {
    const body = await readFile(filename);
    const extension = path.extname(filename);
    response.writeHead(200, {'content-type': {'.html':'text/html', '.js':'text/javascript', '.mjs':'text/javascript', '.css':'text/css', '.svg':'image/svg+xml', '.woff2':'font/woff2'}[extension] || 'application/octet-stream'}).end(body);
  } catch { response.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({headless:true, executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH || '/ms-playwright/chromium-1246/chrome-linux64/chrome'});

const errors = [];
try {
  for (const mobile of [false, true]) {
    const page = await browser.newPage({viewport: mobile ? {width:390,height:844} : {width:1280,height:900}});
    page.on('pageerror', error => errors.push(error.message));
    let allowed = false;
    let unavailable = false;
    let sends = 0;
    let failSend = false;
    let permissionSendFailure = false;
    let permissionRequests = 0;
    let delayPermission = null;
    const aiTurns = [];
    const revalidatePermission = () => page.evaluate(() => {
      window.permissionClockOffset += 30001;
      window.dispatchEvent(new Event('focus'));
    });
    await page.addInitScript(() => {
      const realNow = Date.now;
      const realSetInterval = window.setInterval;
      window.permissionClockOffset = 0;
      Date.now = () => realNow() + window.permissionClockOffset;
      window.setInterval = (callback, delay, ...args) => {
        if (delay === 15000 && !window.runPermissionPoll) window.runPermissionPoll = callback;
        return realSetInterval(callback, delay, ...args);
      };
    });
    await page.route('**/api/**', async route => {
      const request = route.request();
      const url = new URL(request.url());
      const json = data => route.fulfill({json:data});
      if (url.pathname === '/api/accounts') return json({accounts:[{id:'alpha',label:'Alpha'},{id:'beta',label:'Beta'}],sendingEnabled:true,outboxScope:'permission-test'});
      if (url.pathname === '/api/chats') return json({chats:[{id:'group@g.us',name:'Grupo restringido',isGroup:true},{id:'private@s.whatsapp.net',name:'Privado'}]});
      if (url.pathname === '/api/messages') return json({messages:[{id:'poll-1',text:'Encuesta',type:'POLL',metadata:{kind:'poll',options:['Si','No'],results:{available:true,totalVoters:0,options:[{name:'Si',count:0,voters:[]},{name:'No',count:0,voters:[]}]}}}]});
      if (url.pathname === '/api/models') return json({models:[]});
      if (url.pathname === '/api/ai/sessions') return json({sessions:[]});
      if (url.pathname === '/api/chat-send-permission') {
        permissionRequests++;
        if (delayPermission) { const wait = delayPermission; delayPermission = null; await wait; }
        if (unavailable) return route.fulfill({status:502,json:{error:'unavailable'}});
        return json({canSend:allowed,isGroup:true,announcement:true,isAdmin:allowed,reason:allowed?'allowed':'admins_only'});
      }
      if (url.pathname === '/api/messages/poll/vote') return json({ok:true});
      if (url.pathname === '/api/send') {
        sends++;
        if (permissionSendFailure) return route.fulfill({status:503,json:{error:'unavailable',code:'group_send_permission_unavailable'}});
        return failSend ? route.fulfill({status:502,json:{error:'No confirmado'}}) : json({messageId:`sent-${sends}`});
      }
      if (url.pathname === '/api/ai/chat') { aiTurns.push(request.postDataJSON()); return json({text:'Consulta privada disponible'}); }
      return json({});
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.locator('.chat-item').first().click();
    await page.waitForFunction(() => document.querySelector('#chat-send-permission-notice').textContent.includes('administradores'));
    for (const id of ['message','send','attach','record','suggest']) assert.equal(await page.locator(`#${id}`).isDisabled(),true,id);
    assert.equal(await page.locator('#chat-send-permission-notice').isVisible(),true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true,'mobile overflow');
    // Direct form submission cannot bypass the disabled composer.
    await page.locator('#composer').evaluate(form => { document.querySelector('#message').value='bloqueado'; form.dispatchEvent(new Event('submit',{cancelable:true})); });
    assert.equal(sends,0);
    assert.equal(await page.locator('.message-poll-option').first().isEnabled(),true,'members can vote in announcement groups');
    await page.locator('.message-poll-option').first().click();
    const voteResponse = page.waitForResponse(response => response.url().includes('/api/messages/poll/vote'));
    await page.locator('.message-poll-submit').click();
    assert.equal((await voteResponse).status(),200);

    await page.locator('#ai-toggle').click();
    await page.locator('#ai-prompt').fill('Consulta privada en grupo restringido');
    await page.locator('#ai-prompt').press('Enter');
    await page.waitForFunction(() => document.querySelector('#ai-panel').textContent.includes('Consulta privada disponible'));
    assert.equal(aiTurns.length,1);
    assert.equal(aiTurns[0].allowSend,false,'private assistant must not receive WhatsApp send permission');
    await page.locator('#ai-close').click();
    allowed = true;
    await revalidatePermission();
    await page.waitForFunction(() => !document.querySelector('#message').disabled);
    assert.equal(await page.locator('#chat-send-permission-notice').isVisible(),false);
    await page.locator('#message').fill('administrador');
    await page.locator('#message').press('Enter');
    await page.waitForFunction(() => document.querySelector('[data-send-state="confirmed"]'));
    assert.equal(sends,1);
    // Both submit paths keep the draft on temporary permission failures and
    // require another explicit submit after the next successful poll.
    for (const method of ['Enter', 'button']) {
      for (const failure of ['preflight', 'send']) {
        const draft = `${method} ${failure}`;
        const before = sends;
        await page.locator('#message').fill(draft);
        unavailable = failure === 'preflight';
        permissionSendFailure = failure === 'send';
        if (method === 'Enter') await page.locator('#message').press('Enter');
        else await page.locator('#send').click();
        await page.waitForFunction(value => document.querySelector('#message').value === value &&
          !document.querySelector('#error').hidden, draft);
        assert.equal(await page.locator('#message').isDisabled(),failure === 'preflight');
        assert.equal(await page.locator('#message').inputValue(),draft,`${draft}: draft preserved`);
        assert.equal(sends,before + (failure === 'send' ? 1 : 0),`${draft}: POST count`);
        assert.equal(await page.locator('[data-send-state="failed"]').count(),0,`${draft}: no failed bubble`);
        unavailable = false;
        permissionSendFailure = false;
        await page.evaluate(() => { window.permissionClockOffset += 30001; window.runPermissionPoll(); });
        await page.waitForFunction(() => !document.querySelector('#message').disabled);
        assert.equal(await page.locator('#message').inputValue(),draft,`${draft}: recovery preserves draft`);
        assert.equal(sends,before + (failure === 'send' ? 1 : 0),`${draft}: no automatic resend`);
        if (method === 'Enter') await page.locator('#message').press('Enter');
        else await page.locator('#send').click();
        const confirmed = before + (failure === 'send' ? 2 : 1);
        await page.waitForFunction(text => [...document.querySelectorAll('[data-send-state="confirmed"]')]
          .some(message => message.textContent.includes(text)), draft);
        assert.equal(sends,confirmed,`${draft}: explicit retry`);
      }
    }
    // Expiration alone does not disable rendered controls: submission refreshes
    // permission and proceeds when the provider confirms it.
    await page.locator('#message').fill('permiso caducado');
    const beforeExpiry = sends;
    const beforePermission = permissionRequests;
    await page.evaluate(() => { window.permissionClockOffset += 30001; });
    assert.equal(await page.locator('#send').isEnabled(),true);
    await page.locator('#send').click();
    await page.waitForFunction(() => [...document.querySelectorAll('[data-send-state="confirmed"]')]
      .some(message => message.textContent.includes('permiso caducado')));
    assert.equal(sends,beforeExpiry + 1);
    assert.ok(permissionRequests > beforePermission,'expired permission is checked again');
    // A role change after drafting is checked again at the send boundary.
    await page.locator('#message').fill('permiso revocado');
    const beforeRevocation = sends;
    allowed = false;
    await page.locator('#message').press('Enter');
    await page.waitForFunction(() => document.querySelector('#message').disabled &&
      document.querySelector('#message').value === 'permiso revocado');
    assert.equal(sends,beforeRevocation);
    assert.equal(await page.locator('#message').inputValue(),'permiso revocado');
    assert.equal(await page.locator('[data-send-state="failed"]').count(),0);
    // An existing failed outbox entry must disappear when permission is revoked.
    allowed = true;
    await revalidatePermission();
    await page.waitForFunction(() => !document.querySelector('#message').disabled);
    failSend = true;
    await page.locator('#message').fill('intento antiguo');
    await page.locator('#message').press('Enter');
    await page.waitForFunction(() => document.querySelector('[data-send-state="failed"]'));
    allowed = false;
    await revalidatePermission();
    await page.waitForFunction(() => document.querySelector('#message').disabled && !document.querySelector('[data-send-state="failed"]'));
    allowed = true;
    await revalidatePermission();
    await page.waitForFunction(() => !document.querySelector('#message').disabled);
    assert.equal(sends,beforeRevocation + 1,'permission changes must not revive failed sends');
    // Fail closed on provider failure; a private chat remains usable.
    unavailable = true;
    await revalidatePermission();
    await page.waitForFunction(() => document.querySelector('#message').disabled);
    if (mobile) await page.locator('#back').click();
    await page.locator('.chat-item').nth(1).click();
    await page.waitForFunction(() => !document.querySelector('#message').disabled);
    assert.equal(await page.locator('#chat-send-permission-notice').isVisible(),false);
    // A response for a previously selected group cannot lock a private chat.
    if (mobile) await page.locator('#back').click();
    let release;
    delayPermission = new Promise(resolve => { release=resolve; });
    unavailable=false; allowed=false;
    await page.evaluate(() => { window.permissionClockOffset += 30001; });
    await page.locator('.chat-item').first().click();
    if (mobile) await page.locator('#back').click();
    await page.locator('.chat-item').nth(1).click();
    release();
    await page.waitForFunction(() => !document.querySelector('#message').disabled);
    await page.close();
  }
  assert.deepEqual(errors,[]);
  console.log('Group send permission browser checks passed (desktop and mobile).');
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }

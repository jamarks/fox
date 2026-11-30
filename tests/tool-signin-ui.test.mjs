// Exercise the real tools click handler in Chromium without changing a live fox session or tool config.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import WebSocket from 'ws';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const handler = source.slice(source.indexOf('function toolRow('), source.indexOf('// ---------- skills:'));
const chromeBin = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .find((path) => path && existsSync(path));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}
async function waitFor(check) {
  for (let i = 0; i < 100; i++) {
    const result = await check();
    if (result) return result;
    await sleep(100);
  }
  throw new Error('Timed out waiting for the browser');
}

test('tool sign-in detaches a cross-origin popup and keeps the blocked-popup fallback', { skip: !chromeBin, timeout: 20000 }, async () => {
  let report;
  const provider = createServer((req, res) => {
    if (req.url.startsWith('/report?')) { report = new URL(req.url, 'http://provider').searchParams.get('opener'); res.end('ok'); return; }
    res.setHeader('content-type', 'text/html');
    res.end('<script>fetch(`/report?opener=${window.opener === null}`)</script>');
  });
  const providerUrl = await listen(provider);
  const panel = createServer((req, res) => {
    if (req.url === '/app.js') { res.setHeader('content-type', 'text/javascript'); res.end(handler); return; }
    res.setHeader('content-type', 'text/html');
    res.end(`<div id="settings-tools"><button data-signin-tool="docs">Sign in</button></div><div id="settings-tools-note"></div>
      <script>const $ = (s) => document.querySelector(s);
      const esc = (s) => String(s).replaceAll('&', '&amp;').replaceAll('"', '&quot;');
      window.fetch = (url, options) => url === '/api/tools/docs/signin' && options?.method === 'POST'
        ? Promise.resolve({ ok: true, json: async () => ({ url: ${JSON.stringify(providerUrl)} }) })
        : Promise.resolve({ ok: true, json: async () => ({ status: 'failed' }) });
      </script><script src="/app.js"></script>`);
  });
  const panelUrl = await listen(panel);
  const dir = mkdtempSync(join(tmpdir(), 'fox-signin-browser-'));
  const chrome = spawn(chromeBin, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--disable-popup-blocking', '--remote-allow-origins=*', '--remote-debugging-port=0', `--user-data-dir=${dir}`, 'about:blank'],
  { stdio: 'ignore' });
  let ws;
  try {
    const portFile = join(dir, 'DevToolsActivePort');
    const port = await waitFor(() => existsSync(portFile) && readFileSync(portFile, 'utf8').split('\n')[0]);
    const target = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    ws = new WebSocket(target.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    let nextId = 0;
    const pending = new Map();
    ws.on('message', (bytes) => {
      const msg = JSON.parse(bytes.toString());
      if (!msg.id) return;
      const task = pending.get(msg.id); if (!task) return;
      pending.delete(msg.id);
      if (msg.error) task.reject(new Error(msg.error.message)); else task.resolve(msg.result);
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++nextId; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression) => {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
      return result.result.value;
    };
    await send('Page.navigate', { url: panelUrl });
    await waitFor(() => evaluate('!!document.querySelector("[data-signin-tool]") && typeof toolRow === "function"'));
    await evaluate('document.querySelector("[data-signin-tool]").click()');
    assert.equal(await waitFor(() => report), 'true', 'the provider page has no opener');
    assert.equal(await evaluate('document.querySelector("#settings-tools-note").textContent'), 'Finish the sign-in in the new tab.');

    await evaluate('window.open = () => null; document.querySelector("[data-signin-tool]").disabled = false; document.querySelector("[data-signin-tool]").click()');
    const fallback = await waitFor(() => evaluate('document.querySelector("#settings-tools-note a")?.outerHTML'));
    assert.match(fallback, /rel="noopener"/);
    assert.equal(await evaluate('document.querySelector("#settings-tools-note").textContent'), 'Could not open a new tab: open the sign-in page.');
    assert.equal(await evaluate('document.querySelector("#settings-tools-note a").href'), providerUrl + '/');

    await evaluate(`window.popupClosed = false;
      window.open = () => ({ opener: null, set location(url) { throw Error('Navigation denied'); }, close() { window.popupClosed = true; } });
      document.querySelector('[data-signin-tool]').disabled = false;
      document.querySelector('[data-signin-tool]').click()`);
    await waitFor(() => evaluate('window.popupClosed'));
    assert.equal(await evaluate('document.querySelector("#settings-tools-note a").href'), providerUrl + '/');
  } finally {
    ws?.close(); chrome.kill();
    await Promise.all([new Promise((resolve) => panel.close(resolve)), new Promise((resolve) => provider.close(resolve))]);
    rmSync(dir, { recursive: true, force: true });
  }
});

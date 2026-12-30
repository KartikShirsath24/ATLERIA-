#!/usr/bin/env node
/**
 * Alteria repeatable 3D visual audit screenshot helper.
 *
 * Uses the preinstalled Chrome for Testing / headless shell binary and
 * native Node.js WebSocket CDP (zero external npm dependencies) with
 * SwiftShader WebGL to capture consistent 1440×900 views across saved projects.
 *
 * Usage:
 *   node scripts/audit-screenshots.mjs [--url http://127.0.0.1:3000] [--out .audit_shots] [--projects "ALTERIA,Plan A,Plan B"]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_URL = 'http://127.0.0.1:3000';
const DEFAULT_OUT = '.audit_shots';
const DEFAULT_CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].filter(Boolean);

const DEFAULT_PROJECTS = [
  { match: 'ALTERIA TEST PROJECT 001', slug: 'test001' },
  { match: 'Plan A Studio Test', slug: 'planA' },
  { match: 'Plan B Villa Test', slug: 'planB' },
];

function parseArgs(argv) {
  const opts = {
    url: DEFAULT_URL,
    out: DEFAULT_OUT,
    chrome: '',
    projects: DEFAULT_PROJECTS,
    width: 1440,
    height: 900,
    settleMs: 900,
  };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--url' && argv[i + 1]) opts.url = argv[++i];
    else if (arg === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (arg === '--chrome' && argv[i + 1]) opts.chrome = argv[++i];
    else if (arg === '--settle' && argv[i + 1]) opts.settleMs = Math.max(200, Number(argv[++i]) || 900);
    else if (arg === '--projects' && argv[i + 1]) {
      const filters = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
      opts.projects = filters.map((match) => ({
        match,
        slug: match.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''),
      }));
    }
  }
  return opts;
}

function findChrome(explicitPath) {
  const list = explicitPath ? [explicitPath, ...DEFAULT_CHROME_CANDIDATES] : DEFAULT_CHROME_CANDIDATES;
  for (const candidate of list) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`No Chromium/Chrome for Testing binary found. Checked: ${list.join(', ')}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForEndpoint(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for CDP endpoint: ${url}`);
}

class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = (err) => {
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err?.message || err)));
      };
      const cleanup = () => {
        this.ws.removeEventListener('open', onOpen);
        this.ws.removeEventListener('error', onError);
      };
      this.ws.addEventListener('open', onOpen);
      this.ws.addEventListener('error', onError);
    });
    this.ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(String(evt.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
        return;
      }
      if (msg.method && this.listeners.has(msg.method)) {
        for (const cb of this.listeners.get(msg.method)) cb(msg.params || {});
      }
    });
  }

  on(method, cb) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(cb);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'Runtime.evaluate exception',
      );
    }
    return res.result?.value;
  }

  async screenshot(filePath) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function waitForFrames(cdp, count = 3, settleMs = 900) {
  await cdp.eval(
    `new Promise((resolve) => {
      let n = ${count};
      const step = () => (--n <= 0 ? resolve(true) : requestAnimationFrame(step));
      requestAnimationFrame(step);
    })`,
  );
  await sleep(settleMs);
}

async function clickButtonByText(cdp, pattern, options = {}) {
  const { exact = false, flags = 'i', required = true } = options;
  const src = exact ? `^${pattern}$` : pattern;
  const clicked = await cdp.eval(`(() => {
    const re = new RegExp(${JSON.stringify(src)}, ${JSON.stringify(flags)});
    const btns = Array.from(document.querySelectorAll('button'));
    const match = btns.find((b) => re.test((b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim()));
    if (!match) return false;
    match.click();
    return true;
  })()`);
  if (!clicked && required) {
    throw new Error(`Button matching /${src}/${flags} not found`);
  }
  return Boolean(clicked);
}

async function setToggleState(cdp, labelText, desiredActive) {
  const changed = await cdp.eval(`(() => {
    const target = ${JSON.stringify(labelText.toLowerCase())};
    const btns = Array.from(document.querySelectorAll('button'));
    const btn = btns.find((b) => (b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase() === target);
    if (!btn) return { found: false };
    const isActive =
      (btn.className || '').includes('bg-[#252a36]') ||
      (btn.className || '').includes('bg-[#c9a25e]') ||
      (btn.className || '').includes('text-[#c9a25e]');
    if (isActive !== ${JSON.stringify(desiredActive)}) {
      btn.click();
      return { found: true, toggled: true, now: ${JSON.stringify(desiredActive)} };
    }
    return { found: true, toggled: false, now: isActive };
  })()`);
  if (!changed?.found) {
    throw new Error(`Toggle button "${labelText}" not found`);
  }
  return changed;
}

async function openProjectInStudio(cdp, projectMatch) {
  await clickButtonByText(cdp, 'My Projects', { exact: true });
  await sleep(600);
  const opened = await cdp.eval(`(() => {
    const needle = ${JSON.stringify(projectMatch.toLowerCase())};
    const rows = Array.from(document.querySelectorAll('tr'));
    const row = rows.find((r) => (r.innerText || '').toLowerCase().includes(needle));
    if (!row) return false;
    const btn = Array.from(row.querySelectorAll('button')).find((b) => /^open$/i.test((b.innerText || '').trim()));
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  if (!opened) {
    throw new Error(`Project row containing "${projectMatch}" with Open button not found`);
  }
  await sleep(600);
  await clickButtonByText(cdp, '3D Studio', { exact: true, required: false });
  // Wait for WebGL canvas to mount
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const ok = await cdp.eval(`Boolean(document.querySelector('canvas[data-testid="alteria-webgl-canvas"]'))`);
    if (ok) break;
    await sleep(250);
  }
  await waitForFrames(cdp, 4, 1400);
}

async function readVerificationSummary(cdp) {
  const opened = await clickButtonByText(cdp, '(err ·|valid \\()', { exact: false, required: false });
  if (!opened) return { popoverFound: false, summary: '', badge: '' };
  await sleep(450);
  const info = await cdp.eval(`(() => {
    const section = document.querySelector('[data-testid="scene-verification-section"]');
    const badgeBtn = Array.from(document.querySelectorAll('button')).find((b) => /(err ·|valid \\()/i.test((b.innerText || '').trim()));
    return {
      popoverFound: Boolean(section),
      badge: badgeBtn ? (badgeBtn.innerText || '').replace(/\\s+/g, ' ').trim() : '',
      summary: section ? (section.innerText || '').replace(/\\s+/g, ' ').trim() : '',
    };
  })()`);
  return info;
}

async function closeValidationPopover(cdp) {
  await clickButtonByText(cdp, '(err ·|valid \\()', { exact: false, required: false });
  await sleep(250);
}

async function main() {
  const opts = parseArgs(process.argv);
  const chromeBin = findChrome(opts.chrome);
  const outDir = path.resolve(opts.out);
  fs.mkdirSync(outDir, { recursive: true });

  const port = 9222 + Math.floor(Math.random() * 400);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alteria-cdp-'));
  const chromeArgs = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    `--window-size=${opts.width},${opts.height}`,
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu-sandbox',
    '--ignore-gpu-blocklist',
    '--enable-webgl',
    '--enable-unsafe-swiftshader',
    '--use-gl=angle',
    '--use-angle=swiftshader-webgl',
    '--headless=new',
    'about:blank',
  ];

  const proc = spawn(chromeBin, chromeArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderrTail = '';
  proc.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-2000);
  });

  let cdp = null;
  const consoleErrors = [];
  const pageErrors = [];
  const results = [];

  try {
    await waitForEndpoint(`http://127.0.0.1:${port}/json/version`, 15000);
    const targetRes = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(opts.url)}`, {
      method: 'PUT',
    });
    const target = await targetRes.json();
    cdp = new CdpSession(target.webSocketDebuggerUrl);
    await cdp.connect();

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: opts.width,
      height: opts.height,
      deviceScaleFactor: 1,
      mobile: false,
    });

    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        const text = (p.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (!/WebSocket|hmr/i.test(text)) consoleErrors.push(text);
      }
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      const desc = p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'Uncaught exception';
      pageErrors.push(desc);
    });

    // Wait for app root to hydrate
    const startDeadline = Date.now() + 20000;
    while (Date.now() < startDeadline) {
      const ready = await cdp.eval(`Boolean(document.body && (document.body.innerText || '').includes('My Projects'))`);
      if (ready) break;
      await sleep(300);
    }
    await sleep(600);

    for (const proj of opts.projects) {
      const startConsole = consoleErrors.length;
      const startPage = pageErrors.length;
      const shots = [];

      await openProjectInStudio(cdp, proj.match);

      // Ensure baseline state: All Floors, Roof ON, Cutaway OFF
      await clickButtonByText(cdp, 'All Floors', { exact: true, required: false });
      await setToggleState(cdp, 'Roof', true).catch(() => {});
      await setToggleState(cdp, 'Cutaway', false).catch(() => {});
      await clickButtonByText(cdp, 'hero view', { exact: true, required: false });
      await waitForFrames(cdp, 3, opts.settleMs);
      const heroPath = path.join(outDir, `${proj.slug}_hero.png`);
      await cdp.screenshot(heroPath);
      shots.push(heroPath);

      // Rear view
      await clickButtonByText(cdp, 'rear view', { exact: true, required: false });
      await waitForFrames(cdp, 3, opts.settleMs);
      const rearPath = path.join(outDir, `${proj.slug}_rear.png`);
      await cdp.screenshot(rearPath);
      shots.push(rearPath);

      // Side view
      await clickButtonByText(cdp, 'side view', { exact: true, required: false });
      await waitForFrames(cdp, 3, opts.settleMs);
      const sidePath = path.join(outDir, `${proj.slug}_side.png`);
      await cdp.screenshot(sidePath);
      shots.push(sidePath);

      // Cutaway top view (All Floors)
      await setToggleState(cdp, 'Cutaway', true).catch(() => {});
      await clickButtonByText(cdp, 'top view', { exact: true, required: false });
      await waitForFrames(cdp, 3, opts.settleMs);
      const cutTopPath = path.join(outDir, `${proj.slug}_cutaway_top.png`);
      await cdp.screenshot(cutTopPath);
      shots.push(cutTopPath);

      // Multi-floor checks (Ground Floor + First Floor top cutaway)
      const hasFirstFloor = await cdp.eval(`
        Array.from(document.querySelectorAll('button')).some((b) => /^first floor$/i.test((b.innerText || '').trim()))
      `);
      if (hasFirstFloor) {
        await clickButtonByText(cdp, 'Ground Floor', { exact: true, required: false });
        await waitForFrames(cdp, 3, opts.settleMs);
        const gfPath = path.join(outDir, `${proj.slug}_gf_top.png`);
        await cdp.screenshot(gfPath);
        shots.push(gfPath);

        await clickButtonByText(cdp, 'First Floor', { exact: true, required: false });
        await waitForFrames(cdp, 3, opts.settleMs);
        const ffPath = path.join(outDir, `${proj.slug}_ff_top.png`);
        await cdp.screenshot(ffPath);
        shots.push(ffPath);

        await clickButtonByText(cdp, 'All Floors', { exact: true, required: false });
      }

      // Restore roof/hero before capturing validation popover
      await setToggleState(cdp, 'Cutaway', false).catch(() => {});
      await setToggleState(cdp, 'Roof', true).catch(() => {});
      await clickButtonByText(cdp, 'hero view', { exact: true, required: false });
      await waitForFrames(cdp, 2, 600);

      const verification = await readVerificationSummary(cdp);
      const valPath = path.join(outDir, `${proj.slug}_val.png`);
      await cdp.screenshot(valPath);
      shots.push(valPath);
      await closeValidationPopover(cdp);

      results.push({
        project: proj.match,
        slug: proj.slug,
        badge: verification.badge,
        sceneVerification: verification.summary,
        shotsCount: shots.length,
        consoleErrors: consoleErrors.length - startConsole,
        pageErrors: pageErrors.length - startPage,
      });

      console.log(
        `[${proj.slug}] shots=${shots.length} badge="${verification.badge}" consoleErr=${consoleErrors.length - startConsole} pageErr=${pageErrors.length - startPage}`,
      );
      if (verification.summary) {
        console.log(`  ${verification.summary.slice(0, 320)}`);
      }
    }

    const reportPath = path.join(outDir, 'audit-report.json');
    fs.writeFileSync(
      reportPath,
      JSON.stringify(
        {
          timestamp: new Date().toISOString(),
          url: opts.url,
          viewport: `${opts.width}x${opts.height}`,
          chrome: chromeBin,
          totalConsoleErrors: consoleErrors.length,
          totalPageErrors: pageErrors.length,
          consoleErrorSamples: consoleErrors.slice(0, 10),
          pageErrorSamples: pageErrors.slice(0, 10),
          results,
        },
        null,
        2,
      ),
    );
    console.log(`\nAudit complete -> ${outDir} (consoleErrors=${consoleErrors.length}, pageErrors=${pageErrors.length})`);
    if (consoleErrors.length > 0 || pageErrors.length > 0) {
      console.error('Errors captured:', { consoleErrors, pageErrors });
    }
  } catch (err) {
    console.error('Audit script failed:', err?.message || err);
    if (stderrTail) console.error('Chrome stderr tail:\n', stderrTail);
    process.exitCode = 1;
  } finally {
    cdp?.close();
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
    await sleep(300);
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

main();

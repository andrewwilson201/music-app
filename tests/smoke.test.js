// The app in a real browser against the Firebase emulators: the main screens
// open without errors, undo works, and edits from two devices both survive.
//   cd tests && npx firebase emulators:exec --only auth,firestore --project music-app-d0f3f 'npm run test:emulators'
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURE = fileURLToPath(new URL('fixture.json', import.meta.url));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

let server;
let browser;
let base;
before(async () => {
  server = createServer(async (req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
    try {
      const body = await readFile(join(ROOT, path.endsWith('/') ? `${path}index.html` : path));
      res.writeHead(200, { 'Content-Type': TYPES[extname(path) || '.html'] || 'application/octet-stream' });
      res.end(body);
    } catch { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://localhost:${server.address().port}/?emulator`;
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); server?.close(); });

// A browser "device": no service worker (it would bypass routing), and nothing
// outside this machine (Spotify, iTunes, fonts) so the test needs no network.
async function device() {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  return { ctx, page };
}

async function signIn(page, email, create) {
  await page.goto(base);
  await page.fill('input[type=email]', email);
  await page.fill('input[type=password]', 'secret123');
  if (create) await page.click('#modeBtn');
  await page.click('#emailBtn');
}

const store = (page, fn, arg) => page.evaluate(async ([src, a]) => {
  const s = await import('./js/store.js');
  return new Function('s', 'a', `return (${src})(s, a)`)(s, a);
}, [fn.toString(), arg]);
async function waitStatus(page, want) {
  for (let i = 0; i < 120; i++) {
    if (await store(page, (s) => s.getStatus().status) === want) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`never got to ${want}`);
}
// Saved, with nothing left waiting to be saved.
async function waitClean(page) {
  for (let i = 0; i < 120; i++) {
    if (await page.evaluate(() => Object.keys(localStorage).every((k) => !k.startsWith('music-log:dirty:'))) && await store(page, (s) => s.getStatus().status) === 'saved') return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('never finished saving');
}

test('the main screens open, and undo puts things back', async () => {
  const { ctx, page } = await device();
  await signIn(page, 'smoke@example.com', true);
  await page.setInputFiles('[data-start="file"] input', FIXTURE);
  await page.waitForSelector('button.card[data-open]');
  assert.equal(await page.locator('button.card[data-open]').count(), 4);

  // Album popup, delete, undo.
  await page.click('button.card[data-open="a4"]');
  await page.click('#deleteAlbum');
  await page.waitForSelector('.toast.show .toast-undo');
  assert.equal(await page.locator('button.card[data-open="a4"]').count(), 0);
  await page.click('.toast-undo');
  await page.waitForSelector('button.card[data-open="a4"]');

  // Favourites: remove the top one, undo, it's back at #1.
  await page.goto(`${base}#/year/2025/favourites`);
  await page.waitForSelector('.fav');
  await page.click('[data-unfav="b3"]');
  await page.waitForSelector('.toast.show .toast-undo');
  await page.click('.toast-undo');
  await page.waitForFunction(() => document.querySelector('.fav')?.dataset.id === 'b3');

  // Make playlist asks whether to take best songs from every album, once an
  // album that isn't a favourite has some.
  await store(page, (s) => { s.getData().years['2025'].albums.push({ id: 'b4', artist: 'late bloom', title: 'not a favourite', songs: ['bud', 'stem'] }); s.commit(); });
  await page.goto(`${base}#/year/2025`);
  await page.goto(`${base}#/year/2025/favourites`);
  await page.click('#makePlaylist');
  await page.waitForSelector('.playlist-kind[data-kind="all"]');
  assert.match(await page.textContent('[data-kind="favs"]'), /2 songs/);
  assert.match(await page.textContent('[data-kind="all"]'), /4 songs.*2025 Best Songs/);
  if (process.env.SHOT) await page.waitForTimeout(800), await page.screenshot({ path: process.env.SHOT });
  await page.keyboard.press('Escape');

  // Settings, Pick for me, All years with the "needs fixing" filter.
  await page.click('#settingsBtn');
  await page.waitForSelector('#shareToggle');
  await page.keyboard.press('Escape');
  await page.goto(`${base}#/all`);
  await page.waitForSelector('#fixToggle');
  await page.click('#fixToggle');
  await page.waitForSelector('.fix-row');
  assert.ok((await page.locator('.fix-row').count()) >= 1);
  await page.click('[data-pick-for-me]');
  await page.waitForSelector('.modal');
  await page.keyboard.press('Escape');
  await page.goto(`${base}#/up-next`);
  await page.waitForSelector('[data-queue="q1"]');

  assert.deepEqual(page.errors, []);
  await ctx.close();
});

test('edits made on two devices are both kept', async () => {
  const phone = await device();
  const laptop = await device();
  await signIn(phone.page, 'sync@example.com', true);
  await phone.page.setInputFiles('[data-start="file"] input', FIXTURE);
  await phone.page.waitForSelector('button.card[data-open]');
  await signIn(laptop.page, 'sync@example.com', false);
  await laptop.page.waitForSelector('button.card[data-open]');

  // The phone loses signal and adds an album; the laptop adds another meanwhile.
  await phone.ctx.setOffline(true);
  await store(phone.page, (s) => { s.getData().years['2026'].albums.push({ id: 'phone1', artist: 'phone band', title: 'offline album', songs: [] }); s.commit(); });
  await waitStatus(phone.page, 'offline');
  await store(laptop.page, (s) => { s.getData().years['2026'].albums.push({ id: 'laptop1', artist: 'laptop band', title: 'online album', songs: [] }); s.commit(); });
  await waitClean(laptop.page);

  // Signal back: the phone's save merges with the laptop's instead of replacing it.
  await phone.ctx.setOffline(false);
  await phone.page.evaluate(() => window.dispatchEvent(new Event('online')));
  await waitClean(phone.page);
  const ids = (p) => store(p, (s) => s.getData().years['2026'].albums.map((a) => a.id));
  assert.ok((await ids(phone.page)).includes('laptop1'), 'the phone shows the laptop’s album');
  await laptop.page.reload();
  await laptop.page.waitForSelector('button.card[data-open]');
  const after = await ids(laptop.page);
  assert.ok(after.includes('phone1') && after.includes('laptop1'), `both albums saved, got ${after}`);

  assert.deepEqual([...phone.page.errors, ...laptop.page.errors], []);
  await phone.ctx.close();
  await laptop.ctx.close();
});

test('a shared library with markup in it is shown as plain text', async () => {
  const sharer = await device();
  const viewer = await device();
  const t = Date.now();
  await signIn(sharer.page, `sharer${t}@example.com`, true);
  await sharer.page.click('[data-start="fresh"]');
  await sharer.page.waitForSelector('.hero');
  // An album whose id carries markup, and one the viewer already has.
  const code = await store(sharer.page, async (s) => {
    const y = String(new Date().getFullYear());
    s.getData().years[y].albums.push(
      { id: 'x"><img src=x onerror="window.__ran=1">', artist: 'test artist', title: 'test album', songs: [], spotify: 'javascript:window.__ran=1' },
      { id: 'ok1', artist: 'Hollow Pines', title: 'River of Glass (Deluxe)', songs: [] },
    );
    s.commit({ delay: 0 });
    return (await s.startSharing('Sharer <b>')).token;
  });
  await waitClean(sharer.page);

  await signIn(viewer.page, `viewer${t}@example.com`, true);
  await viewer.page.setInputFiles('[data-start="file"] input', FIXTURE);
  await viewer.page.waitForSelector('button.card[data-open]');
  await viewer.page.goto(`${base}#/friend/${code}`);
  await viewer.page.waitForSelector('#viewBar:not([hidden])');
  await viewer.page.waitForSelector('button.card[data-open]');
  assert.equal(await viewer.page.locator('button.card[data-open]').count(), 2);
  assert.equal(await viewer.page.evaluate(() => window.__ran), undefined, 'nothing from the shared library ran');
  assert.equal(await viewer.page.locator('#app img[src="x"]').count(), 0);
  // The album the viewer already has is ticked, and can be hidden.
  assert.equal(await viewer.page.locator('.mine-pill').count(), 1);
  await viewer.page.click('#notMine');
  assert.equal(await viewer.page.locator('button.card[data-open]').count(), 1);
  // Its popup opens, and the Spotify button is a normal link.
  await viewer.page.click('button.card[data-open]');
  const href = await viewer.page.getAttribute('.modal .btn.spotify', 'href');
  assert.ok(href.startsWith('https://open.spotify.com/'), href);
  assert.equal(await viewer.page.evaluate(() => window.__ran), undefined);

  assert.deepEqual([...sharer.page.errors, ...viewer.page.errors], []);
  await sharer.ctx.close();
  await viewer.ctx.close();
});

test('an album can be saved to Up next from the Add sheet, then logged', async () => {
  const { ctx, page } = await device();
  await signIn(page, `queue${Date.now()}@example.com`, true);
  await page.click('[data-start="fresh"]');
  await page.waitForSelector('.hero');
  await page.click('#addBtn');
  await page.click('#manualBtn');
  await page.fill('#addForm [name=artist]', 'new band');
  await page.fill('#addForm [name=title]', 'first record');
  await page.fill('#addForm [name=year]', '2024');
  await page.click('#addQueue');
  await page.waitForSelector('.q-hit');
  assert.deepEqual(await store(page, (s) => s.getData().toListen.map((x) => [x.artist, x.title, x.year])), [['new band', 'first record', '2024']]);
  assert.equal(await store(page, (s) => s.getData().years['2024']), undefined, 'not logged yet');
  // "I've listened" starts from what was saved and files it under its year.
  await page.click('.q-hit');
  await page.click('#heardIt');
  await page.click('#addSubmit');
  await page.waitForSelector('button.card[data-open]');
  assert.deepEqual(await store(page, (s) => [s.getData().toListen.length, s.getData().years['2024'].albums.map((a) => a.title)]), [0, ['first record']]);
  assert.deepEqual(page.errors, []);
  await ctx.close();
});

test('Up next lists oldest first without sideways scrolling, and Remove or × clears an item in place with undo', async () => {
  const { ctx, page } = await device();
  await signIn(page, `order${Date.now()}@example.com`, true);
  await page.click('[data-start="fresh"]');
  await page.waitForSelector('.hero');
  // New items go on the front, so the list holds the newest first; same-day items keep that order reversed.
  await store(page, (s) => {
    const d = s.getData();
    d.toListen = Array.from({ length: 20 }, (_, i) => ({ id: `q${i}`, artist: `band ${i}`, title: `record ${i}`, added: i < 2 ? '2026-12-03' : `2026-11-${String(29 - i).padStart(2, '0')}` }));
    s.commit({ delay: 0 });
  });
  await page.evaluate(() => { location.hash = '#/up-next'; });
  await page.waitForSelector('.q-list.page');
  const titles = () => page.$$eval('.q-row .row-title', (els) => els.map((e) => e.textContent));
  const order = await titles();
  assert.equal(order.length, 20);
  assert.deepEqual(order.slice(0, 2), ['record 19', 'record 18']);
  assert.deepEqual(order.slice(-2), ['record 1', 'record 0']);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no sideways scroll');

  await page.click('.q-row:has-text("record 5") [data-drop]');
  assert.equal((await titles()).length, 19);
  assert.ok(!(await titles()).includes('record 5'));
  await page.click('.toast-undo');
  assert.deepEqual(await titles(), order);
  assert.equal(await store(page, (s) => s.getData().toListen.length), 20);

  // On the year page: every item as a small cover, oldest first, and the × clears it in place.
  await page.evaluate(() => { location.hash = '#/'; });
  await page.waitForSelector('.upnext .q-covers');
  assert.equal(await page.locator('.upnext .q-cover').count(), 20);
  assert.match(await page.getAttribute('.upnext .q-hit >> nth=0', 'title'), /^record 19/);
  await page.click('.upnext .q-x[data-drop="q19"]');
  assert.equal(await page.locator('.upnext .q-cover').count(), 19);
  await page.click('.toast-undo');
  await page.waitForSelector('.upnext .q-x[data-drop="q19"]');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no sideways scroll');
  assert.deepEqual(page.errors, []);
  await ctx.close();
});

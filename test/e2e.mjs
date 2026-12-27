// Browser playthrough with several simulated phones. Optional, needs Playwright:
//   npm i -D playwright && npx playwright install chromium && node test/e2e.mjs
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from '../server/index.js';
import { TIMING } from '../server/room.js';

const require = createRequire(import.meta.url);
const { chromium, devices } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const SHOTS = process.env.SHOTS || 'test/screenshots';
fs.mkdirSync(SHOTS, { recursive: true });

Object.assign(TIMING, { reveal: 3500, hostGraceGame: 1500 });
const server = createServer();
await new Promise((r) => server.listen(0, r));
const base = `http://localhost:${server.address().port}`;
const browser = await chromium.launch();
const problems = [];

async function phone(label, locale) {
  const context = await browser.newContext({ ...devices['Pixel 7'], locale });
  const page = await context.newPage();
  page.on('pageerror', (e) => problems.push(`${label}: ${e.message}`));
  page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) problems.push(`${label} ${m.type()}: ${m.text()}`); });
  return page;
}
const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
const step = (text) => console.log('·', text);

const host = await phone('host', 'en-US');
const ar = await phone('arabic', 'ar-TN');
const fr = await phone('french', 'fr-FR');

await host.goto(base);
await host.waitForSelector('.screen.home');
await host.waitForTimeout(500);
await shot(host, '01-home');

await host.click('text=Create a game');
await host.fill('input[autocomplete=nickname]', 'Amira');
await shot(host, '02-create');
await host.click('button[type=submit]');
await host.waitForSelector('.ticket strong');
const code = await host.textContent('.ticket strong');
step(`room ${code} created`);

await ar.goto(`${base}/?room=${code}`);
await ar.waitForSelector('.code-input');
assert.equal(await ar.inputValue('.code-input'), code);
await ar.fill('input[autocomplete=nickname]', 'ياسين');
await shot(ar, '03-join-arabic');
await ar.click('button[type=submit]');
await ar.waitForSelector('.ticket');

await fr.goto(base);
await fr.click('text=Rejoindre une partie');
await fr.fill('.code-input', code.toLowerCase());
await fr.fill('input[autocomplete=nickname]', '<b>Sami</b>');
await fr.click('button[type=submit]');
await fr.waitForSelector('.ticket');
await host.waitForFunction(() => document.querySelectorAll('.rows li').length === 3);
assert.equal(await host.locator('.rows li b:has-text("<b>Sami</b>")').count(), 1, 'names are shown as text');
step('two friends joined');
await shot(host, '04-lobby-host');
await ar.waitForTimeout(300);
await shot(ar, '05-lobby-arabic');

await host.click('.setting >> nth=0');
await host.waitForSelector('.tiles');
await shot(host, '06-categories');
assert.ok(await host.locator('.tile:has-text("Fairuz")').isDisabled());
await host.click('.tile:has-text("Demo tunes")');
await host.click('.setting >> nth=1');
await host.click('.segmented button:has-text("Custom")');
await host.fill('input[type=number]', '3');
await host.press('input[type=number]', 'Tab');
await host.click('.choices button:has-text("Hard")');
await host.waitForTimeout(300);
await shot(host, '07-settings');
await host.click('button:has-text("Done")');
await host.waitForSelector('.setting:has-text("Hard")');

async function playRound(n, pages) {
  await Promise.all(pages.map((p) => p.waitForSelector('.game button.option:not([disabled])', { timeout: 20000 })));
  const titles = await Promise.all(pages.map((p) => p.locator('button.option').allTextContents()));
  titles.forEach((list) => assert.deepEqual(list, titles[0], 'everyone sees the same four answers'));
  assert.equal(new Set(titles[0]).size, 4);
  if (n === 1) {
    await host.waitForTimeout(700);
    await shot(host, '08-round');
    await shot(ar, '09-round-arabic');
  }
  const room = server.rooms.get(code);
  const right = room.game.round.correct;
  await pages[0].locator('button.option').nth(right).click();
  if (n === 1) {
    await pages[0].waitForTimeout(250);
    assert.ok(await pages[0].locator('button.option').nth((right + 1) % 4).isDisabled(), 'answer is locked');
    await shot(pages[0], '10-locked');
  }
  for (const p of pages.slice(1)) await p.locator('button.option').nth((right + 1) % 4).click();
  await Promise.all(pages.map((p) => p.waitForSelector('.reveal .verdict')));
  return room.game.round.song.title;
}

await host.click('.dock button:has-text("Start game")');
const played = [];
played.push(await playRound(1, [host, ar, fr]));
await host.waitForTimeout(500);
await shot(host, '11-results-correct');
await ar.waitForTimeout(100);
await shot(ar, '12-results-wrong-arabic');

// A phone reloads the page in the middle of the game and keeps its seat and score.
await ar.reload();
await ar.waitForSelector('.screen.game, .screen.reveal', { timeout: 15000 });
step('reload rejoined the game');
played.push(await playRound(2, [host, ar, fr]));
played.push(await playRound(3, [host, ar, fr]));
assert.equal(new Set(played).size, 3, 'no song repeats');
await Promise.all([host, ar, fr].map((p) => p.waitForSelector('.podium', { timeout: 15000 })));
await host.waitForTimeout(900);
await shot(host, '13-final');
await shot(fr, '14-final-french');
const score = Number(await host.textContent('.board li.mine .total'));
assert.ok(score > 2500 && score <= 3000, `host score ${score}`);
step(`first game finished, winner has ${score}`);

// ---------- the host adds their own songs, then plays them ----------
await host.click('button:has-text("Play again")');
await host.waitForSelector('.ticket');
await host.click('.setting >> nth=0');
await host.click('button:has-text("Add your own songs")');
await host.waitForSelector('input[type=file]', { state: 'attached' });
const demo = fs.readdirSync('songs/demo').slice(0, 5);
await host.setInputFiles('input[type=file]', demo.map((file, i) => ({
  name: `Singer ${i + 1} - My song ${i + 1}.mp3`, mimeType: 'audio/mpeg', buffer: fs.readFileSync(`songs/demo/${file}`),
})));
await host.waitForFunction(() => document.querySelectorAll('.draft').length === 5);
assert.equal(await host.inputValue('.draft input >> nth=0'), 'My song 1');
for (let i = 0; i < 5; i++) await host.locator('.draft').nth(i).locator('.chip:has-text("Tounsi")').click().catch(() => {});
// The last picked category is remembered for drafts added afterwards, not ones already listed.
await shot(host, '15-add-songs');
await host.click('button:has-text("Save 5 songs")');
await host.waitForSelector('details:has-text("Tounsi")');
await host.click('.bar button[aria-label=Back]');
await host.waitForSelector('.ticket');
await host.click('.setting >> nth=0');
await host.waitForSelector('.tile:has-text("Tounsi"):not([disabled])');
await host.click('.tile:has-text("Tounsi")');
await host.waitForSelector('.setting:has-text("Tounsi")');
await host.click('.dock button:has-text("Start game")');
step('uploading the host songs');
await playRound(2, [host, ar, fr]);
assert.equal(server.rooms.get(code).game.round.clip.mime, 'audio/wav');
step('a round with the host\'s own songs played');

// ---------- the host's phone dies ----------
await host.context().close();
await ar.waitForSelector('.host-tools', { timeout: 20000 });
step('another player became host');
await ar.click('.host-tools button >> nth=-1');
await ar.click('.host-tools button >> nth=-1').catch(() => {});
await ar.waitForSelector('.podium', { timeout: 10000 });
await fr.waitForSelector('.podium');

// ---------- kick ----------
await ar.click('.screen > .stack button.btn.primary');
await ar.waitForSelector('.ticket');
await ar.locator('.rows li:has-text("Sami") button').click();
await ar.locator('.rows li:has-text("Sami") button').click();
await fr.waitForSelector('.screen.home');
step('removed player went back to the home screen');

const real = problems.filter((p) => !/favicon|WebSocket|ERR_/.test(p));
console.log(real.length ? `Console problems:\n${real.join('\n')}` : 'No console errors.');
await browser.close();
server.close();
server.closeAllConnections();
console.log('E2E passed');
process.exit(0);

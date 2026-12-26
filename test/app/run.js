// Starts the packaged app with the demo song and clicks through it. Usage: node test/app/run.js <program> <screenshot folder>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright';
import './fake-ai.js';

const [program, out = 'screenshots'] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const app = await _electron.launch({ executablePath: program, args: ['--demo', '--lang=de', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${fileURLToPath(new URL('diktat.wav', import.meta.url))}`,
  // On the Mac the sound part of Chromium may not read files, so the stand-in microphone would stay silent.
  ...(process.platform === 'darwin' ? ['--disable-features=AudioServiceSandbox'] : [])], timeout: 90_000 });
const page = await app.firstWindow({ timeout: 90_000 }), problems = [];
page.on('pageerror', (e) => problems.push(e.message));
page.setDefaultTimeout(60_000);
assert.equal(await app.evaluate(() => typeof WebSocket), 'function', 'LUNA needs WebSocket in the main process');
assert.equal(await app.evaluate(({ app: a }) => a.getName()), 'Moonmix');
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 800));
await page.waitForSelector('.status.ok');
if (await page.evaluate(() => document.documentElement.lang) !== 'de') { await page.click('#lang'); await page.waitForSelector('html[lang=de]'); }
// The window buttons lie on the page, so the header must leave room for them.
const room = await page.evaluate(() => { const c = getComputedStyle(document.querySelector('header')); return [c.paddingLeft, c.paddingRight].map(parseFloat); });
if (process.platform === 'darwin') { assert.ok(room[0] > 70, `room ${room}`); assert.ok(await page.evaluate(() => document.documentElement.classList.contains('mac'))); } else if (process.platform === 'win32') assert.ok(room[1] > 100, `room ${room}`);
await page.setInputFiles('#file', fileURLToPath(new URL('Referenz.mp3', import.meta.url)));
await page.waitForSelector('#refs button');
await page.click('#open-settings');
await page.fill('[name=openaiUrl]', 'http://127.0.0.1:4999');
await page.click('#load-models');
await page.waitForSelector('#models-note.good');
await page.fill('[name=openaiModel]', 'qwen3');
await page.screenshot({ path: join(out, 'einstellungen.png') });
await page.click('#settings .main');
await page.waitForFunction(() => !document.querySelector('#settings').open);
await page.selectOption('#provider', 'openai');
await page.waitForTimeout(500);
await page.fill('#text', 'Bring die Stimme nach vorn und geh in Richtung der Referenz');
await page.press('#text', 'Enter');
await page.waitForSelector('text=Fertig.');
await page.waitForSelector('#history:not([hidden])');
await page.click('#history summary');
await page.waitForTimeout(2500);
await page.screenshot({ path: join(out, 'moonmix.png') });
// The real screen as well: the page alone shows neither the window buttons nor the glass of the Mac.
try {
  if (process.platform === 'darwin') execFileSync('/usr/sbin/screencapture', ['-x', join(out, 'bildschirm.png')], { timeout: 20_000 });
  else if (process.platform === 'win32') writeFileSync(join(out, 'bildschirm.png'), Buffer.from(await app.evaluate(async ({ desktopCapturer }) => (await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1920, height: 1080 } }))[0].thumbnail.toPNG().toString('base64')), 'base64'));
} catch (e) { console.log(`No picture of the screen: ${e.message}`); }
const vocal = () => page.locator('.channel', { hasText: 'Vocal' }).innerText();
assert.match(await vocal(), /-1,5 dB/);
await page.click('[data-go=back]');
await page.waitForFunction(() => document.querySelector('#where').textContent === '3 / 4');
await page.click('[data-mark=mix]');
await page.waitForFunction(() => document.querySelector('#where').textContent === '3 / 4');
await page.click('[data-mark=raw]');
await page.waitForFunction(() => /-8 dB/.test([...document.querySelectorAll('.channel')].find((c) => c.textContent.includes('Vocal')).textContent));
await page.click('[data-go=last]');
await page.waitForFunction(() => document.querySelector('#where').textContent === '4 / 4');
await page.click('#save-state');
await page.fill('#save-name', 'Meine Version');
await page.press('#save-name', 'Enter');
await page.waitForSelector('#saved .on');
await page.click('[data-mark=raw]');
await page.waitForFunction(() => document.querySelector('#where').textContent === '0 / 4');
await page.fill('#text', 'Noch mal');
await page.press('#text', 'Enter');
await page.click('#lose-jump'); // Asks first, then goes to the saved state.
await page.waitForFunction(() => !document.querySelector('#stop').hidden);
await page.waitForFunction(() => document.querySelector('#stop').hidden);
assert.equal(await page.locator('#saved span').count(), 1);
await page.click('#save-preset');
await page.fill('#preset-name', 'Rock');
await page.press('#preset-name', 'Enter');
await page.click('#use-preset:not([disabled])');
await page.click('#use-go:not([disabled])');
await page.waitForSelector('text=Das Preset ist drauf');
// Dictating, with a recording in place of the microphone. The real model is downloaded for it.
if (process.platform === 'darwin') await app.evaluate(({ systemPreferences }) => { systemPreferences.askForMediaAccess = async () => true; });
await page.click('#mic');
await page.click('#speech-load');
await page.waitForSelector('#speech-progress:not([hidden])');
await page.screenshot({ path: join(out, 'diktieren-laden.png') });
await page.waitForFunction(() => /Fertig/.test(document.querySelector('#speech-note').textContent) || document.querySelector('#speech-note.bad'), undefined, { timeout: 600_000 });
await page.click('#speech-later');
await page.fill('#text', 'Bitte:');
await page.click('#mic');
await page.waitForSelector('#mic.live');
await page.waitForTimeout(6500); // One second of silence, then the sentence.
await page.screenshot({ path: join(out, 'diktieren.png') });
await page.click('#mic');
await page.waitForFunction(() => document.querySelector('#text').value !== 'Bitte:' || document.querySelector('#log .error'), undefined, { timeout: 120_000 });
assert.deepEqual(await page.locator('#log .error').allInnerTexts(), []);
assert.match(await page.inputValue('#text'), /^Bitte: Mach die Stimme etwas lauter und die Gitarren leiser/);
await page.click('#mic');
await page.click('#mic-drop');
await page.waitForSelector('#mic-drop', { state: 'hidden' });
await page.click('#open-settings');
await page.waitForFunction(() => document.querySelector('#mic-device').options.length > 1);
await page.click('#speech-remove');
await page.waitForSelector('#speech-remove', { state: 'hidden' });
await page.click('#settings .quiet[value=cancel]');
await page.fill('#text', '');
await page.click('#lang');
await page.waitForSelector('html[lang=en]');
await page.waitForTimeout(1500);
await page.screenshot({ path: join(out, 'moonmix-en.png') });
assert.deepEqual(problems, []);
await app.close();
console.log('App OK');
process.exit(0);

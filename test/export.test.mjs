// vivamark export: the page as the reviewer sees it, as one self-contained
// HTML file and as a PDF. The file inlines what it needs, removes what is on
// other hosts and refuses every request; it carries the theme and the review's
// notes; it opens offline from file:// looking as it should; on paper nothing
// is cut off; the reviewed file is never written; nothing leaves the machine.
// The tests that need a browser are skipped where no Chromium can be launched.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { parse } from 'parse5';
import { ELEMENT_NOTE, ROOT, TEXT_NOTE, api, makeWorld, openSession, runCli, sendNotes } from './helpers/harness.mjs';

const { EXPORT_CSP, EXPORT_SCHEMA, MARK_TOKENS, PAGE_THEMES, THEMES, markTokens, pdfPageCount } = await import(path.join(ROOT, 'dist', 'internal.js'));

const FIXTURE_DIR = path.join(ROOT, 'test', 'fixtures', 'export');
const NO_STATE = '/nonexistent/vivamark-export-should-not-be-created';
const env = { ...process.env, VIVAMARK_STATE_DIR: NO_STATE, XDG_CONFIG_HOME: '/nonexistent/vivamark-export-config', VIVAMARK_THEME: '' };

let dir;
let chromium;
let browser;
let launchError;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vivamark-export-test-'));
  try {
    ({ chromium } = await import('playwright-core'));
    browser = await chromium.launch({ headless: true, executablePath: process.env.VIVAMARK_CHROME || undefined });
  } catch (err) {
    launchError = err;
  }
});

after(async () => {
  await browser?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function skipWithoutBrowser(t) {
  if (browser) return false;
  t.skip(`Chromium is not available (${launchError?.message.split('\n')[0] ?? 'playwright-core not installed'})`);
  return true;
}

const sha = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** A copy of the fixture folder, so a test may change it. */
function fixtureCopy() {
  const to = fs.mkdtempSync(path.join(dir, 'page-'));
  fs.cpSync(FIXTURE_DIR, to, { recursive: true });
  return path.join(to, 'page.html');
}

async function exportJson(args, e = env, cwd = dir) {
  const r = await runCli(['export', ...args, '--json'], e, { timeoutMs: 90_000, cwd });
  assert.equal(r.code, 0, `export failed (${r.code}): ${r.stderr}`);
  return JSON.parse(r.stdout);
}

/** Every element of a parse5 tree. */
function elements(node, out = []) {
  for (const c of node.childNodes ?? []) {
    if (c.tagName) {
      out.push(c);
      elements(c, out);
    }
  }
  return out;
}
const attrOf = (el, name) => el.attrs.find((a) => a.name === name)?.value;

test('export --html writes one file that holds everything it needs and asks for nothing', async () => {
  const page = fixtureCopy();
  const out = path.join(dir, 'fixture.export.html');
  const r = await exportJson([page, '--html', '-o', out, '--theme', 'gumdrop']);
  assert.equal(r.schema, EXPORT_SCHEMA);
  assert.equal(r.html.path, out);
  assert.equal(r.pdf, null);
  assert.deepEqual([...r.inlined].sort(), ['app.js', 'diagram.svg', 'stripe.svg', 'style.css']);
  assert.deepEqual([...r.removed].sort(), ['https://example.com/remote.css', 'https://example.com/remote.png']);
  assert.deepEqual(r.missing, []);

  const html = fs.readFileSync(out, 'utf8');
  const els = elements(parse(html));
  // No reference to a file or a host is left: every resource is a data: URL.
  for (const el of els) {
    for (const name of ['src', 'srcset', 'poster', 'data', 'background']) {
      const v = attrOf(el, name);
      if (v !== undefined) assert.match(v, /^data:/, `<${el.tagName} ${name}="${v.slice(0, 60)}">`);
    }
    if (el.tagName === 'link') assert.doesNotMatch(attrOf(el, 'rel') ?? '', /stylesheet|preconnect|preload/, 'no linked stylesheet or hint is left');
  }
  for (const css of els.filter((e) => e.tagName === 'style').map((e) => e.childNodes.map((c) => c.value).join(''))) {
    for (const m of css.matchAll(/url\(\s*["']?([^"')]*)/g)) assert.match(m[1], /^(data:|#)/, `url(${m[1].slice(0, 60)}) in a stylesheet`);
  }
  assert.doesNotMatch(html, /\/_vivamark\//, 'nothing from the review server');
  // The remote references are gone: the URL stays only as a record on the element it was taken from.
  assert.doesNotMatch(html.replace(/ data-vivamark-export-removed="[^"]*"/g, ''), /https?:\/\/example\.com/, 'the remote references are gone');
  // A policy in the file refuses whatever is left.
  const csp = els.find((e) => e.tagName === 'meta' && (attrOf(e, 'http-equiv') ?? '').toLowerCase() === 'content-security-policy');
  assert.equal(attrOf(csp, 'content'), EXPORT_CSP);
  assert.match(EXPORT_CSP, /default-src 'none'/);
  // The local stylesheet, its image, the script and the image are inside.
  assert.match(html, /\.banner \{[^}]*url\("data:image\/svg\+xml;base64,/);
  assert.match(html, /exportScript = 'ran'/);
  assert.equal(attrOf(els.find((e) => attrOf(e, 'id') === 'diagram'), 'src').slice(0, 26), 'data:image/svg+xml;base64,');
  assert.equal(attrOf(els.find((e) => attrOf(e, 'id') === 'remote'), 'data-vivamark-export-removed'), 'https://example.com/remote.png');
  // The theme: its page tokens on :root and its faces inlined.
  assert.ok(html.includes(`--vivamark-bg:${PAGE_THEMES.gumdrop['--vivamark-bg']};`), 'the gumdrop background token');
  assert.match(html, /@font-face\{font-family:"vivamark Lexend";src:url\(data:font\/woff2;base64,/);
  // The page's own text is all there.
  for (const word of ['RIGHT EDGE END', 'END-OF-LINE-70', 'TABLE-END-2', 'The end of the page.']) assert.ok(html.includes(word), word);
});

test('export never writes the reviewed file, and refuses -o naming it', async () => {
  const page = fixtureCopy();
  const before = sha(page);
  const r = await runCli(['export', page, '--html', '-o', page], env);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /never writes the reviewed file/);
  const viaLink = path.join(path.dirname(page), 'link.html');
  fs.symlinkSync(page, viaLink);
  const r2 = await runCli(['export', page, '--html', '-o', viaLink], env);
  assert.equal(r2.code, 1, 'a link to the page is the page');
  await exportJson([page, '--html', '-o', path.join(dir, 'other.html')]);
  assert.equal(sha(page), before);
  assert.ok(!fs.existsSync(NO_STATE), 'a page with no review needs no state directory');
});

test('export: the default file name, the theme option and bad arguments', async () => {
  const page = fixtureCopy();
  const cwd = fs.mkdtempSync(path.join(dir, 'cwd-'));
  const r = await runCli(['export', page, '--json', '--theme', 'raster'], env, { cwd, timeoutMs: 90_000 });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.html.path, path.join(cwd, 'page.export.html'));
  assert.equal(out.theme, 'raster');
  const html = fs.readFileSync(out.html.path, 'utf8');
  assert.ok(html.includes(`--vivamark-bg:${PAGE_THEMES.raster['--vivamark-bg']};`));
  assert.match(html, /font-family:"vivamark Archivo"/);
  assert.doesNotMatch(html, /font-family:"vivamark Lexend"/, 'only the faces the theme uses');

  for (const [args, pattern] of [
    [['--theme', 'neon'], /--theme takes one of gumdrop/],
    [['--paper', 'a3'], /--paper takes a4 or letter/],
    [['--html', '--pdf', '-o', path.join(dir, 'x')], /-o names one file/],
  ]) {
    const bad = await runCli(['export', page, ...args], env);
    assert.equal(bad.code, 2, `${args.join(' ')}: ${bad.stderr}`);
    assert.match(bad.stderr, pattern);
  }
  const notPage = await runCli(['export', path.join(FIXTURE_DIR, 'style.css')], env);
  assert.equal(notPage.code, 2);
  const missing = await runCli(['export', path.join(dir, 'nope.html')], env);
  assert.equal(missing.code, 1);
});

test('export: VIVAMARK_THEME is the default theme, as for the review page', async () => {
  const page = fixtureCopy();
  const out = await exportJson([page, '-o', path.join(dir, 'env-theme.html')], { ...env, VIVAMARK_THEME: 'bauhaus' });
  assert.equal(out.theme, 'bauhaus');
  assert.ok(fs.readFileSync(out.html.path, 'utf8').includes(`--vivamark-bg:${PAGE_THEMES.bauhaus['--vivamark-bg']};`));
});

test('export: a Markdown file exports as the page vivamark renders from it', async () => {
  const out = await exportJson([path.join(ROOT, 'examples', 'plan.md'), '-o', path.join(dir, 'plan-md.html'), '--theme', 'riso']);
  const html = fs.readFileSync(out.html.path, 'utf8');
  assert.match(html, /<h1 data-vivamark-lines="1-1">/);
  assert.ok(html.includes(`--vivamark-bg:${PAGE_THEMES.riso['--vivamark-bg']};`));
  assert.match(html, /background: var\(--vivamark-bg, #ffffff\)/, 'the Markdown page reads the tokens');
});

test('every theme has its mark tokens for the export', () => {
  for (const t of THEMES) {
    const mk = markTokens(t.id);
    for (const name of MARK_TOKENS) assert.ok(mk[name], `${t.id}: ${name}`);
  }
  assert.notEqual(markTokens('gumdrop')['--mk-pin-bg'], markTokens('riso')['--mk-pin-bg']);
});

test('export draws the review: each note marked and numbered on the page, the notes listed after it', async () => {
  const world = makeWorld();
  try {
    const s = await openSession(world);
    const sent = await sendNotes(s, [ELEMENT_NOTE, TEXT_NOTE, { kind: 'page', comment: 'Overall this reads well.', anchor: null }]);
    assert.equal(sent.status, 201, sent.text);
    const ids = sent.json.notes.map((e) => e.note.id);
    const reply = await world.cli(['reply', world.page, '--note', ids[0], '--status', 'addressed', '-m', 'Split into steps 2a and 2b.']);
    assert.equal(reply.code, 0, reply.stderr);
    const agent = await world.cli(['note', 'add', world.page, '--target', '#step-3', '--text', 'I guessed this order.']);
    assert.equal(agent.code, 0, agent.stderr);
    const before = sha(world.page);

    const out = path.join(world.base, 'with-notes.html');
    const r = await world.cli(['export', world.page, '-o', out, '--theme', 'signal', '--json']);
    assert.equal(r.code, 0, r.stderr);
    const res = JSON.parse(r.stdout);
    assert.equal(res.notes, 3);
    assert.equal(res.agent_notes, 1);
    assert.deepEqual(res.marks, { drawn: 3, orphaned: 0 });
    const html = fs.readFileSync(out, 'utf8');
    const els = elements(parse(html));
    // The element note outlines its element, with its number beside it; Signal's pins say "Note".
    const step2 = els.find((e) => attrOf(e, 'id') === 'step-2');
    assert.equal(attrOf(step2, 'data-vivamark-export-mark'), 'sent');
    const pins = els.filter((e) => e.tagName === 'vivamark-pin');
    const pinText = (p) => p.childNodes.map((c) => c.value).join('');
    const pin1 = pins.find((p) => pinText(p) === 'Note 1' && p.parentNode === step2);
    assert.ok(pin1, 'pin 1 inside the noted element');
    assert.equal(attrOf(pin1, 'data-style'), 'done', 'an addressed note has the done pin');
    // The text note highlights exactly its quote.
    const marks = els.filter((e) => e.tagName === 'vivamark-mark');
    assert.equal(marks.map((m) => m.childNodes.map((c) => c.value).join('')).join(''), 'Director or Attestor');
    assert.ok(pins.some((p) => pinText(p) === 'Note 2'), 'pin 2 after the quote');
    // The agent's note, in its own style.
    const step3 = els.find((e) => attrOf(e, 'id') === 'step-3');
    assert.equal(attrOf(step3, 'data-vivamark-export-mark'), 'agent');
    assert.ok(pins.some((p) => pinText(p) === 'Note A1' && attrOf(p, 'data-style') === 'agent'));
    // The notes, the reply and the statuses, listed after the page.
    const section = els.find((e) => attrOf(e, 'id') === 'vivamark-export-notes');
    assert.ok(section);
    const text = html.slice(html.indexOf('id="vivamark-export-notes"'));
    for (const words of [ELEMENT_NOTE.comment, TEXT_NOTE.comment, 'Overall this reads well.', 'Split into steps 2a and 2b.', 'I guessed this order.', 'Addressed', 'The whole page', '“Director or Attestor”']) {
      assert.ok(text.includes(words), words);
    }
    assert.equal(sha(world.page), before, 'the reviewed file is untouched');

    // --no-notes: the page alone.
    const bare = path.join(world.base, 'no-notes.html');
    const r2 = await world.cli(['export', world.page, '-o', bare, '--no-notes', '--json']);
    assert.equal(r2.code, 0, r2.stderr);
    const plainEls = elements(parse(fs.readFileSync(bare, 'utf8')));
    assert.deepEqual(plainEls.filter((e) => e.tagName.startsWith('vivamark-') || attrOf(e, 'data-vivamark-export-mark') !== undefined || attrOf(e, 'id') === 'vivamark-export-notes'), []);
  } finally {
    await world.cleanup();
  }
});

test('a note whose place is gone is listed, not drawn', async () => {
  const world = makeWorld();
  try {
    const s = await openSession(world);
    const sent = await sendNotes(s, [ELEMENT_NOTE]);
    assert.equal(sent.status, 201, sent.text);
    // The noted step is deleted from the page.
    fs.writeFileSync(world.page, fs.readFileSync(world.page, 'utf8').replace(/<li id="step-2">[\s\S]*?<\/li>/, ''));
    const view = await api(s.port, 'GET', `/api/s/${s.id}`, { token: s.token });
    assert.equal(view.json.notes[0].note.anchor.state, 'orphaned');
    const out = path.join(world.base, 'orphan.html');
    const r = await world.cli(['export', world.page, '-o', out, '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).marks, { drawn: 0, orphaned: 1 });
    const html = fs.readFileSync(out, 'utf8');
    assert.deepEqual(elements(parse(html)).filter((e) => attrOf(e, 'data-vivamark-export-mark') !== undefined || e.tagName === 'vivamark-mark'), []);
    assert.ok(html.includes(ELEMENT_NOTE.comment), 'still listed');
  } finally {
    await world.cleanup();
  }
});

test('the exported file opens from file:// with the network off, looks themed, and makes no request', async (t) => {
  if (skipWithoutBrowser(t)) return;
  const page = fixtureCopy();
  const out = path.join(dir, 'offline.html');
  await exportJson([page, '-o', out, '--theme', 'gumdrop']);
  // Opened from a folder of its own: nothing beside it to fall back on.
  const alone = path.join(fs.mkdtempSync(path.join(dir, 'alone-')), 'offline.html');
  fs.copyFileSync(out, alone);
  const context = await browser.newContext({ offline: true, viewport: { width: 1100, height: 900 } });
  try {
    const p = await context.newPage();
    const requests = [];
    p.on('request', (req) => requests.push(req.url()));
    const failed = [];
    p.on('requestfailed', (req) => failed.push(req.url()));
    await p.goto(pathToFileURL(alone).href, { waitUntil: 'load' });
    await p.evaluate(() => document.fonts.ready);
    const state = await p.evaluate(() => ({
      script: document.documentElement.dataset.exportScript ?? null,
      bg: getComputedStyle(document.body).backgroundColor,
      font: document.fonts.check('16px "vivamark Lexend"'),
      fontFamily: getComputedStyle(document.body).fontFamily,
      diagram: document.getElementById('diagram').naturalWidth,
      banner: getComputedStyle(document.querySelector('.banner')).backgroundImage.slice(0, 30),
    }));
    const others = requests.filter((u) => !u.startsWith('data:') && u !== pathToFileURL(alone).href);
    assert.deepEqual(others, [], 'no request beyond the file itself');
    assert.deepEqual(failed.filter((u) => !u.startsWith('data:')), []);
    assert.equal(state.script, 'ran', 'the inlined script runs');
    assert.equal(state.bg, 'rgb(255, 246, 233)', "gumdrop's background");
    assert.ok(state.font, 'the theme face is loaded from inside the file');
    assert.match(state.fontFamily, /vivamark Lexend/);
    assert.equal(state.diagram, 900, 'the inlined image draws');
    assert.match(state.banner, /^url\("data:image\/svg\+xml/);
  } finally {
    await context.close();
  }
});

test('on paper nothing is cut off: code wraps, figures, images and tables fit the sheet', async (t) => {
  if (skipWithoutBrowser(t)) return;
  const page = fixtureCopy();
  const out = path.join(dir, 'print.html');
  await exportJson([page, '-o', out]);
  // A4 is 794 CSS pixels wide; the export prints edge to edge.
  const context = await browser.newContext({ offline: true, viewport: { width: 794, height: 1123 } });
  try {
    const p = await context.newPage();
    await p.goto(pathToFileURL(out).href, { waitUntil: 'load' });
    const measure = () =>
      p.evaluate(() => {
        const width = document.documentElement.clientWidth;
        const over = [];
        for (const el of document.querySelectorAll('pre, svg, img, table, figure, .viz')) {
          const r = el.getBoundingClientRect();
          if (r.right > width + 1) over.push(`${el.tagName}#${el.id} ends at ${Math.round(r.right)} of ${width}`);
          if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== 'visible') over.push(`${el.tagName}#${el.id} scrolls`);
          if (el.tagName === 'PRE' && el.scrollWidth > el.clientWidth + 1) over.push(`pre#${el.id} is ${el.scrollWidth} wide in ${el.clientWidth}`);
        }
        return { over, sideways: document.documentElement.scrollWidth > width + 1 };
      });
    const screen = await measure();
    assert.ok(screen.over.length > 0, 'on screen at this width the page does scroll: the check can fail');
    await p.emulateMedia({ media: 'print' });
    const paper = await measure();
    assert.deepEqual(paper.over, []);
    assert.equal(paper.sideways, false);
  } finally {
    await context.close();
  }
});

test('export --pdf prints the page with a browser already on the machine', async (t) => {
  if (skipWithoutBrowser(t)) return;
  const page = fixtureCopy();
  const out = path.join(dir, 'fixture.pdf');
  const r = await exportJson([page, '--pdf', '-o', out]);
  assert.equal(r.html, null);
  assert.equal(r.pdf.path, out);
  assert.equal(r.pdf.paper, 'a4');
  const pdf = fs.readFileSync(out);
  assert.equal(pdf.subarray(0, 5).toString('latin1'), '%PDF-');
  assert.ok(r.pdf.pages >= 2, `a long page takes more than one sheet (${r.pdf.pages})`);
  assert.equal(pdfPageCount(pdf), r.pdf.pages);
  // A4: 595 x 842 points.
  assert.match(pdf.toString('latin1'), /\/MediaBox\s*\[\s*0 0 595(\.\d+)? 841(\.\d+)?|\/MediaBox\s*\[\s*0 0 595(\.\d+)? 842/);
  // Both at once, and Letter paper.
  const both = await exportJson([page, '--html', '--pdf', '--paper', 'letter'], env, fs.mkdtempSync(path.join(dir, 'both-')));
  try {
    assert.equal(path.basename(both.html.path), 'page.export.html');
    assert.equal(path.basename(both.pdf.path), 'page.export.pdf');
    assert.ok(fs.existsSync(both.html.path) && fs.existsSync(both.pdf.path));
    assert.match(fs.readFileSync(both.pdf.path).toString('latin1'), /\/MediaBox\s*\[\s*0 0 612 792/);
  } finally {
    fs.rmSync(both.html.path, { force: true });
    fs.rmSync(both.pdf.path, { force: true });
  }
});

test('export --pdf without a browser says so and writes nothing', async () => {
  const page = fixtureCopy();
  const out = path.join(dir, 'no-browser.pdf');
  const r = await runCli(['export', page, '--pdf', '-o', out], { ...env, VIVAMARK_CHROME: '', PATH: '/nonexistent' });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /no Chrome or Chromium found/);
  assert.ok(!fs.existsSync(out));
});

test('export with a review makes no outbound connection', async (t) => {
  const world = makeWorld({ guardEgress: true });
  try {
    const s = await openSession(world);
    await sendNotes(s, [ELEMENT_NOTE]);
    const args = ['export', world.page, '-o', path.join(world.base, 'egress.html')];
    const r = await world.cli(args);
    assert.equal(r.code, 0, r.stderr);
    if (browser) {
      const r2 = await world.cli(['export', world.page, '--pdf', '-o', path.join(world.base, 'egress.pdf')], { timeoutMs: 90_000 });
      assert.equal(r2.code, 0, r2.stderr);
    } else t.diagnostic('no browser: the PDF half is not run');
    assert.deepEqual(world.egress(), []);
  } finally {
    await world.cleanup();
  }
});

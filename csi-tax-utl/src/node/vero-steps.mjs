// The OmaVero fetch steps, run by vero-session.mjs in the one kept-open
// browser: read-only, everything of a year into an out dir:
//   pdf/<n>.pdf       decisions and letters (inbox + archive), renamed by do_vero_file
//   msg/<n>.txt       messages (HTML only in OmaVero, saved as text)
//   csv/<name>.csv    paid taxes and refunds (UTF-16LE, TAB, full history)
//   pages/<key>.txt   front page, balance table pages, tasks (for the report)
//   manifest.tsv      one row per file, MANIFEST_COLUMNS of vero-lib.mjs
// It never types into the login, never clicks a label of cnf forbidden_clicks
// (the session also aborts every PUT / PATCH / DELETE). Each step starts from
// the front page, so a step that fails leaves the next one a known page; a
// failed step logs a label-only probe (role, name, visible), the click log
// and what covers the page, no page data, and the run goes on with the next
// step (home() FAILs a step that cannot get back to the front page); the
// last line, STEPS, gives every step's status.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import {
  arrivalDate, clickLog, dueDate, inYear, isPdf,
  manifestRow, MANIFEST_COLUMNS, driveCategory,
} from './vero-lib.mjs';
import { CLICKABLE, clickControl, clickEl, describeMatches, findControl, pageState, retrieveDoc, viewShape } from './vero-click.mjs';

// One run's settings and results; set by runFetch, read by the steps.
let BASE, YEAR, OUT, UI, rows, log;
// RECORD: write each view's shape to OUT/shapes/ (the request's record flag;
// labels and structure only, see viewShape). STEP: the step running now.
let RECORD = false, STEP = '', SHAPES = 0;

// shape: record the view now, as OUT/shapes/NN-<step>-<what>.json (0600).
async function shape(page, what) {
  if (!RECORD) return;
  const keep = [...Object.values(UI.tabs), ...Object.values(UI.links), ...UI.forbidden_clicks];
  const s = await viewShape(page, keep).catch((e) => ({ error: e.message.split('\n')[0] }));
  const dir = join(OUT, 'shapes');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  SHAPES++;
  writeFileSync(join(dir, `${String(SHAPES).padStart(2, '0')}-${STEP}-${what}.json`), JSON.stringify(s, null, 1), { mode: 0o600 });
}

function sha256(buf) { return createHash('sha256').update(buf).digest('hex'); }

function save(sub, name, buf) {
  const dir = join(OUT, sub);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = join(dir, name);
  writeFileSync(p, buf, { mode: 0o600 });
  return `${sub}/${name}`;
}

// click: the control with this label (vero-click.mjs: exact role name,
// chevron-tolerant role name, then exact visible text); forbidden labels
// are refused before any lookup.
async function click(page, name, opts = {}) {
  return clickControl(page, name, UI.forbidden_clicks, opts.timeoutMs || 30000, { busy: UI.selectors.busy, ...opts });
}

// DEPTH: the history entries the run's own clicks made since it last stood
// on the front page; home() goes back at most that far (run 12).
let DEPTH = 0;
// FRONT_URL: the URL stepFront stood on; home() goes there first (same
// host only) before any back step (dispatch c-002 680943a3).
let FRONT_URL = null;
const sameHost = (url) => { try { return new URL(url).host === new URL(BASE).host; } catch { return false; } };

// counted: run a click; a URL change is one more own history entry.
async function counted(page, fn) {
  const before = page.url();
  const r = await fn();
  if (page.url() !== before) DEPTH++;
  return r;
}

// changedText: the main text once it differs from `before` and holds still
// for 500 ms, or null after ms (run 12: the text read right after the click
// was still the front page).
async function changedText(page, before, ms = 15000) {
  const end = Date.now() + ms;
  let last = null;
  while (Date.now() < end) {
    const t = await mainText(page).catch(() => '');
    if (sha256(t) !== before && t === last) return t;
    last = sha256(t) !== before ? t : null;
    await page.waitForTimeout(500);
  }
  return null;
}

// quiet: the main text once it held still for holdMs, or null after ms.
// OmaVero swaps a view in late: the old view stays for seconds after the
// click returned (run 2026-12-01 18:25 local: front.txt was the tasks view,
// tasks.txt the front view).
async function quiet(page, holdMs = 1500, ms = 30000) {
  const end = Date.now() + ms;
  let last = null, since = Date.now();
  while (Date.now() < end) {
    const t = await mainText(page).catch(() => '');
    if (t !== last) { last = t; since = Date.now(); } else if (Date.now() - since >= holdMs) return t;
    await page.waitForTimeout(250);
  }
  return null;
}

// go: click a link that must open another view; OK only when the main text
// changed (and settled) within 15 s; returns that text.
async function go(page, name) {
  const before = sha256(await mainText(page).catch(() => ''));
  await counted(page, () => click(page, name));
  const t = await changedText(page, before);
  await shape(page, `after-${name.replace(/[^\p{L}\p{N}]+/gu, '_')}`);
  if (t === null) throw new Error(`clicked "${name}" but the page did not change in 15 s`);
  return t;
}

async function mainText(page) {
  return page.locator(UI.selectors.main).first().innerText();
}

// livePage: the tab a run drives (run 11: the session's own tab was closed
// during the login, the window stayed open). The newest open tab showing
// the logged-in text, else the newest open tab on the OmaVero host, else
// the newest open tab, else ONE new tab in the same window and profile.
// Never a new window. The session's tab is only the first choice.
let LIVE = null;
export async function livePage(ctx, page, ui, base) {
  const open = [page, ...ctx.pages().slice().reverse()].filter((p) => p && !p.isClosed());
  for (const p of open) if (await p.getByText(ui.logged_in_text).first().isVisible().catch(() => false)) return p;
  const host = (() => { try { return new URL(base).host; } catch { return ''; } })();
  return open.find((p) => host && p.url().includes(host)) ?? open[0] ?? ctx.newPage();
}

// waitForLogin: at once when a tab of the window is still logged in; else
// the owner logs in in the window, in any of its tabs, within loginS seconds.
export async function waitForLogin(page, ui, loginS, logFn, base = '') {
  const ctx = page.context();
  LIVE = await livePage(ctx, page, ui, base);
  const on = (p) => p.getByText(ui.logged_in_text).first().isVisible().catch(() => false);
  if (await on(LIVE)) { logFn(`logged in (session kept)${LIVE === page ? '' : ', in another tab of the window'}`); return; }
  logFn(`waiting up to ${loginS}s for the owner to log in in the browser window`);
  const end = Date.now() + loginS * 1000;
  for (;;) {
    for (const p of ctx.pages().slice().reverse()) {
      if (!p.isClosed() && await on(p)) { LIVE = p; logFn(`logged in${p === page ? '' : ' (in another tab of the window)'}`); return; }
    }
    if (Date.now() > end) throw new Error(`no tab of the window logged in within ${loginS}s`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

// home: back to the front page; every step starts here. It clicks the
// front tab, unless that tab is already the selected one (a second click
// only reloads the view and the busy layer redraws the tab bar, run 7);
// a view without the tab FAILs the step: no history back and no reload of
// the start URL (run 10: going back left OmaVero for the login pages).
async function home(page) {
  // never a start-URL reload, and back in history only over the run's own
  // clicks, each step checked to stay on the OmaVero host (run 10 went back
  // past OmaVero into the bank login chain and ended the login).
  // a clicked tab: wait for its view to come in, or the step reads the
  // view it left (run 2026-12-01 18:25 local: stepFront saved the tasks view)
  const tab = async () => {
    const before = sha256(await mainText(page).catch(() => ''));
    const how = await click(page, UI.tabs.front, { skipSelected: true, timeoutMs: 5000 }).catch(() => null);
    if (!how) return false;
    if (how !== 'selected') await changedText(page, before, 5000);
    await quiet(page);
    return true;
  };
  if (await tab()) { DEPTH = 0; return; }
  if (FRONT_URL && sameHost(FRONT_URL)) {
    await page.goto(FRONT_URL).catch(() => {});
    await page.waitForLoadState('networkidle').catch(() => {});
    if (sameHost(page.url()) && await tab()) { DEPTH = 0; return; }
    DEPTH++; // the goto is one more own history entry to go back over
  }
  while (DEPTH > 0) {
    await page.goBack().catch(() => {});
    DEPTH--;
    await page.waitForLoadState('networkidle').catch(() => {});
    if (!sameHost(page.url())) {
      await page.goForward().catch(() => {});
      throw new Error('front tab not found: going back would leave OmaVero, stopped');
    }
    if (await tab()) { DEPTH = 0; return; }
  }
  throw new Error('front tab not on this page and no own click left to go back over');
}

// dialogs: for a failed step, what may cover the page: visible dialogs,
// modals and fixed full-size layers, as tag / role / class / first 60 chars.
async function dialogs(page) {
  return page.evaluate(() => [...document.querySelectorAll('[role=dialog], [role=alertdialog], dialog, [aria-modal=true], .modal, body *')]
    .filter((e) => { if (!(e.offsetWidth || e.offsetHeight)) return false;
      const cs = getComputedStyle(e);
      return e.matches('[role=dialog], [role=alertdialog], dialog, [aria-modal=true], .modal')
        || ((cs.position === 'fixed' || cs.position === 'absolute') && e.offsetWidth >= innerWidth * 0.8 && e.offsetHeight >= innerHeight * 0.8); })
    .slice(0, 10).map((e) => ({ tag: e.tagName.toLowerCase(), role: e.getAttribute('role') || '', cls: String(e.className).slice(0, 60),
      text: (e.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 60),
      box: [e.offsetWidth, e.offsetHeight], opacity: getComputedStyle(e).opacity, pe: getComputedStyle(e).pointerEvents })))
    .catch((e) => [`dialogs failed: ${e.message}`]);
}

// probe: for a failed step, the controls whose text holds a cnf label, as
// role / tag / name / visible: enough to fix a lookup, no page data.
async function probe(page) {
  const labels = [...Object.values(UI.tabs), ...Object.values(UI.links)];
  return page.evaluate((ls) => [...document.querySelectorAll('a, button, [role], [onclick], [tabindex]')]
    .map((e) => ({ tag: e.tagName.toLowerCase(), role: e.getAttribute('role') || '', href: e.hasAttribute('href'),
      name: (e.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 60), visible: !!(e.offsetWidth || e.offsetHeight) }))
    .filter((c) => ls.some((l) => c.name.includes(l))).slice(0, 40), labels).catch((e) => [`probe failed: ${e.message}`]);
}

async function rowCells(link) {
  return link.locator('xpath=ancestor::tr[1]/td').allInnerTexts();
}

// RETRIEVE_MS: how long a row link may take to hand over its document.
let RETRIEVE_MS = 30000;

// pdfRows: every row link of a decisions list whose arrival date is in YEAR.
// A list with no row at all is a failure (run 5 said OK with 0 rows). A row
// whose document does not open is logged and the next rows still run; the
// step then FAILs with the count (run 2026-12-01 15:33Z: one row lost the
// whole inbox).
async function pdfRows(ctx, page, links, source) {
  await links.first().waitFor({ timeout: 15000 }).catch(() => { throw new Error(`no ${source} rows found`); });
  const n = await links.count();
  let missed = 0;
  for (let i = 0; i < n; i++) {
    const link = links.nth(i);
    // a list still redrawing after the last row has no cells to read yet:
    // wait for the row, or it would pass as a row of another year
    const there = await link.waitFor({ state: 'attached', timeout: RETRIEVE_MS }).then(() => true, () => false);
    if (!there) { missed++; log(`MISS ${source} row ${i + 1}: not on the page within ${RETRIEVE_MS} ms`); continue; }
    const td = await rowCells(link);
    const arrival = arrivalDate(td[0] ?? '');
    if (!inYear(arrival, YEAR)) continue;
    // the list redrawn after the last row: click only once it holds still
    // (run 2026-12-01 18:25 local: every even row MISS after a DOM click)
    await quiet(page, 1000, RETRIEVE_MS);
    const info = {};
    const buf = await retrieveDoc(ctx, page, link, UI.forbidden_clicks, UI.selectors.retrieve_url, RETRIEVE_MS, info)
      .catch((e) => { missed++; log(`MISS ${source} row ${i + 1}: ${e.message.split('\n')[0]}`); return null; });
    if (!buf) continue;
    log(`GOT ${source} row ${i + 1} (click: ${info.how})`);
    if (!isPdf(buf)) { log(`not a PDF, skipped: ${source} row ${i + 1}`); continue; }
    const sum = sha256(buf);
    if (rows.some((r) => r.sha256 === sum)) continue;
    const type = (td[1] ?? '').trim();
    rows.push({ arrival_date: arrival, kind: 'document', type, tax_type: td[2], period: td[3],
      file: save('pdf', `${sum.slice(0, 16)}.pdf`, buf), sha256: sum,
      due_date: dueDate(td.join(' ')), category: driveCategory('document', type) });
  }
  if (missed) throw new Error(`${missed} of ${n} ${source} row(s) not fetched (MISS lines)`);
}

async function stepFront(ctx, page) {
  await home(page);
  if (sameHost(page.url())) FRONT_URL = page.url();
  await shape(page, 'front');
  save('pages', 'front.txt', await mainText(page));
}

async function stepBalance(ctx, page) {
  await home(page);
  let text = await go(page, UI.links.balance);
  for (let n = 1; n <= 50; n++) {
    save('pages', `balance-${n}.txt`, text);
    const next = await findControl(page, UI.links.next_page, UI.forbidden_clicks, 3000).catch(() => null);
    if (!next || !(await next.isEnabled())) break;
    await counted(page, () => clickEl(next, 5000, UI.forbidden_clicks));
    // the last page: 'next' changes nothing (run 12 saved 48 copies)
    text = await changedText(page, sha256(text), 10000);
    if (text === null) break;
  }
}

async function stepInbox(ctx, page) {
  await home(page);
  await counted(page, () => click(page, UI.tabs.contact));
  await go(page, UI.links.decisions);
  await pdfRows(ctx, page, page.locator(UI.selectors.inbox_row_link), 'inbox');
}

async function stepArchive(ctx, page) {
  await home(page);
  await counted(page, () => click(page, UI.tabs.contact));
  await go(page, UI.links.decisions);
  await go(page, UI.links.archive);
  const inputs = page.locator(UI.selectors.archive_date_inputs);
  await inputs.nth(0).fill(`1.1.${YEAR}`);
  await inputs.nth(1).fill(`31.12.${YEAR}`);
  await counted(page, () => click(page, UI.links.archive_search));
  const rx = new RegExp(UI.selectors.archive_row_link_text, 'i');
  await pdfRows(ctx, page, page.locator(`${UI.selectors.main} a`).filter({ hasText: rx }), 'archive');
}

// messageRows: the messages list, reached from the front page by its tabs
// (never a history back: run 2026-12-01 16:34Z went back from a message to
// a shorter list, and link 8 of the first count was past its end); one row
// per message, the innermost rows that hold a link and 3 or more cells (run
// 2026-12-01 18:25 local: a 1-cell layout row, link "Kaikki toiminnot",
// was taken for a message and the count went from 17 to 5).
async function messageRows(page) {
  await home(page);
  await counted(page, () => click(page, UI.tabs.contact));
  await go(page, UI.links.messages);
  return page.locator(`${UI.selectors.main} tr:not(:has(tr)):has(td:nth-of-type(3))`).filter({ has: page.locator('a') });
}

async function stepMessages(ctx, page) {
  let list = await messageRows(page);
  const n = await list.count();
  let away = false;
  for (let i = 0; i < n; i++) {
    if (away) { list = await messageRows(page); away = false; }
    const now = await list.count();
    if (i >= now) throw new Error(`the messages list has ${now} rows, ${n} at the start`);
    const link = list.nth(i).locator('a').first();
    const td = await rowCells(link);
    const arrival = arrivalDate(td.join(' '));
    if (!inYear(arrival, YEAR)) continue;
    const title = (await link.innerText()).trim();
    const before = sha256(await mainText(page).catch(() => ''));
    away = true;
    await counted(page, () => clickEl(link, 5000, UI.forbidden_clicks));
    const text = await changedText(page, before);
    if (text === null) throw new Error(`message row ${i + 1}: the page did not change in 15 s`);
    const sum = sha256(text);
    rows.push({ arrival_date: arrival, kind: 'message', type: title, file: save('msg', `${sum.slice(0, 16)}.txt`, text),
      sha256: sum, due_date: dueDate(text), category: 'msgs' });
  }
}

// csvLinks: each visible CSV link once. The label is often in a child
// <span>: a text match is taken up to its clickable ancestor, so the link
// and its own text are one element (run 2026-12-01 15:00Z: 2 links matched
// 4 times, 4 downloads in duplicate pairs, then a download timeout).
function csvLinks(page) {
  const name = UI.links.payments_csv;
  return page.getByRole('link', { name })
    .or(page.locator(UI.selectors.main).getByText(name, { exact: true }).locator(`xpath=ancestor-or-self::*[${CLICKABLE}][1]`))
    .filter({ visible: true });
}

async function stepPayments(ctx, page) {
  await home(page);
  await go(page, UI.links.payments);
  await findControl(page, UI.links.payments_csv, UI.forbidden_clicks);
  const links = csvLinks(page);
  const today = new Date().toISOString().slice(0, 10);
  // counted once (run 2026-12-01 18:25 local: 2 links on the page, yet the
  // count read again after the 2nd download led to a 3rd click, a timeout)
  const n = await links.count();
  for (let i = 0; i < n; i++) {
    const [dl] = await Promise.all([page.waitForEvent('download'), clickEl(links.nth(i), 5000, UI.forbidden_clicks)]);
    const p = join(OUT, 'csv', `payments-${i + 1}.csv`);
    mkdirSync(join(OUT, 'csv'), { recursive: true, mode: 0o700 });
    await dl.saveAs(p);
    chmodSync(p, 0o600);
    const sum = sha256(readFileSync(p));
    rows.push({ arrival_date: today, kind: 'payments', type: `Payments-table-${i + 1}`, ext: 'csv',
      file: `csv/payments-${i + 1}.csv`, sha256: sum, category: 'payments' });
  }
}

// stepTasks: OK only when the tasks tab changed the view (run 2026-12-01
// 17:56Z saved the front page as tasks.txt and said OK).
async function stepTasks(ctx, page) {
  await home(page);
  save('pages', 'tasks.txt', await go(page, UI.tabs.tasks));
}

// the labels each step clicks, for the diagnostics of the next steps
// when one fails (dispatch c-003 93d9a8d3: one failure tells more).
const STEP_TARGETS = {
  stepFront: ['front'], stepBalance: ['balance', 'next_page'], stepInbox: ['contact', 'decisions'],
  stepArchive: ['archive', 'archive_search'], stepMessages: ['contact', 'messages'],
  stepPayments: ['payments', 'payments_csv'], stepTasks: ['tasks'],
};
const label = (k) => UI.tabs[k] || UI.links[k];

// failureLog: what a failed step leaves for an offline fix: labels and
// shapes only, no page data.
async function failureLog(page, steps, idx, name, e) {
  log(`FAIL ${name}: ${e.message.split('\n')[0]}`);
  for (const l of clickLog(e.message)) log(`CLICKLOG ${name} ${l}`);
  if (e.label) log(`MATCHES ${name} ${e.label}: ${JSON.stringify(await describeMatches(page, e.label))}`);
  for (const [next] of steps.slice(idx + 1, idx + 3)) {
    for (const l of (STEP_TARGETS[next] || []).map(label)) {
      const m = await describeMatches(page, l);
      log(`NEXT ${next} ${l}: ${m.length ? JSON.stringify(m) : 'not on this page'}`);
    }
  }
  log(`DIALOGS ${name} ${JSON.stringify(await dialogs(page))}`);
  log(`PAGE ${name} at failure ${JSON.stringify(await pageState(page))}`);
  await shape(page, 'at-failure');
  log(`PROBE ${name} ${JSON.stringify(await probe(page))}`);
}

// runSteps: every step in order, each from the front page (home()); a
// failed step does not stop the next ones (the owner's tasks, csitea
// dc7c9c9a: stepTasks never ran after stepPayments failed). Returns the
// count of failed steps; the STEPS line gives each step's status.
async function runSteps(ctx, page, steps) {
  const status = [];
  for (const [idx, [name, step]] of steps.entries()) {
    // visibility and focus at every step (dispatch c-002 481b549c): a
    // background window draws no frames (run 9).
    STEP = name;
    log(`PAGE ${name} ${JSON.stringify(await pageState(page))}`);
    try {
      await step(ctx, page); log(`OK ${name}`); status.push(`${name}=OK`);
    } catch (e) {
      status.push(`${name}=FAIL`);
      await failureLog(page, steps, idx, name, e);
    }
  }
  log(`STEPS ${status.join(' ')}`);
  return status.filter((x) => x.endsWith('=FAIL')).length;
}

// runFetch: the steps in order on the session's page; writes manifest.tsv
// and returns 0, or 3 when a step failed.
export async function runFetch({ ctx, page, ui, base, year, out, logFn, record = false }) {
  RECORD = !!record; SHAPES = 0;
  BASE = base; YEAR = year; OUT = out; UI = ui; rows = []; log = logFn; DEPTH = 0; FRONT_URL = null; RETRIEVE_MS = 30000;
  if (LIVE && !LIVE.isClosed()) page = LIVE;
  else if (page.isClosed()) page = await livePage(ctx, page, ui, base);
  const steps = Object.entries({ stepFront, stepBalance, stepInbox, stepArchive, stepMessages, stepPayments, stepTasks });
  const failed = await runSteps(ctx, page, steps);
  writeFileSync(join(OUT, 'manifest.tsv'), [MANIFEST_COLUMNS.join('\t'), ...rows.map(manifestRow)].join('\n') + '\n', { mode: 0o600 });
  log(`${rows.length} file(s), ${failed} failed step(s); manifest ${join(OUT, 'manifest.tsv')}`);
  return failed ? 3 : 0;
}

// for vero-steps.tst.sh only: the steps on a local fixture.
export const _test = {
  init({ base, ui, out, logFn = () => {}, record = false, year = 2026, retrieveMs = 30000 }) { BASE = base; YEAR = year; RETRIEVE_MS = retrieveMs; UI = ui; OUT = out; rows = []; log = logFn; DEPTH = 0; FRONT_URL = null; RECORD = record; SHAPES = 0; STEP = 'test'; },
  stepFront, stepBalance, stepInbox, stepMessages, stepPayments, stepTasks, runSteps, rows: () => rows, home, depth: () => DEPTH, setDepth: (n) => { DEPTH = n; },
};

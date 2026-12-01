#!/usr/bin/env bash
#------------------------------------------------------------------------------
# Test suite for stepInbox, stepPayments, stepMessages, stepTasks and the step loop of
# src/node/vero-steps.mjs, and clickEl of vero-click.mjs, in a headless
# Playwright Firefox on a local fake OmaVero (ctx.route): no network.
# The live runs of 2026-12-01 (csitea dc7c9c9a) are the cases:
#   1. Two CSV links whose label sits in a child <span> (plus a hidden copy)
#      are clicked once each: 2 downloads, 2 rows (15:00Z: 4 downloads in
#      duplicate pairs, then a download timeout)
#   2. A failed payments step does not stop the run: stepTasks still saves
#      the tasks page, and the STEPS line gives every step's status
#   3. A control that leaves the page while its mouse click waits is not
#      DOM-clicked: clickEl returns 'gone' at once (15:28Z: the DOM click
#      waited 30 s for the decisions link)
#   4. stepMessages takes one link per row and gets back to the list by
#      its tabs: 3 messages of the year from 4 rows of 2 links each
#      (16:34Z: link 8 of the first count, past the end of a 3-row list)
#   5. An inbox row whose document never opens is logged (MISS) and the
#      other rows are still fetched; the step FAILs with the count
#      (15:33Z: one row stopped the whole run)
#   3b. A control only away for a while (its list redraws) is DOM-clicked
#      once it is back (17:56Z: 'gone' at once lost every second inbox row)
#   6. An inbox list that redraws after each opened row: every row fetched,
#      none read as a row of another year while the list is away
#   7. A tasks tab that does not change the view FAILs stepTasks (17:56Z:
#      tasks.txt was the front page, and the step said OK)
#   8. A tab whose view comes in late (1.5 s): stepFront saves the front
#      view and stepTasks the tasks view (18:25 local: front.txt was the
#      tasks view, tasks.txt the front view)
#   9. A CSV link drawn twice for a moment after a download: 2 downloads,
#      no 3rd click (18:25 local: 2 links, a 3rd click, a timeout)
#   10. A 1-cell layout row with a link and a date is no message (18:25
#      local: "Kaikki toiminnot" saved as a message, 17 rows then 5)
# Needs the module's playwright and its firefox build; without them it
# prints SKIP, which the fast tier counts as a failure.
#------------------------------------------------------------------------------
# test-timeout: 180
set -uo pipefail
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-${XDG_CACHE_HOME:-$HOME/.cache}/ms-playwright}"
source "$(dirname "$0")/vero-test-lib.inc.sh"

if [[ ! -d "$MOD_ROOT/node_modules/playwright" ]]; then
  echo "SKIP: no playwright in $MOD_ROOT/node_modules (npm ci)"; finish
fi

cat >"$T/site.html" <<'HTML'
<html><body>
<header><div role="tablist"><a role="tab" href="#front">Omat verolajit</a><a role="tab" href="#contact">Yhteydenpito</a><a role="tab" href="#tasks">Tehtävät</a></div></header>
<main id="m"></main>
<script>
const L = 'Lataa tiedostona (csv)';
function render() {
  if (window.SLOW && !window.NOW) { setTimeout(() => { window.NOW = 1; render(); window.NOW = 0; }, 1500); return; }
  const h = location.hash || '#front', m = document.getElementById('m');
  document.querySelectorAll('[role=tab]').forEach((t) => t.setAttribute('aria-selected', String(t.getAttribute('href') === h)));
  if (h === '#front') m.innerHTML = '<p>Etusivu</p><a href="#payments">Suoritetut maksut ja palautukset</a>';
  if (h === '#tasks') m.innerHTML = '<p>Tehtävälista</p>';
  if (h === '#contact') m.innerHTML = '<p>Yhteydenpito</p><a href="#messages">Avaa viestit</a><a href="#inbox">Avaa päätökset ja kirjeet</a>';
  if (h === '#inbox') m.innerHTML = '<p>Postilaatikko</p><table><tbody>' + [1, 2, 3].map((k) =>
    '<tr><td>' + k + '.10.2026</td><td>Päätös</td><td>Tulovero</td><td>2025</td><td><a data-linkid="Dc-f-' + k + '" href="'
    + (k === 2 && !window.WIPE ? '#inbox' : '/Retrieve/' + k) + '">Asiakirja ' + k + ' (pdf)</a></td></tr>').join('') + '</tbody></table>';
  if (h === '#inbox' && window.WIPE) m.querySelectorAll('a').forEach((a) => a.addEventListener('click', () => setTimeout(() => {
    m.innerHTML = '<p>Postilaatikko</p>'; setTimeout(render, 3000); }, 0)));
  if (h === '#messages') m.innerHTML = '<p>Viestit</p>' + (window.LAYOUT ? '<table><tr><td><a href="#all">Kaikki toiminnot</a> 2.11.2026</td></tr></table>' : '') + '<table><tbody>' + [[1, '2026'], [2, '2026'], [3, '2025'], [4, '2026']].map(([k, y]) =>
    '<tr><td>' + k + '.11.' + y + '</td><td><a href="#msg/' + k + '">Aihe ' + k + '</a></td><td><a href="#att/' + k + '">Liite</a></td></tr>').join('') + '</tbody></table>';
  if (h.startsWith('#msg/')) m.innerHTML = '<p>Viesti ' + h.split('/')[1] + '</p>';
  if (h.startsWith('#att/')) m.innerHTML = '<p>Liitesivu ' + h.split('/')[1] + '</p>';
  if (h === '#payments') m.innerHTML = '<p>Maksut</p>'
    + '<a href="/dl/1.csv"><span>' + L + '</span></a><a href="/dl/2.csv"><i></i><span>' + L + '</span></a>'
    + '<div style="display:none"><a href="/dl/9.csv"><span>' + L + '</span></a></div>';
  if (h === '#payments' && window.GHOST) m.querySelectorAll('a').forEach((a) => a.addEventListener('click', () => {
    const g = document.createElement('a'); g.href = '/dl/3.csv'; g.innerHTML = '<span>' + L + '</span>'; m.append(g);
    setTimeout(() => g.remove(), 3000); }));
  if (h === '#all') m.innerHTML = '<p>Kaikki toiminnot</p>';
}
window.onhashchange = render; render();
</script></body></html>
HTML

cat >"$T/run.mjs" <<JS
import { firefox } from '$MOD_ROOT/node_modules/playwright/index.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { _test as S } from '$MOD_ROOT/src/node/vero-steps.mjs';
import { clickEl } from '$MOD_ROOT/src/node/vero-click.mjs';
const cnf = JSON.parse(readFileSync('$MOD_ROOT/cnf/vero-ui.json', 'utf8'));
const ui = { ...cnf, tabs: { front: 'Omat verolajit', contact: 'Yhteydenpito', tasks: 'Tehtävät' } };
const B = 'https://omavero.test/';
const b = await firefox.launch({ headless: true });
const ctx = await b.newContext();
const hits = [];
await ctx.route('https://omavero.test/dl/**', (r) => { hits.push(new URL(r.request().url()).pathname);
  r.fulfill({ contentType: 'text/csv', headers: { 'Content-Disposition': 'attachment; filename=t.csv' }, body: 'csv ' + r.request().url() }); });
await ctx.route('https://omavero.test/Retrieve/**', (r) => r.fulfill({ contentType: 'application/pdf',
  headers: { 'Content-Disposition': 'attachment; filename=d.pdf' }, body: '%PDF-1.4 fixture ' + r.request().url() }));
await ctx.route('https://omavero.test/', (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: readFileSync('$T/site.html', 'utf8') }));
const page = await ctx.newPage();
const out = {};
// 1
S.init({ base: B, ui, out: '$T/o1' });
await page.goto(B + '#front');
await S.stepFront(null, page);
out.t1err = await S.stepPayments(null, page).then(() => '', (e) => e.message.split('\n')[0]);
out.t1hits = hits.join(',');
out.t1rows = S.rows().length;
out.t1shas = new Set(S.rows().map((r) => r.sha256)).size;
// 2
const lines = [];
S.init({ base: B, ui, out: '$T/o2', logFn: (l) => lines.push(l) });
await page.goto(B + '#front');
const boom = async () => { throw new Error('download timeout (planted)'); };
out.t2failed = await S.runSteps(null, page, [['stepFront', S.stepFront], ['stepPayments', boom], ['stepTasks', S.stepTasks]]);
out.t2steps = lines.filter((l) => l.startsWith('STEPS ')).join('|');
out.t2tasks = (() => { try { return readFileSync('$T/o2/pages/tasks.txt', 'utf8').trim(); } catch { return 'no tasks.txt'; } })();
// 3
await page.setContent('<div id="cover" style="position:fixed;inset:0;z-index:9"></div><button onclick="window.dom=1">Avaa</button>'
  + '<script>setTimeout(() => document.querySelector("button").remove(), 500)</script>');
const t3 = Date.now();
out.t3 = await clickEl(page.getByRole('button', { name: 'Avaa' }), 2000, null, 1000).catch((e) => e.message.split('\n')[0]);
out.t3ms = Date.now() - t3;
// 3b
await page.setContent('<div id="cover" style="position:fixed;inset:0;z-index:9"></div><div id="box"><button onclick="window.dom=1">Avaa</button></div>'
  + '<script>setTimeout(() => { const b = document.querySelector("button"); b.remove();'
  + ' setTimeout(() => document.getElementById("box").append(b), 3000); }, 500)</script>');
out.t3b = await clickEl(page.getByRole('button', { name: 'Avaa' }), 2000, null, 5000).catch((e) => e.message.split('\n')[0]);
out.t3bdom = await page.evaluate(() => window.dom === 1);
// 4
S.init({ base: B, ui, out: '$T/o4', year: 2026 });
await page.goto('about:blank');
await page.goto(B + '#front');
await S.stepFront(null, page);
out.t4err = await S.stepMessages(null, page).then(() => '', (e) => e.message.split('\n')[0]);
out.t4types = S.rows().map((r) => r.type).join('|');
out.t4texts = S.rows().map((r) => readFileSync('$T/o4/' + r.file, 'utf8').trim()).join('|');
// 5
const l5 = [];
S.init({ base: B, ui, out: '$T/o5', year: 2026, retrieveMs: 2000, logFn: (l) => l5.push(l) });
await page.goto(B + '#front');
await S.stepFront(null, page);
out.t5err = await S.stepInbox(ctx, page).then(() => '', (e) => e.message.split('\n')[0]);
out.t5rows = S.rows().length;
out.t5miss = l5.filter((l) => l.startsWith('MISS')).map((l) => l.replace(/ within .*/, '')).join('|');
// 6
const l6 = [];
S.init({ base: B, ui, out: '$T/o6', year: 2026, retrieveMs: 10000, logFn: (l) => l6.push(l) });
await page.goto('about:blank');
await page.goto(B + '#front');
await page.evaluate(() => { window.WIPE = 1; });
await S.stepFront(null, page);
out.t6err = await S.stepInbox(ctx, page).then(() => '', (e) => e.message.split('\n')[0]);
out.t6rows = S.rows().length;
out.t6miss = l6.filter((l) => l.startsWith('MISS')).length;
// 7
S.init({ base: B, ui, out: '$T/o7' });
await page.goto('about:blank');
await page.goto(B + '#front');
await page.evaluate(() => document.querySelector('a[href="#tasks"]').setAttribute('href', '#front'));
await S.stepFront(null, page);
out.t7err = await S.stepTasks(null, page).then(() => '', (e) => e.message.split('\n')[0]);
// 8
S.init({ base: B, ui, out: '$T/o8' });
await page.goto('about:blank');
await page.goto(B + '#tasks');
await page.evaluate(() => { window.SLOW = 1; });
await S.stepFront(null, page);
out.t8tasksErr = await S.stepTasks(null, page).then(() => '', (e) => e.message.split('\n')[0]);
const txt = (f) => { try { return readFileSync(f, 'utf8'); } catch { return 'none'; } };
out.t8front = /Etusivu/.test(txt('$T/o8/pages/front.txt')) && !/Tehtävälista/.test(txt('$T/o8/pages/front.txt'));
out.t8tasks = /Tehtävälista/.test(txt('$T/o8/pages/tasks.txt')) && !/Etusivu/.test(txt('$T/o8/pages/tasks.txt'));
// 9
hits.length = 0;
S.init({ base: B, ui, out: '$T/o9' });
await page.goto('about:blank');
await page.goto(B + '#front');
await page.evaluate(() => { window.GHOST = 1; });
await S.stepFront(null, page);
out.t9err = await S.stepPayments(null, page).then(() => '', (e) => e.message.split('\n')[0]);
out.t9hits = hits.join(',');
// 10
S.init({ base: B, ui, out: '$T/o10', year: 2026 });
await page.goto('about:blank');
await page.goto(B + '#front');
await page.evaluate(() => { window.LAYOUT = 1; });
await S.stepFront(null, page);
out.t10err = await S.stepMessages(null, page).then(() => '', (e) => e.message.split('\n')[0]);
out.t10types = S.rows().map((r) => r.type).join('|');
console.log(JSON.stringify(out));
await b.close();
JS
res=$(node "$T/run.mjs" 2>&1)
if ! jq -e . >/dev/null 2>&1 <<<"$res"; then
  grep -qiE "Executable doesn.t exist|npx playwright install" <<<"$res" && { echo "SKIP: no firefox build (npx playwright install firefox)"; finish; }
  fail "fixture run: $res"; finish
fi
v() { jq -r ".$1" <<<"$res"; }
[[ -z "$(v t1err)" && "$(v t1hits)" == "/dl/1.csv,/dl/2.csv" && "$(v t1rows)" == 2 && "$(v t1shas)" == 2 ]] \
  && pass "1. each CSV link clicked once: 2 downloads, 2 distinct rows" \
  || fail "1. err='$(v t1err)' hits=$(v t1hits) rows=$(v t1rows) shas=$(v t1shas)"
[[ "$(v t2failed)" == 1 && "$(v t2steps)" == "STEPS stepFront=OK stepPayments=FAIL stepTasks=OK" && "$(v t2tasks)" == "Tehtävälista" ]] \
  && pass "2. failed payments step: tasks still read, every step reported" \
  || fail "2. failed=$(v t2failed) steps='$(v t2steps)' tasks='$(v t2tasks)'"
[[ -z "$(v t4err)" && "$(v t4types)" == "Aihe 1|Aihe 2|Aihe 4" && "$(v t4texts)" == "Viesti 1|Viesti 2|Viesti 4" ]] \
  && pass "4. one link per message row, the list reached by its tabs: 3 messages" \
  || fail "4. err='$(v t4err)' types='$(v t4types)' texts='$(v t4texts)'"
[[ "$(v t5err)" == "1 of 3 inbox row(s) not fetched (MISS lines)" && "$(v t5rows)" == 2 && "$(v t5miss)" == 'MISS inbox row 2: no document opened for "Asiakirja 2 (pdf)"' ]] \
  && pass "5. an inbox row that opens nothing: logged, the other 2 rows fetched, step FAILs" \
  || fail "5. err='$(v t5err)' rows=$(v t5rows) miss='$(v t5miss)'"
[[ "$(v t3)" == gone && "$(v t3ms)" -lt 10000 ]] && pass "3. a control gone during its click is not DOM-clicked" || fail "3. $(v t3) in $(v t3ms) ms"
[[ "$(v t3b)" == dom-clicked && "$(v t3bdom)" == true ]] && pass "3b. a control back on the page in time is DOM-clicked" \
  || fail "3b. $(v t3b) dom=$(v t3bdom)"
[[ -z "$(v t6err)" && "$(v t6rows)" == 3 && "$(v t6miss)" == 0 ]] \
  && pass "6. an inbox list that redraws after each row: all 3 rows fetched" \
  || fail "6. err='$(v t6err)' rows=$(v t6rows) miss=$(v t6miss)"
[[ "$(v t7err)" == 'clicked "Tehtävät" but the page did not change in 15 s' ]] \
  && pass "7. a tasks tab that changes nothing FAILs stepTasks" || fail "7. err='$(v t7err)'"
[[ -z "$(v t8tasksErr)" && "$(v t8front)" == true && "$(v t8tasks)" == true ]] \
  && pass "8. a view that comes in late: front.txt is the front, tasks.txt the tasks" \
  || fail "8. err='$(v t8tasksErr)' front=$(v t8front) tasks=$(v t8tasks)"
[[ -z "$(v t9err)" && "$(v t9hits)" == "/dl/1.csv,/dl/2.csv" ]] \
  && pass "9. a CSV link drawn twice for a moment: 2 downloads, no 3rd click" \
  || fail "9. err='$(v t9err)' hits=$(v t9hits)"
[[ -z "$(v t10err)" && "$(v t10types)" == "Aihe 1|Aihe 2|Aihe 4" ]] \
  && pass "10. a 1-cell layout row is no message: 3 messages" \
  || fail "10. err='$(v t10err)' types='$(v t10types)'"
finish

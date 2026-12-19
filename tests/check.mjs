// cfb-scoreboard checks — run with `npm test` (CI) or `CHROME=/path/to/chrome node tests/check.mjs [--prev old.html] [--board-change] [--out dir]`
// Everything runs in DEMO mode (?demo) with the clock frozen, animations off and every network request blocked, so the
// output is deterministic. The baseline check renders the PREVIOUS index.html in the same browser and compares the
// 1920×1080 board pixel for pixel: the projector view must not change unless the commit says so ([board-change]).
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const PREV = opt('--prev', ''), OUT = opt('--out', path.join(here, 'out')), BOARD_CHANGE = args.includes('--board-change');
const INDEX = path.join(here, '..', 'index.html');
fs.mkdirSync(OUT, { recursive: true });

let failures = 0;
const ok = (cond, msg) => { if (cond) console.log('  ok   ' + msg); else { failures++; console.log('  FAIL ' + msg); } };
const same = (a, b) => a.length === b.length && a.equals(b);

// 1. the script parses
{
  const html = fs.readFileSync(INDEX, 'utf8');
  const m = /<script>\n([\s\S]*?)\n<\/script>/.exec(html);
  try { new vm.Script(m[1], { filename: 'index.html' }); ok(true, 'script parses'); } catch (e) { ok(false, 'script parses: ' + e.message); }
  ok(/<!-- cfb-scoreboard v\d/.test(html), 'version comment present');
}

const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, args: ['--no-sandbox'] });
const FROZEN = 1790000000000;   // a fixed instant: the demo fixture shifts its Saturday onto "today", so this keeps every date stable

const NOANIM = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent}';   // ::before too — the upset sweep lives there
async function load(page, file, hash) {   // the clock is PAUSED at FROZEN: nothing moves unless the test runs it forward
  await page.goto(pathToFileURL(file).href + '?demo' + (hash || ''));
  await page.addStyleTag({ content: NOANIM });
  await page.waitForTimeout(300); await page.clock.runFor(1500); await page.waitForTimeout(200);
}
async function open(ctx, file, hash, errors) {
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(String(e)));
  await page.route('**/*', r => (r.request().url().startsWith('file:') ? r.continue() : r.abort()));
  await page.clock.install({ time: FROZEN - 60000 });
  await page.clock.pauseAt(FROZEN);
  await load(page, file, hash);
  return page;
}
async function boardShot(page, file) { const buf = await page.screenshot({ path: file }); return buf; }
async function pixelDiff(a, b, outFile) {   // pixelmatch when it is installed (CI), else a byte comparison
  try {
    const { PNG } = await import('pngjs'); const { default: pixelmatch } = await import('pixelmatch');
    const A = PNG.sync.read(a), B = PNG.sync.read(b);
    if (A.width !== B.width || A.height !== B.height) return { n: -1 };
    const D = new PNG({ width: A.width, height: A.height });
    const n = pixelmatch(A.data, B.data, D.data, A.width, A.height, { threshold: 0.05 });
    if (n && outFile) fs.writeFileSync(outFile, PNG.sync.write(D));
    return { n };
  } catch (e) { return { n: same(a, b) ? 0 : -2 }; }
}

// 2. desktop board + game page
{
  console.log('desktop 1920×1080');
  const errors = [];
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  const page = await open(ctx, INDEX, '', errors);
  const cards = await page.locator('.card').count();
  ok(cards >= 1, 'default board shows the favorite\'s game(s): ' + cards);
  const status = v => page.evaluate(v => { document.getElementById('status').style.visibility = v; }, v);   // the countdown ticks when the test runs the clock
  await status('hidden'); const shotA = await boardShot(page, path.join(OUT, 'board-default.png')); await status('');
  ok((await page.evaluate(() => [document.body.scrollWidth, document.body.clientWidth]))[0] <= 1920, 'board has no horizontal overflow');

  // game page
  await page.locator('.card').first().click();
  await page.waitForTimeout(200); await page.clock.runFor(500); await page.waitForTimeout(100);
  ok(!(await page.evaluate(() => document.getElementById('gp').hidden)), 'clicking a tile opens the game page');
  const secs = await page.evaluate(() => [...document.querySelectorAll('#gp .gps')].map(s => s.className.replace('gps ', '')));
  ok(secs.includes('wp') && secs.includes('scor') && secs.includes('drv') && secs.includes('stats') && secs.includes('box'), 'live page has win prob, scoring, drives, team stats, box score: ' + secs.join(' '));
  ok(secs.includes('stand') && secs.includes('vid'), 'standings and highlights render');
  await page.waitForTimeout(300);
  const ssn = await page.evaluate(() => ({ teams: document.querySelectorAll('.ssnt').length, rows: document.querySelectorAll('.sst tr').length, me: document.querySelectorAll('.sst tr.me').length, wl: document.querySelectorAll('.sst tr.w, .sst tr.l').length, bye: document.querySelectorAll('.sst tr.bye').length, rec: document.querySelector('.ssnt .rec') && document.querySelector('.ssnt .rec').innerText }));
  ok(ssn.teams === 2 && ssn.me === 2 && ssn.wl >= 10 && ssn.bye >= 2, 'season schedules for both teams, this game highlighted, results and byes: ' + JSON.stringify(ssn));
  ok(/\d+-\d+/.test(ssn.rec || '') && /for \//.test(ssn.rec || ''), 'season summary line has record and points for/against: ' + ssn.rec);
  const ax = await page.evaluate(() => document.querySelector('.wp .ax') && document.querySelector('.wp .ax').innerText.replace(/\s+/g, ' '));
  ok(/Q1 Q2 Q3 Q4/.test(ax || ''), 'win probability axis is game time: ' + ax);
  ok((await page.locator('.wpo .mk').count()) > 0, 'scoring / turnover markers on the curve');
  const gpOverflow = await page.evaluate(() => { document.querySelectorAll('#gp details').forEach(d => d.open = true); const w = document.getElementById('gpw'); return [w.scrollWidth, w.clientWidth]; });
  ok(gpOverflow[0] <= gpOverflow[1], 'game page has no horizontal overflow with every table open');
  await page.screenshot({ path: path.join(OUT, 'game-live.png') });

  // scrub: hover, pin, arrows, rebuild survival, Now, Escape
  const cap = () => page.evaluate(() => ({ l: document.querySelector('.wp .capl').innerText, r: document.querySelector('.wp .capr').innerText, s: window.__cfb.scrub() }));
  const box = await page.locator('.wpc').boundingBox();
  const now = await cap();
  await page.mouse.move(box.x + box.width * .5, box.y + box.height * .5);
  const hov = await cap();
  ok(hov.s.hover != null && hov.l !== now.l, 'hover scrubs the history: ' + hov.l);
  await page.mouse.click(box.x + box.width * .25, box.y + box.height * .5);
  const pin = await cap();
  ok(pin.s.pin != null, 'click pins the cursor: ' + pin.l);
  await page.keyboard.press('ArrowLeft');
  const left = await cap();
  ok(left.s.pin !== pin.s.pin && left.s.hover == null, 'arrow key nudges the pinned cursor: ' + left.l);
  await page.evaluate(() => window.__cfb.rebuild());
  const after = await cap();
  ok(after.l === left.l && after.s.pin === left.s.pin, 'cursor survives a full rebuild of the page');
  await page.mouse.move(10, 10);
  ok((await cap()).l === left.l, 'leaving the chart returns to the pinned point');
  await page.keyboard.press('Escape');
  const esc = await cap();
  ok(esc.s.pin == null && esc.l === now.l && !(await page.evaluate(() => document.getElementById('gp').hidden)), 'Escape unpins first (page stays open)');
  await page.keyboard.press('Escape');
  ok(await page.evaluate(() => document.getElementById('gp').hidden), 'second Escape closes the page');
  await page.waitForTimeout(200);
  await status('hidden'); const shotB = await boardShot(page, path.join(OUT, 'board-after-page.png')); await status('');
  const d1 = await pixelDiff(shotA, shotB, path.join(OUT, 'diff-board-after-page.png'));
  ok(d1.n === 0, 'board is pixel-identical after closing the game page (' + d1.n + ' px differ)');

  // finals: recap + result card, OT axis, pregame
  await load(page, INDEX, '#g=404');
  const fsecs = await page.evaluate(() => [...document.querySelectorAll('#gp .gps')].map(s => s.className.replace('gps ', '')));
  ok(fsecs.includes('rcp'), 'a final has the recap / result card');
  const kv = await page.evaluate(() => document.querySelector('.rcp .kv') ? document.querySelector('.rcp .kv').innerText : '');
  ok(/Against the spread/i.test(kv) && /Total/i.test(kv), 'result against the line and the total render');
  await page.screenshot({ path: path.join(OUT, 'game-final.png') });
  await load(page, INDEX, '#g=406');
  ok(/OT/.test(await page.evaluate(() => document.querySelector('.wp .ax').innerText)), 'overtime gets its own axis segment');
  await load(page, INDEX, '#g=405');
  const psecs = await page.evaluate(() => [...document.querySelectorAll('#gp .gps')].map(s => s.className.replace('gps ', '')));
  ok(psecs.join(' ') === 'pre ssn', 'a scheduled game shows the preview and the season schedules only: ' + psecs.join(' '));
  ok((await page.locator('.ssnt').count()) === 2, 'a deep link (#g=) gets both seasons too');
  ok(/moneyline|line/i.test(await page.evaluate(() => document.querySelector('.gps.pre').innerText)), 'preview carries the line');

  // board guards: 12 cards, flash, stale, adaptive cadence
  await load(page, INDEX, '');
  await page.keyboard.press('p'); await page.locator('[data-act=tickall]').click(); await page.keyboard.press('Escape'); await page.waitForTimeout(200);
  ok((await page.locator('.card').count()) === 12, 'ticking every demo game gives 12 cards');
  ok((await page.locator('.card .wpf').count()) >= 5, 'live tiles carry a win probability');
  ok((await page.evaluate(() => window.__cfb.cadence())) === 15, 'adaptive cadence is 15 s with a late close game on the board');
  await page.evaluate(() => { window.__cfb.flash('401', 'home'); window.__cfb.fail(2); });
  ok((await page.locator('.card.flash').count()) === 1 && (await page.locator('.tm.scored').count()) === 1, 'a moved score flashes its tile');
  ok(await page.evaluate(() => document.body.classList.contains('stale')), 'two failed refreshes raise the stale guard');
  await page.screenshot({ path: path.join(OUT, 'board-12.png') });

  // settings link round-trip
  const link = await page.evaluate(() => window.__cfb.link());
  ok(/#s=[\w-]+$/.test(link), 'settings link is built');
  const ctx2 = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  const p2 = await ctx2.newPage(); await p2.route('**/*', r => (r.request().url().startsWith('file:') ? r.continue() : r.abort()));
  await p2.goto(pathToFileURL(INDEX).href + '?demo' + link.slice(link.indexOf('#'))); await p2.waitForTimeout(600);
  const got = await p2.evaluate(() => ({ msg: window.__cfb.linkMsg(), s: window.__cfb.settings(), hash: location.hash }));
  ok(/applied/i.test(got.msg) && got.hash === '' && got.s.favorites.length >= 1, 'settings link applies on a fresh browser and clears the hash');
  await ctx2.close();

  // v5.2: the season feed answers with one season type per request — the page asks for regular season AND postseason and
  // merges them. The network path runs here against a fixture in ESPN's shape (the route below answers the two requests).
  {
    await load(page, INDEX, '#g=405');
    const tid = await page.evaluate(() => document.querySelector('.gpt[data-team]').dataset.team);
    const fixture = tid => {
      const comp = (id, abbr, home, score, win, rec, conf) => Object.assign({ id: String(id), homeAway: home ? 'home' : 'away', team: { abbreviation: abbr, shortDisplayName: abbr + ' U', location: abbr }, curatedRank: { current: 99 } },
        score == null ? {} : { score: { value: score, displayValue: String(score) }, winner: win, record: [{ type: 'total', displayValue: rec }].concat(conf ? [{ type: 'vsconf', displayValue: conf }] : []) });
      const ev = (id, date, type, wk, done, mine, theirs, rec, conf, note) => ({ id: String(id), date, shortName: 'X', timeValid: true, week: { number: wk }, seasonType: { type },
        competitions: [{ neutralSite: type === 3, notes: note ? [{ headline: note }] : [], broadcasts: [{ media: { shortName: 'ESPN' } }],
          status: { type: { state: done ? 'post' : 'pre', completed: done, shortDetail: done ? 'Final' : '' } },
          competitors: [comp(tid, 'ME', true, done ? mine : null, mine > theirs, rec, conf), comp(9000 + +id, 'OP' + id, false, done ? theirs : null, theirs > mine)] }] });
      const team = { abbreviation: 'ME', displayName: 'Fixture Team', recordSummary: '9-4', standingSummary: '3rd in Test' };
      const weeks = [1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13];   // week 9 is the bye
      const regular = { season: { year: 2026, type: 3, displayName: '2026' }, team, events: weeks.map((wk, i) => ev(100 + wk, new Date(Date.UTC(2026, 8, 5 + (wk - 1) * 7, 20)).toISOString(), 2, wk, true, i % 3 ? 31 : 13, 20, (i + 1) + '-0', i > 3 ? '5-3' : '')) };
      const post = { season: { year: 2026, type: 3, displayName: '2026' }, requestedSeason: { year: 2026, type: 3 }, team,
        events: [ev(900, '2026-12-24T00:30Z', 3, 1, true, 27, 24, '9-4', '', 'Fixture Bowl'), ev(113, '2026-11-28T20:00Z', 2, 13, true, 31, 20, '12-0', '5-3')] };   // the second repeats a regular-season id: merged once
      return { regular, post };
    };
    const asked = []; let fail = 0;
    await page.route('**/teams/*/schedule**', r => { const u = new URL(r.request().url()), type = +u.searchParams.get('seasontype'), { regular, post } = fixture(/teams\/([^/]+)\/schedule/.exec(u.pathname)[1]); asked.push(type);
      if (type === fail) return r.fulfill({ status: 500, headers: { 'access-control-allow-origin': '*' }, body: 'no' });
      return r.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(type === 3 ? post : type === 2 ? regular : { events: [] }) }); });
    const run = async (drop) => { asked.length = 0; await page.evaluate(([id, drop]) => { if (drop) window.__cfb.sched.drop(id); window.__cfb.sched.live(id); }, [tid, drop]); await page.waitForTimeout(400); await page.clock.runFor(200); await page.waitForTimeout(100);
      return page.evaluate(id => { const d = document.querySelector('details[data-k="ssn' + id + '"]'); const rows = [...d.querySelectorAll('.sst tr')].slice(1);
        return { wl: rows.filter(r => /\b[wl]\b/.test(r.className)).length, bye: rows.filter(r => r.classList.contains('bye')).length, n: rows.length, first: rows[0] ? rows[0].innerText.replace(/\s+/g, ' ') : '', last: rows.length ? rows[rows.length - 1].innerText.replace(/\s+/g, ' ') : '',
          rec: d.querySelector('.rec').innerText, cache: window.__cfb.sched.get(id) }; }, tid); };
    const urls = await page.evaluate(id => window.__cfb.sched.urls(id), tid);
    ok(urls.length === 2 && /seasontype=2$/.test(urls[0]) && /seasontype=3$/.test(urls[1]), 'the season feed is asked for regular season and postseason: ' + urls.map(u => u.split('/').pop()).join(' , '));
    let r = await run(true);
    ok(asked.slice().sort().join() === '2,3', 'both requests go out: ' + asked.join());
    ok(r.n === 14 && r.wl === 13 && r.bye === 1, 'regular season (12 results + the bye) and the bowl are one table, a repeated game counted once: ' + JSON.stringify({ n: r.n, wl: r.wl, bye: r.bye }));
    ok(/^1 /.test(r.first) && /^Post/.test(r.last) && /Fixture Bowl/.test(r.last) && /W 27–24/.test(r.last), 'week 1 first, the bowl last with its name and result: ' + r.first + ' | ' + r.last);
    ok(/9-4/.test(r.rec) && /5-3/.test(r.rec) && /W\d+/.test(r.rec), 'summary line keeps the conference record after a bowl: ' + r.rec);
    ok(r.cache && !r.cache.partial && !r.cache.err, 'a full answer is not marked partial');
    await page.screenshot({ path: path.join(OUT, 'game-season-post.png') });
    fail = 3; r = await run(false);
    ok(r.n === 14 && /Fixture Bowl/.test(r.last) && r.cache.partial === true, 'postseason request fails on a refresh: the bowl row already on screen stays, marked for a retry: ' + JSON.stringify({ n: r.n, partial: r.cache.partial }));
    r = await run(true);
    ok(r.n === 13 && r.wl === 12 && r.cache.partial === true && !r.cache.err, 'postseason request fails with nothing cached: the regular season still shows, marked for a retry: ' + JSON.stringify({ n: r.n, wl: r.wl, partial: r.cache.partial }));
    fail = 2; r = await run(false);
    ok(r.n === 13 && r.wl === 12 && /HTTP 500/.test(r.cache.err), 'regular-season request fails: the last good copy stays up: ' + JSON.stringify({ n: r.n, err: r.cache.err }));
    r = await run(true);
    ok(r.n === 0 && /unavailable/.test(r.rec), 'regular-season request fails with nothing cached: unavailable, never a postseason-only table: ' + r.rec);
    // v5.3: a team that is NOT in the slate gets a page from the same feed (#t=<id> is the link)
    fail = 0;
    await page.evaluate(() => { location.hash = '#t=77777'; }); await page.waitForTimeout(150); await page.clock.runFor(200); await page.waitForTimeout(50);   // let the demo's own (empty) answer land first
    await page.evaluate(() => { window.__cfb.sched.drop('77777'); window.__cfb.sched.live('77777'); }); await page.waitForTimeout(400); await page.clock.runFor(200); await page.waitForTimeout(100);
    const tp = await page.evaluate(() => ({ team: window.__cfb.team(), cls: document.getElementById('gp').className, head: document.getElementById('gph').innerText.replace(/\s+/g, ' '), rows: document.querySelectorAll('#gpc1 .sst tr').length - 1,
      links: document.querySelectorAll('#gpc1 .sst tr[data-id]').length, c2: document.getElementById('gpc2').children.length, nav: getComputedStyle(document.querySelector('[data-gp=prev]')).display }));
    ok(tp.team === '77777' && tp.cls === 'tp' && tp.rows === 14 && tp.c2 === 0 && tp.nav === 'none', 'a team outside the slate has a page: its whole season, no ‹ ›: ' + JSON.stringify({ rows: tp.rows, nav: tp.nav }));
    ok(/Fixture Team/.test(tp.head) && /9-4 OVERALL/i.test(tp.head) && /5-3 TEST/i.test(tp.head) && /W3 STREAK/i.test(tp.head) && /Season complete/.test(tp.head) && /Last W 27–24 vs OP900 U/.test(tp.head) && /Fixture Bowl/.test(tp.head), 'team header: record, conference record named from the standing, streak, last game: ' + tp.head);
    await page.screenshot({ path: path.join(OUT, 'team-page.png') });
    await page.evaluate(() => { location.hash = '#g=405'; }); await page.waitForTimeout(150); await page.clock.runFor(200); await page.waitForTimeout(50);
    await page.unroute('**/teams/*/schedule**');
    const sl = await page.evaluate(() => [window.__cfb.slate(2, 7), window.__cfb.slate(3, 1), window.__cfb.slate(3, 999), window.__cfb.slate(4, 1)]);
    ok(sl[0].join() === 'Week 7,Wk 7' && sl[1].join() === 'Bowls,Bowls' && sl[2].join() === 'CFP,CFP' && sl[3][0] === 'Offseason', 'the slate is named Week N in the regular season, Bowls / CFP after it: ' + JSON.stringify(sl));
    // demo season: the bowl row follows week 13 (the page was not reloaded — drop the fixture and let the demo schedule back in)
    await page.evaluate(id => { window.__cfb.sched.drop(id); window.__cfb.rebuild(); }, tid); await page.waitForTimeout(100); await page.clock.runFor(200); await page.waitForTimeout(100);
    const demoPost = await page.evaluate(() => [...document.querySelectorAll('.sst tr')].filter(r => /^Post/.test(r.innerText)).map(r => r.innerText.replace(/\s+/g, ' ')));
    ok(demoPost.length === 2 && demoPost.every(t => /Demo Bowl/.test(t)), 'demo seasons end with a bowl row: ' + demoPost[0]);
  }

  // v5.3: team search (/) and the team page
  {
    await load(page, INDEX, '');
    const settle = async () => { await page.waitForTimeout(150); await page.clock.runFor(300); await page.waitForTimeout(150); };
    const noStatus = v => page.evaluate(v => { document.getElementById('status').style.display = v; }, v);   // out of the layout, not just invisible: its countdown changes width as the clock runs, and the ticker starts where it ends
    await noStatus('none'); const before = await boardShot(page, path.join(OUT, 'board-before-search.png')); await noStatus('');
    await page.keyboard.press('/'); await page.waitForTimeout(150);
    const pn = await page.evaluate(() => ({ open: !document.getElementById('panel').hidden, tab: document.querySelector('#panel nav button.on').dataset.tab, focus: document.activeElement && document.activeElement.id, favs: document.querySelectorAll('#tlist .favrow').length }));
    ok(pn.open && pn.tab === 'teams' && pn.focus === 'tsearch' && pn.favs >= 1, '/ opens the team search with the cursor in the box: ' + JSON.stringify(pn));
    await page.keyboard.type('ore'); await page.waitForTimeout(100);
    const found = await page.evaluate(() => ({ rows: [...document.querySelectorAll('#tlist .tl')].map(r => r.querySelector('.g').firstChild.textContent), favs: document.querySelectorAll('#tlist .favrow').length, usc: window.__cfb.matches('usc')[0], st: window.__cfb.matches('stan'), none: window.__cfb.matches('zzz').length }));
    ok(found.rows[0] === 'Oregon' && found.rows[1] === 'Oregon State' && found.favs === 0, 'typing narrows the list, names that start with the text first: ' + found.rows.join(', '));
    ok(found.usc === 'USC' && found.st[0] === 'Stanford' && found.none === 0, 'an abbreviation finds its team; a favorite is searchable too');
    await page.screenshot({ path: path.join(OUT, 'team-search.png') });
    await page.keyboard.press('Enter'); await settle();
    const t1 = await page.evaluate(() => ({ panel: document.getElementById('panel').hidden, team: window.__cfb.team(), hash: location.hash, d: (window.__cfb.hist() || {}).d, head: document.getElementById('gph').innerText.replace(/\s+/g, ' '),
      rows: document.querySelectorAll('#gpc1 .sst tr').length - 1, links: document.querySelectorAll('#gpc1 .sst tr[data-id]').length, live: !!document.querySelector('#gpc1 .sst tr.live'), ov: [document.getElementById('gpw').scrollWidth, document.getElementById('gpw').clientWidth] }));
    ok(t1.panel && t1.team && t1.hash === '#t=' + t1.team && t1.d === 1, 'Enter opens the best match as a team page (#t=<id>): ' + JSON.stringify({ team: t1.team, hash: t1.hash, d: t1.d }));
    ok(/Oregon/.test(t1.head) && /OVERALL/i.test(t1.head) && /Live vs Stanford/.test(t1.head) && /Next /.test(t1.head) && /Last /.test(t1.head), 'team header: record tiles, the live game, next and last: ' + t1.head);
    ok(t1.rows >= 14 && t1.links === 1 && t1.live && t1.ov[0] <= t1.ov[1], 'the season table: every game, the slate game live from its tile and a link: ' + JSON.stringify({ rows: t1.rows, links: t1.links, live: t1.live }));
    await page.screenshot({ path: path.join(OUT, 'team-page-demo.png') });
    await page.locator('#gpc1 .sst tr[data-id]').click(); await settle();
    const g1 = await page.evaluate(() => ({ team: window.__cfb.team(), hash: location.hash, d: (window.__cfb.hist() || {}).d, cls: document.getElementById('gp').className, secs: document.querySelectorAll('#gp .gps').length }));
    ok(g1.team == null && /^#g=/.test(g1.hash) && g1.d === 2 && g1.cls === '' && g1.secs >= 5, 'a row opens that game on top of the team page: ' + JSON.stringify(g1));
    await page.goBack(); await settle();
    const t2 = await page.evaluate(() => ({ team: window.__cfb.team(), hash: location.hash, rows: document.querySelectorAll('#gpc1 .sst tr').length - 1 }));
    ok(t2.team === t1.team && t2.hash === t1.hash && t2.rows === t1.rows, 'back returns to the team page');
    await page.locator('#gpc1 .sst tr[data-id]').click(); await settle();
    await page.locator('[data-gp=back]').click(); await settle();
    const b1 = await page.evaluate(() => ({ hidden: document.getElementById('gp').hidden, hash: location.hash, st: window.__cfb.hist() }));
    ok(b1.hidden && b1.hash === '' && b1.st == null, '← Board from a game opened off a team page goes to the board, not back to the team: ' + JSON.stringify(b1));
    await noStatus('none'); const after = await boardShot(page, path.join(OUT, 'board-after-search.png')); await noStatus('');
    const dd = await pixelDiff(before, after);
    ok(dd.n === 0, 'board is pixel-identical after the search and the team page' + (dd.n > 0 ? ' (' + dd.n + ' px differ)' : ''));
    // from a game page: the magnifier on the bar, a tap on a result, Esc
    await page.locator('.card').first().click(); await settle();
    await page.locator('[data-gp=find]').click(); await page.waitForTimeout(150);
    ok(await page.evaluate(() => !document.getElementById('panel').hidden && document.activeElement.id === 'tsearch'), 'the magnifier on a stats page opens the search');
    await page.keyboard.type('mich'); await page.waitForTimeout(100);
    const kept = await page.evaluate(() => { window.__cfb.redraw(); const i = document.getElementById('tsearch'); return { v: i && i.value, focus: document.activeElement === i, rows: document.querySelectorAll('#tlist .tl').length, favs: document.querySelectorAll('#tlist .favrow').length }; });
    ok(kept.v === 'mich' && kept.focus && kept.rows >= 1 && kept.favs === 0, 'a board refresh while typing leaves the search box alone: ' + JSON.stringify(kept));
    await page.locator('#tlist .tl').first().click(); await settle();
    const t3 = await page.evaluate(() => ({ team: window.__cfb.team(), d: (window.__cfb.hist() || {}).d, head: document.getElementById('gph').innerText }));
    ok(t3.team && /Michigan/.test(t3.head) && t3.d === 1, 'picking a team from a game page replaces the page (one step above the board): ' + JSON.stringify({ team: t3.team, d: t3.d }));
    await page.keyboard.press('ArrowRight'); await settle();
    ok((await page.evaluate(() => window.__cfb.team())) === t3.team, 'the arrow keys do nothing on a team page');
    await page.keyboard.press('Escape'); await settle();
    ok(await page.evaluate(() => document.getElementById('gp').hidden && location.hash === ''), 'Esc closes the team page');
    // a favorite's name in the Teams tab is a link too
    await page.keyboard.press('/'); await page.waitForTimeout(150);
    ok((await page.evaluate(() => document.getElementById('tsearch').value)) === '', 'the search starts empty each time it opens');
    await page.locator('#tlist .favrow .g').first().click(); await settle();
    ok(/Stanford/.test(await page.evaluate(() => document.getElementById('gph').innerText)), 'a favorite\'s name opens its team page');
    await page.keyboard.press('Escape'); await settle();
    // deep link
    await load(page, INDEX, '#t=' + t1.team);
    ok((await page.evaluate(() => window.__cfb.team())) === t1.team && (await page.locator('#gpc1 .sst tr').count()) > 12, 'a link straight to a team (#t=) opens its page');
    await page.locator('[data-gp=back]').click(); await settle();
    ok(await page.evaluate(() => document.getElementById('gp').hidden && location.hash === ''), '← Board from a linked team page shows the board');
  }

  // v5.3.1: the team list is the FBS, read from the standings feed (conferences → teams, the Sun Belt's under its divisions)
  {
    await load(page, INDEX, '');
    const T = (id, loc, nick, abbr) => ({ team: { id: String(id), location: loc, name: nick, abbreviation: abbr, displayName: loc + ' ' + nick, shortDisplayName: loc, logos: [{ href: 'https://a.espncdn.com/i/teamlogos/ncaa/500/' + id + '.png' }] }, stats: [] });
    const filler = (n, base) => Array.from({ length: n }, (_, i) => T(base + i, 'Filler ' + (base + i), 'Team', 'F' + (base + i)));
    const standings = { id: '80', name: 'FBS', children: [
      { id: '17', name: 'Mountain West Conference', abbreviation: 'mwest', standings: { entries: [T(2751, 'Wyoming', 'Cowboys', 'WYO'), T(2005, 'Air Force', 'Falcons', 'AFA')].concat(filler(30, 5000)) } },
      { id: '8', name: 'Southeastern Conference', abbreviation: 'sec', standings: { entries: [T(333, 'Alabama', 'Crimson Tide', 'ALA'), T(2751, 'Wyoming', 'Cowboys', 'WYO')].concat(filler(30, 6000)) } },
      { id: '37', name: 'Sun Belt Conference', abbreviation: 'belt', children: [{ id: '50', name: 'Sun Belt - East', standings: { entries: [T(256, 'James Madison', 'Dukes', 'JMU')] } }, { id: '51', name: 'Sun Belt - West', standings: { entries: [T(326, 'Texas State', 'Bobcats', 'TXST')] } }] }] };
    let teamsFail = false; const askedT = [];
    await page.route('**/college-football/standings**', r => { askedT.push(r.request().url()); return teamsFail ? r.fulfill({ status: 503, headers: { 'access-control-allow-origin': '*' }, body: 'no' }) : r.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(standings) }); });
    teamsFail = true;
    await page.keyboard.press('/'); await page.waitForTimeout(100);
    await page.evaluate(() => window.__cfb.teams.load()); await page.waitForTimeout(300);
    const failed = await page.evaluate(() => ({ err: window.__cfb.teams.err(), note: (document.querySelector('#tlist .note') || {}).innerText, rows: document.querySelectorAll('#tlist .tl').length }));
    ok(/HTTP 503/.test(failed.err) && /did not load/.test(failed.note || '') && failed.rows > 5, 'a team list that does not load says so and the slate\'s teams stay searchable: ' + failed.note);
    teamsFail = false;
    await page.evaluate(() => window.__cfb.teams.load()); await page.waitForTimeout(300);
    const got = await page.evaluate(() => { const L = window.__cfb.teams.list() || []; const by = n => L.find(t => t.name === n) || {}; return { n: L.length, wyo: by('Wyoming'), jmu: by('James Madison').conf, txst: by('Texas State').conf, ala: by('Alabama').conf, note: [...document.querySelectorAll('#tlist .note')].map(n => n.innerText).join(' | '), saved: !!localStorage.getItem('cfbboard.teams.v2'), old: localStorage.getItem('cfbboard.teams.v1') }; });
    ok(/apis\/v2\/sports\/football\/college-football\/standings\?group=80/.test(askedT[0] || '') && got.n === 65 && got.saved && got.old == null && !/slate/.test(got.note), 'the team list comes from the standings feed, each team once, and is saved: ' + got.n + ' teams');
    ok(got.wyo.conf === '17' && got.wyo.full === 'Wyoming Cowboys' && got.ala === '8' && got.jmu === '37' && got.txst === '37', 'every team carries its conference — a division\'s teams their conference\'s: ' + JSON.stringify([got.wyo.conf, got.ala, got.jmu, got.txst]));
    await page.keyboard.type('wyo'); await page.waitForTimeout(100);
    ok((await page.evaluate(() => [...document.querySelectorAll('#tlist .tl .g')].map(g => g.firstChild.textContent).join())) === 'Wyoming', 'a team with no game in the slate is found');
    await page.keyboard.press('Enter'); await page.waitForTimeout(150); await page.clock.runFor(300); await page.waitForTimeout(100);
    const wy = await page.evaluate(() => ({ team: window.__cfb.team(), head: document.getElementById('gph').innerText.replace(/\s+/g, ' '), logo: (document.querySelector('#gph img') || {}).src }));
    ok(wy.team === '2751' && /Wyoming Cowboys/.test(wy.head) && /2751\.png/.test(wy.logo || ''), 'its page opens under its full name and logo: ' + wy.head);
    await page.unroute('**/college-football/standings**');
    await page.evaluate(() => window.__cfb.teams.forget());
    await page.keyboard.press('Escape'); await page.waitForTimeout(100);
  }

  ok(errors.length === 0, 'no page errors on desktop' + (errors.length ? ': ' + errors.join(' | ') : ''));
  await ctx.close();
}

// 3. phone 390×844
{
  console.log('phone 390×844');
  const errors = [];
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const page = await open(ctx, INDEX, '', errors);
  ok(await page.evaluate(() => document.body.classList.contains('m')), 'phone mode is on');
  const bo = await page.evaluate(() => [document.body.scrollWidth, document.body.clientWidth]);
  ok(bo[0] <= bo[1], 'phone board has no horizontal overflow');
  await page.screenshot({ path: path.join(OUT, 'phone-board.png') });
  await load(page, INDEX, '#g=401');
  await page.waitForTimeout(300);
  const closed = await page.evaluate(() => { const d = document.querySelector('details[data-k^="ssn"]'); return d && !d.open; });
  ok(closed, 'phone: season schedules start closed');
  await page.locator('.gpt[data-team]').first().click();
  await page.waitForTimeout(200);
  ok(await page.evaluate(() => { const d = document.querySelector('details[data-k^="ssn"]'); return d && d.open; }), 'tapping a team in the header opens its season');
  const go = await page.evaluate(() => { document.querySelectorAll('#gp details').forEach(d => d.open = true); const w = document.getElementById('gpw'); return [w.scrollWidth, w.clientWidth]; });
  ok(go[0] <= go[1], 'phone game page has no horizontal overflow with every table open');
  // touch scrub: a drag across the chart, released → pinned
  await page.locator('.wpc').scrollIntoViewIfNeeded();
  const bx = await page.locator('.wpc').boundingBox();
  const cdp = await ctx.newCDPSession(page);
  const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
  const cap = () => page.evaluate(() => ({ l: document.querySelector('.wp .capl').innerText, s: window.__cfb.scrub() }));
  const before = await cap();
  await touch('touchStart', bx.x + bx.width * .3, bx.y + bx.height * .5);
  await touch('touchMove', bx.x + bx.width * .6, bx.y + bx.height * .5);
  const during = await cap();
  await touch('touchEnd', 0, 0);
  const afterT = await cap();
  ok(during.s.hover != null && during.l !== before.l, 'a finger drag scrubs: ' + during.l);
  ok(afterT.s.pin != null && afterT.s.hover == null, 'lifting the finger leaves the cursor pinned');
  await page.screenshot({ path: path.join(OUT, 'phone-game.png') });
  // v5.3: team search from the tap bar
  await load(page, INDEX, '');
  await page.locator('#mb [data-k="/"]').tap(); await page.waitForTimeout(150);
  ok(await page.evaluate(() => !document.getElementById('panel').hidden && document.activeElement.id === 'tsearch'), 'phone: the magnifier in the tap bar opens the team search');
  await page.keyboard.type('ore'); await page.waitForTimeout(100);
  await page.locator('#tlist .tl').first().tap(); await page.waitForTimeout(150); await page.clock.runFor(300); await page.waitForTimeout(150);
  const ptp = await page.evaluate(() => { const w = document.getElementById('gpw'); return { team: window.__cfb.team(), rows: document.querySelectorAll('#gpc1 .sst tr').length - 1, ov: [w.scrollWidth, w.clientWidth], cells: document.querySelectorAll('.tpk div').length }; });
  ok(ptp.team && ptp.rows >= 14 && ptp.cells === 5 && ptp.ov[0] <= ptp.ov[1], 'phone: a tap on a result opens the team page, no horizontal overflow: ' + JSON.stringify(ptp));
  await page.screenshot({ path: path.join(OUT, 'phone-team.png') });
  const fb = await page.evaluate(() => { document.querySelector('[data-gp=back]').click(); const f = document.getElementById('foot'); return [f.scrollWidth, f.clientWidth]; });
  ok(fb[0] <= fb[1], 'phone: the tap bar still fits with the magnifier');
  ok(errors.length === 0, 'no page errors on the phone' + (errors.length ? ': ' + errors.join(' | ') : ''));
  await ctx.close();
}

// 4. baseline: the 1920×1080 default board against the previous index.html, rendered in this same browser
if (PREV && fs.existsSync(PREV)) {
  console.log('baseline vs ' + PREV);
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  const errs = [];
  const cur = await open(ctx, INDEX, '', errs), prev = await open(ctx, PREV, '', errs);
  const a = await cur.screenshot({ path: path.join(OUT, 'baseline-current.png') }), b = await prev.screenshot({ path: path.join(OUT, 'baseline-previous.png') });
  const d = await pixelDiff(b, a, path.join(OUT, 'diff-baseline.png'));
  if (d.n === 0) ok(true, 'board is pixel-identical to the previous version');
  else if (BOARD_CHANGE) ok(true, 'board differs from the previous version (' + d.n + ' px) — allowed, commit is tagged [board-change]');
  else ok(false, 'board differs from the previous version (' + d.n + ' px) and the commit is not tagged [board-change] — see ' + OUT + '/diff-baseline.png');
  await ctx.close();
} else console.log('baseline: skipped (no --prev file)');

await browser.close();
console.log(failures ? '\n' + failures + ' check(s) FAILED' : '\nall checks passed');
process.exit(failures ? 1 : 0);

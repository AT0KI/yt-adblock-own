// Run from the repository root:
//   node tests/test.js                                  -> tests youtube.own.js (the clean script)
//   node tests/test.js diagnostics/youtube.own.diag.js  -> tests the diagnostic build (more tests)
// Uses its OWN tiny protobuf builder/reader, so it does not share code with the script.
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const scriptPath = path.resolve(process.argv[2] || path.join(__dirname, '..', 'youtube.own.js'));
const code = fs.readFileSync(scriptPath, 'utf8');
const FULL = /function scanProbe/.test(code);          // the diagnostic build has probe / diagnostic / aggressive
console.log('script:', path.relative(process.cwd(), scriptPath), FULL ? '(diagnostic build)' : '(clean build)');

// ---------- independent protobuf helpers
const cat = (...p) => Buffer.concat(p.map(x => (Buffer.isBuffer(x) ? x : Buffer.from(x))));
function varint(n) { const o = []; while (n >= 128) { o.push((n % 128) | 128); n = Math.floor(n / 128); } o.push(n); return Buffer.from(o); }
const tag = (no, wt) => varint(no * 8 + wt);
const ld = (no, body) => cat(tag(no, 2), varint(body.length), body);
const vi = (no, v) => cat(tag(no, 0), varint(v));
const s = x => Buffer.from(x);

function readAll(buf) {                       // [{no, wt, val(Buffer|number)}]
  const out = []; let p = 0;
  const rv = () => { let v = 0, m = 1, b; do { b = buf[p++]; v += (b & 127) * m; m *= 128; } while (b & 128); return v; };
  while (p < buf.length) {
    const t = rv(); const no = Math.floor(t / 8), wt = t % 8;
    if (wt === 0) out.push({ no, wt, val: rv() });
    else if (wt === 2) { const l = rv(); out.push({ no, wt, val: buf.subarray(p, p + l) }); p += l; }
    else throw new Error('test parser: wt ' + wt);
  }
  return out;
}
const get = (buf, no) => readAll(buf).filter(f => f.no === no);
const walk = (buf, nos) => nos.reduce((lv, no) => lv.flatMap(b => get(b, no).map(f => f.val)), [buf]);

// ---------- synthetic YouTube-like structures (field numbers from the script's table)
const ELEMENT = 153515154, VRC = 172660663, VCTX = 168777401, LAYOUT = 183314536, LYRICS = 465160965;
function item(eml, extraInVideoContent, extraInVrc, siblingExtra) {
  const videoContent = cat(ld(LYRICS, ld(4, ld(2, s('footer')))), extraInVideoContent || '');
  const vrc = cat(
    ld(1, ld(VCTX, ld(5, videoContent))),
    ld(2, ld(LAYOUT, ld(1, s(eml + '|payload')))),
    extraInVrc || '');
  return cat(ld(ELEMENT, ld(VRC, vrc)), siblingExtra || '');
}
const organic = n => item('organic_video.eml', ld(9, s('title ' + n)));
const BIG = 'A'.repeat(1200);
const adSibling = () => item('ads_sibling.eml', '', '', ld(999, s('https://www.googleadservices.com/pagead/aclk?x=1' + BIG)));
const adInVideo = () => item('ads_video.eml', ld(7, s('xx pagead yy' + BIG)));
const smallTracking = () => item('organic_video.eml', ld(9, s('t')), '', ld(999, s('https://www.youtube.com/pagead/viewthroughconversion/1')));
const adLayout = () => item('inline_injection_entrypoint_layout.eml');
const adWeak = () => item('organic_video.eml', '', ld(9, s('https://www.youtube.com/pagead/viewthroughconversion/x')));
const items = list => list.map(b => ld(1, b));
const itemSection = list => ld(50195462, cat(...items(list)));          // entry of sectionList
const content = entries => ld(49399797, cat(...entries.map(e => ld(1, e))));
const header = ld(1, s('responseContext-must-survive'));

// ---------- harness
function run(endpoint, body, arg = '', key = 'body') {
  let result; const notes = [];
  const $request = { url: `https://youtubei.googleapis.com/youtubei/v1/${endpoint}?prettyPrint=false` };
  const $response = { headers: { 'Content-Length': '99', 'content-encoding': 'gzip', Server: 'x' }, [key]: body };
  new Function('$request', '$response', '$argument', '$done', '$notification', code)(
    $request, $response, arg, r => { result = r; }, { post: (...a) => notes.push(a) });
  return { result, notes };
}
let passed = 0;
const testFull = (name, fn) => { if (FULL) test(name, fn); else console.log('skip ', name, '(diagnostic build only)'); };
const test = (name, fn) => { try { fn(); passed++; console.log('ok   ', name); } catch (e) { console.log('FAIL ', name, '\n     ', e.message); process.exitCode = 1; } };

// ---------- tests
test('browse: strong ad kinds removed, organic items byte-identical, other fields kept', () => {
  const o1 = organic(1), o2 = organic(2), o3 = organic(3);
  const body = cat(header, ld(9, content([
    itemSection([o1, adSibling(), o2, adInVideo(), adLayout(), o3]),
  ])));
  const { result } = run('browse', body);
  assert(result.body, 'body returned');
  const out = Buffer.from(result.body);
  assert(get(out, 1)[0].val.equals(s('responseContext-must-survive')));
  const sec = walk(out, [9, 49399797, 1, 50195462]);
  assert.strictEqual(sec.length, 1);
  const kept = get(sec[0], 1).map(f => f.val);
  assert.strictEqual(kept.length, 3);
  assert(kept[0].equals(o1) && kept[1].equals(o2) && kept[2].equals(o3), 'organic untouched, order kept');
  assert(!('content-length' in Object.fromEntries(Object.entries(result.headers).map(([k, v]) => [k.toLowerCase(), v]))));
  assert(!Object.keys(result.headers).some(k => /content-encoding/i.test(k)));
  assert.strictEqual(result.headers.Server, 'x');
});

testFull('browse continuation (field 10) and unknown ad section', () => {
  const o1 = organic(1);
  const unknownAd = ld(777, s('<div>pagead</div>'));  // removed only in aggressive mode
  const unknownOk = ld(778, s('hello'));
  const body = cat(ld(10, content([itemSection([o1, adSibling()]), unknownAd, unknownOk])));
  const dflt = walk(Buffer.from(run('browse', body).result.body), [10, 49399797]).flatMap(b => get(b, 1).map(f => f.val));
  assert.strictEqual(dflt.length, 3, 'default: only the item ad goes, unknown sections stay');
  const { result } = run('browse', body, 'aggressive=true');
  const entries = walk(Buffer.from(result.body), [10, 49399797]).flatMap(b => get(b, 1).map(f => f.val));
  assert.strictEqual(entries.length, 2, 'aggressive: ad section removed, plain unknown section kept');
  assert(entries[1].equals(unknownOk));
  assert.strictEqual(get(walk(entries[0], [50195462])[0], 1).length, 1);
});

test('small "pagead" mention is NOT treated as an ad payload (matches the proven 1000-byte rule)', () => {
  const body = cat(ld(9, content([itemSection([organic(1), smallTracking(), organic(2)])])));
  assert.deepStrictEqual(run('browse', body).result, {});
});

testFull('weak item removed when aggressive=true, kept by default', () => {
  const body = cat(ld(9, content([itemSection([organic(1), adWeak()])])));
  assert.deepStrictEqual(run('browse', body).result, {}, 'default is not aggressive');
  const on = run('browse', body, 'aggressive=true').result;
  assert(on.body);
  assert.strictEqual(get(walk(Buffer.from(on.body), [9, 49399797, 1, 50195462])[0], 1).length, 1);
  const small = cat(ld(9, content([itemSection([organic(1), smallTracking()])])));
  assert.strictEqual(get(walk(Buffer.from(run('browse', small, 'aggressive=true').result.body), [9, 49399797, 1, 50195462])[0], 1).length, 1, 'aggressive also catches small mentions');
});

testFull('weak removals are capped per response (brake against false positives)', () => {
  const many = Array.from({ length: 12 }, adWeak);
  const body = cat(ld(9, content([itemSection([organic(1), ...many])])));
  const out = Buffer.from(run('browse', body, 'aggressive=true').result.body);
  const left = get(walk(out, [9, 49399797, 1, 50195462])[0], 1).length;
  assert.strictEqual(left, 1 + 12 - 8);
});

test('clean response is passed through unchanged', () => {
  const body = cat(header, ld(9, content([itemSection([organic(1), organic(2)])])));
  assert.deepStrictEqual(run('browse', body).result, {});
});

test('search / next / get_watch reach the same cleaner', () => {
  const sec = itemSection([organic(1), adSibling()]);
  const r1 = run('search', ld(4, content([sec])));
  assert.strictEqual(get(walk(Buffer.from(r1.result.body), [4, 49399797, 1, 50195462])[0], 1).length, 1);
  const r2 = run('next', ld(7, ld(51779735, ld(1, content([sec])))));
  assert.strictEqual(get(walk(Buffer.from(r2.result.body), [7, 51779735, 1, 49399797, 1, 50195462])[0], 1).length, 1);
  const r3 = run('get_watch', ld(1, cat(ld(3, ld(8, content([sec]))))));
  assert.strictEqual(get(walk(Buffer.from(r3.result.body), [1, 3, 8, 49399797, 1, 50195462])[0], 1).length, 1);
  const r4 = run('search', ld(7, cat(ld(50195462, cat(...items([organic(1), adSibling()]))))));
  assert.strictEqual(get(walk(Buffer.from(r4.result.body), [7, 50195462])[0], 1).length, 1);
});

test('player: ads removed, tracking field 18 removed, background + PiP flags set', () => {
  const body = cat(
    ld(7, s('adPlacement1')), ld(7, s('adPlacement2')), ld(68, s('adSlot')),
    ld(9, cat(ld(1, s('keep-me')), ld(18, s('conversion')))),
    ld(2, cat(vi(1, 0), ld(21, ld(151635310, cat(vi(1, 0), vi(4, 3), vi(6, 2))))))
  );
  const out = Buffer.from(run('player', body).result.body);
  assert.strictEqual(get(out, 7).length, 0);
  assert.strictEqual(get(out, 68).length, 0);
  const tr = get(out, 9)[0].val;
  assert.strictEqual(get(tr, 18).length, 0);
  assert(get(tr, 1)[0].val.equals(s('keep-me')));
  const status = get(out, 2)[0].val;
  assert.strictEqual(get(status, 1)[0].val, 0, 'unrelated status field untouched');
  const bg = walk(status, [11, 64657230])[0];
  assert.strictEqual(get(bg, 1)[0].val, 1);
  const pip = walk(status, [21, 151635310])[0];
  assert.strictEqual(get(pip, 1)[0].val, 1);
  assert.strictEqual(get(pip, 8)[0].val, 1);
  assert.strictEqual(get(pip, 4).length, 0);
  assert.strictEqual(get(pip, 6).length, 0);
});

test('player: flags are created when playabilityStatus is missing the sub-messages', () => {
  const out = Buffer.from(run('player', ld(2, vi(1, 0))).result.body);
  assert.strictEqual(get(walk(get(out, 2)[0].val, [11, 64657230])[0], 1)[0].val, 1);
});

test('player: background=false leaves flags alone', () => {
  const r = run('player', ld(2, vi(1, 0)), 'background=false');
  assert.deepStrictEqual(r.result, {});
});

test('get_watch: player part is cleaned too', () => {
  const body = ld(1, ld(2, cat(ld(7, s('ad')), ld(2, vi(1, 0)))));
  const out = Buffer.from(run('get_watch', body).result.body);
  assert.strictEqual(get(walk(out, [1, 2])[0], 7).length, 0);
});

test('reel_watch_sequence: ad entries removed', () => {
  const adEntry = ld(2, ld(1, ld(139608561, ld(16, vi(1, 1)))));
  const okEntry = ld(2, ld(1, ld(139608561, ld(16, vi(1, 0)))));
  const out = Buffer.from(run('reel/reel_watch_sequence'.split('/').pop(), cat(okEntry, adEntry, okEntry)).result.body);
  assert.strictEqual(get(out, 2).length, 2);
});

test('guide: Premium + upload + clip hidden, Shorts only when asked', () => {
  const entry = id => ld(1, ld(318370163, ld(1, s(id))));
  const labelEntry = id => ld(1, ld(117501096, ld(1, s(id))));
  const section = ld(117866661, cat(entry('FEuploads'), entry('FEshorts'), labelEntry('SPunlimited'), entry('FEhome'), entry('FEmusic_immersive')));
  const body = cat(ld(4, section), ld(6, section));
  const ids = out => walk(out, [4, 117866661, 1]).flatMap(b => get(b, 318370163).concat(get(b, 117501096))).map(f => get(f.val, 1)[0].val.toString());
  const a = Buffer.from(run('guide', body).result.body);
  assert.deepStrictEqual(ids(a), ['FEshorts', 'FEhome']);
  const b = Buffer.from(run('guide', body, 'blockShorts=true').result.body);
  assert.deepStrictEqual(ids(b), ['FEhome']);
});

testFull('diagnostic mode posts a notification, normal mode does not', () => {
  const body = cat(ld(9, content([itemSection([organic(1), adSibling()])])));
  assert.strictEqual(run('browse', body).notes.length, 0);
  const n = run('browse', body, 'diagnostic=true').notes;
  assert.strictEqual(n.length, 1);
  assert(/removed 1/.test(n[0][2]), n[0][2]);
});

test('bodyBytes key is used when the platform provides it', () => {
  const body = cat(ld(9, content([itemSection([organic(1), adSibling()])])));
  const r = run('browse', body, '', 'bodyBytes').result;
  assert(r.bodyBytes && !r.body);
});

test('garbage, truncated and empty bodies are passed through', () => {
  const good = cat(ld(9, content([itemSection([organic(1), adSibling()])])));
  assert.deepStrictEqual(run('browse', Buffer.from([0xff, 0xff, 0xff])).result, {});
  assert.deepStrictEqual(run('browse', good.subarray(0, good.length - 5)).result, {});
  assert.deepStrictEqual(run('browse', Buffer.alloc(0)).result, {});
  assert.deepStrictEqual(run('browse', 'not bytes').result, {});
  assert.deepStrictEqual(run('config', good).result, {}, 'unknown endpoint');
});

test('fuzz: random bytes never throw and never return a body', () => {
  let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let i = 0; i < 400; i++) {
    const b = Buffer.from(Array.from({ length: Math.floor(rnd() * 80) }, () => Math.floor(rnd() * 256)));
    for (const ep of ['browse', 'next', 'player', 'search', 'guide', 'get_watch', 'reel_watch_sequence']) {
      const r = run(ep, b).result;
      assert(r && typeof r === 'object');
    }
  }
});

test('large field numbers survive a rewrite (varint > 2^32)', () => {
  const o = organic(1);
  const body = cat(ld(9, content([itemSection([o, adSibling()])])), ld(536870911, s('max-field')));
  const out = Buffer.from(run('browse', body).result.body);
  assert(get(out, 536870911)[0].val.equals(s('max-field')));
});


testFull('diagnostic: quiet when nothing suspicious, detailed when a weak item is skipped', () => {
  const clean = cat(ld(9, content([itemSection([organic(1), organic(2)])])));
  assert.strictEqual(run('browse', clean, 'diagnostic=true').notes.length, 0, 'no noise on clean responses');
  assert.strictEqual(run('player', ld(2, vi(1, 0)), 'diagnostic=true').notes.length, 0, 'no noise on player');

  // ad and organic share one layout name ("lockup"), ad URL hides deep inside the ad item only
  const lockup = (title, adUrl) => item('lockup.eml-fe', ld(9, s(title)), adUrl ? ld(5, ld(7, s(adUrl))) : '');
  const body = cat(ld(9, content([itemSection([lockup('a'), lockup('b', 'https://www.googleadservices.com/pagead/aclk?x=1'), lockup('c')])])));
  const r = run('browse', body, 'diagnostic=true');
  assert.deepStrictEqual(r.result, {}, 'aggressive is off: nothing removed');
  assert.strictEqual(r.notes.length, 1);
  const text = r.notes[0][2];
  assert(/broad skipped 1/.test(text), text);
  assert(/compared 3 \(1 flagged, 2 others\)/.test(text), text);
  assert(/eml=lockup\.eml-fe/.test(text), text);
  assert(/pagead\+googleadservices@\d+(>\d+)*\s+L\d+/.test(text), 'hit path is shown: ' + text);
  assert(/https:\/\/www\.googleadservices\.com\/pagead\/aclk\?/.test(text), 'url context shown: ' + text);
  assert(!/aclk\?x=1/.test(text), 'query part of the URL is not leaked into the notification');
  assert(/only-here\(\d+\): .*153515154>172660663>(\d+>)*\d+L?/.test(text), 'fields that exist only in the flagged item are listed: ' + text);
});

testFull('diagnostic with aggressive shows what was removed', () => {
  const body = cat(ld(9, content([itemSection([organic(1), adWeak()])])));
  const r = run('browse', body, 'aggressive=true&diagnostic=true');
  assert(r.result.body);
  assert(/removed 1 \(broad 1/.test(r.notes[0][2]), r.notes[0][2]);
  assert(/REMOVED/.test(r.notes[0][2]));
});


testFull('doubleclick / googleadservices alone never mark an item (they sit in ordinary feed items)', () => {
  const plain = n => item('lockup.eml-fe', ld(9, s('v' + n)), ld(5, ld(7, s('https://ad.doubleclick.net/ddm/activity/x; https://www.googleadservices.com/y'))));
  const body = cat(ld(9, content([itemSection([plain(1), plain(2), plain(3)])])));
  assert.deepStrictEqual(run('browse', body, 'aggressive=true').result, {}, 'nothing removed even in aggressive mode');
  assert.strictEqual(run('browse', body, 'diagnostic=true').notes.length, 0, 'and no diagnostic noise');
});

testFull('probe: finds the text (also Cyrillic) and lists the fields that only the ad item has', () => {
  const common = n => item('lockup.eml-fe', ld(9, s('video ' + n)), ld(5, ld(7, s('https://ad.doubleclick.net/ddm/x'))));
  const adItem = cat(item('lockup.eml-fe', ld(9, s('x')), cat(ld(5, ld(7, s('https://ad.doubleclick.net/ddm/x'))), ld(6, cat(ld(88, ld(2, s('Rozetka'))), ld(89, s('Реклама')))))));
  const body = cat(ld(9, content([itemSection([common(1), adItem, common(2)])])));
  const r = run('browse', body, 'diagnostic=true&probe=Rozetka|Реклама');
  assert.deepStrictEqual(r.result, {}, 'diagnostics never change the response');
  assert.strictEqual(r.notes.length, 1);
  const text = r.notes[0][2];
  assert(/probe Rozetka\|Реклама/.test(text), text);
  assert(/Rozetka@153515154>172660663>6>88>2 L7/.test(text), 'path of the advertiser name: ' + text);
  assert(/Реклама@153515154>172660663>6>89 L/.test(text), 'path of the label: ' + text);
  assert(/compared 3 \(1 flagged, 2 others\)/.test(text), text);
  const only = text.match(/only-here\((\d+)\): (.*)/);
  assert(only && /153515154>172660663>6L/.test(only[2]) && /153515154>172660663>6>88>2L/.test(only[2]), 'fields only the ad item has: ' + text);
  assert(!/153515154>172660663>5L/.test(only[2]), 'fields shared with other items are not listed');
});

testFull('probe: quiet when the text is not present', () => {
  const body = cat(ld(9, content([itemSection([organic(1), organic(2)])])));
  assert.strictEqual(run('browse', body, 'diagnostic=true&probe=Rozetka').notes.length, 0);
});

testFull('when every item is flagged, the notification lists the paths that vary between items', () => {
  const mk = (n, extra) => item('lockup.eml-fe', ld(9, s('v' + n)), cat(ld(5, ld(7, s('https://www.youtube.com/pagead/x'))), extra || ''));
  const body = cat(ld(9, content([itemSection([mk(1), mk(2, ld(7, ld(3, s('odd one')))), mk(3)])])));
  const text = run('browse', body, 'diagnostic=true').notes[0][2];
  assert(/compared 3 \(3 flagged, 0 others\)/.test(text), text);
  assert(/only-here\(\d+\): .*153515154>172660663>7L/.test(text), text);
});


testFull('probe scans the WHOLE response, also outside feed items, on any youtubei endpoint', () => {
  // an "ad slot" that is not inside any feed item: field 7 > 3 > 5 carries the advertiser name
  const body = cat(ld(1, s('ctx')), ld(31, ld(3, cat(ld(4, s('x')), ld(5, s('Реклама ROZETKA'))))));  // field 31: unused by every handler
  const arg = 'diagnostic=true&background=false&probe=Реклама|rozetka|Канцтовари';  // background=false: player responses would otherwise get the flags
  for (const ep of ['next', 'get_watch', 'player', 'att_check']) {
    const r = run(ep, body, arg);
    assert.deepStrictEqual(r.result.body ? 'modified' : 'unchanged', 'unchanged', ep + ': probe never rewrites');
    assert.strictEqual(r.notes.length, 1, ep + ': one notification');
    const text = r.notes[0][2];
    assert(/Реклама @31>3>5 L/.test(text), ep + ': path of the label: ' + text);
    assert(/rozetka @31>3>5 L/.test(text), ep + ': case-insensitive match of ROZETKA: ' + text);
    assert(!/Канцтовари/.test(text.replace(/probe.*/, '')), 'a probe that is absent is not reported');
  }
});

test('endpoints we do not rewrite stay untouched and silent without diagnostic+probe', () => {
  const body = ld(7, ld(3, ld(5, s('Реклама'))));
  assert.deepStrictEqual(run('att_check', body).result, {});
  assert.strictEqual(run('att_check', body, 'diagnostic=true').notes.length, 0);
  assert.strictEqual(run('att_check', body, 'probe=Реклама').notes.length, 0, 'probe needs diagnostic=true');
  assert.strictEqual(run('att_check', ld(7, s('nothing')), 'diagnostic=true&probe=Реклама').notes.length, 0);
});

testFull('probe: every feed item is examined, in feed order, not just a capped subset', () => {
  const list = Array.from({ length: 25 }, (_, i) => (i === 2 || i === 22
    ? item('lockup.eml-fe', ld(9, s('Реклама')), '')
    : organic(i)));
  const body = cat(ld(9, content([itemSection(list)])));
  const r = run('browse', body, 'diagnostic=true&probe=Реклама');
  assert.deepStrictEqual(r.result, {});
  const text = r.notes[0][2];
  assert(/items 25/.test(text), text);
  assert(/compared \d+ \(2 flagged, \d+ others\)/.test(text), 'both the early and the late item are found: ' + text);
});

testFull('probe + a strong ad in the same response: modified and fully reported', () => {
  const body = cat(ld(9, content([itemSection([organic(1), adSibling(), organic(2)])])));
  const r = run('browse', body, 'diagnostic=true&probe=ads_sibling');
  assert(r.result.body, 'strong ad still removed');
  assert(/probe hits anywhere/.test(r.notes[0][2]) || /probe ads_sibling/.test(r.notes[0][2]), r.notes[0][2]);
});

testFull('probe text is matched case-insensitively for ASCII only, exact for Cyrillic', () => {
  const body = ld(5, s('Rozetka РЕКЛАМА'));
  assert.strictEqual(run('att_check', body, 'diagnostic=true&probe=ROZETKA').notes.length, 1);
  assert.strictEqual(run('att_check', body, 'diagnostic=true&probe=реклама').notes.length, 0, 'Cyrillic case is not folded');
  assert.strictEqual(run('att_check', body, 'diagnostic=true&probe=РЕКЛАМА').notes.length, 1);
});


test('mini feed under the watch screen (next>14>78882851>3>29209665>2): strong ad entries removed, others untouched', () => {
  const o1 = organic(1), o2 = organic(2);
  const mini = list => ld(14, ld(78882851, ld(3, ld(29209665, cat(...list.map(b => ld(2, b)))))));
  const feed = cat(ld(7, ld(51779735, ld(1, content([itemSection([organic(9), adSibling()])])))));
  // next endpoint (root) ...
  const root = cat(header, feed, mini([o1, adSibling(), adInVideo(), o2]));
  const out = Buffer.from(run('next', root).result.body);
  const entries = walk(out, [14, 78882851, 3, 29209665]).flatMap(b => get(b, 2).map(f => f.val));
  assert.strictEqual(entries.length, 2);
  assert(entries[0].equals(o1) && entries[1].equals(o2), 'organic entries byte-identical, order kept');
  assert(get(out, 1)[0].val.equals(s('responseContext-must-survive')));
  assert.strictEqual(get(walk(out, [7, 51779735, 1, 49399797, 1, 50195462])[0], 1).length, 1, 'regular feed path still cleaned');
  // ... and the same inside get_watch (field 1 > 3)
  const gw = ld(1, cat(ld(2, ld(2, vi(1, 0))), ld(3, mini([o1, adSibling(), o2]))));
  const out2 = Buffer.from(run('get_watch', gw, 'background=false').result.body);
  const e2 = walk(out2, [1, 3, 14, 78882851, 3, 29209665]).flatMap(b => get(b, 2).map(f => f.val));
  assert.strictEqual(e2.length, 2);
});

test('mini feed with only organic entries is passed through untouched', () => {
  const body = ld(14, ld(78882851, ld(3, ld(29209665, cat(ld(2, organic(1)), ld(2, organic(2)))))));
  assert.deepStrictEqual(run('next', body).result, {});
});


test('deep pass: item sections inside unknown wrappers are cleaned (49399797>32>1>6>1>50195462, seen on a real device)', () => {
  const o1 = organic(1), o2 = organic(2);
  const sec = itemSection([o1, adSibling(), o2, adInVideo()]);
  const wrapped = ld(10, ld(49399797, ld(32, ld(1, ld(6, ld(1, sec))))));
  const out = Buffer.from(run('browse', cat(header, wrapped)).result.body);
  const kept = walk(out, [10, 49399797, 32, 1, 6, 1, 50195462]).flatMap(b => get(b, 1).map(f => f.val));
  assert.strictEqual(kept.length, 2);
  assert(kept[0].equals(o1) && kept[1].equals(o2), 'organic items byte-identical');
  assert(get(out, 1)[0].val.equals(s('responseContext-must-survive')));
});

test('deep pass: any wrapper depth, next and search too; weak and unmarked items are never touched', () => {
  const o1 = organic(1);
  const deep = sec => ld(7, ld(900, ld(901, ld(902, ld(903, sec)))));        // made-up wrappers
  for (const ep of ['browse', 'next', 'search']) {
    const out = Buffer.from(run(ep, deep(itemSection([o1, adSibling()]))).result.body);
    const kept = walk(out, [7, 900, 901, 902, 903, 50195462]).flatMap(b => get(b, 1).map(f => f.val));
    assert.strictEqual(kept.length, 1, ep);
  }
  // only weak (small "pagead" mention) -> untouched even though it sits in an unknown wrapper
  assert.deepStrictEqual(run('browse', deep(itemSection([o1, smallTracking()]))).result, {});
  // no marker at all -> untouched
  assert.deepStrictEqual(run('browse', deep(itemSection([o1, organic(2)]))).result, {});
});

testFull('deep pass does not double count items in diagnostics and still reports the removed ad', () => {
  const body = cat(ld(9, content([itemSection([organic(1), adSibling(), organic(2)])])),
    ld(10, ld(49399797, ld(32, ld(1, ld(6, ld(1, itemSection([organic(3), adInVideo()]))))))));
  const r = run('browse', body, 'diagnostic=true');
  assert(r.result.body);
  const text = r.notes[0][2];
  assert(/items 3, removed 2/.test(text), 'regular path counted once (3 items), both ads removed, deep-only ones are not counted twice: ' + text);
});


test('browse continuation (field 10): the item ad goes, unknown sections stay', () => {
  const o1 = organic(1);
  const unknownAd = ld(777, s('<div>pagead</div>'));
  const unknownOk = ld(778, s('hello'));
  const body = cat(ld(10, content([itemSection([o1, adSibling()]), unknownAd, unknownOk])));
  const entries = walk(Buffer.from(run('browse', body).result.body), [10, 49399797]).flatMap(b => get(b, 1).map(f => f.val));
  assert.strictEqual(entries.length, 3);
  assert.strictEqual(get(walk(entries[0], [50195462])[0], 1).length, 1);
});

test('items that only mention "pagead" in a small field are kept', () => {
  const body = cat(ld(9, content([itemSection([organic(1), adWeak()])])));
  assert.deepStrictEqual(run('browse', body).result, {});
});

test('doubleclick / googleadservices alone never mark an item (they sit in ordinary feed items)', () => {
  const plain = n => item('lockup.eml-fe', ld(9, s('v' + n)), ld(5, ld(7, s('https://ad.doubleclick.net/ddm/activity/x; https://www.googleadservices.com/y'))));
  const body = cat(ld(9, content([itemSection([plain(1), plain(2), plain(3)])])));
  assert.deepStrictEqual(run('browse', body).result, {});
  assert.deepStrictEqual(run('browse', body, 'aggressive=true&diagnostic=true').result, {}, 'unknown options change nothing');
});

console.log(`\n${passed} tests passed` + (process.exitCode ? ', some FAILED' : ''));

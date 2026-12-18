/*
 * YouTube ad cleaner for Shadowrocket  -  v0.1.1
 *
 * What it does: rewrites the protobuf responses of youtubei.googleapis.com on
 * the device. It drops ad entries from feeds, empties the ad fields of player
 * responses, removes Shorts ads and a few menu entries, and switches on the
 * background / picture-in-picture flags.
 *
 * What it does NOT do: it makes no network requests, uses no eval, stores
 * nothing, and on any error returns the response unchanged ($done({})).
 *
 * Code: original work (MIT licence, see NOTICE.md). The field numbers below are
 * facts about YouTube's wire format, taken from the public reverse-engineering
 * work of others (see NOTICE.md).
 *
 * Arguments (module "argument=" string, e.g. "aggressive=false&diagnostic=true"):
 *   blockUpload, blockImmersive, blockShorts : hide menu entries
 *   background                               : enable background / PiP flags
 *   aggressive                               : EXPERIMENTAL, off by default. Also drop
 *                                              feed items that carry ad-network URLs
 *                                              anywhere inside (max 8 per response)
 *   diagnostic                               : notify with details, only when a response contains
 *                                              suspicious feed items (ad-network URLs); no content is sent anywhere
 */
(function () {
  'use strict';

  const VERSION = '0.1.1';

  // ---------------------------------------------------------------- settings
  function parseArgs(raw) {
    const cfg = {
      blockUpload: true, blockImmersive: true, blockShorts: false,
      background: true, aggressive: false, diagnostic: false,
    };
    const put = (k, v) => {
      if (Object.prototype.hasOwnProperty.call(cfg, k) && (v === true || v === false || v === 'true' || v === 'false')) {
        cfg[k] = v === true || v === 'true';
      }
    };
    if (typeof raw === 'string') {
      for (const part of raw.split('&')) {
        const i = part.indexOf('=');
        if (i > 0) put(part.slice(0, i).trim(), part.slice(i + 1).trim());
      }
    } else if (raw && typeof raw === 'object') {
      for (const k of Object.keys(raw)) put(k, raw[k]);
    }
    // layout names that are always ads (checked on feed items)
    cfg.emlBlock = new Set(['inline_injection_entrypoint_layout.eml']);
    return cfg;
  }

  // ------------------------------------------------- protobuf wire primitives
  function readVarint(b, p) {
    let value = 0, mul = 1, byte, n = 0;
    do {
      if (p >= b.length || n++ > 9) throw new Error('bad varint');
      byte = b[p++];
      value += (byte & 0x7f) * mul;
      mul *= 128;
    } while (byte & 0x80);
    return [value, p];
  }

  function writeVarint(n) {
    const out = [];
    while (n >= 128) { out.push((n % 128) | 128); n = Math.floor(n / 128); }
    out.push(n);
    return Uint8Array.from(out);
  }

  function concat(chunks) {
    let len = 0;
    for (const c of chunks) len += c.length;
    const out = new Uint8Array(len);
    let p = 0;
    for (const c of chunks) { out.set(c, p); p += c.length; }
    return out;
  }

  // A message is an array of {no, wt, tagBytes, data}. Unknown fields are kept
  // byte for byte, so untouched parts survive a parse/encode round trip.
  function parse(b) {
    const fields = [];
    let p = 0;
    while (p < b.length) {
      const start = p;
      let tag;
      [tag, p] = readVarint(b, p);
      const no = Math.floor(tag / 8);
      const wt = tag - no * 8;
      if (no < 1) throw new Error('bad field number');
      const tagBytes = b.subarray(start, p);
      let data;
      if (wt === 0) {
        const s = p; [, p] = readVarint(b, p); data = b.subarray(s, p);
      } else if (wt === 1) {
        if (p + 8 > b.length) throw new Error('eof'); data = b.subarray(p, p + 8); p += 8;
      } else if (wt === 2) {
        let len; [len, p] = readVarint(b, p);
        if (p + len > b.length) throw new Error('eof');
        data = b.subarray(p, p + len); p += len;
      } else if (wt === 5) {
        if (p + 4 > b.length) throw new Error('eof'); data = b.subarray(p, p + 4); p += 4;
      } else {
        throw new Error('unsupported wire type');
      }
      fields.push({ no, wt, tagBytes, data });
    }
    return fields;
  }

  function encode(fields) {
    const chunks = [];
    for (const f of fields) {
      chunks.push(f.tagBytes);
      if (f.wt === 2) chunks.push(writeVarint(f.data.length));
      chunks.push(f.data);
    }
    return concat(chunks);
  }

  function mk(no, wt, data) {
    return { no, wt, tagBytes: writeVarint(no * 8 + wt), data };
  }

  // ------------------------------------------------------------ tree helpers
  function child(f) {
    try { return parse(f.data); } catch (e) { return null; }
  }

  // Run fn on the parsed body of every length-delimited field `no`; if fn says
  // it changed something, write the re-encoded body back.
  function editChild(fields, no, fn) {
    let changed = false;
    for (const f of fields) {
      if (f.no !== no || f.wt !== 2) continue;
      const kids = child(f);
      if (!kids) continue;
      if (fn(kids)) { f.data = encode(kids); changed = true; }
    }
    return changed;
  }

  // Collect the field lists found at the end of a path of field numbers.
  function dig(fields, nos) {
    let level = [fields];
    for (const no of nos) {
      const next = [];
      for (const list of level) {
        for (const f of list) {
          if (f.no === no && f.wt === 2) { const k = child(f); if (k) next.push(k); }
        }
      }
      level = next;
    }
    return level;
  }

  function removeWhere(fields, pred) {
    let n = 0;
    for (let i = fields.length - 1; i >= 0; i--) {
      if (pred(fields[i])) { fields.splice(i, 1); n++; }
    }
    return n;
  }

  // Like editChild along a path, but creates missing messages on the way.
  function mutate(fields, nos, fn) {
    if (nos.length === 0) return fn(fields);
    let f = fields.find(x => x.no === nos[0] && x.wt === 2);
    let created = false, kids;
    if (f) {
      kids = child(f);
      if (!kids) return false;
    } else {
      f = mk(nos[0], 2, new Uint8Array(0));
      fields.push(f); created = true; kids = [];
    }
    const changed = mutate(kids, nos.slice(1), fn);
    if (changed) f.data = encode(kids);
    else if (created) fields.splice(fields.indexOf(f), 1);
    return changed;
  }

  // Make varint field `no` equal `value` (0 means "absent" in proto3).
  function setVarint(fields, no, value) {
    const idx = fields.findIndex(f => f.no === no && f.wt === 0);
    if (value === 0) {
      if (idx < 0) return false;
      fields.splice(idx, 1); return true;
    }
    const data = writeVarint(value);
    if (idx >= 0) {
      const cur = fields[idx].data;
      if (cur.length === data.length && cur.every((v, i) => v === data[i])) return false;
      fields[idx] = mk(no, 0, data); return true;
    }
    fields.push(mk(no, 0, data));
    return true;
  }

  // ------------------------------------------------------------ byte helpers
  const enc = s => Uint8Array.from(s, c => c.charCodeAt(0));
  const PAGEAD = enc('pagead');
  // Ad payloads are big. Small fields that merely mention "pagead" (tracking
  // pointers) appear in normal items, so they must not count as proof.
  const MIN_AD_PAYLOAD = 1000;
  const bigPagead = bytes => bytes.length >= MIN_AD_PAYLOAD && has(bytes, PAGEAD);
  const AD_MARKERS = ['pagead', 'googleadservices', 'doubleclick'].map(enc);

  function has(bytes, needle) {
    const n = needle.length, last = bytes.length - n, first = needle[0];
    for (let i = bytes.indexOf(first); i !== -1 && i <= last; i = bytes.indexOf(first, i + 1)) {
      let j = 1;
      while (j < n && bytes[i + j] === needle[j]) j++;
      if (j === n) return true;
    }
    return false;
  }
  const hasAnyMarker = bytes => AD_MARKERS.some(m => has(bytes, m));

  function ascii(bytes, max) {
    let s = '';
    const n = Math.min(bytes.length, max || 120);
    for (let i = 0; i < n; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  // ----------------------------------------------- YouTube field numbers
  const T = {
    // Content / feed containers
    sectionList: 49399797, singleColumn: 58173949, tabRenderer: 58174010,
    itemSection: 50195462, shelf: 51845067, musicDesc: 221496734, reelShelf: 51431404,
    nextResult: 51779735,
    // one feed item and the places an ad can hide inside it
    element: 153515154, videoRendererContent: 172660663, videoContext: 168777401,
    layoutRender: 183314536, lyrics: 465160965,
    // Shorts
    reelWatchEndpoint: 139608561,
    // Guide (side menu)
    guideSection: 117866661, iconRender: 318370163, labelRender: 117501096,
    // player response: background and picture-in-picture
    backgroundRender: 64657230, pipRender: 151635310,
  };
  const KNOWN_SECTION = new Set([T.itemSection, T.shelf, T.musicDesc]);

  // ----------------------------------------------------------- feed cleaning
  // kind: 'strong' = proven ad signal, 'weak' = ad-network URL somewhere inside.
  function classify(data, cfg) {
    let fl;
    try { fl = parse(data); } catch (e) { return { kind: 'none', eml: '' }; }

    // 1) ad payload travels in a sibling field next to the video renderer
    if (fl.some(f => f.wt === 2 && f.no !== T.element && bigPagead(f.data))) return { kind: 'strong', eml: '' };

    // 2) ad payload inside unknown fields of the video content
    for (const vc of dig(fl, [T.element, T.videoRendererContent, 1, T.videoContext, 5])) {
      if (vc.some(f => f.wt === 2 && f.no !== T.lyrics && bigPagead(f.data))) return { kind: 'strong', eml: '' };
    }

    // 3) layout name
    let eml = '';
    for (const lr of dig(fl, [T.element, T.videoRendererContent, 2, T.layoutRender])) {
      const e = lr.find(f => f.no === 1 && f.wt === 2);
      if (e) { eml = ascii(e.data).split('|')[0]; break; }
    }
    if (cfg.emlBlock.has(eml)) return { kind: 'strong', eml };

    // 4) broad: ad-network URL anywhere in the item (only acted on when aggressive)
    if (hasAnyMarker(data)) return { kind: 'weak', eml };
    return { kind: 'none', eml };
  }

  const WEAK_BUDGET = 8; // most weak removals per response, a brake against false hits

  function cleanItems(kids, ctx, cfg) {
    let changed = false;
    for (let i = kids.length - 1; i >= 0; i--) {
      const f = kids[i];
      if (f.no !== 1 || f.wt !== 2) continue;
      ctx.stats.items++;
      const c = classify(f.data, cfg);
      let kill = c.kind === 'strong';
      if (c.kind === 'weak') {
        if (cfg.aggressive && ctx.stats.weakRemoved < WEAK_BUDGET) { kill = true; ctx.stats.weakRemoved++; }
        else ctx.stats.weakSkipped++;
      }
      if (ctx.dump) ctx.dump.push({ data: f.data, kind: c.kind, eml: c.eml, killed: kill });
      if (kill) { kids.splice(i, 1); ctx.stats.removed++; changed = true; }
      else if (c.eml) ctx.stats.kept[c.eml] = (ctx.stats.kept[c.eml] || 0) + 1;
    }
    return changed;
  }

  function cleanSectionList(kids, ctx, cfg) {
    let changed = false;
    for (let i = kids.length - 1; i >= 0; i--) {
      const f = kids[i];
      if (f.no !== 1 || f.wt !== 2) continue;
      const entry = child(f);
      if (!entry) continue;

      // A whole section of a kind we do not know, with ad-network URLs inside.
      if (cfg.aggressive && ctx.stats.weakRemoved < WEAK_BUDGET &&
          entry.length > 0 && !entry.some(e => KNOWN_SECTION.has(e.no)) && hasAnyMarker(f.data)) {
        kids.splice(i, 1); ctx.stats.sections++; ctx.stats.weakRemoved++; changed = true;
        continue;
      }

      let c = editChild(entry, T.itemSection, k => cleanItems(k, ctx, cfg));
      c = editChild(entry, T.shelf, shelf =>
        editChild(shelf, 5, rich => editChild(rich, T.reelShelf, k => cleanItems(k, ctx, cfg)))) || c;
      if (c) { f.data = encode(entry); changed = true; }
    }
    return changed;
  }

  function cleanContent(kids, ctx, cfg) {
    let changed = editChild(kids, T.sectionList, k => cleanSectionList(k, ctx, cfg));
    changed = editChild(kids, T.singleColumn, cols =>
      editChild(cols, 1, tab =>
        editChild(tab, T.tabRenderer, tr =>
          editChild(tr, 4, content => cleanContent(content, ctx, cfg))))) || changed;
    return changed;
  }

  // ------------------------------------------------------- player responses
  function cleanPlayer(fl, ctx, cfg) {
    let changed = removeWhere(fl, f => f.no === 7 || f.no === 68) > 0;       // adPlacements, adSlots
    changed = editChild(fl, 9, k => removeWhere(k, f => f.no === 18) > 0) || changed; // ad conversion tracking
    if (cfg.background) {
      // 2 = playabilityStatus; 11/64657230/1 = background allowed
      let c = mutate(fl, [2, 11, T.backgroundRender], k => setVarint(k, 1, 1));
      // 21/151635310: picture in picture allowed
      c = mutate(fl, [2, 21, T.pipRender], k => {
        let x = setVarint(k, 1, 1);
        x = setVarint(k, 4, 0) || x;
        x = setVarint(k, 6, 0) || x;
        x = setVarint(k, 8, 1) || x;
        return x;
      }) || c;
      changed = c || changed;
    }
    return changed;
  }

  // --------------------------------------------------------- other endpoints
  function cleanReel(fl) {
    let changed = false;
    for (let i = fl.length - 1; i >= 0; i--) {
      const f = fl[i];
      if (f.no !== 2 || f.wt !== 2) continue;
      const entry = child(f);
      if (!entry) continue;
      const isAd = dig(entry, [1, T.reelWatchEndpoint, 16]).some(k =>
        k.some(x => x.no === 1 && x.wt === 0 && x.data.length === 1 && x.data[0] === 1));
      if (isAd) { fl.splice(i, 1); changed = true; }
    }
    return changed;
  }

  function browseIdOf(kids) {
    for (const no of [T.iconRender, T.labelRender]) {
      for (const list of dig(kids, [no])) {
        const f = list.find(x => x.no === 1 && x.wt === 2);
        if (f) return ascii(f.data, 64);
      }
    }
    return '';
  }

  function cleanGuide(fl, ctx, cfg) {
    const ids = new Set(['SPunlimited']); // the Premium upsell entry
    if (cfg.blockUpload) ids.add('FEuploads');
    if (cfg.blockImmersive) ids.add('FEmusic_immersive');
    if (cfg.blockShorts) ids.add('FEshorts');
    let changed = false;
    for (const no of [4, 6]) {
      changed = editChild(fl, no, item =>
        editChild(item, T.guideSection, sec => {
          let c = false;
          for (let i = sec.length - 1; i >= 0; i--) {
            const r = sec[i];
            if (r.no !== 1 || r.wt !== 2) continue;
            const kids = child(r);
            if (!kids) continue;
            const id = browseIdOf(kids);
            if (id && ids.has(id)) { sec.splice(i, 1); c = true; }
          }
          return c;
        })) || changed;
    }
    return changed;
  }

  const handlers = {
    browse(fl, ctx, cfg) {
      let c = editChild(fl, 9, k => cleanContent(k, ctx, cfg));
      c = editChild(fl, 10, k => cleanContent(k, ctx, cfg)) || c;
      return c;
    },
    next(fl, ctx, cfg) {
      let c = editChild(fl, 7, k => editChild(k, T.nextResult, n => editChild(n, 1, content => cleanContent(content, ctx, cfg))));
      c = editChild(fl, 8, k => cleanContent(k, ctx, cfg)) || c;
      return c;
    },
    search(fl, ctx, cfg) {
      let c = editChild(fl, 4, k => cleanContent(k, ctx, cfg));
      c = editChild(fl, 7, cmd => {
        let x = editChild(cmd, T.itemSection, k => cleanItems(k, ctx, cfg));
        x = editChild(cmd, T.sectionList, k => cleanSectionList(k, ctx, cfg)) || x;
        return x;
      }) || c;
      return c;
    },
    player: cleanPlayer,
    get_watch(fl, ctx, cfg) {
      return editChild(fl, 1, content => {
        let c = editChild(content, 2, p => cleanPlayer(p, ctx, cfg));
        c = editChild(content, 3, n => handlers.next(n, ctx, cfg)) || c;
        return c;
      });
    },
    reel_watch_sequence: cleanReel,
    guide: cleanGuide,
  };

  // ------------------------------------------------------------------- main
  function toBytes(x) {
    if (x instanceof Uint8Array) return x;
    if (x instanceof ArrayBuffer) return new Uint8Array(x);
    if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
    return null;
  }

  // ---- diagnostics (only used when diagnostic=true) --------------------------
  const MARKER_NAMES = [['pagead', PAGEAD], ['googleadservices', AD_MARKERS[1]], ['doubleclick', AD_MARKERS[2]]];

  // A short, printable slice around the match. Everything after "?" is cut off,
  // so query parameters (ids, tokens) never reach the notification.
  function context(bytes, needle, name) {
    let at = 0;
    for (let i = bytes.indexOf(needle[0]); i !== -1; i = bytes.indexOf(needle[0], i + 1)) {
      let j = 1; while (j < needle.length && bytes[i + j] === needle[j]) j++;
      if (j === needle.length) { at = i; break; }
    }
    let out = '';
    for (let i = Math.max(0, at - 40); i < Math.min(bytes.length, at + name.length + 14); i++) {
      const c = bytes[i];
      out += c >= 32 && c < 127 ? String.fromCharCode(c) : '.';
    }
    const q = out.indexOf('?');
    return q >= 0 ? out.slice(0, q + 1) : out;
  }

  // Structure of one feed item: every nested field path, and where ad URLs sit.
  function describe(data) {
    const paths = new Set(), hits = [];
    let nodes = 0;
    function walk(fields, prefix, depth) {
      for (const f of fields) {
        if (++nodes > 900) return;
        const p = prefix + f.no;
        paths.add(p + (f.wt === 2 ? 'L' : 'V'));
        if (f.wt !== 2) continue;
        let kids = null;
        if (depth < 9 && f.data.length > 1) { try { kids = parse(f.data); } catch (e) { kids = null; } }
        const before = hits.length;
        if (kids && kids.length) walk(kids, p + '>', depth + 1);
        if (hits.length === before) {
          const found = MARKER_NAMES.filter(([, bytes]) => has(f.data, bytes));
          if (found.length) {
            hits.push({ path: p, len: f.data.length, names: found.map(x => x[0]).join('+'), ctx: context(f.data, found[0][1], found[0][0]) });
          }
        }
      }
    }
    try { walk(parse(data), '', 0); } catch (e) { /* ignore */ }
    return { paths, hits, top: (() => { try { return parse(data).map(f => f.no + ':' + (f.wt === 2 ? f.data.length : 'v')).join(','); } catch (e) { return '?'; } })() };
  }

  function report(name, ctx, changed) {
    try {
      const s = ctx.stats;
      if (!s.items || !(s.removed + s.weakSkipped + s.sections)) return;   // nothing suspicious: stay quiet
      const infos = (ctx.dump || []).slice(0, 40).map(d => Object.assign({ d }, describe(d.data)));
      const baseline = new Set();
      for (const x of infos) if (x.d.kind === 'none') for (const p of x.paths) baseline.add(p);
      const lines = ['v' + VERSION + ' ' + name + ': items ' + s.items + ', removed ' + s.removed +
        ' (broad ' + s.weakRemoved + ', sections ' + s.sections + '), broad skipped ' + s.weakSkipped +
        ', normal ' + infos.filter(x => x.d.kind === 'none').length];
      let shown = 0;
      for (const x of infos) {
        if (x.d.kind === 'none' || shown >= 4) continue;
        shown++;
        const only = [...x.paths].filter(p => !baseline.has(p)).slice(0, 14).join(' ');
        const hits = x.hits.slice(0, 3).map(h => h.names + '@' + h.path + ' L' + h.len + " '" + h.ctx + "'").join(' | ');
        lines.push('#' + shown + ' ' + x.d.kind + (x.d.killed ? ' REMOVED' : ' kept') + ' L' + x.d.data.length +
          ' eml=' + (x.d.eml || '-') + '\n top: ' + x.top + '\n hits: ' + (hits || '-') + '\n only-here: ' + (only || '-'));
      }
      const body = lines.join('\n').slice(0, 2400);
      if (typeof $notification !== 'undefined') $notification.post('YT adblock ' + VERSION, name + (changed ? ' (modified)' : ''), body);
    } catch (e) { /* diagnostics must never break playback */ }
  }

  function main() {
    const cfg = parseArgs(typeof $argument !== 'undefined' ? $argument : '');
    const name = String($request.url).split('?')[0].split('/').pop();
    const handler = handlers[name];
    if (!handler) return $done({});

    const bodyKey = $response.body != null ? 'body' : 'bodyBytes';
    const bytes = toBytes($response.body != null ? $response.body : $response.bodyBytes);
    if (!bytes || bytes.length === 0) return $done({});

    const ctx = { stats: { items: 0, removed: 0, weakRemoved: 0, weakSkipped: 0, sections: 0, kept: {} }, dump: cfg.diagnostic ? [] : null };
    let fields, changed = false;
    try {
      fields = parse(bytes);
      changed = handler(fields, ctx, cfg);
    } catch (e) {
      return $done({});
    }
    if (cfg.diagnostic) report(name, ctx, changed);
    if (!changed) return $done({});

    const headers = Object.assign({}, $response.headers);
    for (const k of Object.keys(headers)) {
      if (/^(content-length|content-encoding)$/i.test(k)) delete headers[k];
    }
    return $done({ [bodyKey]: encode(fields), headers });
  }

  try { main(); } catch (e) { $done({}); }
})();

/*
 * YouTube ad cleaner for Shadowrocket  -  DIAGNOSTIC BUILD 1.0.0-diag
 *
 * Same ad-removal rules as ../youtube.own.js 1.0.0, plus troubleshooting output (diagnostic, probe) and the
 * experimental aggressive mode. Use it only to find out why an ad slips through; for everyday use take
 * the clean script. With diagnostic=false (default) the extra code does not run.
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
 *   aggressive                               : EXPERIMENTAL, off by default. Also drop feed
 *                                              items that mention "pagead" anywhere inside
 *                                              (max 8 per response)
 *   diagnostic                               : notify with details, only when a response contains
 *                                              suspicious feed items; nothing leaves the device
 *   probe=text1|text2                        : diagnostic helper (needs diagnostic=true). Searches the
 *                                              WHOLE response of every youtubei request for this text
 *                                              (UTF-8, ASCII case-insensitive) and reports where it sits,
 *                                              e.g. probe=Реклама|rozetka. Never changes a response.
 */
(function () {
  'use strict';

  const VERSION = '1.0.0-diag';

  // ---------------------------------------------------------------- settings
  function utf8(str) {
    try {
      const e = encodeURIComponent(str), out = [];
      for (let i = 0; i < e.length; i++) {
        if (e[i] === '%') { out.push(parseInt(e.substr(i + 1, 2), 16)); i += 2; } else out.push(e.charCodeAt(i));
      }
      return Uint8Array.from(out);
    } catch (err) { return new Uint8Array(0); }
  }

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
    cfg.probe = [];
    const setProbe = v => {
      cfg.probe = String(v).split('|').map(x => x.trim()).filter(Boolean).slice(0, 3)
        .map(x => { const b = utf8(x.slice(0, 40)); return { text: x.slice(0, 40), bytes: b, lower: b.map(c => (c >= 65 && c <= 90 ? c + 32 : c)) }; });
    };
    if (typeof raw === 'string') {
      for (const part of raw.split('&')) {
        const i = part.indexOf('=');
        if (i <= 0) continue;
        const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
        if (k === 'probe') setProbe(v); else put(k, v);
      }
    } else if (raw && typeof raw === 'object') {
      for (const k of Object.keys(raw)) { if (k === 'probe') setProbe(raw[k]); else put(k, raw[k]); }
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
  // Only "pagead" counts for classification. "doubleclick" and "googleadservices" are present in
  // ordinary feed items too (seen on a real device), so they are reported but never acted on.
  const AD_MARKERS = ['pagead'].map(enc);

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

  // ASCII case-insensitive search; `lower` must already be lower-cased.
  function indexOfCI(bytes, lower) {
    const n = lower.length, last = bytes.length - n;
    if (!n) return -1;
    outer: for (let i = 0; i <= last; i++) {
      for (let j = 0; j < n; j++) {
        let b = bytes[i + j];
        if (b >= 65 && b <= 90) b += 32;
        if (b !== lower[j]) continue outer;
      }
      return i;
    }
    return -1;
  }
  const hasProbe = (bytes, probes) => probes.some(pr => pr.lower.length > 0 && indexOfCI(bytes, pr.lower) >= 0);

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

  function cleanItems(kids, ctx, cfg, no) {
    const itemNo = no || 1;               // entries of a feed list are repeated field 1, or 2 in the mini feed
    let changed = false;
    for (let i = kids.length - 1; i >= 0; i--) {
      const f = kids[i];
      if (f.no !== itemNo || f.wt !== 2) continue;
      if (!ctx.deep) ctx.stats.items++;
      const c = classify(f.data, cfg);
      let kill = c.kind === 'strong';
      if (c.kind === 'weak' && !ctx.deep) {
        if (cfg.aggressive && ctx.stats.weakRemoved < WEAK_BUDGET) { kill = true; ctx.stats.weakRemoved++; }
        else ctx.stats.weakSkipped++;
      }
      if (ctx.dump && (!ctx.deep || kill)) ctx.dump.push({ data: f.data, kind: c.kind, eml: c.eml, killed: kill });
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

  // YouTube wraps the same item lists in different, changing containers (seen on a real device:
  // 49399797 > 32 > 1 > 6 > 1 > 50195462). Instead of listing every wrapper, look for item
  // sections (50195462) at any depth, but only inside branches that mention "pagead" at all,
  // and only remove items with a STRONG ad signal.
  function cleanDeep(fields, ctx, cfg) {
    ctx.deep = true;
    let nodes = 0;
    function walk(list, depth) {
      let changed = false;
      for (const f of list) {
        if (++nodes > 20000) return changed;
        if (f.wt !== 2 || f.no === T.element || f.data.length < PAGEAD.length || !has(f.data, PAGEAD)) continue;
        const kids = child(f);
        if (!kids) continue;
        let c = false;
        if (f.no === T.itemSection) c = cleanItems(kids, ctx, cfg);
        else if (depth < 14) c = walk(kids, depth + 1);
        if (c) { f.data = encode(kids); changed = true; }
      }
      return changed;
    }
    try { return walk(fields, 0); } finally { ctx.deep = false; }
  }

  // The list shown under the mini player / on the watch screen. Seen on a real device:
  // next > 14 > 78882851 > 3 > 29209665 > repeated field 2, each entry an element item like in the feed.
  function cleanMiniFeed(fl, ctx, cfg) {
    return editChild(fl, 14, a =>
      editChild(a, 78882851, b =>
        editChild(b, 3, c =>
          editChild(c, 29209665, d => cleanItems(d, ctx, cfg, 2)))));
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
      c = cleanDeep(fl, ctx, cfg) || c;
      return c;
    },
    next(fl, ctx, cfg) {
      let c = editChild(fl, 7, k => editChild(k, T.nextResult, n => editChild(n, 1, content => cleanContent(content, ctx, cfg))));
      c = editChild(fl, 8, k => cleanContent(k, ctx, cfg)) || c;
      c = cleanMiniFeed(fl, ctx, cfg) || c;
      c = cleanDeep(fl, ctx, cfg) || c;
      return c;
    },
    search(fl, ctx, cfg) {
      let c = editChild(fl, 4, k => cleanContent(k, ctx, cfg));
      c = editChild(fl, 7, cmd => {
        let x = editChild(cmd, T.itemSection, k => cleanItems(k, ctx, cfg));
        x = editChild(cmd, T.sectionList, k => cleanSectionList(k, ctx, cfg)) || x;
        return x;
      }) || c;
      c = cleanDeep(fl, ctx, cfg) || c;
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

  // ---- diagnostics (only used when diagnostic=true) --------------------------
  const MARKER_NAMES = [['pagead', PAGEAD], ['googleadservices', enc('googleadservices')], ['doubleclick', enc('doubleclick')]];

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

  // Structure of one feed item: every nested field path, where ad-network URLs sit and
  // where the probe texts sit.
  function describe(data, probes) {
    const paths = new Set(), hits = [], probeHits = [];
    let nodes = 0;
    function walk(fields, prefix, depth) {
      for (const f of fields) {
        if (++nodes > 6000) return;
        const p = prefix + f.no;
        paths.add(p + (f.wt === 2 ? 'L' : 'V'));
        if (f.wt !== 2) continue;
        let kids = null;
        if (depth < 11 && f.data.length > 1) { try { kids = parse(f.data); } catch (e) { kids = null; } }
        const beforeH = hits.length, beforeP = probeHits.length;
        if (kids && kids.length) walk(kids, p + '>', depth + 1);
        if (hits.length === beforeH) {
          const found = MARKER_NAMES.filter(([, bytes]) => has(f.data, bytes));
          if (found.length) {
            hits.push({ path: p, len: f.data.length, names: found.map(x => x[0]).join('+'), ctx: context(f.data, found[0][1], found[0][0]) });
          }
        }
        if (probeHits.length === beforeP) {
          for (const pr of probes) {
            if (pr.lower.length && indexOfCI(f.data, pr.lower) >= 0) probeHits.push({ path: p, len: f.data.length, text: pr.text });
          }
        }
      }
    }
    let top = '?';
    try {
      const fl = parse(data);
      top = fl.map(f => f.no + ':' + (f.wt === 2 ? f.data.length : 'v')).join(',');
      walk(fl, '', 0);
    } catch (e) { /* ignore */ }
    return { paths, hits, probeHits, top };
  }

  // Search the whole response for the probe texts. Only subtrees that contain a probe are
  // opened, so this stays cheap even on big responses.
  function scanProbe(fields, probes) {
    const hits = [];
    let nodes = 0;
    function walk(list, prefix, depth) {
      for (const f of list) {
        if (hits.length >= 14 || ++nodes > 30000) return;
        if (f.wt !== 2) continue;
        const matching = probes.filter(pr => pr.lower.length > 0 && indexOfCI(f.data, pr.lower) >= 0);
        if (!matching.length) continue;
        const p = prefix + f.no;
        let kids = null;
        if (depth < 16 && f.data.length > 1) { try { kids = parse(f.data); } catch (e) { kids = null; } }
        if (kids && kids.length) {
          const before = hits.length;
          walk(kids, p + '>', depth + 1);
          if (hits.length === before) for (const pr of matching) hits.push({ path: p, len: f.data.length, text: pr.text });
        } else {
          for (const pr of matching) hits.push({ path: p, len: f.data.length, text: pr.text });
        }
      }
    }
    walk(fields, '', 0);
    return hits;
  }

  function report(name, ctx, changed, cfg, scanHits, size) {
    try {
      const s = ctx.stats, probes = cfg.probe;
      const dump = (ctx.dump || []).slice().reverse();                    // natural feed order
      const flaggedDump = dump.filter(d => (probes.length ? hasProbe(d.data, probes) : d.kind !== 'none'));
      const suspicious = s.removed + s.weakSkipped + s.sections;
      const lines = [];

      if (scanHits && scanHits.length) {
        lines.push('v' + VERSION + ' ' + name + ' (' + Math.round(size / 1024) + ' KB), probe hits anywhere in the response:');
        for (const h of scanHits) lines.push(' ' + h.text + ' @' + h.path + ' L' + h.len);
      }

      if (s.items && (probes.length ? flaggedDump.length : suspicious)) {
        const baselineDump = dump.filter(d => flaggedDump.indexOf(d) < 0).slice(0, 8);
        const infos = flaggedDump.slice(0, 6).concat(baselineDump).map(d => Object.assign({ d }, describe(d.data, probes)));
        const group = infos.slice(0, Math.min(6, flaggedDump.length));
        const rest = infos.slice(group.length);
        const baseline = new Set();
        for (const x of rest) for (const p of x.paths) baseline.add(p);
        const count = new Map();
        for (const x of infos) for (const p of x.paths) count.set(p, (count.get(p) || 0) + 1);
        const distinct = x => [...x.paths]
          .filter(p => (rest.length ? !baseline.has(p) : count.get(p) < infos.length))
          .sort((a, b) => a.length - b.length);
        lines.push('v' + VERSION + ' ' + name + ': items ' + s.items + ', removed ' + s.removed +
          ' (broad ' + s.weakRemoved + ', sections ' + s.sections + '), broad skipped ' + s.weakSkipped +
          '; compared ' + infos.length + ' (' + group.length + ' flagged, ' + rest.length + ' others)' +
          (probes.length ? '; probe ' + probes.map(x => x.text).join('|') : ''));
        let shown = 0;
        for (const x of group) {
          if (shown >= 5) break;
          shown++;
          const only = distinct(x);
          const pr = x.probeHits.slice(0, 4).map(h => h.text + '@' + h.path + ' L' + h.len).join(' | ');
          const hits = x.hits.slice(0, 2).map(h => h.names + '@' + h.path + ' L' + h.len + " '" + h.ctx + "'").join(' | ');
          lines.push('#' + shown + ' ' + x.d.kind + (x.d.killed ? ' REMOVED' : ' kept') + ' L' + x.d.data.length +
            ' eml=' + (x.d.eml || '-') + '\n top: ' + x.top +
            (probes.length ? '\n probe: ' + (pr || '-') : '') +
            '\n hits: ' + (hits || '-') +
            '\n only-here(' + only.length + '): ' + (only.slice(0, 32).join(' ') || '-'));
        }
      }
      if (!lines.length) return;                                          // nothing to tell: stay quiet
      const body = lines.join('\n').slice(0, 3800);
      if (typeof $notification !== 'undefined') $notification.post('YT adblock ' + VERSION, name + (changed ? ' (modified)' : ''), body);
    } catch (e) { /* diagnostics must never break playback */ }
  }

  // ------------------------------------------------------------------- main
  function toBytes(x) {
    if (x instanceof Uint8Array) return x;
    if (x instanceof ArrayBuffer) return new Uint8Array(x);
    if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
    return null;
  }

  function main() {
    const cfg = parseArgs(typeof $argument !== 'undefined' ? $argument : '');
    const name = String($request.url).split('?')[0].split('/').pop();
    const handler = handlers[name];
    const probing = cfg.diagnostic && cfg.probe.length > 0;
    if (!handler && !probing) return $done({});

    const bodyKey = $response.body != null ? 'body' : 'bodyBytes';
    const bytes = toBytes($response.body != null ? $response.body : $response.bodyBytes);
    if (!bytes || bytes.length === 0) return $done({});

    const ctx = { stats: { items: 0, removed: 0, weakRemoved: 0, weakSkipped: 0, sections: 0, kept: {} }, dump: cfg.diagnostic ? [] : null };
    let fields, scanHits = null, changed = false;
    try { fields = parse(bytes); } catch (e) { return $done({}); }
    if (probing && bytes.length < 4000000) { try { scanHits = scanProbe(fields, cfg.probe); } catch (e) { scanHits = null; } }

    if (!handler) {                                   // diagnostics only: an endpoint we do not rewrite
      report(name, ctx, false, cfg, scanHits, bytes.length);
      return $done({});
    }
    try { changed = handler(fields, ctx, cfg); } catch (e) { return $done({}); }
    if (cfg.diagnostic) report(name, ctx, changed, cfg, scanHits, bytes.length);
    if (!changed) return $done({});

    const headers = Object.assign({}, $response.headers);
    for (const k of Object.keys(headers)) {
      if (/^(content-length|content-encoding)$/i.test(k)) delete headers[k];
    }
    return $done({ [bodyKey]: encode(fields), headers });
  }

  try { main(); } catch (e) { $done({}); }
})();

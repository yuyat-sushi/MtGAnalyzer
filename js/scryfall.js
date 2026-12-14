/*
 * Scryfall API クライアント
 * - 全リクエストを1本のキューに通し、最低 REQUEST_INTERVAL_MS の間隔を空ける
 *   （Scryfall推奨: 1リクエストあたり50〜100ms、平均10req/s以下）
 * - 429 (Too Many Requests) を受けたら指数バックオフで再試行
 * - 取得したカードは localStorage に24時間キャッシュ（Scryfall推奨のキャッシュ期間）
 * - デッキ読込は /cards/collection で最大75枚ずつまとめて取得し、リクエスト数を最小化
 */
(function (global) {
  'use strict';

  const API = 'https://api.scryfall.com';
  const REQUEST_INTERVAL_MS = 120;      // 余裕を持って 約8req/s
  const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
  const CACHE_PREFIX = 'mtga.card.';
  const CACHE_INDEX = 'mtga.cardIndex'; // 名前の別名 → 正規名
  const MAX_RETRY = 4;

  // ---------- リクエストキュー ----------
  const queue = [];
  let running = false;
  let lastRequestAt = 0;
  const listeners = new Set();
  let stats = { sent: 0, cacheHits: 0, pending: 0 };

  function notify() { stats.pending = queue.length; listeners.forEach(fn => fn({ ...stats })); }
  function onStats(fn) { listeners.add(fn); fn({ ...stats }); }

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  function enqueue(url, options) {
    return new Promise((resolve, reject) => {
      queue.push({ url, options, resolve, reject, tries: 0 });
      notify();
      pump();
    });
  }

  async function pump() {
    if (running) return;
    running = true;
    while (queue.length) {
      const job = queue[0];
      const wait = lastRequestAt + REQUEST_INTERVAL_MS - Date.now();
      if (wait > 0) await sleep(wait);
      lastRequestAt = Date.now();
      stats.sent++;
      try {
        const res = await fetch(job.url, {
          ...job.options,
          headers: { 'Accept': 'application/json', ...(job.options && job.options.headers) }
        });
        if (res.status === 429 && job.tries < MAX_RETRY) {
          job.tries++;
          const retryAfter = Number(res.headers.get('Retry-After'));
          const backoff = retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** job.tries;
          console.warn('[scryfall] 429 受信。' + backoff + 'ms 待機して再試行');
          lastRequestAt = Date.now() + backoff; // キュー全体を止める
          continue;
        }
        queue.shift();
        const body = await res.json().catch(() => null);
        if (!res.ok && res.status !== 404) {
          job.reject(new Error((body && body.details) || ('HTTP ' + res.status)));
        } else {
          job.resolve({ status: res.status, body });
        }
      } catch (err) {
        queue.shift();
        job.reject(err);
      }
      notify();
    }
    running = false;
    notify();
  }

  // ---------- キャッシュ ----------
  const norm = name => String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');

  function readIndex() {
    try { return JSON.parse(localStorage.getItem(CACHE_INDEX) || '{}'); } catch (e) { return {}; }
  }
  let aliasIndex = readIndex();
  function saveIndex() {
    try { localStorage.setItem(CACHE_INDEX, JSON.stringify(aliasIndex)); } catch (e) { /* 容量超過は無視 */ }
  }

  function cacheGet(name) {
    const key = aliasIndex[norm(name)] || norm(name);
    try {
      const raw = localStorage.getItem(CACHE_PREFIX + key);
      if (!raw) return null;
      const entry = JSON.parse(raw);
      if (Date.now() - entry.t > CACHE_TTL_MS) return null;
      return entry.c;
    } catch (e) { return null; }
  }

  function cachePut(card, ...aliases) {
    const key = norm(card.name);
    try {
      localStorage.setItem(CACHE_PREFIX + key, JSON.stringify({ t: Date.now(), c: card }));
    } catch (e) {
      pruneCache();
      try { localStorage.setItem(CACHE_PREFIX + key, JSON.stringify({ t: Date.now(), c: card })); } catch (e2) { /* 諦める */ }
    }
    aliasIndex[key] = key;
    // 別名は、同じ名前の別のカード（例: Seething Song と、片面が Seething Song の Blazing Firesinger）を上書きしない
    const setAlias = a => { const k = norm(a); if (k !== key && aliasIndex[k] === k) return; aliasIndex[k] = key; };
    if (card.faceNames) card.faceNames.forEach(setAlias);
    // MTGO表記ゆれ（"Fire/Ice" "Fire / Ice"）も同じカードとして引けるようにする
    setAlias(card.name.replace(/ \/\/ /g, '/'));
    setAlias(card.name.replace(/ \/\/ /g, ' / '));
    if (card.printedName) setAlias(card.printedName);
    aliases.filter(Boolean).forEach(setAlias);
    saveIndex();
  }

  function pruneCache() {
    const now = Date.now();
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(CACHE_PREFIX)) continue;
      try {
        const e = JSON.parse(localStorage.getItem(k));
        if (now - e.t > CACHE_TTL_MS) localStorage.removeItem(k);
      } catch (err) { localStorage.removeItem(k); }
    }
  }

  function clearCache() {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && (k.startsWith(CACHE_PREFIX) || k.startsWith(JA_PREFIX))) localStorage.removeItem(k);
    }
    jaMem.clear();
    aliasIndex = {};
    saveIndex();
  }

  // ---------- カードデータの圧縮（必要な項目だけ保存） ----------
  // 変換処理は js/cardmodel.js（集計スクリプトと共通）
  const slim = global.CardModel.slim;

  // ---------- 公開API ----------

  /** 名前の配列を受け取り、{ found: Map(入力名→card), notFound: [] } を返す */
  async function fetchCardsByName(names, onProgress) {
    const found = new Map();
    const missing = [];
    for (const n of names) {
      const hit = cacheGet(n);
      if (hit) { found.set(n, hit); stats.cacheHits++; } else missing.push(n);
    }
    notify();

    const notFound = [];
    // 75枚ずつ /cards/collection
    for (let i = 0; i < missing.length; i += 75) {
      const chunk = missing.slice(i, i + 75);
      const identifiers = chunk.map(n => ({ name: lookupName(n) }));
      const { body } = await enqueue(API + '/cards/collection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifiers })
      });
      const data = (body && body.data) || [];
      // 返ってきたカードを入力名に対応づける
      //   片面の名前より、カード全体の名前の一致を優先する（同じ名前の片面を持つ別のカードと取り違えないため）
      //   デッキに採用できないカード（トークン・テーマカードなど）は使わず、同じ名前なら使えるフォーマットが多い方を選ぶ
      const CM = global.CardModel;
      const putBetter = (m, k, card) => { const p = m.get(k); if (!p || CM.legalCount(card) > CM.legalCount(p)) m.set(k, card); };
      const cards = data.filter(CM.isDeckCard).map(slim);
      const faceMap = new Map(), fullMap = new Map();
      cards.forEach(card => {
        [...(card.faceNames || []), card.name.split(' // ')[0]].forEach(k => putBetter(faceMap, norm(k), card));
        putBetter(fullMap, norm(card.name), card);
      });
      const byNorm = new Map([...faceMap, ...fullMap]); // 全体の名前の一致が片面の名前より優先
      chunk.forEach(n => {
        const card = byNorm.get(norm(lookupName(n))) || byNorm.get(norm(lookupName(n).split(' // ')[0]));
        if (card) { cachePut(card, n); found.set(n, card); }
        else notFound.push(n);
      });
      if (onProgress) onProgress(Math.min(i + 75, missing.length), missing.length);
    }

    // collection で見つからなかったものは fuzzy 検索で1枚ずつ救済（キュー経由）
    const stillMissing = [];
    for (const n of notFound) {
      const card = await fetchNamed(n, true).catch(() => null);
      if (card) found.set(n, card); else stillMissing.push(n);
    }
    return { found, notFound: stillMissing };
  }

  // MTGO の別名（Through the Omenpaths の名前など）→ 正式名。キーは norm した名前
  let nameAliases = new Map();
  function setAliases(obj) {
    nameAliases = new Map(Object.entries(obj || {}).map(([k, v]) => [norm(k), v]));
  }

  // MTGO表記 "Fire/Ice" → Scryfall表記 "Fire // Ice"。別名は正式名に置き換える
  function lookupName(n) {
    let s = String(n).trim();
    if (/[^/]\/[^/]/.test(s) && !s.includes('//')) s = s.replace(/\s*\/\s*/, ' // ');
    return nameAliases.get(norm(s)) || s;
  }

  async function fetchNamed(name, fuzzy) {
    const hit = cacheGet(name);
    if (hit) { stats.cacheHits++; notify(); return hit; }
    const param = fuzzy ? 'fuzzy' : 'exact';
    const { status, body } = await enqueue(API + '/cards/named?' + param + '=' + encodeURIComponent(lookupName(name)));
    if (status === 404 || !body || body.object === 'error') return null;
    if (!global.CardModel.isDeckCard(body)) return null; // トークン・テーマカードなどはデッキに入れない
    const card = slim(body);
    cachePut(card, name);
    return card;
  }

  /** 検索（日本語名も可）。最大 limit 件 */
  async function search(query, limit = 30) {
    const isJa = /[぀-ヿ一-龯]/.test(query);
    const q = isJa ? `${query} lang:ja` : query;
    const url = API + '/cards/search?unique=cards&order=name&include_multilingual=' + (isJa ? 'true' : 'false') +
      '&q=' + encodeURIComponent(q);
    const { status, body } = await enqueue(url);
    if (status === 404 || !body || !body.data) return [];
    return body.data.filter(global.CardModel.isDeckCard).slice(0, limit).map(raw => {
      const card = slim(raw);
      // 日本語版で取れた場合も、英語名をキーにキャッシュ
      cachePut(card, card.printedName);
      if (card.printedName && !jaPeek(card.name)) jaPut(card.name, { n: card.printedName });
      return card;
    });
  }

  /** 入力補完（英語名） */
  async function autocomplete(text) {
    if (!text || text.length < 2) return [];
    const { body } = await enqueue(API + '/cards/autocomplete?q=' + encodeURIComponent(text));
    return (body && body.data) || [];
  }

  // ---------- 日本語版（カード名・印刷されたテキスト） ----------
  // 英語名をキーに、いちばん新しい日本語版の印刷から取る。日本語版がないカードは none: true で覚えておく
  const JA_PREFIX = 'mtga.ja.';
  const JA_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  const jaMem = new Map();
  function jaPeek(name) {
    const k = norm(name);
    if (jaMem.has(k)) return jaMem.get(k);
    let e = null;
    try { e = JSON.parse(localStorage.getItem(JA_PREFIX + k)); } catch (err) { e = null; }
    if (e && Date.now() - e.at > JA_TTL_MS) e = null;
    jaMem.set(k, e);
    return e;
  }
  function jaPut(name, e) {
    const k = norm(name);
    e.at = Date.now();
    jaMem.set(k, e);
    try { localStorage.setItem(JA_PREFIX + k, JSON.stringify(e)); } catch (err) { /* 容量超過は無視 */ }
  }
  function jaFromRaw(raw) {
    const f = raw.card_faces || [];
    const name = raw.printed_name || f.map(x => x.printed_name).filter(Boolean).join(' // ') || null;
    const text = raw.printed_text != null ? raw.printed_text : (f.length ? f.map(x => x.printed_text || '').join('\n//\n') : null);
    const type = raw.printed_type_line || f.map(x => x.printed_type_line).filter(Boolean).join(' // ') || null;
    return { n: name, tx: text, ty: type };
  }
  /** 英語名の配列 → Map(英語名 → { n, tx, ty, none? })。テキストまで持っているものはキャッシュから返す */
  async function fetchJa(names) {
    const out = new Map(), need = [];
    names.forEach(n => { const h = jaPeek(n); if (h && 'tx' in h) out.set(n, h); else need.push(n); });
    for (let i = 0; i < need.length; i += 15) {
      const chunk = need.slice(i, i + 15);
      const q = 'lang:ja (' + chunk.map(n => '!"' + String(n).replace(/"/g, '') + '"').join(' or ') + ')';
      let url = API + '/cards/search?unique=prints&order=released&dir=desc&include_multilingual=true&q=' + encodeURIComponent(q);
      const best = new Map();
      try {
        for (let page = 0; url && page < 4; page++) {
          const { status, body } = await enqueue(url);
          if (status === 404 || !body || !body.data) break;
          body.data.forEach(raw => { const k = norm(raw.name); if (!best.has(k)) best.set(k, jaFromRaw(raw)); });
          url = body.has_more ? body.next_page : null;
        }
      } catch (err) { console.warn('[scryfall] 日本語版の取得に失敗', err); continue; }
      chunk.forEach(n => {
        const e = best.get(norm(n)) || { n: null, tx: null, ty: null, none: true };
        jaPut(n, e);
        out.set(n, e);
      });
    }
    return out;
  }

  pruneCache();

  global.Scryfall = { fetchCardsByName, fetchNamed, search, autocomplete, onStats, clearCache, lookupName, setAliases, fetchJa, jaPeek };
})(window);

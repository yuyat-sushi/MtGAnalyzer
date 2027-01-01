/*
 * 一人回しシミュレーション（相手が何もしない前提）
 * デッキをシャッフルして1ターンずつ動かし、土地を置いて呪文を唱える。
 * ターンごとに出せるマナ、カードごとに何ターン目までに唱えられたか、
 * 何もできなかったターン、妨害を構えられたかを集計する。
 * - 土地のマナ量はテキストから読み取る（2マナ土地、Tron、神座、Cabal Coffers、条件付きのマナ）
 * - タップ状態で出る土地、バウンスランド、フェッチランド
 * - 土地サーチ（手札へ／戦場へ）、ライブラリー操作（占術・キャントリップ・上から探す）
 * - 運命を貪るもの（Devourer of Destiny）などの初手公開
 * マリガンはせず、最初の7枚をキープする前提。
 */
(function (global) {
  'use strict';

  // 効果タグ（トークンの読み取りに使う）。Node.js では require、ブラウザでは window.Tags
  const Tags = (typeof module !== 'undefined' && module.exports) ? require('./tags.js') : global.Tags;

  const NUM = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, x: 0 };
  const num = s => (s in NUM ? NUM[String(s).toLowerCase()] : (parseInt(s, 10) || 0));
  const norm = s => String(s || '').replace(/[’‘]/g, "'");
  const frontType = c => norm(c.typeLine).split('//')[0];
  // 両面カードは表面だけを見る。注釈文は除く
  const frontOracle = c => norm(c.oracle).split(/\n\/\/\n/)[0].replace(/\([^)]*\)/g, '');
  // 土地のマナ能力は注釈文（基本土地の「({T}: Add {G}.)」など）にも書かれているので括弧だけ外す
  const landOracle = c => norm(c.oracle).split(/\n\/\/\n/)[0].replace(/[()]/g, '');
  const isLandCard = c => /\bLand\b/.test(frontType(c));
  const symCount = s => (String(s).match(/\{[^}]+\}/g) || []).length;
  const genericCost = s => { const m = String(s).match(/\{(\d+)\}/); return m ? +m[1] : 0; };
  const LAND_TYPES = ['Plains', 'Island', 'Swamp', 'Mountain', 'Forest'];

  // ---------- 土地サーチ ----------
  // 「ライブラリーから土地を探す」文を読む（相手が探すもの、土地以外を探すものは除く）
  function searchSpec(card) {
    const text = frontOracle(card);
    // Scapeshift（土地を好きな数だけ生け贄にして同じ数を探す）は土地を増やさないので、土地サーチとしては扱わない
    if (/sacrifice any number of lands/i.test(text)) return null;
    for (const line of text.split('\n')) {
      const m = line.match(/search your library for (.+?)(?:,? (?:and )?put |,? reveal|, then|\.|$)/i);
      if (!m) continue;
      const phrase = m[1];
      if (/creature|artifact|enchantment|instant|sorcery|planeswalker|nonbasic/i.test(phrase)) continue;
      const types = LAND_TYPES.filter(t => new RegExp(`\\b${t}\\b`).test(phrase));
      if (!types.length && !/\bland\b/i.test(phrase)) continue;
      const rest = line.slice(m.index);
      const toBf = /onto the battlefield/i.test(rest);
      const toHand = /into your hand/i.test(rest);
      if (!toBf && !toHand) continue;
      // 起動型能力ならコストを読む（Expedition Map: {2}, {T}, Sacrifice ～: Search ...）
      const pre = line.slice(0, m.index);
      const colon = pre.lastIndexOf(':');
      let ability = null;
      if (colon >= 0 && !/^\s*(When|Whenever|At)\b/i.test(pre)) {
        const cost = pre.slice(0, colon);
        if (/Sacrifice an? (?!.*\bthis\b)/i.test(cost) && !new RegExp(`Sacrifice ${escapeRe(norm(card.name))}`, 'i').test(cost) && !/Sacrifice this/i.test(cost)) {
          // 自分以外のパーマネントを生け贄に捧げる起動型能力（Knight of the Reliquaryなど）は扱わない
          continue;
        }
        ability = { cost: genericCost(cost), tap: /\{T\}/.test(cost) };
      }
      const nm = phrase.match(/up to (two|three|four)\b/i);
      return {
        n: nm ? num(nm[1].toLowerCase()) : 1, // 一度に探す枚数（Primeval Titan は2枚）
        basic: /\bbasic\b/i.test(phrase),
        types: types.length ? types : null,
        dest: toBf ? 'battlefield' : 'hand',
        tapped: /onto the battlefield tapped/i.test(rest),
        alsoHand: toBf && toHand, // Cultivate など
        sacLand: /sacrifice a land/i.test(text) && !ability, // Crop Rotation
        ability
      };
    }
    return null;
  }
  const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  // ---------- ライブラリー操作 ----------
  function digSpec(card) {
    const t = frontType(card);
    if (isLandCard(card)) return null;
    const text = frontOracle(card);
    const out = { draw: 0, scry: 0, dig: 0, digLand: true, scryFirst: false, cost: card.cmc || 0, reveal: 0 };
    // 初手で公開して最初のアップキープに上を見る（Devourer of Destiny）
    const rv = text.match(/reveal this card from your opening hand[\s\S]*?look at the top (\w+) cards/i);
    if (rv) out.reveal = num(rv[1]);
    if (/\bCreature\b/.test(t)) return out.reveal ? out : null;
    // インスタント・ソーサリーは重さに関係なく読む（以前はマナの伸びだけを測っていたので2マナ以下だけだった）。アーティファクトは2マナ以下
    const cheap = /\b(Instant|Sorcery)\b/.test(t) || ((card.cmc || 0) <= 2 && /\bArtifact\b/.test(t));
    if (!cheap) return out.reveal ? out : null;
    let firstScry = -1, firstDraw = -1;
    for (const line of text.split('\n')) {
      // 起動型能力の追加コスト（Relic of Progenitus など）。マナを出す能力なら差し引きゼロ
      const colon = line.indexOf(':');
      const actCost = colon > 0 && /\{/.test(line.slice(0, colon)) && !/\bAdd\b/.test(line) ? genericCost(line.slice(0, colon)) : 0;
      // 「Target player draws two cards.」（Deep Analysis）は自分が引くものとして読む
      const dm = line.match(/(?:^|[.:,]\s*|then )draw (a|one|two|three|four|five|six|seven) cards?/i) || line.match(/^\s*target player draws (a|one|two|three|four|five|six|seven) cards?/i);
      if (dm && !/each (player|opponent)|opponent draws|target (opponent|player) (?!draws)/i.test(line)) {
        out.draw += num(dm[1]); out.cost += actCost;
        if (firstDraw < 0) firstDraw = text.indexOf(dm[0]);
      }
      // 公開して相手が山分け（Fact or Fiction）: 相手は良い方を分けてくるので、少ない方の山（上5枚なら2枚）を引く近似
      const pf = line.match(/reveal the top (\w+) cards of your library\. An opponent separates those cards into two piles\. Put one pile into your hand/i);
      if (pf) out.draw += Math.floor(num(pf[1].toLowerCase()) / 2);
      // 引いたあとに手札を戻す（Brainstorm・Brainsurge: 「put two cards from your hand on top of your library」、Amass the Components は底）
      const pb = line.match(/then put (a|one|two|three|four) cards? from your hand (on top of|on the bottom of) your library/i);
      if (pb) out.putBack = { n: num(pb[1]), top: /top/i.test(pb[2]) };
      // 引いたあとに捨てる（Faithless Looting・Frantic Search）
      const dc = line.match(/\bthen discard (a|one|two|three) cards?/i);
      if (dc && !/(target|each) (player|opponent)/i.test(line)) out.discard = (out.discard || 0) + num(dc[1]);
      // めくってプレイする（Reckless Impulse・Wrenn's Resolve: 上から N 枚を追放して、次のターンの終わりまで／このターンにプレイできる）
      const im = line.match(/exile the top (\w+) cards? of your library\.?[^.]*?(?:\.\s*)?(until the end of your next turn|until end of turn|this turn)?,? you may play (?:them|those cards|that card|it)(?: (this turn|until the end of your next turn))?/i);
      if (im && num(im[1]) > 0) out.impulse = { n: num(im[1]), next: /next turn/i.test((im[2] || '') + (im[3] || '')) };
      const sm = line.match(/\b(?:Scry|Surveil) (\d+)/i);
      if (sm) { out.scry = Math.max(out.scry, +sm[1]); if (firstScry < 0) firstScry = text.indexOf(sm[0]); }
      if (/look at the top card of your library\. You may put (?:it|that card) into your graveyard/i.test(line)) {
        out.scry = Math.max(out.scry, 1); if (firstScry < 0) firstScry = text.indexOf('look at the top card');
      }
      const lk = line.match(/look at the top (\w+) cards of your library/i);
      if (lk) {
        const n = num(lk[1]);
        if (/into your hand/i.test(line)) {
          out.dig = Math.max(out.dig, n);
          // 手札に入れる枚数（Stock Up: 2枚）。Flow State は墓地にインスタントとソーサリーがあれば2枚（digTake2）
          const tk = line.match(/\bput (one|two|three) of them into your hand\b/i);
          if (tk) out.digTake = Math.max(out.digTake || 1, num(tk[1].toLowerCase()));
          if (/if there (?:is|are) an instant card and a sorcery card in your graveyard, instead put two of them into your hand/i.test(line)) out.digTake2 = true;
          const f = (line.match(/reveal an? (.+?) card from among/i) || [])[1] || '';
          out.digLand = !f || /land|colorless|permanent/i.test(f) || !/creature|instant|sorcery|artifact|enchantment|noncreature/i.test(f);
        } else if (/put them back in any order|on the bottom|into your graveyard/i.test(line)) {
          out.scry = Math.max(out.scry, n); if (firstScry < 0) firstScry = text.indexOf(lk[0]);
        }
      }
    }
    out.scryFirst = firstScry >= 0 && (firstDraw < 0 || firstScry < firstDraw);
    if (!out.draw && !out.scry && !out.dig && !out.reveal && !out.impulse) return null;
    return out;
  }

  // ---------- 土地のマナ ----------
  function landProfile(card) {
    const text = landOracle(card);
    const typeStr = frontType(card);
    const p = {
      name: card.name, typeStr, every: /is every nonbasic land type/i.test(text),
      base: 0, tron: null, count: null, cond: null, tapped: 'no', bounce: false, fetch: null
    };
    // マナ拒否型の土地破壊（Wasteland・Strip Mine）: 自分を生け贄にして土地を破壊し、相手に代わりの土地を渡さない・条件もない
    // （Field of Ruin・Ghost Quarter・Tectonic Edge のような狙い撃ち型は一人回しでは起動しない）
    p.wasteland = text.split('\n').some(l => /\{T\}, Sacrifice [^:]*: Destroy target (?:nonbasic )?land\.?\s*$/i.test(l.trim()) && !/search|Activate only/i.test(l));
    for (const line of text.split('\n')) {
      // 信心の数だけマナを出す（Nykthos, Shrine to Nyx の「{2}, {T}: Choose a color. Add …」）。一番信心の多い色を選ぶ。起動コストは差し引く
      if (/equal to your devotion to that color/i.test(line) && line.indexOf(':') > 0) { p.devotion = { cost: genericCost(line.slice(0, line.indexOf(':'))) }; continue; }
      const ci = line.indexOf(': Add ');
      if (ci < 0) continue;
      const cost = line.slice(0, ci);
      if (/Sacrifice/i.test(cost)) continue; // 1回きりの能力（Crystal Vein の2マナ）は数えない
      if (/\bExert\b/i.test(cost)) continue; // 疲労させる能力（Arena of Glory の2マナ）は次のターンにアンタップしないので数えない
      const gc = genericCost(cost);
      const body = line.slice(ci + 2);
      const first = body.split(/\.\s/)[0];
      const cnt = first.match(/Add (\{[^}]+\}) for each (\w+)(?: on the battlefield| you control)/);
      if (cnt) {
        if (/^[A-Z]/.test(cnt[2])) p.count = { type: cnt[2], cost: gc }; // 土地タイプ（Locus、Swamp）
        else p.base = Math.max(p.base, 1); // クリーチャーの数などは追跡しないので1マナ
        continue;
      }
      let amt = symCount(first.split(/,? or |, /)[0].replace(/^Add /, '')); // 「{W}, {B}, or {G}」は1マナ
      const word = first.match(/Add (one|two|three) mana/i);
      if (word) amt = num(word[1]);
      if (/Add an amount of mana/i.test(first)) amt = 1;
      amt = Math.max(0, amt - gc);
      const only = body.match(/Spend this mana only to cast (.+?) spells/i);
      if (only) {
        const kw = only[1].split(/\s+/).filter(w => !/^(colorless|or|and|a|an)$/i.test(w));
        if (!p.cond || amt > p.cond.amt) p.cond = { amt, kw };
      } else p.base = Math.max(p.base, amt);
      const tr = body.match(/If you control an? (.+?) and an? (.+?), add ((?:\{C\})+) instead/i);
      if (tr) p.tron = { needs: [tr[1], tr[2]], amt: symCount(tr[3]) };
    }
    // タップ状態で出るか
    for (const s of text.split(/\.\s+|\n/)) {
      const m = s.match(/\benters(?: the battlefield)? tapped\b(.*)$/i);
      if (!m || /onto the battlefield/i.test(s)) continue;
      if (/^\s*If you don't/i.test(s)) { p.tapped = 'no'; break; } // ショックランドはライフを払う
      const u = m[1];
      if (!/unless/i.test(u)) { p.tapped = 'yes'; break; }
      let r;
      if ((r = u.match(/unless you control (\w+) or fewer other lands/i))) p.tapped = { fewer: num(r[1]) };
      else if ((r = u.match(/unless you control (\w+) or more other lands/i))) p.tapped = { more: num(r[1]) };
      else if ((r = u.match(/unless you control an? (\w+)(?: or an? (\w+))?/i))) p.tapped = { types: [r[1], r[2]].filter(Boolean) };
      else p.tapped = 'no'; // 手札を公開するなどの条件は満たせるものとする
      break;
    }
    p.colors = (card.producedMana || []).filter(x => /^[WUBRGC]$/.test(x));
    // 信心の能力の色（好きな色）は、信心があるときだけ出る。ふだんの色は、ほかのマナ能力に書かれている色だけ
    // 出たときに好きな色を1つ出す土地（Crumbling Vestige）は、タップで出る色だけを普段の色にする（出たときのマナは別に数える）
    if (/When [^.]*? enters[^.]*?, add one mana of any color/i.test(text)) {
      const tc = [...new Set((text.match(/\{T\}: Add ((?:\{[WUBRGC]\})+)/g) || []).flatMap(x => x.match(/[WUBRGC](?=\})/g)))];
      if (tc.length) p.colors = tc;
    }
    if (p.devotion) p.colors = [...new Set((text.match(/\{T\}: Add ((?:\{[WUBRGC]\})+)/g) || []).flatMap(x => x.match(/[WUBRGC](?=\})/g)))];
    // 「すべての土地は〈フォレスト〉でもある」（Yavimaya, Cradle of Growth・Urborg, Tomb of Yawgmoth）: 自分もその基本土地タイプになるのでそのマナを出す。
    // ほかの土地も同じタイプになってその色を出せる（一人回しの fx.grant で扱う。2026-12-07 合意）
    const gr = text.match(/Each land is an? (Plains|Island|Swamp|Mountain|Forest) in addition to its other land types/i);
    if (gr) {
      p.grant = { type: gr[1], color: { Plains: 'W', Island: 'U', Swamp: 'B', Mountain: 'R', Forest: 'G' }[gr[1]] };
      p.base = Math.max(p.base, 1);
      if (!p.colors.includes(p.grant.color)) p.colors.push(p.grant.color);
    }
    if (!p.colors.length) p.colors = ['C'];
    p.bounce = /return a land you control to its owner's hand/i.test(text);
    p.haste = /target creature gains haste/i.test(text); // Hanweir Battlements など
    p.etbMana = /When [^.]*? enters[^.]*?, add (?:one mana|\{[WUBRGC]\})/i.test(text) ? 1 : 0; // Crumbling Vestige
    // Urza's Saga: 3章（出た2ターン後）でマナ・コストが{0}か{1}のアーティファクトを戦場に出し、生け贄になる
    p.saga = /\bSaga\b/.test(typeStr) && /search your library for an artifact card with mana cost \{0\} or \{1\}/i.test(text);
    // Urza's Saga の2章: 「{2}, {T}: 0/0 の構築物トークン（アーティファクト1つにつき+1/+1）」
    p.construct = p.saga && /\{2\}, \{T\}: Create a 0\/0 colorless Construct/i.test(text);
    const sp = searchSpec(card);
    if (sp && sp.dest === 'battlefield') p.fetch = sp;
    return p;
  }

  // 一番信心の多い色 { c, n }
  const devBest = dev => { let c = null, n = 0; for (const k of 'WUBRG') if (dev[k] > n) { n = dev[k]; c = k; } return { c, n }; };
  // マナ・コストの色マナ・シンボルの数（混成は両方の色に1つずつ、ファイレクシア・マナも数える）
  const pipsOf = card => {
    const out = {};
    (String(card.manaCost || '').split('//')[0].match(/\{[^}]+\}/g) || []).forEach(sym => {
      new Set(sym.match(/[WUBRG]/g) || []).forEach(c => { out[c] = (out[c] || 0) + 1; });
    });
    return out;
  };
  // 土地が出せる色（信心の能力を使うと、その色のマナだけになる）
  function landColors(l, bf) {
    const p = l.p;
    if (p.devotion && l.dev) {
      const b = devBest(l.dev);
      if (b.c && b.n - p.devotion.cost > landMana(Object.assign({}, p, { devotion: null }), bf, l)) return [b.c];
    }
    return p.colors;
  }
  const hasType = (bf, type) => bf.some(l => l.p.every || l.p.typeStr.includes(type));
  // 土地1枚が出せるマナ（Tron・タイプの数・条件付きを含む）
  function landMana(p, bf, slot) {
    let m = p.base;
    if (p.tron && p.tron.needs.every(n => hasType(bf, n))) m = Math.max(m, p.tron.amt);
    if (p.count) {
      const n = bf.filter(l => l.p.every || l.p.typeStr.includes(p.count.type)).length;
      m = Math.max(m, n - p.count.cost);
    }
    if (p.cond && slot && slot.condOn) m = Math.max(m, p.cond.amt);
    if (p.devotion && slot && slot.dev) m = Math.max(m, devBest(slot.dev).n - p.devotion.cost);
    if (p.cap1 && m >= 2) m = 1; // Damping Sphere: 2マナ以上出る土地は{C}1つ
    return m;
  }
  // 戦場の土地のうち、このターン使えるものから出せるマナの合計
  function manaOf(bf) {
    let total = 0;
    for (const l of bf) if (!l.sick) total += landMana(l.p, bf, l);
    return total;
  }
  function entersTappedBase(p, bf) {
    if (p.tapped === 'yes') return true;
    if (p.tapped === 'no') return false;
    if (p.tapped.fewer != null) return bf.length > p.tapped.fewer;
    if (p.tapped.more != null) return bf.length < p.tapped.more;
    if (p.tapped.types) return !p.tapped.types.some(t => hasType(bf, t));
    return false;
  }

  // ---------- マナコスト ----------
  // {2}{G}{G} → { generic: 2, pips: {G: 2} }。混成・ファイレクシアは不特定1、Xは0
  function costOf(card) {
    const mc = String(card.manaCost || '').split('//')[0];
    const out = { generic: 0, pips: {} };
    const syms = mc.match(/\{[^}]+\}/g) || [];
    if (!syms.length) { out.generic = Math.round(card.cmc || 0); return out; }
    for (const s of syms) {
      const x = s.slice(1, -1);
      if (/^\d+$/.test(x)) out.generic += +x;
      // {C} は無色マナを出すもの（Wastes・Eldrazi Temple・Sol Ring など）でしか払えない（好きな色を出すものでは払えない。2026-12-07 合意）
      else if (/^[WUBRGC]$/.test(x)) out.pips[x] = (out.pips[x] || 0) + 1;
      else if (/\/P$/.test(x)) continue; // ファイレクシアマナはライフで払う
      else if (x === 'X' || x === 'Y') continue;
      else out.generic += 1; // 混成・{S}
    }
    return out;
  }
  const addGeneric = (cost, n) => ({ generic: cost.generic + n, pips: cost.pips });
  const GENERIC = n => ({ generic: n, pips: {} });

  // マナを出すクリーチャー・アーティファクト（{T}: Add ...。生け贄にするものは除く）
  function rockSpec(card) {
    if (isLandCard(card)) return null;
    const text = landOracle(card);
    let best = 0;
    for (const line of text.split('\n')) {
      const ci = line.indexOf(': Add ');
      if (ci < 0) continue;
      const cost = line.slice(0, ci);
      if (!/\{T\}/.test(cost) || /Sacrifice|Exile|Discard|Remove/i.test(cost)) continue;
      const first = line.slice(ci + 2).split(/\.\s/)[0];
      if (/for each|an amount/i.test(first)) { best = Math.max(best, 1); continue; }
      let amt = symCount(first.split(/,? or |, /)[0].replace(/^Add /, '')); // 「{W}, {B}, or {G}」は1マナ
      const w = first.match(/Add (one|two|three) mana/i);
      if (w) amt = num(w[1]);
      best = Math.max(best, amt - genericCost(cost));
    }
    if (best <= 0) return null;
    const colors = (card.producedMana || []).filter(x => /^[WUBRGC]$/.test(x));
    return { amt: best, colors: colors.length ? colors : ['C'], creature: /\bCreature\b/.test(frontType(card)) };
  }

  // ---------- 即席マナ（1回きりのマナ） ----------
  // hand: 手札から使えるマナ（エルフの指導霊・Lotus Petal・儀式の差し引き）、
  // treasure: 唱えたとき・出たときに出る宝物・落とし子の数、combat: 攻撃・戦闘ダメージで毎ターン出る宝物の数
  // 撃てばストームがいくつかを出すストームのカードの使われ方（勝ち手段・コンボの始動役・エンジン）
  const STORM_SHOT = ['finish', 'combo', 'engine'];
  // 色・種類つきのサーチ（tutorFind）で探せるカードか
  const findOk = (f, x) => (!f.color || (x.card.colors || []).includes(f.color)) && new RegExp(`\\b${f.type}\\b`).test(frontType(x.card));
  function fastSpec(c) {
    if (!Tags || isLandCard(c)) return null;
    const name = String(c.name || '').split(' // ')[0].toLowerCase();
    const isSpell = /\b(Instant|Sorcery)\b/.test(frontType(c));
    const out = { hand: null, treasure: 0, combat: 0 };
    for (const ab of Tags.analyze(c).abilities) {
      if (!ab.effects.includes('mana')) continue;
      const txt = ab.text;
      const cost = txt.split(':')[0];
      const anyColor = /any color|any one color|any combination|treasure|one mana of any/.test(txt);
      const col = anyColor ? ['W', 'U', 'B', 'R', 'G'] : [((txt.match(/add \{([wubrg])\}/) || [])[1] || 'c').toUpperCase()];
      const tok = txt.match(/create (a|an|one|two|three|four|x|\d+) [a-z0-9/ ]*?\b(treasure|eldrazi spawn|eldrazi scion)/);
      if (tok) {
        const n = NUM[tok[1]] || parseInt(tok[1], 10) || 1;
        if (/\b(deals combat damage|attacks)\b/.test(txt.split('create')[0])) out.combat += n;
        else if (ab.triggers.some(t => t === 'etb' || t === 'spell')) out.treasure += n;
        continue;
      }
      if (txt.includes(':') && new RegExp(`exile (?:${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|this card|~) from your hand`).test(cost)) { out.hand = { amt: 1, colors: col, kind: 'exile' }; continue; }
      if (txt.includes(':') && (cost.includes(`sacrifice ${name}`) || cost.includes('sacrifice this')) && (c.cmc || 0) === 0) {
        // Lion's Eye Diamond は3つ（手札を捨てる）。それ以外の Lotus Petal 型は1つ
        const w = txt.match(/add (one|two|three) mana/);
        out.hand = { amt: w ? NUM[w[1]] : 1, colors: col, kind: 'petal' };
        continue;
      }
      // 儀式は最初のマナ能力だけ見る（Cabal Ritual の深淵の条件つきの量は数えない）
      if (isSpell && ab.triggers.includes('spell') && !out.hand) {
        const syms = ((txt.match(/add ((?:\{[^}]+\})+)/) || [])[1] || '').split('}').length - 1;
        const w = txt.match(/add (one|two|three) mana/);
        const net = (syms || (w ? NUM[w[1]] : 0)) - (c.cmc || 0);
        if (net > 0) out.hand = { amt: net, colors: col, kind: 'ritual' };
      }
    }
    return out.hand || out.treasure || out.combat ? out : null;
  }

  // ---------- 乱数（デッキが同じなら結果も同じになるように固定シード） ----------
  function rngFrom(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  function shuffle(arr, rng) {
    for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; }
    return arr;
  }

  // ---------- 唱えたときの行動（相手の行動干渉が効くもの） ----------
  // search: 土地以外を探す（土地サーチは doSearch で数える）、draw: 引く枚数、life: ライフを得る、extra: 追加ターン
  // 「Whenever」「At the beginning」の誘発と、起動型能力（コロンの前にコスト・忠誠度能力）は唱えたときの行動ではないので数えない
  // 「if {R}{R} was spent」のような、唱えるのに支払った色マナで効果が変わる文。1行を文に分けて、文ごとの条件の色を返す
  // 条件の文の後ろの文は、次の「If」が来るまで同じ条件とみなす（Vibrance などの想起エレメンタル）
  const SPENT_RE = /\bif \{([WUBRG])\}\{\1\} was spent/i;
  function sentencesOf(line) {
    const out = [];
    let cond = null;
    for (const sen of line.split(/(?<=\.)\s+(?=[A-Z])/)) {
      const m = sen.match(SPENT_RE);
      if (m) cond = m[1].toUpperCase(); else if (/^\s*if\b/i.test(sen)) cond = null;
      out.push({ text: sen, cond });
    }
    return out;
  }
  function actsOf(card, landSearch) {
    const out = { search: 0, draw: 0, life: 0, extra: 0, cond: [] };
    if (isLandCard(card)) return out;
    for (const line0 of frontOracle(card).split('\n')) for (const { text: line, cond } of (SPENT_RE.test(line0) ? sentencesOf(line0) : [{ text: line0, cond: null }])) {
      if (/^\s*(whenever|at the beginning)/i.test(line)) continue;
      const colon = line.indexOf(':');
      if (colon > 0 && /\{/.test(line.slice(0, colon))) continue;
      if (/^\s*\[?[+−-]?(\d+|X)\]?:/.test(line)) continue; // 忠誠度能力（起動型能力。奥義も含む）
      if (/(target|each) (player|opponent)s? (may )?(searches|draws)|opponent (searches|draws)/i.test(line)) continue;
      // 支払った色の条件がある文は、条件ごとに分けて数える（一人回しで、唱えた時点でその色を2つ出せるときだけ起きる）
      const o = cond ? { color: cond, search: 0, draw: 0, life: 0, extra: 0 } : out;
      if (!landSearch && /search your library/i.test(line)) o.search++;
      // 自分が出たときのドロー・ライフ回復は誘発（triggersOf の self）で実際に引くので、ここでは数えない
      const selfEtb = /^\s*When (?:this (?:creature|permanent|enchantment|artifact)|~) enters\b/i.test(line) && !/\benters or\b/i.test(line);
      const dm = line.match(/\bdraws? (a|one|two|three|four|five|x) cards?/i);
      if (dm && !selfEtb && !/each player/i.test(line)) o.draw += Math.max(1, num(dm[1].toLowerCase()));
      if (!selfEtb && /\byou gain (\d+|x|that much) life|gain life equal/i.test(line)) o.life++;
      if (/take an extra turn/i.test(line)) o.extra++;
      if (cond && o.search + o.draw + o.life + o.extra) out.cond.push(o);
    }
    return out;
  }

  // プラスの忠誠度能力のうち、行動（サーチ・ドロー・ライフ回復・追加ターン）をするもの。メリットがあるので毎ターン使う
  // 複数あるときは行動の多いものを使う（トークンを出すなど、行動以外の能力を選ぶ場面は考えない）
  function plusActsOf(card) {
    if (!/\bPlaneswalker\b/.test(frontType(card))) return null;
    let best = null, bv = 0;
    for (const line of frontOracle(card).split('\n')) {
      const m = line.match(/^\s*\[?\+(\d+|X)\]?:\s*(.*)$/);
      if (!m) continue;
      const a = actsOf({ typeLine: 'Sorcery', oracle: m[2], name: card.name }, false);
      const v = a.search + a.draw + a.life + a.extra;
      if (v > bv) { bv = v; best = a; }
    }
    return best;
  }

  // 唱えたとき・戦場に出たとき（・呪文を唱えるたび）に相手のパーマネントを除去する効果。行動干渉を先に置いても、
  // このカード自身の効果で除去されるなら、このカードの行動は止められない（嵐の目、ウギン など）
  // 戻り値: { any, colored, nonland, types: [...], mvMax, dmg } または null
  function selfRemovalOf(card) {
    const TY = ['creature', 'artifact', 'enchantment', 'planeswalker', 'battle'];
    for (const raw0 of frontOracle(card).split('\n')) {
      if (!/^\s*(when you cast this spell|whenever you cast|when [^,]*? enters|when [^,]*? (is turned face up|evoked))/i.test(raw0)) continue;
      // 支払った色の条件があれば文ごとに見る（「if {R}{R} was spent to cast it, ～ deals 3 damage」）
      for (const { text: raw, cond } of (SPENT_RE.test(raw0) ? sentencesOf(raw0) : [{ text: raw0, cond: null }])) {
      const line = raw.toLowerCase();
      const out = { any: false, colored: false, nonland: false, types: [], mvMax: null, dmg: null, needColor: cond };
      const dm = line.match(/deals? (\d+) damage to (?:any target|(?:up to \w+ )?target ([a-z ,/]+?))(?:[.,]| and | an opponent| you don't)/) ||
        line.match(/deals? (\d+) damage divided [^.]*?among [^.]*?targets? ([a-z ,/]+?)[.,]/);
      const rm = line.match(/(?:exile|destroy|return)s? (?:up to )?(?:\w+ )?(?:other )?(?:target|each|all) ([a-z ,'-]+?)[.,]/);
      if (dm) { out.dmg = +dm[1]; out.types = dm[2] ? TY.filter(t => new RegExp(`\\b${t}s?\\b`).test(dm[2])) : ['creature', 'planeswalker', 'battle']; }
      else if (rm) {
        const w = rm[1].split(/ (?:an opponent|you don't|your opponents|until|with|that's|that|to its|to their)\b/)[0];
        if (/one or more colors/.test(rm[1])) out.colored = true;
        else if (/nonland/.test(w)) out.nonland = true;
        else if (/permanents?\b/.test(w)) out.any = true;
        out.types = TY.filter(t => new RegExp(`\\b${t}s?\\b`).test(w));
        const mv = line.match(/mana value (\d+) or less/);
        if (mv) out.mvMax = +mv[1];
      } else continue;
      if (/nontoken/.test(line) && !out.types.length && !out.colored) out.nonland = true;
      if (out.any || out.colored || out.nonland || out.types.length) return out;
      }
    }
    return null;
  }

  // ---------- カード自身のコスト軽減 ----------
  // 親和・即席・召集・探査と「This spell costs {N} less to cast for each ～」。[{ per, n, kind }]
  //   per: artifact（自分のアーティファクト）、creature、gy（墓地のカード）、gyIS（墓地のインスタント・ソーサリー）、
  //        domain（土地の基本土地タイプの種類）、land、spell（このターンに唱えた呪文）、flat（条件を満たせば一定）
  function selfReduceOf(card) {
    if (isLandCard(card)) return [];
    const t = frontOracle(card).toLowerCase(), out = [];
    if (/\baffinity for artifacts\b/.test(t)) out.push({ per: 'artifact', n: 1, kind: 'affinity' });
    // アーティファクト以外への親和（クリーチャー・アーティファクト・クリーチャー・エンチャント・装備品（アーティファクトとして数える）・トークン・土地タイプ）。部族タイプは数えない
    else {
      const af = t.match(/\baffinity for (creatures|artifact creatures|enchantments|equipment|tokens|plains|islands|swamps|mountains|forests)\b/);
      if (af) {
        const w = af[1];
        const LT = { plains: 'Plains', islands: 'Island', swamps: 'Swamp', mountains: 'Mountain', forests: 'Forest' };
        out.push(LT[w] ? { per: 'landType', type: LT[w], n: 1, kind: 'affinity' } : { per: { creatures: 'creature', 'artifact creatures': 'artifactCreature', enchantments: 'enchantment', equipment: 'artifact', tokens: 'token' }[w], n: 1, kind: 'affinity' });
      }
    }
    if (/(^|\n|,)\s*improvise\b/.test(t)) out.push({ per: 'artifact', n: 1, kind: 'improvise' });
    if (/(^|\n|,)\s*convoke\b/.test(t)) out.push({ per: 'creature', n: 1, kind: 'convoke' });
    if (/(^|\n|,)\s*delve\b/.test(t)) out.push({ per: 'gy', n: 1, kind: 'delve' });
    const PER = [
      [/artifacts? you control/, 'artifact'], [/creatures? (you control|on the battlefield)/, 'creature'],
      [/instant (and|or) sorcery cards? in your graveyard/, 'gyIS'], [/cards? in your graveyard/, 'gy'],
      [/basic land types? among lands you control/, 'domain'], [/lands? you control/, 'land'],
      [/other spells? you've cast this turn/, 'spell']
    ];
    const m = t.match(/this spell costs \{(\d+)\} less to cast for each ([^.]+)/);
    if (m) { const hit = PER.find(([re]) => re.test(m[2])); if (hit) out.push({ per: hit[1], n: +m[1], kind: 'each' }); }
    const f = t.match(/this spell costs \{(\d+)\} less to cast if you control an? (artifact|creature|enchantment|planeswalker|[a-z]+)\b/);
    if (f) out.push({ per: 'flat', n: +f[1], kind: 'if', type: f[2] });
    return out;
  }

  // ---------- 狙う価値のある土地（土地の狙い撃ちの対策評価に使う） ----------
  // 'creature': クリーチャーになる / 'mana': 2マナ以上出る（ウルザランド・Nykthos・Gaea's Cradle など） / 'utility': 戦場で働くマナ以外の能力
  // ov: 例外リストの landTarget（上の3つのどれか、または false で外す）
  function landTargetOf(card, ov) {
    if (!isLandCard(card)) return null;
    if (ov !== undefined && ov !== null) return ov || null;
    // 自分の名前・「this land」「this card」などを「~」に揃える（Tags.selfToTilde）
    const text = Tags.selfToTilde(landOracle(card), card);
    if (/becomes? an? [^.]*\bcreature\b/i.test(text)) return 'creature';
    const p = landProfile(card);
    if (p.base >= 2 || p.tron || p.count || p.devotion || (p.cond && p.cond.amt >= 2) || /Add [^.]*for each\b/i.test(text)) return 'mana';
    for (const raw of text.split('\n')) {
      const l = raw.trim();
      if (!l) continue;
      if (/^[^:]*: (?:Choose a color\. )?Add\b/i.test(l) || /^Add\b/.test(l)) continue; // マナ能力
      if (/\benters (?:the battlefield )?tapped\b/i.test(l) && !/:/.test(l) || /^As ~ enters/i.test(l) || /^If ~ would enter/i.test(l) || /^Hideaway\b/i.test(l)) continue; // 出方
      if (/^When ~ enters/i.test(l)) continue; // 出たときだけ（壊しても止まらない）
      if (/^(Channel|Cycling|(?:Basic )?\w*cycling|Bloodrush|Transmute|Forecast)\b/i.test(l)) continue; // 手札から使う
      if (/^If ~ is in your opening hand/i.test(l)) continue; // 初手から戦場に置ける（Gemstone Caverns）
      if (/^(Indestructible|Hexproof|Shroud)$/i.test(l)) continue; // キーワードだけ（橋など）
      if (/^~ enters with /i.test(l)) continue; // カウンターを置いて出る（Gemstone Mine）
      if (/^~ is (?:the chosen type|every (?:basic |nonbasic )?land type)/i.test(l)) continue; // 自分の土地タイプだけ（Multiversal Passage・Planar Nexus）
      if (/^Whenever [^,]*, (?:it|~) deals \d+ damage to you\.?$/i.test(l)) continue; // 自分へのデメリット（City of Brass）
      if (/\b(?:target|each) opponent creates\b/i.test(l)) continue; // 相手に渡す（Forbidden Orchard）
      if (/^When ~ is put into a graveyard from the battlefield/i.test(l) || /^When ~ dies/i.test(l)) continue; // 壊すと誘発する（壊さない方がいい）
      if (/\bfrom your hand\b/i.test(l) && !/\{T\}/.test(l)) continue; // 手札から戦場に出す（Talon Gates）
      if (/^[^:]*Sacrifice ~: Draw a card\.?$/i.test(l)) continue; // 自分を生け贄にして引くだけ（ホライゾン土地）
      if (/Sacrifice ~: Search your library for an? [^.]*(?:land|Plains|Island|Swamp|Mountain|Forest)\b[^.]*card/i.test(l)) continue; // フェッチ
      if (/Sacrifice ~: Destroy target (?:nonbasic )?land/i.test(l)) continue; // 不毛・Field of Ruin など（相手の土地を壊すためのもの）
      if (/^[—•]/.test(l)) continue;
      return 'utility';
    }
    return null;
  }

  // ---------- 呪文による土地破壊 ----------
  // 唱えたとき・出たときに相手の土地を破壊・追放するカード。{ always: 毎回, kicker: キッカーを払ったときだけ（コスト） }
  // 一人回しに相手はいないので、盤面ではなく「土地妨害」の回数として数える
  const LD_RE = /\b(?:destroy|exile) (?:up to one )?target (?:nonbasic )?land\b|\bdestroy target (?:artifact|creature|enchantment)(?:,? (?:or|and\/or) (?:artifact|creature|enchantment))* or land\b/i;
  function ldOf(card) {
    if (isLandCard(card)) return null;
    const text = frontOracle(card);
    let always = false, kicked = false;
    for (const line of text.split('\n')) {
      const colon = line.indexOf(':');
      if (colon > 0 && /\{/.test(line.slice(0, colon))) continue; // 起動型能力
      if (/^\s*(whenever|at the beginning)/i.test(line)) continue; // 繰り返す誘発
      for (const sen of line.split(/(?<=\.)\s+/)) {
        if (!LD_RE.test(sen) || /you control/i.test(sen)) continue;
        if (/\bkicked\b/i.test(sen)) kicked = true; else always = true;
      }
    }
    const km = kicked && text.match(/(?:^|\n)\s*Kicker ((?:\{[^}]+\})+)/i);
    if (!always && !km) return null;
    let kicker = null;
    if (km) {
      // キッカーの{C}は無色のマナでしか払えない（ほかの{C}はいままでどおり汎用マナとして数える）
      kicker = { generic: 0, pips: {} };
      for (const sym of km[1].match(/\{[^}]+\}/g)) {
        const x = sym.slice(1, -1);
        if (/^\d+$/.test(x)) kicker.generic += +x;
        else if (/^[WUBRGC]$/.test(x)) kicker.pips[x] = (kicker.pips[x] || 0) + 1;
        else kicker.generic += 1;
      }
    }
    return { always, kicker };
  }

  // ---------- 待機カードの時間カウンターが減る手段 ----------
  function selfTimeOf(card) {
    const t = Tags.selfToTilde(frontOracle(card), card);
    if (!suspendOf(card)) return null;
    if (/(?:^|\n)[^:\n]*:\s*Remove (?:a|one|\w+) time counters? from ~/i.test(t)) return 'activated';
    if (/Whenever a card is put into an opponent's graveyard[^.]*remove (?:a|one) time counters? from ~/i.test(t)) return 'oppGy';
    if (/Whenever an opponent casts a spell[^.]*remove (?:a|one) time counters? from (?:~|it)\b/i.test(t)) return 'oppCast';
    return null;
  }
  /** 唱えたときに相手の墓地に送るカードの枚数（相手が捨てる・切削する・生け贄にする土地）。相手の盤面次第のもの（除去）は数えない */
  function oppGraveyardOf(card) {
    const t = Tags.selfToTilde(frontOracle(card), card);
    let n = 0;
    const N = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, that: 1 };
    const cnt = w => N[w.toLowerCase()] || +w || 1;
    for (const sen of t.split(/(?<=\.)\s+|\n/)) {
      // 条件つき（「If you control a Liliana planeswalker, …」）は数えない
      if (!/\b(?:target opponent|target player|each opponent|each player|that player)\b/i.test(sen) || /^\s*(?:you|if)\b/i.test(sen)) continue;
      for (const m of sen.matchAll(/\bdiscards? (a|an|one|two|three|four|that|\d+) cards?/gi)) n += cnt(m[1]);
      const mill = sen.match(/\bmills? (a|one|two|three|four|five|six|seven|eight|nine|ten|\d+) cards?/i);
      if (mill) n += cnt(mill[1]);
      if (/\beach player\b[^.]*sacrifices? a land/i.test(sen)) n += 1; // 小悪疫: 相手も土地を1枚墓地に置く
    }
    return n;
  }

  // ---------- 待機・続唱 ----------
  // 待機: { n: 時間カウンター, cost }。続唱: Cascade の数
  function suspendOf(card) {
    const m = frontOracle(card).match(/(?:^|\n)\s*Suspend (\d+|X)\s*[—-]\s*((?:\{[^}]+\})+)/i);
    return m ? { n: m[1] === 'X' ? 1 : +m[1], cost: costOf({ manaCost: m[2], cmc: symCount(m[2]) }) } : null;
  }
  const cascadeOf = card => (frontOracle(card).match(/(?:^|\n|,)\s*cascade\b/gi) || []).length;
  // 誘発のドロー・ライフ回復（2026-12-07 合意）。「Whenever」「At the beginning」で始まる文のうち、自分が引く・ライフを得るもの
  // when: upkeep（アップキープ。出た次のターンから）／end（終了ステップ）／turn（相手のドロー・ステップなど毎ターン1回）／
  //       youDraw（自分が引くたび）／creature（自分のクリーチャーが出るたび。another・minPower）／cast（唱えるたび。noncreature・land）／
  //       combat（攻撃・戦闘ダメージ。出た次のターンから毎ターン1回）。etb: 「出たとき・攻撃したとき」の出たときの分
  // 相手次第のもの（相手のサーチ・対象になったとき）と、条件つきの終了ステップ（「ライフを3点以上得ていれば」）は数えない
  const TRIG_NUM = { a: 1, one: 1, two: 2, three: 3, four: 4, x: 1 };
  function triggersOf(card) {
    if (isLandCard(card)) return [];
    const out = [];
    // 出たら生け贄になるもの（脱出していない Phlage）は、「出たとき・攻撃したとき」の出たときの分だけ
    const sacOnEnter = /\benters, sacrifice (it|this \w+|~)/i.test(frontOracle(card));
    for (const raw of frontOracle(card).split('\n')) {
      const line = raw.replace(/^\s*[A-Z][^—:{}"]{0,60}—\s*/, '');
      // 自分が出たとき（When this creature enters / When ~ enters）: 出たときに1回だけ（2026-12-08 合意。Quantum Riddler・Baleful Strix・Mulldrifter など）
      const selfEtb = /^\s*When (?:this (?:creature|permanent|enchantment|artifact)|~) enters\b/i.test(line) && !/\benters or\b/i.test(line);
      if (!selfEtb && !/^\s*(Whenever|At the beginning)\b/i.test(line)) continue;
      // 「If」で始まる文の手前までを見る（Unholy Annex の「If you control a Demon, … you gain 2 life」のような条件つきの文は数えない）
      const first = line.split(/(?<=\.)\s+(?=If\b)/)[0];
      const head = first.split(',')[0];
      if (/\bopponents?\b/i.test(head) && !/each opponent's draw step/i.test(head)) continue; // 相手の行動で誘発するもの
      if (/\bbecomes? (the )?target|becomes tapped|searches\b/i.test(head)) continue;
      const body = first.slice(head.length);
      const dm = /(target|each) opponent draws|that player draws|they draw/i.test(body) ? null : body.match(/\b(?:you )?(?:may )?draws? (a|one|two|three|four|x) cards?/i);
      const draw = dm ? TRIG_NUM[dm[1].toLowerCase()] || 1 : 0;
      const life = /\byou gain (\d+|x|that much) life|\band gain (\d+) life|\bgains? life equal/i.test(body) ? 1 : 0;
      if (!draw && !life) continue;
      const t = { draw, life };
      // 引いて捨てる（Seasoned Cryomancer・Fear of Missing Out・Wistfulness）。「if {U}{U} was spent」のような条件は満たす前提
      const dc = body.match(/\bdiscards? (a|one|two|three) cards?/i);
      if (dc && draw) { t.discard = TRIG_NUM[dc[1].toLowerCase()] || 1; if (/\bdiscards? [^.]*\bthen draws?\b/i.test(body)) t.discardFirst = true; } // Seasoned Pyromancer は捨ててから引く
      if (/triggers only once each turn/i.test(line)) t.oncePerTurn = true;
      if (selfEtb) { t.when = 'self'; t.etb = true; t.once = true; out.push(t); continue; }
      if (/^\s*At the beginning of your upkeep/i.test(head)) t.when = 'upkeep';
      else if (/^\s*At the beginning of (?:your|each) end step/i.test(head)) { if (/\bif you/i.test(first)) continue; t.when = 'end'; }
      else if (/^\s*At the beginning of each opponent's draw step/i.test(head)) t.when = 'turn';
      else if (/^\s*Whenever you draw a card/i.test(head)) t.when = 'youDraw';
      else if (/^\s*Whenever you (?:play a land or )?cast/i.test(head)) {
        if (/\b(second|third|first) spell\b/i.test(head)) continue; // 「2つ目の呪文」などは数えない
        t.when = 'cast'; t.noncreature = /noncreature/i.test(head); t.land = /play a land/i.test(head);
        // 呪文の種類の条件（Basim Ibn Ishaq: 歴史的、インスタント・ソーサリー、クリーチャー、アーティファクト）とマナ総量の条件
        const ty = head.match(/cast (?:an? )?(historic|instant or sorcery|creature|artifact|enchantment|legendary)\b/i);
        if (ty) t.spellType = ty[1].toLowerCase();
        const mv = head.match(/mana value (\d+) or greater/i);
        if (mv) t.minMv = +mv[1];
      }
      else if (/\b(attacks|deals combat damage|deals damage)\b/i.test(head)) { t.when = 'combat'; t.etb = /\benters or attacks\b/i.test(head); t.once = sacOnEnter; }
      else if (/\bcreatures?\b[^,]*\benters?\b/i.test(head)) { t.when = 'creature'; t.another = /\b(another|other)\b/i.test(head); const pm = head.match(/power (\d+) or greater/i); t.minPower = pm ? +pm[1] : 0; const px = head.match(/power (\d+) or less/i); if (px) t.maxPower = +px[1]; }
      else continue;
      out.push(t);
    }
    return out;
  }
  // 発見 N（2026-12-07 合意）: 呪文の効果・戦場に出たとき（「enters or attacks」も）・PW の忠誠度能力（出たターンに使える）だけ数える。
  // 起動型（Swashbuckler's Whip・Buried Treasure）と、死亡時・攻撃時・ほかの誘発は数えない。X は数えない。
  // 終了ステップの発見（Chimil）は each として毎ターン数える
  const discoverInfo = card => {
    let n = 0, each = 0;
    for (const raw of frontOracle(card).split('\n')) {
      const m = raw.match(/\bdiscover (\d+)\b/i);
      if (!m) continue;
      const k = +m[1];
      const line = raw.replace(/^\s*[A-Z][^—:{}"]{0,60}—\s*/, ''); // 能力語（Seek out — など）を外す
      if (/^\s*At the beginning of your end step\b/i.test(line)) { each = Math.max(each, k); continue; }
      if (/^\s*[+−-]?\d+\s*:/.test(line)) { n = Math.max(n, k); continue; } // PW の忠誠度能力
      if (/^\s*(?:When|Whenever)\b[^,]*\benters\b/i.test(line)) { n = Math.max(n, k); continue; } // 戦場に出たとき
      if (/:/.test(line.split(/\bdiscover\b/i)[0])) continue; // 起動型
      if (/^\s*(?:When|Whenever|At)\b/i.test(line)) continue; // ほかの誘発
      n = Math.max(n, k); // 呪文の効果
    }
    return { n, each };
  };
  const discoverOf = card => discoverInfo(card).n;
  // 協約（2026-12-07 合意）: 協約するとコストが軽くなる（Ice Out・Johann's Stopgap・Hamlet Glutton）、マナが出る（Realm-Scorcher Hellkite）
  const bargainOf = card => {
    const t = frontOracle(card);
    if (!/^\s*Bargain\b/im.test(t)) return null;
    const red = t.match(/costs \{(\d+)\} less to cast if it's bargained/i);
    const mana = t.match(/if it was bargained, add (one|two|three|four|five|\d+) mana/i);
    const num = w => ({ one: 1, two: 2, three: 3, four: 4, five: 5 })[w.toLowerCase()] || +w;
    return { red: red ? +red[1] : 0, mana: mana ? num(mana[1]) : 0 };
  };
  // ライブラリーから探して、マナ・コストを支払わずに唱える（Beseech the Mirror など）。{ mvMax, bargain }
  function tutorCastOf(card) {
    const t = frontOracle(card).replace(/\n/g, ' ');
    const m = t.match(/search your library for (?:a|an) [^.]*?card[^.]*\.(?:[^.]*\.){0,2}?[^.]*?cast (?:the exiled card|that card|it) without paying its mana cost(?: if that spell's mana value is (\d+) or less)?/i);
    if (!m) return null;
    return { mvMax: m[1] ? +m[1] : 99, bargain: /if this spell was bargained/i.test(t) };
  }
  // 待機中の時間カウンターを取り除く、または手札の呪文をマナ・コストを支払わずに唱えさせるカード（一人回しでは扱わず、表示だけ）
  function suspendEnabler(card) {
    const t = frontOracle(card);
    // 自分の時間カウンターだけを減らすもの（Greater Gargadon・Nihilith・Deep-Sea Kraken の「from this card / from it」）はほかのカードを助けないので除く
    const others = Tags.selfToTilde(t, card).split('\n').some(l => /remove (?:a|one|two|three|x|all|any number of|\w+) time counters?(?! from (?:~|it\b))/i.test(l));
    if (others) return 'time';
    if (/cast [^.]*?from your hand without paying (?:its|their) mana costs?/i.test(t) && !/cascade/i.test(t)) return 'free';
    return null;
  }

  // ---------- サイクリング ----------
  // { cost, life, spec }。spec があればランドサイクリング（その土地を探して手札に加える）、なければ1枚引く
  // 「Swampcycling」「Basic landcycling」「Landcycling」「Cycling—Pay 2 life.」。土地以外のタイプサイクリング（Wizardcycling など）は引く扱い
  function cyclingOf(card, allowLand) {
    if (isLandCard(card) && !allowLand) return null;
    for (const line of frontOracle(card).split('\n')) {
      const m = line.match(/^\s*(?:(Basic land|Land|Plains|Island|Swamp|Mountain|Forest|[A-Z][a-z]+)\s?)?cycling\s*(?:((?:\{[^}]+\})+)|[—-]\s*Pay (\d+) life|[—-]\s*(Sacrifice a land))/i);
      if (!m) continue;
      // 「Cycling—Sacrifice a land.」（Edge of Autumn）: 土地を1つ生け贄にして引く。土地が5つ以上あるときだけ使う
      if (m[4]) return { cost: GENERIC(0), life: 0, spec: null, mv: 0, sacLand: true };
      const cost = m[2] ? costOf({ manaCost: m[2], cmc: symCount(m[2]) }) : GENERIC(0);
      const kind = (m[1] || '').toLowerCase();
      let spec = null;
      if (kind === 'basic land') spec = { basic: true, types: null };
      else if (kind === 'land') spec = { basic: false, types: null };
      else if (LAND_TYPES.map(x => x.toLowerCase()).includes(kind)) spec = { basic: false, types: [kind[0].toUpperCase() + kind.slice(1)] };
      return { cost, life: m[3] ? +m[3] : 0, spec, mv: cost.generic + Object.values(cost.pips).reduce((a, b) => a + b, 0) };
    }
    return null;
  }

  // ---------- 代替コスト ----------
  // 手札から唱えるときの、マナ・コスト以外の支払い方。[{ kind, cost?, pitch?, life?, needType?, notMyTurn?, needCreature?, needSpell?, stays }]
  //   cost: 代わりに払うマナ（evoke・dash など）、pitch: 手札から追放する色（Force of Will、Solitude）、
  //   needType: 「If you control a Swamp」のような条件、stays: 唱えたあと戦場に残るか（想起・疾駆・威迫は残らない）
  const COLOR_WORDS = { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' };
  function altCostsOf(card) {
    if (isLandCard(card)) return [];
    const out = [];
    const text = frontOracle(card);
    for (const line of text.split('\n')) {
      let m;
      // 「Blitz—{2}{B}{B}, Pay 2 life.」（追加でライフを払う。手札を捨てるものは読まない）、「Emerge from artifact {5}{B}{B}」
      if ((m = line.match(/^\s*(Evoke|Dash|Blitz|Surge|Emerge)(?: from (artifact))?\s*[—-]?\s*((?:\{[^}]+\})+)(?:,\s*Pay (\d+) life)?(,\s*Discard)?/i)) && !m[5]) {
        const kind = m[1].toLowerCase();
        const o = { kind, cost: costOf({ manaCost: m[3], cmc: symCount(m[3]) }), stays: !['evoke', 'dash', 'blitz'].includes(kind),
          needSpell: kind === 'surge', needCreature: kind === 'emerge' && !m[2], needArtifact: kind === 'emerge' && !!m[2] };
        if (m[4]) o.life = +m[4];
        out.push(o);
        continue;
      }
      if ((m = line.match(/^\s*Evoke\s*[—-]\s*Exile an? (white|blue|black|red|green) card from your hand/i))) {
        out.push({ kind: 'evoke', pitch: COLOR_WORDS[m[1].toLowerCase()], stays: false });
        continue;
      }
      // 「rather than pay this spell's mana cost」「cast this spell without paying its mana cost」
      if (/rather than pay this spell's mana cost|cast this spell without paying its mana cost/i.test(line)) {
        const o = { kind: 'alt', stays: true };
        const pre = line.split(/rather than|without paying/i)[0];
        const NW = w => NUM[w.toLowerCase()] || 1;
        // 手札から追放（Force of Will: 1枚、Commandeer: 同じ色を2枚、Disrupting Shoal: MV X の1枚。X は気にしない）
        const ex = line.match(/exile (an?|two|three) (white|blue|black|red|green)?\s*(?:nonland )?cards?(?: with mana value X)? from your hand/i);
        if (ex) { o.pitch = ex[2] ? COLOR_WORDS[ex[2].toLowerCase()] : 'any'; if (NW(ex[1]) > 1) o.pitchN = NW(ex[1]); }
        let mm;
        // 土地を戻す（Daze・Gush・Thwart）／土地を生け贄（Fireblast）
        if ((mm = pre.match(/return (an?|one|two|three) ([A-Z][a-z]+?)s? you control to (?:its|their) owner's hand/))) o.bounce = { type: mm[2], n: NW(mm[1]) };
        if ((mm = pre.match(/sacrifice (an?|one|two|three) ([A-Z][a-z]+?)s?\b(?! creature)/)) && LAND_TYPES.includes(mm[2])) o.sacLand = { type: mm[2], n: NW(mm[1]) };
        // クリーチャーを生け贄（Flare of Malice: その色のトークンでないクリーチャー、Dark Triumph: 何でも）
        if ((mm = pre.match(/sacrifice an? (nontoken )?(?:(white|blue|black|red|green) )?creature\b/i))) o.sacCreature = { color: mm[2] ? COLOR_WORDS[mm[2].toLowerCase()] : null, nontoken: !!mm[1] };
        // 捨てる（Foil: 島のカードと別のカード、Abolish: 平地のカード）
        if ((mm = pre.match(/discard an? ([A-Z][a-z]+) card( and another card)?/))) o.discard = { type: mm[1], n: mm[2] ? 2 : 1 };
        // 手札に土地がなければ公開（Land Grant）
        if (/if you have no land cards in hand, you may reveal your hand/i.test(pre)) o.noLandInHand = true;
        const lf = line.match(/pay (\d+) life/i);
        if (lf) o.life = +lf[1];
        const ct = line.match(/If you control an? ([A-Z][a-z]+)\b/);
        if (ct) o.needType = ct[1];
        if (/if it's not your turn/i.test(line)) o.notMyTurn = true;
        const mc = line.match(/(?:pay|paying) ((?:\{[^}]+\})+) rather than/i);
        if (mc) o.cost = costOf({ manaCost: mc[1], cmc: symCount(mc[1]) });
        // 読めない追加の支払い（生け贄・タップ・土地を戻すなど）があれば使わない
        if ((/sacrifice/i.test(pre) && !o.sacLand && !o.sacCreature) || /\btap (?:an untapped|three|four|two)\b/i.test(pre) || (/to (?:its|their) owner's hand/i.test(pre) && !o.bounce) || (/discard/i.test(pre) && !o.discard)) continue;
        if (o.pitch || o.life || o.needType || o.cost || o.notMyTurn || o.bounce || o.sacLand || o.sacCreature || o.discard || o.noLandInHand || /without paying/i.test(line)) out.push(o);
      }
    }
    return out;
  }

  // ---------- デッキの下準備 ----------
  // entries: [{qty, card, cat?, key?}]
  function prepare(entries, keyNames) {
    const cards = [];
    const keySet = new Set(keyNames || []);
    for (const e of entries) {
      const c = e.card;
      if (!c) continue;
      const land = isLandCard(c);
      const info = {
        name: c.name, card: c, land,
        p: land ? landProfile(c) : null,
        search: land ? null : searchSpec(c),
        dig: land ? null : digSpec(c),
        rock: land ? null : rockSpec(c),
        fast: land ? null : fastSpec(c),
        creature: /\bCreature\b/.test(frontType(c)),
        cost: land ? GENERIC(0) : costOf(c),
        cmc: c.cmc || 0,
        cat: e.cat || null,
        key: keySet.has(c.name),
        perm: land ? null : permOf(c)
      };
      // 両面カードの裏が土地（Sea Gate Restoration・Agadeem's Awakening・Shatterskull Smashing）: 土地として置ける
      const tl = String(c.typeLine || '').split(' // ');
      if (!land && tl.length > 1 && /\bLand\b/.test(tl[1]) && /\n\/\/\n/.test(norm(c.oracle))) {
        const back = { name: (c.faceNames || [])[1] || c.name, typeLine: tl[1], oracle: norm(c.oracle).split(/\n\/\/\n/)[1], producedMana: c.producedMana, layout: 'normal' };
        info.mdfc = { p: landProfile(back) };
      }
      info.alts = land ? [] : altCostsOf(c);
      info.selfRed = land ? [] : selfReduceOf(c);
      info.cyc = land ? null : cyclingOf(c);
      // 土地のサイクリング（Triome・Lonely Sandbar の引くもの、Ash Barrens の基本土地サイクリング）
      info.landCyc = land ? cyclingOf(c, true) : null;
      // 目標のクリーチャー: 出たときに土地を2枚以上戦場に出すクリーチャー（Primeval Titan）
      info.goal = !land && info.creature && !!info.search && info.search.dest === 'battlefield' && (info.search.n || 1) >= 2;
      info.attackSearch = info.goal && /enters or attacks/i.test(frontOracle(c));
      // Summoner's Pact 型: 0マナでクリーチャーを探し、次のアップキープに支払う
      const pm2 = frontOracle(c).match(/At the beginning of your next upkeep, pay ((?:\{[^}]+\})+)\. If you don't, you lose the game/i);
      const pw = frontOracle(c).match(/search your library for an? ((?:white|blue|black|red|green)?)\s*creature card/i);
      info.pact = !land && pm2 && pw ? { debt: costOf({ manaCost: pm2[1], cmc: symCount(pm2[1]) }),
        find: x => x.creature && (!pw[1] || (x.card.colors || []).includes(COLOR_WORDS[pw[1].toLowerCase()])) } : null;
      // Green Sun's Zenith 型: X 以下の緑のクリーチャーを戦場に出す
      info.scapeshift = !land && /sacrifice any number of lands/i.test(frontOracle(c)); // 一人回しでは唱えない（未対応）
      info.gsz = !land && /search your library for a green creature card with mana value X or less[^.]*onto the battlefield/i.test(frontOracle(c));
      // 上 N 枚からパーマネントを1枚手札に（Malevolent Rumble）
      // 今の Oracle は「Reveal the top four cards of your library. You may put a permanent card from among them into your hand. Put the rest into your graveyard.」
      const dp = !land && frontOracle(c).match(/(?:look at|reveal) the top (\w+) cards of your library\. You may (?:reveal a permanent card from among them and put it|put a permanent card from among them) into your hand/i);
      info.digPerm = dp ? num(dp[1].toLowerCase()) : 0;
      info.digPermGy = !!info.digPerm && /\bPut the rest into your graveyard\b/i.test(frontOracle(c));
      if (info.digPerm) info.dig = null;
      // 変成（Tolaria West）: 手札から捨てて、同じMVのカードを探す
      const tm = frontOracle(c).match(/Transmute ((?:\{[^}]+\})+)/i);
      info.transmute = tm ? { cost: costOf({ manaCost: tm[1], cmc: symCount(tm[1]) }), mv: Math.round(c.cmc || 0) } : null;
      // 影響力の高い妨害札（全体除去、または除去能力を持つパーマネント）。3ターン目スタートの手札でもキープしてよい
      if (!land && Tags) {
        const effs = Tags.analyze(c).abilities.flatMap(ab => ab.effects || []);
        info.impact = effs.includes('wipe') || (!!(info.perm && info.perm.types && info.perm.types.length) && effs.includes('removal'));
      }
      // 力線: 最初の手札にあれば戦場に置いて始められる（1ターン目の動きとして数える）
      info.leyline = !land && /in your opening hand, you may begin the game with it on the battlefield/i.test(frontOracle(c));
      // このターンだけ追加の土地プレイ（Explore など）
      info.extraNow = !land && /you may play an additional land this turn/i.test(frontOracle(c)) ? 1 : 0;
      info.susp = land ? null : suspendOf(c);
      info.cascade = land ? 0 : cascadeOf(c);
      info.discover = land ? 0 : discoverOf(c);
      info.discoverEnd = land ? 0 : discoverInfo(c).each;
      info.trigs = land ? [] : triggersOf(c);
      // Quantum Riddler: 手札が1枚以下なら、引くたびに1枚多く引く（戦場にある間。2026-12-08 合意）
      info.riddler = !land && /one or fewer cards in hand, if you would draw one or more cards, you draw that many cards plus one/i.test(frontOracle(c));
      // Mox Diamond: 土地を1枚捨てないと戦場に出ない
      info.moxD = !land && /you may discard a land card instead/i.test(frontOracle(c));
      info.bargain = land ? null : bargainOf(c);
      // 協約に使えるもの（アーティファクト・エンチャント・トークンを出すカード）。表示用
      info.bargainFodder = !land && (/\b(Artifact|Enchantment)\b/.test(frontType(c)) || /\bcreate[s]? [^.]*\btokens?\b/i.test(frontOracle(c)));
      info.tutorCast = land ? null : tutorCastOf(c);
      info.enabler = land ? null : suspendEnabler(c);
      // 自分の時間カウンターが減る手段（selfTimeOf）: 'activated'（Greater Gargadon の起動型能力）／'oppGy'（Nihilith。相手の墓地にカードが置かれたら）
      // 相手が呪文を唱えたら減る（Deep-Sea Kraken）は一人回しでは減らないので null
      info.selfTime = land ? null : selfTimeOf(c);
      // 相手の墓地に送るカードの枚数（手札破壊・切削・小悪疫）。Nihilith の時間カウンターを減らす
      info.oppGy = land ? 0 : oppGraveyardOf(c);
      // 手札のカードをライブラリーに戻せる（Brainstorm）。続唱で唱えたいカードを素引きしたときに戻せる
      // ストーム（Grapeshot・Tendrils of Agony・Empty the Warrens）
      info.storm = !land && ((c.keywords || []).some(k => /^storm$/i.test(k)) || /(?:^|\n)\s*Storm\b/.test(frontOracle(c)));
      // ストームのカードの使われ方: 'finish'（勝ち手段: 相手にダメージ・トークン・相手を切削）／'react'（相手に合わせて撃つインスタント: 打ち消し・ライフ回復）／'engine'（めくって唱える・墓地から唱える）／
      // null（それ以外は普通に唱える。登録したコンボのパーツなら simulate で 'combo' にする）
      info.stormRole = null;
      if (info.storm) {
        const eff = new Set(Tags.analyze(c).abilities.flatMap(a => a.effects || []));
        const so = frontOracle(c);
        const fetchPerm = so.match(/\bsearch your library for an? ([^,.]*?) card, put it onto the battlefield/i);
        info.selfMill = /target player mills/i.test(so); // 自分にも撃てる（Brain Freeze）
        if (eff.has('drain') || eff.has('token') || eff.has('removal') || /target player mills/i.test(so)) info.stormRole = 'finish';
        // パーマネント呪文のストーム（Stormscale Scion・Aeve）: コピーはトークンとして戦場に出る
        else if (!/\b(Instant|Sorcery)\b/.test(frontType(c))) info.stormRole = 'finish';
        // 戦場に出すサーチ（Dragonstorm）
        else if (fetchPerm && !/\bland\b/i.test(fetchPerm[1])) info.stormRole = 'finish';
        // 土地を探す（Sprouting Vines）: 手札の土地を使うコンボのパーツ
        else if (/\bsearch your library for an? (?:basic )?land card\b/i.test(so)) info.stormRole = 'combo';
        // パンプ・ブロックできなくする（Haze of Rage・Astral Steel・Ground Rift）: クリーチャーが別にいるデッキだけ勝ち手段（simulate で決める）
        else if (/\bcreatures? (?:you control )?gets? \+\d+\/\+\d+|\bcan't block\b/i.test(so)) info.stormCond = 'creatures';
        // 増殖（Radstorm）: 毒カウンターを与えるカードがあるデッキだけコンボのパーツ（simulate で決める）
        else if (/\bproliferate\b/i.test(so)) info.stormCond = 'poison';
        else if (/\bInstant\b/.test(frontType(c)) && (eff.has('counter') || eff.has('lifegain'))) info.stormRole = 'react';
        // エンジン: 他のカードをめくって／墓地から唱える（Mind's Desire・Storm of Memories・Galvanic Relay）
        else if (/\byou may (?:play|cast) (?:that card|it|them|those cards)\b/i.test(frontOracle(c)) || /\bcast [^.]* without paying (?:its|their) mana costs?/i.test(frontOracle(c))) info.stormRole = 'engine';
      }
      // ストームの燃料（ストームで勝つデッキの、決めに行くターンに使うカード）
      // recast: 墓地から唱え直せる（'all': Gaea's Will・Yawgmoth's Will ／ 'is': インスタント・ソーサリーだけ。Past in Flames）
      info.recast = land ? null : /\bcast spells from your graveyard\b/i.test(frontOracle(c)) ? 'all' : /\binstant and sorcery cards? in your graveyard gains? flashback\b/i.test(frontOracle(c)) ? 'is' : null;
      // tutorHand: 好きなカードを手札に持ってくる（Demonic Tutor・Infernal Tutor の暗黒）
      info.tutorHand = !land && !info.tutorCast && /\bsearch your library for a card, (?:reveal it, )?put (?:that card|it) into your hand\b/i.test(frontOracle(c));
      // 暗黒（Infernal Tutor）: 手札が0枚のときだけ好きなカードを探せる。手札を空にするには Lion's Eye Diamond を対応して割るか、ほかのカードを使い切る
      info.hellbent = info.tutorHand && /\bHellbent\b[^\n]*\bno cards in hand\b/i.test(frontOracle(c));
      // マナ・アーティファクトの条件: 金属術（Mox Opal: アーティファクト3つ以上）、刻印（Chrome Mox: 手札の土地でない・アーティファクトでないカードを追放し、その色を出す）
      if (info.rock) {
        info.rock.metal = /\bMetalcraft\b|\bthree or more artifacts\b/i.test(frontOracle(c));
        info.rock.imprint = /\bexiled card's colors?\b/i.test(frontOracle(c));
      }
      // スレッショルドで増える儀式（Cabal Ritual: 墓地7枚以上で {B}{B}{B}{B}{B}）。増える分
      const th = !land && info.fast && info.fast.hand && info.fast.hand.kind === 'ritual' && frontOracle(c).match(/\bThreshold\b[^\n]*?Add ((?:\{[^}]+\})+) instead/i);
      info.thresh = th ? Math.max(0, (th[1].split('}').length - 1) - (c.cmc || 0) - info.fast.hand.amt) : 0;
      // tutorFind: 色・種類つきで手札に持ってくるサーチ（Merchant Scroll: 青いインスタント）。{ color, type }
      const tf = !land && !info.tutorCast && !info.tutorHand && frontOracle(c).match(/\bsearch your library for an? (?:(white|blue|black|red|green) )?(instant|sorcery|artifact|creature|enchantment|planeswalker) card, (?:reveal (?:it|that card), )?put (?:that card|it) into your hand\b/i);
      info.tutorFind = tf ? { color: tf[1] ? COLOR_WORDS[tf[1].toLowerCase()] : null, type: tf[2][0].toUpperCase() + tf[2].slice(1).toLowerCase() } : null;
      // Gifts Ungiven: 違う名前のカードを4枚探し、相手が2枚を手札に、残りを墓地に（Breach があれば墓地の2枚も脱出で使える）
      info.gifts = !land && /\bsearch your library for up to four cards with different names\b/i.test(frontOracle(c));
      // manaNeutral: 唱えてもマナが増えも減りもしない儀式（Manamorphose）。ストームは1つ増える
      info.manaNeutral = !land && !(info.fast && info.fast.hand) && /\b(Instant|Sorcery)\b/.test(frontType(c)) && /(?:^|\n)Add (?:\{[^}]+\}|one|two|three)/.test(frontOracle(c));
      // led: 手札を捨ててマナを出す（Lion's Eye Diamond）。最後にストームのカードを払うときだけ使える
      info.led = !!(info.fast && info.fast.hand && info.fast.hand.kind === 'petal' && /discard your hand/i.test(frontOracle(c)));
      // tide: 土地タイプの土地をタップするたびに追加でマナが出る（High Tide → 'Island'）
      const td = !land && frontOracle(c).match(/whenever a player taps an? (\w+) for mana, that player adds an additional/i);
      info.tide = td ? td[1][0].toUpperCase() + td[1].slice(1).toLowerCase() : null;
      // wish: ゲームの外（サイドボード）からカードを持ってくる（Burning Wish: ソーサリー ／ Cunning Wish: インスタント ／ Wish: なんでも）
      const wm = !land && frontOracle(c).match(/reveal an? (\w+) card you own from outside the game and put it into your hand/i);
      info.wish = wm ? wm[1].toLowerCase() : (!land && /you may play a card you own from outside the game this turn/i.test(frontOracle(c)) ? 'any' : null);
      // Extrapolate the Impossible: 違う名前の2枚を見せ、相手が選んだ1枚を手札に（'pick2'。相手は弱いほうを選ぶ）
      if (!info.wish && !land && /reveal exactly two cards you own with different names from outside the game\. An opponent chooses one/i.test(frontOracle(c))) info.wish = 'pick2';
      // 土地のアンタップ（Frantic Search: 3、Snap: 2、Time Spiral: 6、Turnabout: すべて）
      const ut = !land && frontOracle(c).match(/\buntap up to (\w+) lands\b|\buntap all (?:tapped )?lands you control\b|\buntap all tapped permanents of (?:that|the chosen) type\b/i);
      info.untapLands = ut ? (ut[1] ? num(ut[1].toLowerCase()) : 99) : 0;
      // Snap: 戻す対象のクリーチャーが要る（一人回しには相手の盤面がないので、自分のクリーチャー）
      info.needOwnCreature = !!info.untapLands && /\breturn target creature\b/i.test(frontOracle(c));
      // 大量ドロー: Ad Nauseam（上から手札に加え続ける）、引き直し（Echo of Eons・Time Spiral: 手札と墓地をライブラリーに戻して7枚引く）、
      // Necrodominance（ドロー・ステップを飛ばし、終了ステップに手札5枚まで引く）
      // Jeska's Will: 相手の手札の枚数だけ {R} を出すモード（もう一方は上3枚をめくって唱える impulse）
      info.jeska = !land && /add \{R\} for each card in target opponent's hand/i.test(frontOracle(c));
      info.adNaus = !land && /put that card into your hand\. You lose life equal to its mana value\. You may repeat this process/i.test(frontOracle(c));
      info.wheel = !land && /\bshuffles? (?:their|your) hand and graveyard into (?:their|your) library, then draws? seven cards\b/i.test(frontOracle(c));
      // 「If it's your turn, end the turn.」（Day's Undoing）: 唱えたらそのターンはもう何もしない
      info.endTurn = !land && /\bif it's your turn, end the turn\b/i.test(frontOracle(c));
      // フラッシュバック（マナだけのもの）: 墓地から唱えるコスト
      // 「Flashback {2}{R}」と「Flashback—{1}{U}, Pay 3 life.」（ライフは数えない）。生け贄・捨てるなどほかの追加コストのものは読まない
      const fb = !land && frontOracle(c).match(/(?:^|\n)Flashback(?:—| )((?:\{[^}]+\})+)(?:, Pay \d+ life)?(?=\.?\s*(?:\(|\n|$))/);
      info.flashback = fb ? costOf({ manaCost: fb[1], cmc: symCount(fb[1]) }) : null;
      info.necro = !land && /\bskip your draw step\b/i.test(frontOracle(c)) && /\bat the beginning of your end step, you may pay any amount of life\. If you do, draw that many cards\b/i.test(frontOracle(c));
      // Underworld Breach: 墓地の土地以外のカードが脱出を持つ（マナ・コスト＋墓地のほかのカード3枚を追放）
      info.breach = !land && /\beach nonland card in your graveyard has escape\b/i.test(frontOracle(c));
      info.putBack = !land && /put (?:\w+ )?cards? from your hand (?:on top of|on the bottom of|into) your library/i.test(frontOracle(c));
      // マナ・コストを持たないカード（Living End、Ancestral Vision など）は手札から普通には唱えられない
      info.noCost = !land && !String(c.manaCost || '').trim() && !(c.cmc > 0);
      info.acts = actsOf(c, !!info.search);
      info.plusActs = land ? null : plusActsOf(c);
      // 自分で除去できて、行動もするカードだけ（行動を「止められない」扱いにするため）
      const hasAct = a => a && ((a.search + a.draw + a.life + a.extra) > 0 || (a.cond || []).length > 0);
      info.selfRm = !land && (hasAct(info.acts) || hasAct(info.plusActs) || info.search) ? selfRemovalOf(c) : null;
      // 構える妨害は、唱えて終わるインスタント・ソーサリーだけ。妨害のパーマネント（Karn、Teferi、Thalia など）は唱えて盤面に置く
      info.ld = land ? null : ldOf(c);
      // 土地破壊の呪文は構えずに、唱えられるときに唱える
      info.disrupt = !info.key && !info.ld && info.cat === 'disrupt' && /\b(Instant|Sorcery)\b/.test(frontType(c));
      // ソーサリーの手札破壊（Thoughtseize・Duress など）は構えずに、マナが余っていれば早めに唱える（2026-12-08 合意）
      if (info.disrupt && /\bSorcery\b/.test(frontType(c)) && /\btarget (?:opponent|player)(?: reveals (?:their|his or her) hand| discards?)|\blook at target (?:opponent|player)'s hand/i.test(frontOracle(c))) { info.disrupt = false; info.handAttack = true; }
      for (let i = 0; i < e.qty; i++) cards.push(info);
    }
    const lands = cards.filter(x => x.land);
    const spells = cards.filter(x => !x.land);
    // 条件付きのマナ（Eldrazi Temple など）は対象の呪文の割合で使えるものとする
    const ratioCache = {};
    const ratio = kw => {
      const key = kw.join(' ');
      if (!(key in ratioCache)) {
        const ok = spells.filter(s => kw.every(w => new RegExp(`\\b${escapeRe(w)}`, 'i').test(frontType(s.card)))).length;
        ratioCache[key] = spells.length ? ok / spells.length : 0;
      }
      return ratioCache[key];
    };
    // 待機のほうが安い妨害（Rift Bolt）: 構えずに待機して、解決したターンに撃つ（土地破壊の呪文と同じく唱える側に回す）
    const pipSum = cost => cost ? cost.generic + Object.values(cost.pips || {}).reduce((a, b) => a + b, 0) : 99;
    cards.forEach(x => { if (x.susp && x.disrupt && !x.noCost && pipSum(x.susp.cost) < pipSum(x.cost)) { x.suspDisrupt = true; x.disrupt = false; } });
    const tronTypes = [...new Set(lands.filter(l => l.p.tron).flatMap(l => [...l.p.tron.needs, tronOwnType(l.p)]).filter(Boolean))];
    // 時間カウンターを取り除くほかのカードがある／続唱・発見・ライブラリーから唱える手段がある（マナ・コストのないカードを直接唱える構築）
    const timeEnabler = cards.some(x => x.enabler === 'time' && !x.selfTime);
    const oppGyCards = cards.some(x => x.oppGy > 0);
    // Nihilith 型の待機カードがあるデッキでは、相手の墓地に送る妨害（手札破壊・切削）は構えずに唱えて時間カウンターを減らす
    if (cards.some(x => x.selfTime === 'oppGy')) cards.forEach(x => { if (x.oppGy > 0 && x.disrupt) x.disrupt = false; });
    const directCast = cards.some(x => x.cascade || x.discover || x.tutorCast) && cards.some(x => x.noCost && x.susp);
    // 余った土地をサイクリングしてよい土地の数: メインの呪文でいちばん重いマナ総量（6まで）
    const needLands = Math.min(6, Math.max(1, ...spells.map(x => x.cmc || 0)));
    return { cards, lands, ratio, tronTypes, timeEnabler, directCast, oppGyCards, needLands };
  }
  // 盤面に残るパーマネントの情報（クリーチャーのパワー・タフネス、出たときと毎ターンのトークン）
  const nk = n => String(n || '').split(' // ')[0].toLowerCase();
  function ptOf(s) { const n = parseInt(s, 10); return isNaN(n) ? 0 : n; }
  function permOf(c) {
    const front = frontType(c);
    if (/\b(Instant|Sorcery)\b/.test(front)) {
      return { types: [], etbTokens: spellTokens(c), turnTokens: [], landFx: null, reduce: [] };
    }
    const types = ['Creature', 'Artifact', 'Enchantment', 'Planeswalker', 'Battle'].filter(t => new RegExp(`\\b${t}\\b`).test(front)).map(t => t.toLowerCase());
    const out = { types, power: ptOf(c.power), toughness: ptOf(c.toughness), etbTokens: [], turnTokens: [], landFx: null, reduce: [] };
    const text = frontOracle(c).toLowerCase();
    // 精力の護符: タップ状態で出たパーマネントをアンタップする
    out.amulet = /whenever a permanent you control enters tapped, untap it/.test(text);
    // 土地がアンタップ状態で出る（Spelunking）
    out.landsUntapped = /lands you control enter(?: the battlefield)? untapped/.test(text);
    // 毎ターンの追加の土地プレイ（Azusa: 2、Dryad of the Ilysian Grove: 1）
    const xd = text.match(/you may play (an|one|two|three) additional lands? on each of your turns/);
    out.extraDrops = xd ? num(xd[1]) : 0;
    // 出たときに手札の土地を戦場に出す（Arboreal Grazer、Spelunking）
    out.putLand = /put a land card from your hand onto the battlefield/.test(text);
    out.putLandTapped = /put a land card from your hand onto the battlefield tapped/.test(text);
    // 土地への常在効果（自分の土地にもかかる）
    if (/nonbasic lands are mountains/.test(text)) out.landFx = 'moon';
    else if (/nonbasic lands don't untap/.test(text)) out.landFx = 'b2b';
    else if (/tapped for two or more mana/.test(text)) out.landFx = 'sphere';
    // コスト軽減（「インスタントとソーサリー呪文は{1}少なくなる」など。自分自身の軽減は除く）
    for (const line of text.split('\n')) {
      const m = line.match(/^([^.]*?)spells you cast cost \{(\d)\} less to cast/);
      if (m && !/this spell/.test(m[1])) out.reduce.push({ n: +m[2], kw: m[1].replace(/\b(and|or|a|an|the)\b/g, ' ').split(/[\s,]+/).filter(Boolean) });
    }
    if (Tags) {
      const a = Tags.analyze(c);
      a.abilities.forEach(ab => {
        if (!ab.tokens || !ab.tokens.length) return;
        const toks = ab.tokens.filter(k => k.who === 'self' && k.kind === 'creature').map(k => {
          const [pw, th] = String(k.pt || '1/1').split('/');
          return { power: ptOf(pw), toughness: ptOf(th) || 1 };
        });
        if (!toks.length) return;
        if (ab.triggers.some(t => t === 'etb' || t === 'spell')) out.etbTokens.push(...toks);
        else if (ab.triggers.some(t => ['each_turn', 'attack', 'combat_damage', 'creature_enters', 'landfall', 'cast_trigger', 'lifegain_trigger', 'other_trigger'].includes(t))) out.turnTokens.push(...toks);
      });
    }
    return out;
  }
  function spellTokens(c) {
    if (!Tags) return [];
    return Tags.analyze(c).abilities.flatMap(ab => (ab.tokens || []).filter(k => k.who === 'self' && k.kind === 'creature').map(k => {
      const [pw, th] = String(k.pt || '1/1').split('/');
      return { power: ptOf(pw), toughness: ptOf(th) || 1 };
    }));
  }
  function tronOwnType(p) {
    const m = p.typeStr.match(/—\s*(.+)$/);
    return m ? m[1].trim() : null;
  }

  // ---------- マリガン ----------
  // キープ基準: 最初の手札だけで（2ターン目までのドローは数えない）、手札の土地を1・2ターン目に置いて、
  // 2ターン目までに土地以外のカードを1枚以上使えるか（唱える・代替コスト・待機・サイクリング・即席マナ込み。構える妨害も含む）
  function payWith(srcs, cost) {
    const pool = srcs.map(x => ({ ...x }));
    for (const [col, n] of Object.entries(cost.pips || {})) {
      for (let i = 0; i < n; i++) {
        const s = pool.filter(x => x.amt > 0 && x.colors.includes(col)).sort((a, b) => a.colors.length - b.colors.length)[0];
        if (!s) return false;
        s.amt--;
      }
    }
    return pool.reduce((a, x) => a + x.amt, 0) >= (cost.generic || 0);
  }
  function keepable(hand, deck) {
    // 続唱などで直接唱える構築: マナ・コストのない待機カード（Living End など）を素引きしていて、ライブラリーに戻す手段（Brainstorm）がなければマリガン
    if (deck.directCast && hand.some(c => c.noCost && c.susp) && !hand.some(c => c.putBack)) return false;
    // 両面カードの裏の土地も、キープの判定では土地として数える
    const lands = hand.filter(c => c.land).concat(hand.filter(c => !c.land && c.mdfc).map(c => ({ ...c, land: true, p: c.mdfc.p })));
    const spells = hand.filter(c => !c.land && !c.mdfc);
    if (spells.some(c => c.leyline) && lands.length) return true; // 力線は2〜3マナのカードを置いた扱い
    // タダで置けるマナ・アーティファクト（Mox・Chrome Mox）も、土地のないデッキ（Belcher）の初手のマナとして数える
    const freeRock = c => c.rock && !c.rock.creature && (c.cmc || 0) === 0 && !c.noCost && (!c.moxD || hand.filter(x => x.land).length >= 2);
    if (!spells.length || !lands.length && !spells.some(c => (c.fast && c.fast.hand) || freeRock(c))) return false;
    const fast = spells.filter(c => (c.fast && c.fast.hand) || freeRock(c)).map(c => c.fast && c.fast.hand ? { amt: c.fast.hand.amt, colors: c.fast.hand.colors, card: c } : { amt: c.rock.amt, colors: c.rock.colors, card: c });
    // フェッチランドは探せる土地の色、それ以外はタップで出る色
    const colorsOf = l => {
      if (l.p.fetch) { const cs = new Set(); deck.lands.forEach(x => { if (x.p && (!l.p.fetch.types || l.p.fetch.types.some(t => x.p.typeStr.includes(t)))) x.p.colors.forEach(k => cs.add(k)); }); return [...cs]; }
      return l.p.colors;
    };
    const src = (l, tapped) => ({ amt: tapped ? 0 : Math.max(1, l.p.base || 1), colors: colorsOf(l) });
    // タップ状態で出るか: 先に置いた土地（prior）で条件（チェックランドの土地タイプ、ファストランドの枚数など）を判定する
    const tappedIn = (l, prior) => !!l.p.bounce || entersTappedBase(l.p, (prior || []).map(x => ({ p: x.p })));
    const canUse = (c, srcs) => {
      const others = srcs.concat(fast.filter(f => f.card !== c));
      if (c.noCost) return !!(c.susp && payWith(others, c.susp.cost));
      if (payWith(others, c.cost)) return true;
      if ((c.alts || []).some(o => (o.cost && payWith(others, o.cost)) || (o.pitch && hand.some(x => x !== c && !x.land && (o.pitch === 'any' || (x.card.colors || []).includes(o.pitch)))))) return true;
      if (c.susp && payWith(others, c.susp.cost)) return true;
      if (c.cyc && payWith(others, c.cyc.cost)) return true;
      return false;
    };
    const pairs = [];
    lands.forEach((a, i) => { pairs.push([a, null]); lands.forEach((b, j) => { if (i !== j) pairs.push([a, b]); }); });
    if (!pairs.length) pairs.push([null, null]);
    if (pairs.some(([a, b]) => {
      const t1 = a ? [src(a, tappedIn(a, []))] : [];
      const t2 = (a ? [src(a, false)] : []).concat(b ? [src(b, tappedIn(b, [a]))] : []);
      return spells.some(c => canUse(c, t1) || canUse(c, t2));
    })) return true;
    // 土地が足りている（3〜5枚）3ターン目スタートの手札は、影響力の高い妨害札（全体除去・除去能力を持つパーマネント）を
    // 3ターン目に使えるならキープ（干渉しない置物やマナ加速だけなら、そのまま押し切られかねないのでマリガン）
    const impact = spells.filter(c => c.impact);
    if (lands.length >= 3 && lands.length <= 5 && impact.length) {
      for (let i = 0; i < lands.length; i++) for (let j = 0; j < lands.length; j++) for (let k = 0; k < lands.length; k++) {
        if (i === j || j === k || i === k) continue;
        const t3 = [src(lands[i], false), src(lands[j], false), src(lands[k], tappedIn(lands[k], [lands[i], lands[j]]))];
        if (impact.some(c => canUse(c, t3))) return true;
      }
    }
    return false;
  }
  // ロンドン・マリガン: 下に置くカード。土地を2〜3枚残し、残りは重いカードから
  function bottomCards(hand, n) {
    const removed = [];
    for (let k = 0; k < n; k++) {
      const lands = hand.filter(c => c.land), spells = hand.filter(c => !c.land);
      let out;
      if (lands.length > 3 || !spells.length) out = lands[lands.length - 1];
      else if (lands.length >= 2 || !lands.length) out = spells.slice().sort((a, b) => b.cmc - a.cmc)[0];
      else out = spells.slice().sort((a, b) => b.cmc - a.cmc)[0];
      hand.splice(hand.indexOf(out), 1);
      removed.push(out);
    }
    return removed;
  }

  // キープ基準で、7枚・6枚・5枚でキープする率（手札を引いて判定するだけの軽い計算）
  function keepRates(entries, iters = 4000) {
    const deck = prepare(entries, []);
    if (deck.cards.length < 8) return null; // 土地のないデッキ（Belcher・Oops! All Spells）も回す（Mox・儀式・Petal でマナを出す）
    const rng = rngFrom(hashStr(entries.filter(e => e.card).map(e => e.qty + e.card.name).sort().join('|') + '#keep'));
    const out = [0, 0, 0];
    for (let n = 0; n < iters; n++) {
      let m = 0;
      while (m < 2) { const h = shuffle(deck.cards.slice(), rng).slice(0, 7); if (keepable(h, deck)) break; m++; }
      out[m]++;
    }
    return out.map(x => x / iters);
  }

  // ---------- 1ゲーム ----------
  // ゲームログに書く「手札から離れた理由」（唱える・土地プレイは別の欄に書く）
  const LOG_OUT = new Set(['戻す', '捨てる', 'クリンナップ', 'Mox Diamond', 'ピッチ', '捨てる(代替)', 'サイクリング', '待機', '変成', '協約', 'めくった期限']);
  function playGame(deck, onPlay, turns, rng, doTrace, doAudit, doLog) {
    let lib = shuffle(deck.cards.slice(), rng);
    let hand = lib.splice(0, 7);
    // マリガン（deck.mulligan）: 基準を満たさなければ引き直す。5枚まで下がったらキープ
    let mull = 0;
    if (deck.mulligan) {
      while (mull < 2 && !keepable(hand, deck)) {
        if (deck.mullSamples && deck.mullSamples.length < 12) deck.mullSamples.push(hand.map(c => c.name)); // 確認用: マリガンした手札の例
        mull++; lib = shuffle(deck.cards.slice(), rng); hand = lib.splice(0, 7);
      }
      if (mull) lib.push(...bottomCards(hand, mull));
    } else if (deck.forceMull) {
      mull = deck.forceMull;
      for (let k = 0; k < mull; k++) { lib = shuffle(deck.cards.slice(), rng); hand = lib.splice(0, 7); }
      lib.push(...bottomCards(hand, mull));
    }
    const bf = [];    // 土地 {p, sick, card, used, condOn}
    const rocks = []; // マナを出すパーマネント {amt, colors, sick, used}
    const perms = []; // 起動型のサーチを持つパーマネント（Expedition Map など）
    const tron = deck.tronTypes;
    const g = { selfTime: [], sacable: [], oppGy: [], storm: [], breach: [], compHand: [], compBf: [], spells: [], oppCast: [], mana: [], idle: [], unused: [], held: [], inHand: [], cast: {}, seen: {}, board: [], combo: [], names: [], lands: [], groups: [], acts: [], colorMana: [], curve: {}, alt: {}, cycled: {}, bargained: {}, bargainOk: [], via: {}, haste: {}, lost: 0, mull };
    if (doTrace) { g.trace = []; g.castNames = []; }
    // 確認用のゲームログ（deck.logN ゲーム。2026-12-08 合意の「一人回しの精査」C）: ターンごとに引いた・置いた・唱えた・戻した・捨てたカードとマナ・ストーム
    const lg = doLog ? { ctx: null, cur: null } : null;
    if (lg) g.log = { mull, hand: hand.map(c => c.name), turns: [] };
    const logTurn = t => { if (lg) lg.cur = { t, draws: [], lands: [], cast: [], out: [] }; };
    // 確認用の監査（deck.auditN）: カードの出入り・マナ・土地プレイなど、起きてはいけないことを記録する（数字には影響しない）
    // 同じカードの複数枚は同じオブジェクトなので、カード名ごとの枚数で追う
    const au = doAudit ? { issues: [], left: new Map(), castNow: [], lands: 0, allowed: 1, over7: 0, prev: null, qty: deck.cards.reduce((m, c) => m.set(c.name, (m.get(c.name) || 0) + 1), new Map()) } : null;
    // 相棒（2027-01-01）: 'side'（ゲームの外）→ 'hand'（{3} で手札に加えた）。戦場に出たかは board.creatures の名前で見る
    let compZone = deck.companion ? 'side' : null;
    if (au && deck.companion) au.qty.set(deck.companion.name, 1);
    const compOnBf = () => !!deck.companion && board.creatures.some(x => x.name === deck.companion.name.split(' // ')[0]);
    const flag = (kind, msg) => { if (au) au.issues.push({ t: turn, kind, msg, cast: au.castNow.slice() }); };
    // 手札から1枚取り除く。手札にないカードを取り除こうとしたら記録する（今までどおり末尾のカードが消える: splice(-1, 1)）
    const fromHand = (c, why) => {
      const i = hand.indexOf(c);
      if (i < 0) flag('notInHand', `${c && c.name}（${why}）: 手札にないカードを取り除こうとした。代わりに ${hand.length ? hand[hand.length - 1].name : 'なし'} が消えた`);
      else if (au) au.left.set(c.name, (au.left.get(c.name) || 0) + 1);
      if (lg && lg.cur && i >= 0 && LOG_OUT.has(why)) lg.cur.out.push(`${why}: ${c.name}`);
      hand.splice(i, 1);
    };
    // 墓地から唱え直すカード（Gaea's Will）を最初の手札に持っていたか。none: なし、some: 持っているがライブラリーにも残っている（Beseech the Mirror などで探せる）、
    // all: 全部最初の手札にある（ライブラリーになく探せない）
    g.gwHand = deck.gwNames && deck.gwNames.length ? (n => !n ? 'none' : n >= deck.gwCopies ? 'all' : 'some')(hand.filter(c => deck.gwNames.includes(c.name)).length) : null;
    const dev = { W: 0, U: 0, B: 0, R: 0, G: 0 }; // 信心（戦場のパーマネントの色マナ・シンボルの数）
    // そのターンの行動の回数（相手の行動干渉が効くもの）。fetch はフェッチランドの生け贄起動、search は呪文・能力でのサーチ
    let ev = { fetch: 0, search: 0, draw: 0, life: 0, extra: 0, ld: 0, fire: 0 };
    const endDiscover = []; // 終了ステップに発見するパーマネント（Chimil）
    const trigs = []; // 戦場にある、誘発でドロー・ライフ回復するもの { t, since, creature }
    let drawnThisTurn = 0; // このターンに自分が引いた枚数（Sheoldred の「引くたび」）
    const firedTurn = new Map(); // 1ターンに1回だけ誘発するもの → 誘発したターン
    const fireTrig = (t, key) => {
      if (t.oncePerTurn) { const k = key || t; if (firedTurn.get(k) === turn) return; firedTurn.set(k, turn); }
      if (lg) lg.ctx = '誘発';
      if (t.draw) { if (t.discardFirst) discardN(Math.min(t.discard, hand.length)); const h0 = hand.length; draw(t.draw); ev.draw += hand.length - h0; if (t.discard && !t.discardFirst) discardN(Math.min(t.discard, hand.length)); } if (t.life) ev.life += t.life;
    };
    // 唱えた呪文が誘発の条件（呪文の種類・マナ総量）に合うか
    const castMatches = (t, c) => {
      const ty = frontType(c.card);
      if (t.noncreature && /\bCreature\b/.test(ty)) return false;
      if (t.minMv && Math.round(c.cmc || 0) < t.minMv) return false;
      switch (t.spellType) {
        case 'historic': return /\b(Artifact|Legendary|Saga)\b/.test(ty);
        case 'instant or sorcery': return /\b(Instant|Sorcery)\b/.test(ty);
        case 'creature': return /\bCreature\b/.test(ty);
        case 'artifact': return /\bArtifact\b/.test(ty);
        case 'enchantment': return /\bEnchantment\b/.test(ty);
        case 'legendary': return /\bLegendary\b/.test(ty);
        default: return true;
      }
    };
    // 自分のクリーチャーが出たとき（self: 出たのが誘発元そのもの）
    const creatureEntered = (power, self) => trigs.forEach(x => {
      if (x.t.when !== 'creature' || (x.t.another && x.src === self) || (power || 0) < x.t.minPower || (x.t.maxPower != null && (power || 0) > x.t.maxPower)) return;
      fireTrig(x.t, x);
    });
    const dashBack = []; // 疾駆で唱えて、ターンの終わりに手札に戻るカード
    // 精力の護符の枚数と、土地がアンタップで出る効果（Spelunking）。タップ状態で出る土地はアンタップで出る扱い
    const untapFx = { amulet: 0, lands: false };
    const entersTapped = (p, b) => entersTappedBase(p, b) && !(untapFx.amulet > 0 || untapFx.lands);
    // 護符が2枚以上あると、タップ状態で出たバウンスランドは誘発ごとに「タップして2マナ → アンタップ」を繰り返せる
    const amuletBonus = p => {
      if (!p.bounce || untapFx.lands || untapFx.amulet < 2 || !entersTappedBase(p, bf)) return;
      const extra = landMana(p, bf, null) * (untapFx.amulet - 1);
      floated = { amt: (floated ? floated.amt - floated.used : 0) + extra, used: 0 };
    };
    let landsLeft = 1, extraDrops = 0; // このターンに置ける土地の残り、毎ターンの追加の土地プレイ
    const pactDebt = []; // Summoner's Pact の次のアップキープの支払い
    const plusUsers = []; // 戦場にいて、毎ターンプラスの忠誠度能力で行動するPW
    // rm: 自分で除去できるカード → { r: 唱えたターン, by: ターン → その札がした行動 }
    const rm = {};
    // 唱えた時点で、その色のマナを2つ出せたか（戦場の土地とマナを出すパーマネントで数える。支払ったかどうかの近似）
    const twoOf = x => bf.reduce((s, l) => s + (landColors(l, bf).includes(x) ? (l.p.devotion && l.dev && landColors(l, bf)[0] === x ? Math.max(1, landMana(l.p, bf, l)) : 1) : 0), 0) +
      rocks.filter(r => (r.colors || []).includes(x)).length >= 2;
    const rmOn = new Set(); // このゲームで、自分の効果で実際に除去を起こしたカード
    const addActs = (a, src) => {
      ev.search += a.search; ev.draw += a.draw; ev.life += a.life; ev.extra += a.extra;
      if (src && src.selfRm && rmOn.has(src.name)) {
        const x = rm[src.name] = rm[src.name] || { r: turn, by: {} };
        const b = x.by[turn] = x.by[turn] || { fetch: 0, search: 0, draw: 0, life: 0, extra: 0, ld: 0, fire: 0 };
        b.search += a.search; b.draw += a.draw; b.life += a.life; b.extra += a.extra;
      }
    };
    // 盤面（土地以外）: クリーチャー {power, toughness}、それ以外のパーマネントの数、毎ターン出るトークン
    const board = { creatures: [], artifact: 0, enchantment: 0, planeswalker: 0, battle: 0, makers: [], names: { artifact: [], enchantment: [], planeswalker: [] } };
    const seenNames = new Set();
    // 自分の土地にかかる効果（自分の Blood Moon 系）とコスト軽減
    const fx = { moon: false, b2b: false, sphere: false, grant: [] }; // grant: 土地に基本土地タイプを与える土地（Yavimaya・Urborg）
    const reducers = [];
    const COLOR_WORD = { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' };
    // 墓地（探査・「墓地のカードの数だけ軽くなる」用）。gyIS はそのうちのインスタント・ソーサリー
    const gy = { n: 0, is: 0 };
    const gyList = [];     // 墓地のインスタント・ソーサリー（ストームの決めに行くターンに唱え直す）
    let recastNow = null;  // このターンに墓地から唱えられる（待機した Gaea's Will が解決した）: 'all' | 'is'
    const BASIC_TYPES = ['Plains', 'Island', 'Swamp', 'Mountain', 'Forest'];
    const countFor = (per, type) => {
      if (per === 'artifact') return board.artifact + board.creatures.filter(x => x.artifact).length + bf.filter(l => /\bArtifact\b/.test(l.p.typeStr)).length;
      if (per === 'creature') return board.creatures.length;
      if (per === 'artifactCreature') return board.creatures.filter(x => x.artifact).length;
      if (per === 'enchantment') return board.enchantment;
      if (per === 'token') return board.creatures.filter(x => x.token).length;
      if (per === 'landType') return bf.filter(l => l.p.every || l.p.typeStr.includes(type)).length;
      if (per === 'gy') return gy.n;
      if (per === 'gyIS') return gy.is;
      if (per === 'domain') return BASIC_TYPES.filter(x => bf.some(l => l.p.every || l.p.typeStr.includes(x))).length;
      if (per === 'land') return bf.length;
      if (per === 'spell') return castThisTurn;
      if (per === 'flat') return (type === 'creature' ? board.creatures.length : type === 'artifact' ? countFor('artifact') : (board[type] || 0) + bf.filter(l => l.p.typeStr.toLowerCase().includes(type)).length) > 0 ? 1 : 0;
      return 0;
    };
    // カード自身の軽減（親和・即席・召集・探査など）。不特定マナの部分だけ減らす。探査は墓地を使った枚数を delve に入れる
    const selfLess = (c, generic) => {
      let less = 0, delve = 0;
      for (const r of c.selfRed || []) {
        if (r.kind === 'delve') { delve = Math.min(gy.n, Math.max(0, generic - less)); less += delve; continue; }
        let n = countFor(r.per, r.type) * r.n;
        if (r.kind === 'improvise') n = Math.max(0, n - rocks.length); // マナに使うアーティファクトは即席に使えない（近似）
        less += n;
      }
      return { less: Math.min(less, generic), delve };
    };
    const effCost = c => {
      const b0 = effCost1(c);
      if (!c.bargain || !c.bargain.red || !bargainAvail(c)) return b0;
      return { ...b0, generic: Math.max(0, b0.generic - c.bargain.red) };
    };
    const effCost1 = c => {
      const base = effCost0(c);
      if (!c.selfRed || !c.selfRed.length) return base;
      const { less, delve } = selfLess(c, base.generic);
      return less ? { generic: base.generic - less, pips: base.pips, delve } : base;
    };
    const effCost0 = c => {
      if (!reducers.length || c.land) return c.cost;
      const front = frontType(c.card).toLowerCase();
      const mc = String(c.card.manaCost || '').split('//')[0];
      let less = 0;
      for (const r of reducers) {
        const ok = r.kw.every(w => {
          if (w === 'colorless') return !/[WUBRG]/.test(mc);
          if (COLOR_WORD[w]) return mc.includes(COLOR_WORD[w]);
          if (w === 'noncreature') return !/creature/.test(front);
          if (/^(instant|sorcery|artifact|creature|enchantment|planeswalker)$/.test(w)) return new RegExp(w).test(front) || (r.kw.length > 1 && r.kw.some(x => x !== w && new RegExp(x).test(front)));
          return true;
        });
        if (ok) less += r.n;
      }
      return less ? { generic: Math.max(0, c.cost.generic - less), pips: c.cost.pips } : c.cost;
    };
    // 土地のプロフィールを効果に合わせて変える（元のプロフィールは orig に残す）
    const MOON_P = { name: 'Mountain', typeStr: 'Land — Mountain', every: false, base: 1, tron: null, count: null, cond: null, tapped: 'no', bounce: false, fetch: null, colors: ['R'] };
    const fxProfile = p => {
      const basic = /\bBasic\b/.test(p.typeStr);
      if (fx.moon && !basic) p = Object.assign({}, MOON_P, { tapped: p.tapped });
      if (fx.sphere) p = Object.assign({}, p, { cap1: true });
      if (fx.b2b && !basic) p = Object.assign({}, p, { noUntap: true });
      const add = fx.grant.filter(gt => !p.typeStr.includes(gt.type));
      if (add.length) {
        // その基本土地タイプのマナ能力を得る（マナの出ない土地は1マナになる。出す量は変えず、色が増える）
        const cols = p.base > 0 || p.count || p.tron || p.cond || p.devotion ? (p.colors || []) : [];
        p = Object.assign({}, p, { typeStr: p.typeStr + ' ' + add.map(gt => gt.type).join(' '), base: Math.max(p.base, 1), colors: [...new Set([...cols, ...add.map(gt => gt.color)])] });
      }
      return p;
    };
    const applyFx = () => bf.forEach(l => { l.p = fxProfile(l.orig || l.p); });
    const addPerm = c => {
      const pm = c.perm;
      if (!pm) return;
      if (pm.amulet) untapFx.amulet++;
      if (pm.landsUntapped) untapFx.lands = true;
      if (c.riddler) riddlers++;
      if (c.necro) { necroOn = true; if (!necroSnap) necroSnap = { n: gy.n, is: gy.is, len: gyList.length }; }
      if (pm.extraDrops) { extraDrops += pm.extraDrops; landsLeft += pm.extraDrops; landDrop = landsLeft > 0; if (au) au.allowed += pm.extraDrops; }
      if (pm.putLand) {
        // 手札の土地を1枚戦場に出す（土地プレイは使わない）。置く土地の選び方は土地プレイと同じ
        const ls = hand.filter(x => x.land);
        if (ls.length) {
          let best = ls[0], bs = -Infinity;
          ls.forEach(x => { const sc = scoreLand(x); if (sc > bs) { bs = sc; best = x; } });
          fromHand(best, 'putLand効果');
          putLand(best, pm.putLandTapped);
        }
      }
      // 信心: 戦場に出したパーマネントのマナ・コストの色マナ・シンボル
      if (pm.types.length) Object.entries(pipsOf(c.card)).forEach(([k, v]) => { dev[k] += v; });
      if (pm.landFx && !fx[pm.landFx]) { fx[pm.landFx] = true; applyFx(); }
      (pm.reduce || []).forEach(r => reducers.push(r));
      const front = String(c.name).split(' // ')[0];
      const tokName = t => `${t.power}/${t.toughness} トークン（${front}）`;
      // 誘発のドロー・ライフ回復を登録（「出たとき・攻撃したとき」の出たときの分はここで1回）
      (c.trigs || []).forEach(t => { if (!t.once) trigs.push({ t, since: turn, src: c, creature: pm.types.includes('creature') }); if (t.etb) fireTrig(t); });
      pm.etbTokens.forEach(t => { board.creatures.push({ ...t, name: tokName(t), token: true }); creatureEntered(t.power, null); });
      if (!pm.types.length) return;
      if (pm.types.includes('creature')) { board.creatures.push({ power: pm.power, toughness: pm.toughness, name: front, artifact: pm.types.includes('artifact'), colors: c.card.colors || [] }); creatureEntered(pm.power, c); }
      ['artifact', 'enchantment', 'planeswalker', 'battle'].forEach(t => {
        if (pm.types.includes(t) && !pm.types.includes('creature')) { board[t]++; if (board.names[t]) board.names[t].push(front); }
      });
      if (pm.turnTokens.length) board.makers.push(pm.turnTokens.map(t => ({ ...t, name: tokName(t) })));
    }; // cast/seen: 名前 → 最初に唱えた／手札にあったターン
    let floated = null; // バウンスランドで戻す前に出したマナ
    const pool = { n: 0, used: 0 };  // 貯めている宝物・落とし子
    let combatTreasure = 0;          // 攻撃・戦闘ダメージで毎ターン出る宝物（戦場にいるクリーチャーの分） {amt, colors, used}
    let landDrop = true, castThisTurn = 0, turn = 0, otherSpent = 0, spellsNow = 0;

    const landsInHand = () => hand.filter(c => c.land).length;
    // 手札からライブラリーに戻す（Brainstorm。2026-12-07 合意）。戻す順:
    //  1. 手札では使えないカード（マナ・コストのない待機カード: 素引きした Gaea's Will・Living End）
    //  2. 余った土地（このターンと次のターンに置く分を残す。フェッチはあとで起動してシャッフルできるので残す）
    //  3. 残りで価値の低いもの（唱えられない重い呪文 → 構える妨害の重複 → そのほか）
    //  ストームの燃料・勝ち手段・サーチは戻さない（ほかに戻すものがないときだけ）
    // 上に戻したカードは、あとでフェッチなどでライブラリーを探すとシャッフルされる（takeFromLib）。シャッフルしなければ次のドローでまた引く
    const putBackN = (n, top) => {
      const keepLands = (landDrop ? 1 : 0) + 1;
      const lands = hand.filter(c => c.land).sort((a, b) => (a.search ? 1 : 0) - (b.search ? 1 : 0));
      const extraLands = lands.slice(0, Math.max(0, lands.length - keepLands));
      const mana = bf.length + (landDrop ? 1 : 0) + 1; // 次のターンまでに使えるマナの目安
      const disruptSeen = new Set();
      const score = c => {
        if (impulse.has(c)) return -200; // めくって追放しているカードは手札ではない
        if (c.noCost && c.susp) return 100;
        if (c.land) return extraLands.includes(c) ? 50 : -50;
        if (c.stormRole || c.stormHold || (c.fast && c.fast.hand) || c.search || c.tutorFind) return -100;
        if (!c.noCost && costN(c) > mana) return 30 + costN(c);
        if (c.disrupt) { if (disruptSeen.has(c.name)) return 20; disruptSeen.add(c.name); return 0; }
        return 10 - costN(c);
      };
      const ranked = hand.map(c => ({ c, s: score(c) })).sort((a, b) => b.s - a.s);
      for (let i = 0; i < n && ranked.length; i++) {
        const { c } = ranked.shift();
        fromHand(c, '戻す');
        if (top) lib.unshift(c); else lib.push(c);
      }
    };
    // クリンナップ: 手札が上限を超えたら捨てる（2026-12-07 合意）。Brainstorm で戻す順とは別の基準で、墓地に置いてもよいカードから捨てる:
    // フラッシュバックのあるもの → 手札では使えないマナ・コストのない待機カード → 余った土地（次のターンとその次の分は残す。フェッチは残す）
    // → 墓地から唱え直せるデッキ（Underworld Breach・Past in Flames など）のインスタント・ソーサリー → 構える妨害の重複
    // → 当分唱えられない重い呪文 → そのほか。ストームの燃料・勝ち手段・サーチ・キーカードは最後まで残す。めくって追放しているカードは手札に数えない
    const gyRecast = deck.cards.some(c => c.breach || c.recast === 'is' || c.recast === 'all');
    const cleanup = max => {
      const inHand = hand.filter(c => !impulse.has(c));
      const over = inHand.length - max;
      if (over <= 0) return;
      const lands = inHand.filter(c => c.land).sort((a, b) => (a.search ? 1 : 0) - (b.search ? 1 : 0));
      const extraLands = new Set(lands.slice(0, Math.max(0, lands.length - 2)));
      const mana = bf.length + rocks.length + 2;
      const disruptSeen = new Set();
      const isIS = c => !c.land && /\b(Instant|Sorcery)\b/.test(frontType(c.card));
      const score = c => {
        if (c.stormRole || c.stormHold || c.jeska || (c.fast && c.fast.hand) || c.search || c.tutorFind || c.key) return -100;
        if (c.flashback) return 90;
        if (c.noCost && c.susp) return 85;
        if (c.land) return extraLands.has(c) ? 70 : -50;
        if (gyRecast && isIS(c)) return 50;
        if (c.disrupt) { if (disruptSeen.has(c.name)) return 30; disruptSeen.add(c.name); return -20; }
        if (!c.noCost && costN(c) > mana) return 20 + costN(c) / 100;
        return 10 - costN(c) / 100;
      };
      const ranked = inHand.map(c => ({ c, s: score(c) })).sort((a, b) => b.s - a.s);
      for (let k = 0; k < over; k++) {
        const { c } = ranked[k];
        fromHand(c, 'クリンナップ'); gy.n++;
        if (isIS(c)) { gy.is++; gyList.push(c); }
      }
      g.cleanupDiscards = (g.cleanupDiscards || 0) + over;
    };
    const missingTron = () => tron.filter(t => !bf.some(l => l.p.every || l.p.typeStr.includes(t)) && !hand.some(c => c.land && (c.p.every || c.p.typeStr.includes(t))));
    const missingOnBf = () => tron.filter(t => !bf.some(l => l.p.every || l.p.typeStr.includes(t)));
    // Chrome Mox で刻印するカード: 手札では使えないもの（素引きした Gaea's Will）→ 構える妨害の重複 → 軽い呪文の順。
    // ストームの燃料・勝ち手段・サーチは刻印しない
    const imprintPick = mox => {
      const ok = hand.filter(x => x !== mox && !x.land && !x.rock && !/\bArtifact\b/.test(frontType(x.card)) && (x.card.colors || []).length);
      const score = x => {
        if (x.noCost && x.susp) return 100;
        if (x.stormRole || (x.fast && x.fast.hand) || x.tutorHand || x.tutorCast || x.adNaus || x.key) return -100;
        if (x.disrupt || x.handAttack) return 20 - costN(x);
        return 10 - costN(x);
      };
      const best = ok.map(x => ({ x, s: score(x) })).filter(o => o.s > -100).sort((a, b) => b.s - a.s)[0];
      return best ? best.x : null;
    };
    const value = c => {
      if (c.land) {
        if (tron.length && missingTron().some(t => c.p.every || c.p.typeStr.includes(t))) return 3;
        const n = landsInHand();
        return n === 0 ? 2 : n === 1 ? 1 : 0.4;
      }
      // Underworld Breach のストームのデッキ: ループのパーツ（Breach → Brain Freeze → Lotus・Petal・儀式 → サーチ → 3枚引く1マナの呪文 → Mox）を優先（2026-12-21）
      if (deck.hasBreach && !c.land) {
        if (c.breach) return hand.some(x => x.breach) ? 0.6 : 10;
        if (c.selfMill && c.stormRole === 'finish') return hand.some(x => x.selfMill && x.stormRole === 'finish') ? 0.6 : 9;
        if (c.fast && c.fast.hand) return 8;
        if (c.tutorHand || c.tutorFind) return 7;
        if (c.dig && c.dig.draw >= 3 && costN(c) <= 1) return 6;
        if (c.rock) return 5;
        if (c.gifts) return 4;
      }
      if (c.key) return 1.5;
      if (c.search) return landsInHand() === 0 || (tron.length && missingTron().length) ? 1.2 : 0.6;
      return landsInHand() === 0 ? 0.3 : 0.5;
    };

    // ---- マナの支払い ----
    // マナを出せるパーマネントか（召喚酔いでない・金属術はアーティファクト3つ以上）
    const rockOn = r => !r.sick && !(r.metal && countFor('artifact') < 3);
    const sources = () => {
      const out = [];
      bf.forEach(l => { if (!l.sick) out.push({ ref: l, amt: landMana(l.p, bf, l) - l.used, colors: landColors(l, bf) }); });
      // 金属術（Mox Opal）はアーティファクトが3つ以上あるときだけ
      rocks.forEach(r => { if (rockOn(r)) out.push({ ref: r, amt: r.amt - r.used, colors: r.colors }); });
      if (floated) out.push({ ref: floated, amt: floated.amt - floated.used, colors: ['W', 'U', 'B', 'R', 'G'] });
      // 即席マナは最後に使う（宝物、手札のエルフの指導霊・Lotus Petal・儀式）
      if (pool.n - pool.used > 0) out.push({ ref: pool, amt: pool.n - pool.used, colors: ['W', 'U', 'B', 'R', 'G'], fast: true });
      // Lion's Eye Diamond は手札を捨てるので、ストームでないデッキでは手札がほぼないときだけ使う
      hand.forEach(c => { if (c.fast && c.fast.hand && !c.stormHold && !(c.led && hand.filter(x => !x.land && x !== c).length > 1)) out.push({ ref: { handCard: c, used: 0 }, amt: c.fast.hand.amt, colors: c.fast.hand.colors, fast: true }); });
      return out.filter(s => s.amt > 0);
    };
    const avail = () => sources().reduce((s, x) => s + x.amt, 0);
    // 色の支払い方を決める（色の少ない発生源から使う）。払えなければ null
    const plan = cost => {
      const src = sources().map(s => ({ ...s })).sort((a, b) => (a.fast ? 1 : 0) - (b.fast ? 1 : 0));
      const use = new Map();
      const take = (s, n) => { s.amt -= n; use.set(s.ref, (use.get(s.ref) || 0) + n); };
      for (const [col, n] of Object.entries(cost.pips)) {
        for (let i = 0; i < n; i++) {
          const s = src.filter(x => x.amt > 0 && x.colors.includes(col)).sort((a, b) => ((a.fast ? 1 : 0) - (b.fast ? 1 : 0)) || (a.colors.length - b.colors.length))[0];
          if (!s) return null;
          take(s, 1);
        }
      }
      let rest = cost.generic;
      for (const s of src.sort((a, b) => ((a.fast ? 1 : 0) - (b.fast ? 1 : 0)) || (a.colors.length - b.colors.length))) {
        if (rest <= 0) break;
        const n = Math.min(s.amt, rest);
        if (n > 0) { take(s, n); rest -= n; }
      }
      return rest > 0 ? null : use;
    };
    const pay = cost => {
      const use = plan(cost);
      if (!use) return false;
      use.forEach((n, ref) => {
        ref.used += n;
        // 使った即席マナを消す（手札のカードは使い切り、宝物は数を減らす）
        if (ref.handCard) {
          if (hand.includes(ref.handCard)) fromHand(ref.handCard, '即席マナ');
          // 儀式・Lotus Petal・Lion's Eye Diamond は呪文として唱えている（エルフの指導霊のように追放するものは数えない）
          if (ref.handCard.fast && ['ritual', 'petal'].includes(ref.handCard.fast.hand.kind)) spellsNow++;
        }
        if (ref === pool) { pool.n -= pool.used; pool.used = 0; }
      });
      return true;
    };

    // ---- ライブラリー操作 ----
    const scry = n => {
      const top = lib.splice(0, Math.min(n, lib.length));
      const keep = top.filter(c => value(c) >= 0.5).sort((a, b) => value(b) - value(a));
      const drop = top.filter(c => value(c) < 0.5);
      lib.unshift(...keep); lib.push(...drop);
    };
    let riddlers = 0; // 戦場の Quantum Riddler の数
    const sagaFree = new Map(); // Urza's Saga で出した Black Lotus（名前 → 枚数）。割ってもストームは増えない
    const draw = n => {
      if (n > 0 && riddlers && hand.length <= 1) n += riddlers;
      const got = [];
      for (let i = 0; i < n && lib.length; i++) { const x = lib.shift(); hand.push(x); got.push(x.name); drawnThisTurn++; }
      if (lg && lg.cur && got.length) lg.cur.draws.push({ by: lg.ctx, names: got });
    };
    // めくってプレイしたカードの期限（このターンの終わりに消える: ターン番号）
    const impulse = new Map();
    let necroOn = false; // Necrodominance が戦場にある
    let necroSnap = null; // Necrodominance が出たときの墓地（そのあと墓地に行くカードは追放される）
    const necroExile = () => { if (necroSnap) { gy.n = necroSnap.n; gy.is = necroSnap.is; gyList.length = Math.min(gyList.length, necroSnap.len); } };
    let turnEnded = false; // Day's Undoing でターンを終えた
    // 引いたあとに捨てる: 置ききれない土地（2枚目以降）から、なければ重い呪文から
    // 引き直し: 手札と墓地のインスタント・ソーサリーをライブラリーに戻して切り直し、7枚引く
    const doWheel = () => {
      hand.splice(0).forEach(x => { impulse.delete(x); lib.push(x); });
      lib.push(...gyList.splice(0)); gy.n = 0; gy.is = 0;
      shuffle(lib, rng); draw(7);
    };
    const discardN = n => {
      for (let i = 0; i < n && hand.length; i++) {
        const lands = hand.filter(x => x.land);
        const pick = lands.length > 1 ? lands[lands.length - 1] : hand.filter(x => !x.land).sort((a, b) => b.cmc - a.cmc)[0] || hand[hand.length - 1];
        fromHand(pick, '捨てる'); gy.n++;
        if (!pick.land && /\b(Instant|Sorcery)\b/.test(frontType(pick.card))) { gy.is++; gyList.push(pick); } // 墓地から唱え直す・フラッシュバックできる
      }
    };
    const dig = (n, landOk, take = 1) => {
      const top = lib.splice(0, Math.min(n, lib.length));
      for (let k = 0; k < take; k++) {
        let best = -1, bv = -1;
        top.forEach((c, i) => { if ((c.land && landOk) || !c.land) { const v = value(c); if (v > bv) { bv = v; best = i; } } });
        if (best < 0) break;
        hand.push(top.splice(best, 1)[0]);
      }
      lib.push(...top);
    };
    const matches = (spec, c) => c.land && (!spec.basic || /\bBasic\b/.test(c.p.typeStr)) && (!spec.types || spec.types.some(t => c.p.typeStr.includes(t)));
    // サーチ先を選ぶ（足りないTronパーツ → このターン・次のターンのマナが一番増える土地）
    // prefer: 'haste' なら速攻を与える土地（Hanweir Battlements）を最優先（戦場になければ）
    const pickTarget = (spec, dest, prefer) => {
      let best = -1, bv = -Infinity;
      const miss = tron.length ? missingTron() : [];
      lib.forEach((c, i) => {
        if (!matches(spec, c)) return;
        let v = miss.some(t => c.p.every || c.p.typeStr.includes(t)) ? 100 : 0;
        if (prefer === 'haste' && c.p.haste && !bf.some(l => l.p.haste)) v += 200;
        // 同じマナなら、手札の呪文に足りない色を出せる土地、出せる色の多い土地を選ぶ（フェッチでデュアルランドを持ってくるなど）
        const have = new Set(bf.flatMap(l => l.p.colors || []));
        const need = new Set(hand.filter(x => !x.land).flatMap(x => Object.keys((x.cost && x.cost.pips) || {})));
        v += 0.05 * (c.p.colors || []).filter(k => need.has(k) && !have.has(k)).length + 0.01 * (c.p.colors || []).length;
        const test = bf.concat([{ p: c.p, sick: dest === 'battlefield' && (spec.tapped || entersTapped(c.p, bf)) }]);
        v += manaOf(test) + manaOf(test.map(l => ({ p: l.p })));
        if (v > bv) { bv = v; best = i; }
      });
      return best;
    };
    const takeFromLib = i => { const c = lib.splice(i, 1)[0]; shuffle(lib, rng); return c; };
    const newSlot = (c, sick) => {
      if (c.p && c.p.grant && !fx.grant.some(gt => gt.type === c.p.grant.type)) { fx.grant.push(c.p.grant); applyFx(); } // 戦場の土地にもタイプを与える
      return newSlot0(c, sick);
    };
    const newSlot0 = (c, sick) => ({ p: fxProfile(c.p), orig: c.p, sick, card: c, used: 0, dev, entered: turn, condOn: !!(c.p.cond && rng() < deck.ratio(c.p.cond.kw)) });

    // ---- 土地 ----
    const putLand = (c, forceTapped) => {
      const tapped = (forceTapped || entersTappedBase(c.p, bf)) && !(untapFx.amulet > 0 || untapFx.lands);
      if (lg && lg.cur) lg.cur.lands.push(c.name + (tapped ? '（タップ）' : ''));
      if (c.p.fetch) {
        const i = pickTarget(c.p.fetch, 'battlefield');
        if (i >= 0) { const t = takeFromLib(i); ev.fetch++; gy.n++; bf.push(newSlot(t, c.p.fetch.tapped || entersTapped(t.p, bf) || tapped)); return; }
      }
      const slot = newSlot(c, tapped);
      bf.push(slot);
      amuletBonus(c.p);
      if (c.p.etbMana) floated = { amt: (floated ? floated.amt - floated.used : 0) + c.p.etbMana, used: 0 };
      if (c.p.bounce) {
        // 一番マナの少ない土地（なければ自分）を手札に戻す。戻す前にマナを出しておく
        let ri = -1, rv = Infinity;
        bf.forEach((l, i) => {
          if (l === slot || l.p.bounce) return;
          const v = landMana(l.p, bf, l) + (tron.length && tron.some(t => l.p.typeStr.includes(t)) ? 5 : 0);
          if (v < rv) { rv = v; ri = i; }
        });
        const back = ri >= 0 ? bf.splice(ri, 1)[0] : bf.splice(bf.indexOf(slot), 1)[0];
        if (!back.sick && back !== slot) {
          const left = landMana(back.p, bf.concat([back]), back) - back.used;
          if (left > 0) floated = { amt: (floated ? floated.amt - floated.used : 0) + left, used: 0 };
        }
        hand.push(back.card);
      }
    };
    // 置く土地の点数 = このターンのマナ（重み w）＋ 次のターンのマナ
    const scoreLand = c => {
      const tapped = entersTapped(c.p, bf);
      const test = bf.concat([{ p: c.p, sick: tapped }]);
      if (c.p.fetch) {
        const i = pickTarget(c.p.fetch, 'battlefield');
        if (i < 0) return -1;
        const tg = lib[i];
        test[test.length - 1] = { p: tg.p, sick: c.p.fetch.tapped || entersTapped(tg.p, bf) };
      }
      // このターンに使う予定のマナがなければ、タップインを先に置いてよい
      const want = hand.some(x => !x.land && x.cmc <= manaOf(bf) + 1 && x.cmc > 0); // 構える妨害も「このターンに使うマナ」に数える
      const w = turn === 1 && !want ? 0 : 1;
      let now = manaOf(test), next = manaOf(test.map(l => ({ p: l.p })));
      if (c.p.bounce) {
        if (!bf.length) return -1;
        now = manaOf(bf);
        next -= Math.min(...bf.map(l => landMana(l.p, bf, l)));
        next += 1;
      }
      const miss = missingOnBf();
      const tronBonus = miss.length && miss.some(x => c.p.every || c.p.typeStr.includes(x)) ? 0.5 : 0;
      // このターンに使うマナがないときだけ、タップインの土地を先に置く（同点なら）。使うマナがあるときはアンタップの土地を優先
      return now * w + next + tronBonus + (tapped || c.p.bounce ? (w ? -0.01 : 0.01) : 0);
    };
    // 両面カードを土地として置く: 手札にほかの土地がないとき、表の呪文がいちばん重いものを
    const mdfcAsLand = c => ({ ...c, land: true, p: c.mdfc.p, mdfcOf: c });
    const playLand = () => {
      if (!landDrop) return false;
      let ls = hand.filter(c => c.land);
      if (!ls.length) {
        const md = hand.filter(c => c.mdfc).sort((a, b) => b.cmc - a.cmc)[0];
        if (!md) return false;
        fromHand(md, '両面の土地');
        if (au && ++au.lands > au.allowed) flag('landDrops', `${md.name}: このターン ${au.lands} 枚目の土地（置けるのは ${au.allowed} 枚）`);
        putLand(mdfcAsLand(md));
        landsLeft--;
        landDrop = landsLeft > 0;
        return true;
      }
      // 基本土地サイクリングの土地（Ash Barrens）: 手札の呪文に足りない色があって、それを出せる基本土地を探せるならサイクリングしてから置く
      const bc = ls.find(c => c.landCyc && c.landCyc.spec && canPay(c.landCyc.cost));
      if (bc) {
        const have = new Set(bf.flatMap(l => l.p.colors || []).concat(ls.filter(x => x !== bc).flatMap(x => x.p.colors || [])));
        const need = new Set(hand.filter(x => !x.land).flatMap(x => Object.keys((x.cost && x.cost.pips) || {})).filter(k => k !== 'C' && !have.has(k)));
        if (need.size && lib.some(x => matches(bc.landCyc.spec, x) && (x.p.colors || []).some(k => need.has(k))) && cycle(bc)) {
          castThisTurn--; // サイクリングは呪文ではない
          ls = hand.filter(c => c.land);
        }
      }
      let best = ls[0], bs = -Infinity;
      ls.forEach(c => { const s = scoreLand(c); if (s > bs) { bs = s; best = c; } });
      fromHand(best, '土地プレイ');
      if (au && ++au.lands > au.allowed) flag('landDrops', `${best.name}: このターン ${au.lands} 枚目の土地（置けるのは ${au.allowed} 枚）`);
      putLand(best);
      trigs.forEach(x => { if (x.t.when === 'cast' && x.t.land) fireTrig(x.t, x); }); // The Endstone
      landsLeft--;
      landDrop = landsLeft > 0;
      return true;
    };

    // ---- 呪文 ----
    const useful = spec => {
      const miss = tron.length ? missingTron() : [];
      if (miss.length && lib.some(c => matches(spec, c) && miss.some(t => c.p.every || c.p.typeStr.includes(t)))) return true;
      if (spec.sacLand) return false; // 入れ替えは足りないTronパーツのためだけに使う
      if (spec.dest === 'battlefield') return lib.some(c => matches(spec, c));
      return landsInHand() === 0 && landDrop && lib.some(c => matches(spec, c));
    };
    const doSearch = (spec, prefer) => {
      for (let k = 0; k < (spec.n || 1); k++) doSearch1(spec, prefer, k === 0);
    };
    const doSearch1 = (spec, prefer, first) => {
      const i = pickTarget(spec, spec.dest, prefer);
      if (i < 0) return;
      const c = takeFromLib(i);
      if (first) ev.search++;
      if (spec.dest === 'battlefield') {
        if (spec.sacLand) {
          let si = -1, sv = Infinity;
          bf.forEach((l, k) => { const v = landMana(l.p, bf, l) + (tron.some(t => l.p.typeStr.includes(t)) ? 5 : 0); if (v < sv) { sv = v; si = k; } });
          if (si >= 0) bf.splice(si, 1);
        }
        bf.push(newSlot(c, (spec.tapped || entersTappedBase(c.p, bf)) && !(untapFx.amulet > 0 || untapFx.lands)));
        amuletBonus(c.p);
        if (c.p.etbMana) floated = { amt: (floated ? floated.amt - floated.used : 0) + c.p.etbMana, used: 0 };
        if (spec.alsoHand && first) { const j = pickTarget(spec, 'hand'); if (j >= 0) hand.push(takeFromLib(j)); }
      } else hand.push(c);
    };
    const record = c => {
      if (lg) { lg.ctx = c.name; if (lg.cur) lg.cur.cast.push(c.name); }
      trigs.forEach(x => { if (x.t.when === 'cast' && castMatches(x.t, c)) fireTrig(x.t, x); });
      castThisTurn++;
      spellsNow++; // 唱えた呪文の数（ストームの数）
      if (g.trace) g.castNames.push(c.name);
      if (c.extraNow) { landsLeft += c.extraNow; landDrop = true; if (au) au.allowed += c.extraNow; }
      if (au) au.castNow.push(c.name);
      if (c.selfRm && (!c.selfRm.needColor || twoOf(c.selfRm.needColor))) rmOn.add(c.name);
      if (c.acts) {
        addActs(c.acts, c);
        c.acts.cond.forEach(o => { if (twoOf(o.color)) addActs(o, c); });
      }
      // 出したターンから使う。伝説のPWは同じ名前を2枚目からは数えない（レジェンド・ルール）
      if (c.plusActs && !(/\bLegendary\b/.test(frontType(c.card)) && plusUsers.some(x => x.name === c.name))) { plusUsers.push({ name: c.name, a: c.plusActs, src: c }); addActs(c.plusActs, c); }
      if (!(c.name in g.seen)) g.seen[c.name] = turn;
      if (!(c.name in g.cast)) g.cast[c.name] = turn;
    };
    // 代替コストで唱えられるなら、その支払い方を返す。opts.held: 構える妨害として（相手のターンに唱える）見るとき
    // ピッチ（手札の同じ色のカードを追放）は、ほかに追放できるカードが手札にあるときだけ
    const pitchList = (c, color) => hand.filter(x => x !== c && !x.land && (color === 'any' || (x.card.colors || []).includes(color)));
    const pitchFor = (c, color) => pitchList(c, color)[0];
    // その土地タイプの土地（使い終わったものから）
    const landsOfType = type => bf.filter(l => l.p.every || l.p.typeStr.includes(type)).sort((a, b) => b.used - a.used);
    const creatureOk = (x, sc) => !(sc.nontoken && x.token) && (!sc.color || (x.colors || []).includes(sc.color));
    const altOpt = (c, opts = {}) => {
      for (const o of c.alts || []) {
        if (o.notMyTurn && !opts.held) continue;
        if (o.needSpell && !castThisTurn) continue;
        if (o.needCreature && !board.creatures.length) continue;
        if (o.needArtifact && !countFor('artifact')) continue;
        if (o.needType && !hasType(bf, o.needType)) continue;
        if (o.pitch && pitchList(c, o.pitch).length < (o.pitchN || 1)) continue;
        if (o.bounce && landsOfType(o.bounce.type).length < o.bounce.n) continue;
        if (o.sacLand && landsOfType(o.sacLand.type).length < o.sacLand.n) continue;
        if (o.sacCreature && !board.creatures.some(x => creatureOk(x, o.sacCreature))) continue;
        if (o.discard && !(hand.some(x => x !== c && x.land && x.p.typeStr.includes(o.discard.type)) && hand.filter(x => x !== c).length >= o.discard.n)) continue;
        if (o.noLandInHand && hand.some(x => x.land)) continue;
        if (o.cost && !canPay(o.cost)) continue;
        // 2枚使うピッチ・土地やクリーチャーの生け贄・手札を捨てるのは、妨害以外では一人回しで使わない。土地を戻す（Gush）と手札の公開は使う
        if (!opts.pitchOk && (o.pitch || o.sacLand || o.sacCreature || o.discard) && !c.disrupt) continue;
        return o;
      }
      return null;
    };
    // 土地破壊のキッカー: 払えるときに払う。ただし手札の目標・主力のカードが、払うと唱えられなくなるなら払わない
    const sumCost = (a, b) => { const pips = { ...a.pips }; Object.entries(b.pips || {}).forEach(([k, n]) => { pips[k] = (pips[k] || 0) + n; }); return { generic: (a.generic || 0) + (b.generic || 0), pips }; };
    const payKicker = kc => {
      if (!canPay(kc)) return false;
      if (hand.some(x => (x.goal || x.key) && !x.land && canHard(x) && !canPay(sumCost(effCost(x), kc)))) return false;
      return pay(kc);
    };
    const castFromHand = (c, alt) => {
      if (alt) {
        if (alt.cost && !pay(alt.cost)) return false;
        if (alt.pitch) { const xs = pitchList(c, alt.pitch).slice(0, alt.pitchN || 1); if (xs.length < (alt.pitchN || 1)) return false; xs.forEach(x => fromHand(x, 'ピッチ')); }
        // 土地を戻す（手札へ）・生け贄（墓地へ）。使い終わった土地から
        if (alt.bounce) landsOfType(alt.bounce.type).slice(0, alt.bounce.n).forEach(l => { bf.splice(bf.indexOf(l), 1); hand.push(l.card); });
        if (alt.sacLand) landsOfType(alt.sacLand.type).slice(0, alt.sacLand.n).forEach(l => { bf.splice(bf.indexOf(l), 1); gy.n++; });
        if (alt.sacCreature) { const i = board.creatures.findIndex(x => creatureOk(x, alt.sacCreature)); if (i >= 0) { board.creatures.splice(i, 1); gy.n++; } }
        if (alt.discard) {
          const l0 = hand.find(x => x !== c && x.land && x.p.typeStr.includes(alt.discard.type));
          fromHand(l0, '捨てる(代替)'); gy.n++;
          if (alt.discard.n > 1) { const o2 = hand.find(x => x !== c && x.land) || hand.find(x => x !== c); if (o2) { fromHand(o2, '捨てる(代替)'); gy.n++; } }
        }
      } else {
        const cost = effCost(c);
        const bargained = !!(c.bargain && (c.bargain.red || c.bargain.mana) && bargainAvail(c));
        if (c.noCost || !pay(cost)) return false;
        if (bargained && useBargain(c)) {
          g.bargained[c.name] = (g.bargained[c.name] || 0) + 1;
          if (c.bargain.mana) floated = { amt: (floated ? floated.amt - floated.used : 0) + c.bargain.mana, used: 0 }; // Realm-Scorcher Hellkite
        }
        if (cost.delve) {
          // 探査で墓地を追放。インスタント・ソーサリー以外から追放し、足りなければインスタント・ソーサリーも追放する
          // （そのときはフラッシュバックのないものから。追放したものは墓地から唱えられない）
          const fromIS = Math.max(0, cost.delve - (gy.n - gy.is)); gy.n -= cost.delve; gy.is -= fromIS;
          const ex = gyList.slice().sort((a, b) => (a.flashback ? 1 : 0) - (b.flashback ? 1 : 0)).slice(0, fromIS);
          ex.forEach(x => gyList.splice(gyList.indexOf(x), 1));
        }
      }
      fromHand(c, '唱える');
      // 土地のアンタップ（使い終わった土地から）。Snap は戻す自分のクリーチャーが要る（いちばん小さいもの）
      if (c.untapLands) {
        bf.filter(l => l.used > 0).sort((a, b) => b.used - a.used).slice(0, c.untapLands).forEach(l => { l.used = 0; });
        if (c.needOwnCreature && board.creatures.length) { const i = board.creatures.reduce((bi, x, k, a) => (x.power < a[bi].power ? k : bi), 0); board.creatures.splice(i, 1); }
      }
      // 引き直し（Echo of Eons・Time Spiral）: 手札と墓地のインスタント・ソーサリーをライブラリーに戻して切り直し、7枚引く
      if (c.wheel) doWheel();
      if (c.ld) { if (c.ld.always) ev.ld++; if (!alt && c.ld.kicker && payKicker(c.ld.kicker)) ev.ld++; }
      if (c.oppGy) pendingOppGy += c.oppGy;
      if (!(c.name in g.cast)) g.via[c.name] = alt ? 'alt' : 'hard';
      record(c);
      if (/\b(Instant|Sorcery)\b/.test(frontType(c.card))) { gy.n++; gy.is++; gyList.push(c); } // 解決して墓地へ
      afterCast(c);
      if (alt) g.alt[c.name] = (g.alt[c.name] || 0) + 1;
      flushOppGy();
      // 想起・疾駆・威迫で唱えたパーマネントは戦場に残らない（疾駆は手札に戻る）
      if (alt && !alt.stays) {
        if (alt.kind === 'dash') dashBack.push(c); // ターンの終わりに手札に戻る
        else if (!/\b(Instant|Sorcery)\b/.test(frontType(c.card))) gy.n++; // 想起・威迫は墓地へ
        if (c.fast) { pool.n += c.fast.treasure; }
        return true;
      }
      // 使い捨てのキャントリップ（Chromatic Star など）と、起動して生け贄にするサーチは盤面に残さない
      if (!(c.dig && /\bArtifact\b/.test(frontType(c.card))) && !(c.search && c.search.ability)) addPerm(c);
      else gy.n++; // 使い捨てのアーティファクト・起動して生け贄にするサーチは墓地へ
      if (c.fast) { pool.n += c.fast.treasure; combatTreasure += c.fast.combat; }
      return true;
    };
    const canPay = cost => !!plan(cost);
    const canHard = c => !c.noCost && canPay(effCost(c)); // 普通に（マナ・コストで）唱えられるか
    // 待機: 待機コストを払って追放し、毎ターンのアップキープに時間カウンターを1つ取り除き、0になったら唱える
    const suspended = [];
    let pendingOppGy = 0;
    const flushOppGy = () => { const n = pendingOppGy; pendingOppGy = 0; sendOppGy(n); };
    // 待機してよいか: 一人回しのターン数のうちに解決するか、時間カウンターを減らす手段がある（自分の能力・ほかのカード）
    const suspOk = c => !!c.susp && (c.susp.n < turns || c.selfTime === 'activated' || (c.selfTime === 'oppGy' && deck.oppGyCards) ||
      (c.selfTime === 'oppCast' && !!deck.oppSpells) || deck.timeEnabler);
    let oppGyTotal = 0, oppCastTotal = 0; // このゲームで相手の墓地に送ったカードの枚数（累計）
    // 相手の墓地にカードを送ったら、Nihilith 型の待機カードの時間カウンターを減らす（0になったら唱える）
    const sendOppGy = n => {
      if (!n) return;
      oppGyTotal += n;
      for (let i = suspended.length - 1; i >= 0; i--) {
        const x = suspended[i];
        if (x.c.selfTime !== 'oppGy') continue;
        x.n -= n;
        if (x.n <= 0) { suspended.splice(i, 1); castFree(x.c, 'suspend'); }
      }
    };
    const doSuspend = c => {
      if (!pay(c.susp.cost)) return false;
      fromHand(c, '待機');
      castThisTurn++;
      suspended.push({ c, n: c.susp.n });
      return true;
    };
    // マナ・コストを支払わずに唱える（待機が明けた、続唱でめくれた）。via: 最初に唱えたときの手段
    const castFree = (c, via) => {
      if (c.ld && c.ld.always) ev.ld++;
      if (via === 'suspend' && c.suspDisrupt) ev.fire++; // 待機した妨害（Rift Bolt）を撃った
      if (c.oppGy) pendingOppGy += c.oppGy;
      if (!(c.name in g.cast)) g.via[c.name] = via;
      record(c);
      if (c.recast) recastNow = c.recast; // 待機した Gaea's Will: このターンは墓地から唱えられる
      if (/\b(Instant|Sorcery)\b/.test(frontType(c.card))) { gy.n++; gy.is++; gyList.push(c); } else addPerm(c);
      afterCast(c);
      flushOppGy();
    };
    // 唱えたあとの、ライブラリーからタダで唱える効果（続唱・発見・Beseech the Mirror 型）
    const afterCast = c => {
      if (c.discoverEnd) endDiscover.push(c.discoverEnd);
      if (c.cascade) for (let k = 0; k < c.cascade; k++) doReveal(Math.round(c.cmc), false, 'cascade');
      if (c.discover) doReveal(c.discover, true, 'discover');
      if (c.tutorCast) doTutorCast(c);
    };
    // めくってタダで唱える。le: true なら MV が n 以下（発見）、false なら n 未満（続唱）。唱えられるなら唱える。ほかは下に戻す
    const doReveal = (n, le, via) => {
      const out = [];
      let hit = null;
      while (lib.length) { const x = lib.shift(); if (!x.land && (le ? Math.round(x.cmc) <= n : Math.round(x.cmc) < n)) { hit = x; break; } out.push(x); }
      lib.push(...shuffle(out, rng));
      if (hit) castFree(hit, via);
    };
    // 協約（交換）に使えるもの: 宝物・落とし子、アーティファクト、エンチャント、手札の Lotus Petal・Lion's Eye Diamond など
    // （出して生け贄にする。そのマナは使えなくなる）。except: 唱えようとしているカード自身
    const bargainPetal = except => hand.find(x => x !== except && x.fast && x.fast.hand && /\bArtifact\b/.test(frontType(x.card)));
    const bargainAvail = except => pool.n > pool.used || board.artifact > 0 || board.enchantment > 0 || !!bargainPetal(except);
    const useBargain = except => {
      if (pool.n > pool.used) { pool.n--; return true; }
      if (board.artifact > 0) { board.artifact--; return true; }
      if (board.enchantment > 0) { board.enchantment--; return true; }
      const pt = bargainPetal(except);
      if (pt) { fromHand(pt, '協約'); return true; }
      return false;
    };
    // Beseech the Mirror 型: 交換（アーティファクト・エンチャント・トークンの生け贄）できればMVの上限以下をタダで唱え、できなければ手札に入れる
    // 探すのは、待機・マナ・コストを持たないカード → 主力 → MVの高いカードの順
    const doTutorCast = src => {
      const tc = src.tutorCast;
      const canBargain = !tc.bargain || useBargain(src);
      const score = x => (x.susp || x.noCost ? 1000 : 0) + (x.key ? 100 : 0) + Math.round(x.cmc);
      let bi = -1, bv = -Infinity;
      lib.forEach((x, i) => {
        if (x.land || x.name === src.name) return;
        if (canBargain && Math.round(x.cmc) > tc.mvMax) return;
        if (score(x) > bv) { bv = score(x); bi = i; }
      });
      if (bi < 0) return;
      const x = takeFromLib(bi);
      if (canBargain) castFree(x, 'tutor'); else hand.push(x);
    };
    // サイクリング: 払って墓地に置き、ランドサイクリングなら土地を手札に、それ以外は1枚引く
    const cycle = c => {
      const cy = c.cyc || c.landCyc;
      if (!pay(cy.cost)) return false;
      if (cy.sacLand) { const l = bf.slice().sort((a, b) => b.used - a.used)[0]; if (!l) return false; bf.splice(bf.indexOf(l), 1); gy.n++; }
      fromHand(c, 'サイクリング');
      gy.n++;
      castThisTurn++;
      g.cycled[c.name] = (g.cycled[c.name] || 0) + 1;
      if (cy.spec) { const i = pickTarget(cy.spec, 'hand'); if (i >= 0) { hand.push(takeFromLib(i)); ev.search++; } }
      else { if (lg) lg.ctx = 'サイクリング'; draw(1); ev.draw++; }
      return true;
    };
    // 目標のクリーチャー（Primeval Titan）が出たとき: 土地を2枚（速攻を与える土地を優先）。速攻を与える土地が使えて{R}{R}を払えれば、
    // 出たターンに攻撃して、攻撃時にもう一度土地を探す
    const goalEnters = c => {
      doSearch(c.search, 'haste');
      if (!c.attackSearch) return;
      const h = bf.find(l => l.p.haste && !l.sick && l.used < Math.max(1, landMana(l.p, bf, l)));
      if (!h) return;
      const before = h.used;
      h.used = landMana(h.p, bf, h) || 1; // 起動にタップする（マナには使えない）
      if (pay({ generic: 0, pips: { R: 2 } })) { if (!(c.name in g.haste)) g.haste[c.name] = turn; doSearch(c.search, 'haste'); }
      else h.used = before;
    };
    // Scapeshift の計画: 戦場の土地を全部生け贄にして同じ数を探す。返り値 { picks: ライブラリーの位置, mana, viaTW } か null
    const landYield = p => (landMana(p, bf, null) || 1) * (p.bounce && !untapFx.lands ? Math.max(1, untapFx.amulet) : 1) + (p.etbMana || 0);
    const scapeshiftPlan = ss => {
      const n = bf.length;
      if (n < 3) return null;
      const goalInHand = hand.find(c => c.goal);
      const tw = lib.findIndex(c => c.land && c.transmute);
      const viaTW = !goalInHand && !hand.some(c => c.pact) && tw >= 0 && lib.some(c => c.pact) && lib.some(c => c.goal);
      if (!goalInHand && !viaTW && !hand.some(c => c.pact)) return null;
      // 優先順位: Tolaria West（変成ルート）→ Hanweir Battlements → バウンスランド → 出たときにマナが出る土地 → マナの多い土地
      const order = lib.map((c, i) => ({ c, i })).filter(x => x.c.land).sort((a, b) => {
        const sc = x => (viaTW && x.i === tw ? 1000 : 0) + (x.c.p.haste ? 500 : 0) + (x.c.p.bounce ? 100 : 0) + (x.c.p.etbMana ? 50 : 0) + landYield(x.c.p);
        return sc(b) - sc(a);
      });
      const picks = order.slice(0, n);
      const bounces = picks.filter(x => x.c.p.bounce).length;
      if (viaTW && !bounces) return null; // Tolaria West を手札に戻せない
      // 入れ替えで出るマナ（今のマナの残りは生け贄で失う。浮いているマナは残る）
      const fl = floated ? floated.amt - floated.used : 0;
      // 速攻を与える土地（Hanweir Battlements）はタイタンの攻撃に使うので、マナには数えない
      const after = fl + pool.n - pool.used + picks.reduce((s2, x) => s2 + (x.c.p.haste ? 0 : landYield(x.c.p)), 0);
      const titan = goalInHand || lib.find(c => c.goal);
      if (!titan) return null; // Pact だけ手札にあって、探せる目標がライブラリーに残っていない（もう唱えた・引き切った）
      const need = Math.round(titan.cmc) + (viaTW ? lib[tw].transmute.cost.generic + Object.values(lib[tw].transmute.cost.pips).reduce((a, b) => a + b, 0) : 0);
      return after >= need ? { picks, viaTW } : null;
    };
    const doScapeshift = (ss, plan2) => {
      castFromHand(ss); // Scapeshift のコストは今の土地から払う
      const old = bf.splice(0, bf.length);
      gy.n += old.length;
      const cards = plan2.picks.map(x => x.c);
      cards.forEach(c => { lib.splice(lib.indexOf(c), 1); });
      shuffle(lib, rng);
      // すべてアンタップで出て、すぐにタップしてマナを出す（バウンスランドは護符の数だけ）。マナは浮かせておく
      // 速攻を与える土地はアンタップのまま残す（タイタンに速攻を付けるため）
      const mana = cards.reduce((s2, c) => s2 + (c.p.haste ? 0 : landYield(c.p)), 0);
      floated = { amt: (floated ? floated.amt - floated.used : 0) + mana, used: 0 };
      const slots = cards.map(c => { const sl = newSlot(c, false); sl.used = c.p.haste ? 0 : (landMana(c.p, bf, sl) || 1); return sl; });
      bf.push(...slots);
      ev.search++;
      // バウンスランドの誘発: Tolaria West（変成ルート）を最優先で手札に戻す。ほかは速攻の土地以外でマナの少ない土地
      cards.filter(c => c.p.bounce).forEach(() => {
        let ri = plan2.viaTW ? bf.findIndex(l => l.card && l.card.transmute && !hand.includes(l.card)) : -1;
        if (ri < 0) { let rv = Infinity; bf.forEach((l, i) => { if (l.p.haste || l.p.bounce) return; const v = landMana(l.p, bf, l); if (v < rv) { rv = v; ri = i; } }); }
        if (ri < 0) return;
        hand.push(bf.splice(ri, 1)[0].card);
      });
      // 変成ルート: 手札に戻した Tolaria West で Summoner's Pact を探す（このあと Pact → タイタンは通常の手順で唱える）
      if (plan2.viaTW) {
        const twc = hand.find(c => c.land && c.transmute);
        const pi = lib.findIndex(c => c.pact);
        if (twc && pi >= 0 && pay(twc.transmute.cost)) { fromHand(twc, '変成'); gy.n++; hand.push(takeFromLib(pi)); }
      }
    };
    // 目標のクリーチャーをこのターンに唱えるために、マナを取っておくべきか
    const reserve0 = () => {
      const gc = hand.find(c => c.goal) || (hand.some(c => c.pact) ? lib.find(c => c.goal) : null);
      if (!gc || canPay(effCost(gc))) return false;
      const need = Math.round(gc.cmc);
      const best = Math.max(0, ...hand.filter(c => c.land).map(c => landMana(c.p, bf, null) * (c.p.bounce && untapFx.amulet > 1 ? untapFx.amulet : 1)));
      return avail() < need && avail() + (landDrop ? best : 0) >= need;
    };
    // 1回分の行動。何かしたら true
    const step = (lateCantrips) => {
      necroExile(); // Necrodominance: 墓地に行くカードは追放
      if (turnEnded) return false;
      // 1. 戦場にあるサーチの起動（Expedition Map など）
      const pi = perms.findIndex(x => x.ready && useful(x.spec) && canPay(GENERIC(x.spec.ability.cost)));
      if (pi >= 0) { const x = perms.splice(pi, 1)[0]; pay(GENERIC(x.spec.ability.cost)); castThisTurn++; doSearch(x.spec); return true; }
      // 2. 手札の土地サーチ
      // 目標のクリーチャー（タイタン）を唱えられるなら、ほかの土地サーチ（Sowing Mycospawn など）より先に唱える
      const scs = hand.filter(c => c.search && useful(c.search) && canPay(effCost(c)));
      const sc = scs.find(c => c.goal) || scs[0];
      if (sc) {
        castFromHand(sc);
        if (sc.search.ability) {
          const x = { spec: sc.search, ready: !(sc.search.ability.tap && sc.creature) };
          if (x.ready && pay(GENERIC(sc.search.ability.cost))) doSearch(sc.search);
          else perms.push(x);
        } else if (sc.goal) goalEnters(sc); else doSearch(sc.search);
        return true;
      }
      // 目標のクリーチャーを確定できる手段が手札にあるか（目標そのもの・Summoner's Pact・Green Sun's Zenith・Tolaria West）
      const goalSecured = () => hand.some(c => c.goal || c.pact || c.gsz || c.transmute != null);
      // 1c. Green Sun's Zenith: 目標（タイタン）を出せるだけのマナがあれば X=MV で戦場に出す。手札に目標を唱える手段がないとき
      const gz = hand.find(c => c.gsz);
      if (gz) {
        const ti = lib.findIndex(c => c.goal && c.creature && (c.card.colors || []).includes('G'));
        if (ti >= 0 && !hand.some(c => c.goal && canPay(effCost(c)))) {
          const x = Math.round(lib[ti].cmc);
          const cost = { generic: x, pips: { G: 1 } };
          if (canPay(cost)) {
            pay(cost); fromHand(gz, 'GSZ'); record(gz); lib.push(gz); shuffle(lib, rng);
            const t = takeFromLib(lib.findIndex(c => c.goal && c.creature)); if (!(t.name in g.cast)) g.via[t.name] = 'gsz';
            record(t); addPerm(t); goalEnters(t);
            return true;
          }
        }
        // 目標に届かないときは、土地を増やすクリーチャー（追加の土地プレイ: 手札に土地があるとき）か、土地でもあるクリーチャー（Dryad Arbor）を出す。
        // ただし、このGSZのほかにも目標を確定できる手段（タイタン・Pact・別のGSZ・Tolaria West）が手札にあって被っているときだけ
        const dup = hand.some(c => c !== gz && (c.goal || c.pact || c.gsz || c.transmute != null));
        if (dup && !reserve0()) {
          const cands = lib.map((c, i) => ({ c, i })).filter(({ c }) => c.creature && (c.card.colors || []).includes('G') &&
            ((c.perm && (c.perm.extraDrops || c.perm.putLand) && landsInHand() >= 1 && !(c.perm.extraDrops && extraDrops)) || (c.land && /\bCreature\b/.test(frontType(c.card)) && landDrop === false)));
          cands.sort((a, b) => a.c.cmc - b.c.cmc);
          const pick = cands.find(({ c }) => canPay({ generic: Math.round(c.cmc), pips: { G: 1 } }));
          if (pick) {
            pay({ generic: Math.round(pick.c.cmc), pips: { G: 1 } }); fromHand(gz, 'GSZ'); record(gz);
            const t = lib.splice(pick.i, 1)[0]; lib.push(gz); shuffle(lib, rng);
            if (t.land) bf.push(newSlot(t, true)); else { record(t); addPerm(t); }
            return true;
          }
        }
      }
      // 目標のクリーチャー（またはPactで探せる目標）を、このターンの残りの土地プレイで唱えられそうなら、ほかの呪文にマナを使わずに取っておく
      const reserve = reserve0();
      // 1c2. Scapeshift: 精力の護符か Spelunking があり、入れ替えたあとのマナでこのターンにタイタンを唱えられるときだけ
      //      （手札のタイタン、または Tolaria West をバウンスランドで手札に戻して変成 → Summoner's Pact → タイタン）
      const ss = hand.find(c => c.scapeshift && canPay(effCost(c)));
      if (ss && (untapFx.amulet > 0 || untapFx.lands)) {
        const plan2 = scapeshiftPlan(ss);
        if (plan2) { doScapeshift(ss, plan2); return true; }
      }
      // 1d. Malevolent Rumble 型（上 N 枚からパーマネントを手札に）: 目標を確定できる手段が手札になければ目標を最優先、
      //     あれば精力の護符（未設置）→ 土地を増やすカード → 土地（手札になければ）→ 目標の順
      const rb = !reserve && hand.find(c => c.digPerm && canPay(effCost(c)));
      if (rb) {
        castFromHand(rb);
        const top = lib.splice(0, Math.min(rb.digPerm, lib.length));
        const sc2 = x => {
          if (!(x.land || x.perm)) return -1;
          if (x.goal) return goalSecured() ? 5 : 100;
          if (x.perm && x.perm.amulet) return untapFx.amulet ? 3 : 50;
          if (x.perm && (x.perm.extraDrops || x.perm.putLand)) return 30;
          if (x.land) return landsInHand() ? 4 : 40;
          // ストームのデッキ: 決めに行くターンのマナ（Lion's Eye Diamond・Lotus Petal・Mox）を土地より優先（手札に土地があるとき）
          if (deck.stormDeck && ((x.fast && x.fast.hand) || x.rock)) return (x.led ? 12 : 10) + (x.fast && x.fast.hand ? x.fast.hand.amt : 0);
          return x.cmc;
        };
        let bi = -1, bv = -1;
        top.forEach((x, i) => { const v = sc2(x); if (v > bv) { bv = v; bi = i; } });
        if (bi >= 0 && bv >= 0) hand.push(top.splice(bi, 1)[0]);
        // 残りは墓地へ（今の Malevolent Rumble）か、ライブラリーの下へ
        if (rb.digPermGy) top.forEach(x => { gy.n++; if (!x.land && /\b(Instant|Sorcery)\b/.test(frontType(x.card))) { gy.is++; gyList.push(x); } });
        else lib.push(...top);
        return true;
      }
      // 1e. Tolaria West の変成: 目標を確定できるほかの手段がなく、置ける土地がほかにあるとき、捨てて Summoner's Pact（MV0）を探す
      const tw = hand.find(c => c.transmute != null);
      if (tw && !hand.some(c => c.goal || c.pact || c.gsz) && (landsInHand() > 1 || !landDrop) && canPay(tw.transmute.cost)) {
        const pi = lib.findIndex(c => c.pact && Math.round(c.cmc) === tw.transmute.mv);
        if (pi >= 0) { pay(tw.transmute.cost); fromHand(tw, '変成'); gy.n++; hand.push(takeFromLib(pi)); return true; }
      }
      // 1a. 土地を増やすカード: 精力の護符は最優先。追加の土地プレイ・手札の土地を出すカードは、手札に置ける土地があるとき
      const landsHand = landsInHand();
      const rampers = hand.filter(c => !c.land && canPay(effCost(c)) && c.perm && (
        c.perm.amulet || c.perm.landsUntapped ||
        ((c.perm.extraDrops || c.perm.putLand) && landsHand >= 1) ||
        (c.extraNow && landsHand >= 1 && !landDrop)));
      if (rampers.length) {
        rampers.sort((a, b) => (b.perm.amulet ? 1 : 0) - (a.perm.amulet ? 1 : 0) || a.cmc - b.cmc);
        const c = rampers[0];
        if (c.dig) { castFromHand(c); draw(c.dig.draw || 0); } else castFromHand(c);
        return true;
      }
      // 1b. Summoner's Pact: 目標のクリーチャーをこのターンに唱えられるときだけ使う（次のターンの支払いは、出したクリーチャーで払える前提）
      const pc = hand.find(c => c.pact);
      if (pc) {
        const goalInHand = hand.some(c => c.goal && canPay(effCost(c)));
        const gi = lib.findIndex(c => c.goal && pc.pact.find(c));
        if (!goalInHand && gi >= 0 && canPay(effCost(lib[gi]))) {
          fromHand(pc, 'Pact');
          record(pc);
          gy.n++; gy.is++;
          hand.push(takeFromLib(gi));
          pactDebt.push(pc.pact.debt);
          return true;
        }
      }
      // 2b. 土地が手札になく、まだ土地を置けるならランドサイクリング（損のない場面）
      if (landDrop && !landsInHand()) {
        const lc = hand.find(c => c.cyc && c.cyc.spec && canPay(c.cyc.cost) && lib.some(x => matches(c.cyc.spec, x)));
        if (lc) return cycle(lc);
      }
      // 3. マナを出すパーマネント
      // Mox Diamond は土地を1枚捨てる。このターンに置く土地とは別に捨てられる土地があるときだけ
      const moxOk = c => !c.moxD || hand.filter(x => x.land).length > (landDrop ? 1 : 0);
      // Chrome Mox は刻印するカード（土地でもアーティファクトでもない色のあるカード）があるときだけ。
      // Mox Opal（金属術）は出した時点で金属術が成立する（戦場のアーティファクト＋自分で3つ以上）ときだけ出し、成立しなければ手札に残す
      // （ストームのデッキでは決めに行くターンの見積もりで、その場の Petal・LED と合わせて唱える。2026-12-14 合意）
      // 伝説のマナ・アーティファクト（Mox Opal）は2枚目を出さない（レジェンド・ルール）
      const legendOut = c => /\bLegendary\b/.test(frontType(c.card)) && rocks.some(r => r.name === c.name);
      const metalOk = c => !c.rock.metal || countFor('artifact') + 1 >= 3;
      const rc = hand.find(c => c.rock && !c.stormHold && moxOk(c) && !legendOut(c) && metalOk(c) && (!c.rock.imprint || imprintPick(c)) && canPay(effCost(c)));
      if (rc && rc.moxD) {
        const ls = hand.filter(x => x.land); let worst = ls[0], ws = Infinity;
        ls.forEach(x => { const sc = scoreLand(x); if (sc < ws) { ws = sc; worst = x; } });
        fromHand(worst, 'Mox Diamond'); gy.n++;
      }
      if (rc) {
        let colors = rc.rock.colors;
        if (rc.rock.imprint) { const x = imprintPick(rc); fromHand(x, '刻印'); colors = (x.card.colors || []).slice(); }
        castFromHand(rc); rocks.push({ name: rc.name, amt: rc.rock.amt, colors, sick: rc.rock.creature, used: 0, metal: !!rc.rock.metal }); return true;
      }
      // 3.5 Breach のデッキの準備ターンのサーチ（2026-12-26）: Merchant Scroll は Brain Freeze がなければ Brain Freeze、あれば Ancestral Recall（3枚引く1マナ）。
      // Demonic Tutor はループのパーツ（Breach・Brain Freeze・マナが出続けるカード）が1つだけ足りないときにそれを探す
      if (deck.hasBreach && !reserve) {
        const have = p => hand.some(p) || gyList.some(p);
        const isMill = c => c.stormRole === 'finish' && c.selfMill;
        const isEng = c => c.fast && c.fast.hand && c.fast.hand.kind !== 'exile' && !c.led && c.fast.hand.amt >= 2;
        const anc = c => c.dig && c.dig.draw >= 3 && costN(c) <= 1;
        const sc = hand.find(c => c.tutorFind && canPay(effCost(c)));
        if (sc) {
          const want = have(isMill) ? anc : isMill;
          const i = lib.findIndex(x => want(x) && findOk(sc.tutorFind, x));
          if (i >= 0) { castFromHand(sc); hand.push(takeFromLib(i)); return true; }
        }
        const dt = hand.find(c => c.tutorHand && !c.hellbent && canPay(effCost(c)));
        const miss = [c => c.breach, isMill, isEng].filter(p => !have(p));
        if (dt && miss.length === 1) {
          const i = lib.findIndex(miss[0]);
          if (i >= 0) { castFromHand(dt); hand.push(takeFromLib(i)); return true; }
        }
      }
      // 4. 土地がないときの占術・キャントリップ
      // 妨害のドローは、軽いもの（2マナ以下: Prismari Charm など）は今までどおりキャントリップとして唱え、重いものは構える
      // マナ・コストのないカード（Ancestral Vision）は手札から唱えられない（待機は別の手順）
      const digs = hand.filter(c => c.dig && !c.noCost && !c.search && (!c.stormHold || (c.jeska && oppHand() <= costN(c))) && !(c.disrupt && costN(c) > 2) && (c.dig.draw || c.dig.scry || c.dig.dig || c.dig.impulse) && !(c.needOwnCreature && !board.creatures.length) && (canPay(effCost(c)) || altOpt(c)));
      const castDig = (c, alt) => {
        castFromHand(c, alt !== undefined ? alt : canPay(effCost(c)) ? null : altOpt(c));
        const d = c.dig;
        const h0 = hand.length, l0 = lib.length;
        if (d.scryFirst) { scry(d.scry); draw(d.draw); } else { draw(d.draw); if (d.scry) scry(d.scry); }
        if (d.dig) dig(d.dig, d.digLand, d.digTake2 && gyList.some(x => /\bInstant\b/.test(frontType(x.card))) && gyList.some(x => /\bSorcery\b/.test(frontType(x.card))) ? 2 : (d.digTake || 1));
        if (d.putBack) putBackN(d.putBack.n, d.putBack.top);
        if (d.discard) discardN(d.discard);
        // めくってプレイする: 期限つきで手札に加える（期限までに使わなければ消える）
        if (d.impulse) for (let i = 0; i < d.impulse.n && lib.length; i++) { const x = lib.shift(); impulse.set(x, turn + (d.impulse.next ? 1 : 0)); hand.push(x); }
        // 監査: 手札の増減がカードの文から計算した数と合うか（引く − 戻す − 捨てる ＋ めくる。上を見て手札に入れるのは 0〜digTake 枚。ライブラリーが尽きたら少なくてよい）
        if (au) {
          const got = Math.min(d.draw, l0) + (d.impulse ? Math.min(d.impulse.n, Math.max(0, l0 - d.draw)) : 0);
          const want = got - (d.putBack ? Math.min(d.putBack.n, h0 + got) : 0) - (d.discard ? Math.min(d.discard, h0 + got) : 0);
          const diff = hand.length - h0;
          // Quantum Riddler があれば、手札1枚以下で引くたびに枚数が増える（2026-12-08: 監査の誤検出）
          const okRiddler = riddlers && diff > want && diff <= want + riddlers * 3;
          // 上を見て手札に入れる枚数は 0〜digTake 枚（Stock Up は2枚、Flow State は条件つきで2枚。#112 から）
          const tk = d.dig ? (d.digTake2 ? 2 : (d.digTake || 1)) : 0;
          if (!(diff >= want && diff <= want + tk) && !okRiddler) flag('handDelta', `${c.name}: 手札が ${diff >= 0 ? '+' : ''}${diff} 枚（文からは ${want >= 0 ? '+' : ''}${want}${d.dig ? '〜+' + (want + tk) : ''}）`);
        }
        return true;
      };
      // 土地がないときに唱えるのは軽いもの（2マナ以下）だけ。重いドローは余ったマナで唱える
      const cheapDigs = digs.filter(c => costN(c) <= 2);
      if (!reserve && !landsInHand() && landDrop && cheapDigs.length) return castDig(cheapDigs[0]);
      // 5. 主力 → それ以外（妨害は構えるので唱えない）。重いものから唱えてマナを使い切る
      // 相棒は、ほかの呪文・キャントリップを終えてマナが余ったときだけ唱える（2027-01-01）
      // 普通に払えなければ代替コスト（想起・疾駆・威迫・「rather than pay」など）を使う
      // 待機は、普通にも代替コストでも唱えられないときに、待機コストを払えれば待機する（唱えられるターンに唱える）
      const spells = hand.filter(c => !c.land && !c.stormRole && !c.stormHold && !c.disrupt && !(c.needOwnCreature && !board.creatures.length) && !(c.wheel && hand.length - 1 > 2) && !c.endTurn && !c.rock && !c.search && !c.dig && !c.pact && !c.gsz && !c.digPerm && !c.scapeshift && !(c.fast && c.fast.hand) && (c !== deck.companion || lateCantrips) && (canHard(c) || altOpt(c) || (suspOk(c) && canPay(c.susp.cost))));
      if (spells.length && !reserve) {
        spells.sort((a, b) => (b.key - a.key) || (b.cmc - a.cmc));
        const c = spells[0];
        const before = avail();
        // 待機のほうが安い妨害（Rift Bolt）は、普通に唱えられても待機する
        if (c.suspDisrupt && suspOk(c) && canPay(c.susp.cost)) { doSuspend(c); return true; }
        if (!canHard(c) && !altOpt(c)) { doSuspend(c); return true; }
        castFromHand(c, canHard(c) ? null : altOpt(c));
        if (!c.key) otherSpent += before - avail();
        return true;
      }
      // 5b. ターンを終える引き直し（Day's Undoing）: ほかに唱えるものがなくなってから、手札が2枚以下なら唱えてターンを終える
      if (lateCantrips) {
        const du = hand.find(c => c.endTurn && c.wheel && hand.length - 1 <= 2 && !c.stormHold && canPay(effCost(c)) && !digs.some(d => d !== c && canPay(effCost(d))));
        if (du) { castFromHand(du); turnEnded = true; return true; }
      }
      // 5c. 引き直しのフラッシュバック（Echo of Eons）: 手札が2枚以下で、ほかに唱えるものがなくなってから、墓地から唱える（そのあと追放）
      if (lateCantrips && hand.length <= 2 && !digs.some(d => canPay(effCost(d)))) {
        const ef = gyList.find(c => c.wheel && c.flashback && !c.endTurn && !c.stormHold && canPay(c.flashback));
        if (ef) { pay(ef.flashback); gyList.splice(gyList.indexOf(ef), 1); gy.n--; gy.is--; record(ef); doWheel(); return true; }
      }
      // 5d. 余った土地のサイクリング: このターンの土地を置き終えて、戦場の土地がデッキに必要な数（いちばん重い呪文、6まで）に届いていれば、
      // 手札の引くサイクリングの土地（Triome など）をサイクリングする
      if (lateCantrips && !landDrop && bf.length >= deck.needLands) {
        const lc = hand.find(c => c.land && c.landCyc && !c.landCyc.spec && !c.landCyc.sacLand && canPay(c.landCyc.cost));
        if (lc && cycle(lc)) { castThisTurn--; return true; }
      }
      // 6. 余ったマナで占術・キャントリップ
      if (lateCantrips && digs.length) return castDig(digs.slice().sort((a, b) => costN(b) - costN(a))[0]);
      // 6z. 相棒（2027-01-01）: 決めに行かないターンにマナが3つ余ったら、{3} で相棒を手札に加える（ソーサリーのタイミング、1ゲームに1回）。
      // そのあとは手札のカードとして普通に唱える
      if (lateCantrips && compZone === 'side' && canPay(GENERIC(3))) {
        pay(GENERIC(3)); compZone = 'hand'; hand.push(deck.companion);
        if (lg && lg.cur) lg.cur.draws.push({ by: '相棒', names: [deck.companion.name] });
        return true;
      }
      // 6a. フラッシュバック: 手札の呪文・キャントリップ・土地をぜんぶ終えてマナが余ったら、墓地のインスタント・ソーサリーを唱える（そのあと追放）。
      // フラッシュバックは基本的にコストパフォーマンスが悪いので、ほかに動きがないときだけ。妨害は構えるので唱えない
      if (lateCantrips && !landDrop || lateCantrips && !landsInHand()) {
        const fbc = gyList.find(c => c.flashback && !c.wheel && !c.disrupt && !c.stormHold && !c.stormRole && !(c.needOwnCreature && !board.creatures.length) && canPay(c.flashback));
        if (fbc) {
          gyList.splice(gyList.indexOf(fbc), 1); gy.n--; gy.is--;
          hand.push(fbc);
          const alt = { kind: 'flashback', cost: fbc.flashback, stays: true };
          if (fbc.dig) castDig(fbc, alt); else castFromHand(fbc, alt);
          const i = gyList.lastIndexOf(fbc); if (i >= 0) { gyList.splice(i, 1); gy.n--; gy.is--; } // 追放
          return true;
        }
      }
      // 6b. Urza's Saga の2章（出た次のターン）: 呪文を優先し、余った土地・マナ・アーティファクトのマナ（即席マナは使わない）で構築物を出す
      if (lateCantrips) {
        const sg = bf.find(l => l.p.construct && turn - l.entered === 1 && !l.sick && l.used === 0);
        if (sg) {
          const srcs = sources().filter(x => !x.fast && x.ref !== sg);
          if (srcs.reduce((a, x) => a + x.amt, 0) >= 2) {
            let need = 2;
            for (const x of srcs) { const k = Math.min(x.amt, need); x.ref.used += k; need -= k; if (!need) break; }
            sg.used = landMana(sg.p, bf, sg) || 1; // 起動にタップする
            const arts = countFor('artifact') + 1; // 自分自身もアーティファクト
            board.creatures.push({ power: arts, toughness: arts, name: "Construct トークン（Urza's Saga）", artifact: true });
            castThisTurn++;
            return true;
          }
        }
      }
      // 7. そのターンに唱えられるものがもう何もなければ、唱えられないカードをサイクリング（構える妨害は残す）
      if (lateCantrips) {
        const cc = hand.find(c => c.cyc && !c.disrupt && (c.cyc.sacLand ? bf.length >= 5 : !canPay(effCost(c)) && !altOpt(c) && canPay(c.cyc.cost)));
        if (cc) return cycle(cc);
      }
      return false;
    };
    // 監査のチェックポイント: 追えるゾーン（手札・ライブラリー・戦場の土地・待機・疾駆・墓地のインスタント・ソーサリー）でカードが
    // 重複・出所不明になっていないか、手札から理由なく消えていないか、マナを出しすぎていないかを見る
    const chk = where => {
      if (!au) return;
      const H = new Map(), Lb = new Map(), O = new Map(), where2 = new Map();
      const inc = (m, c, k) => { if (!c) return; const n = (c.mdfcOf || c).name; m.set(n, (m.get(n) || 0) + 1); if (!where2.has(n)) where2.set(n, new Set()); where2.get(n).add(k); };
      hand.forEach(c => inc(H, c, '手札')); lib.forEach(c => inc(Lb, c, 'ライブラリー'));
      bf.forEach(l => inc(O, l.card, '戦場の土地')); suspended.forEach(x => inc(O, x.c, '待機')); dashBack.forEach(c => inc(O, c, '疾駆')); gyList.forEach(c => inc(O, c, '墓地'));
      if (compZone === 'side') inc(O, deck.companion, '相棒');
      const get = (m, n) => m.get(n) || 0;
      for (const [n, ks] of where2) {
        const q = au.qty.get(n);
        if (q == null) { if (H.has(n) || Lb.has(n)) flag('foreign', `${n}: デッキにないカードが${[...ks].join('・')}にある（${where}）`); continue; }
        const tot = get(H, n) + get(Lb, n) + get(O, n);
        if (tot > q) flag('dup', `${n}: デッキに ${q} 枚なのに${[...ks].join('・')}に合わせて ${tot} 枚ある（${where}）`);
      }
      if (au.prev) {
        const P = au.prev;
        const names = new Set([...H.keys(), ...P.H.keys()]);
        for (const n of names) {
          const dH = get(H, n) - get(P.H, n), dL = get(Lb, n) - get(P.Lb, n), dO = get(O, n) - get(P.O, n);
          // 手札から減った分は、fromHand で取り除いた分か、ライブラリー・ほかの追えるゾーンに移った分で説明がつくはず
          if (dH < 0 && -dH > get(au.left, n) + Math.max(0, dL) + Math.max(0, dO)) flag('vanish', `${n}: 手札から理由なく ${-dH} 枚消えた（${where}）`);
          // 手札に増えた分は、ライブラリーか追えるゾーンから来たはず
          if (dH > 0 && dH > Math.max(0, -dL) + Math.max(0, -dO)) flag('appear', `${n}: 追えるゾーンの外から手札に ${dH} 枚来た（${where}）`);
        }
      }
      au.prev = { H, Lb, O }; au.left.clear();
      // 起動のためにタップした土地は used を 1 にする（マナの出ない土地でも）。Blood Moon などで変わる前に使ったマナは元の土地で数える
      bf.forEach(l => { const m = Math.max(landMana(l.p, bf, l), l.orig ? landMana(l.orig, bf, l) : 0, 1); if (l.used > m) flag('overMana', `${l.card ? l.card.name : l.p.name}: ${m} マナの土地から ${l.used} マナ使った（${where}）`); });
      rocks.forEach(r => { if (r.used > r.amt) flag('overMana', `マナを出すパーマネント: ${r.amt} マナから ${r.used} マナ使った（${where}）`); });
      if (floated && floated.used > floated.amt) flag('overMana', `浮いているマナ: ${floated.amt} から ${floated.used} 使った（${where}）`);
      if (pool.n < 0 || pool.used > Math.max(0, pool.n)) flag('overMana', `即席マナ（宝物など）: ${pool.n} から ${pool.used} 使った（${where}）`);
      if (gy.is < 0 || gy.is > gy.n) flag('graveyard', `墓地の数: 全体 ${gy.n}・インスタントとソーサリー ${gy.is}（${where}）`);
    };
    const act = late => {
      let guard = 0;
      for (; guard < 40 && step(late); guard++) chk('行動のあと');
      if (au && guard >= 40) flag('stepCap', '1回の行動の繰り返しが上限（40回）に届いた');
    };

    // ---- ストームの決めに行くターンの見積もり ----
    // 普段は溜めておいた儀式・Lotus Petal・サーチ・唱え直しを、このターンに使い切ったら撃てるか。撃てればストームの数（撃つカードより前に唱えた呪文の数）
    // 手札・残りのマナ・墓地から計算するだけで、ゲームは進めない（撃つかどうかは決めない）。色はおおまかに（出せる色の集合で）見る
    const costN = c => { const k = effCost(c); return k.generic + Object.values(k.pips).reduce((a, b) => a + b, 0); };
    const colPips = c => Object.keys(effCost(c).pips).filter(k => k !== 'C');
    const isFuel = c => !!((c.fast && c.fast.hand) || c.manaNeutral || c.tide || c.untapLands || c.jeska);
    // 相手の手札の枚数の見積もり: 自分の1ターン目に7枚、そこから毎ターン1枚ずつ減る（土地と呪文を1枚ずつ使い、ドローで1枚戻る。2026-12-07 合意）
    const oppHand = () => Math.max(0, 8 - turn);
    const isIS = c => /\b(Instant|Sorcery)\b/.test(frontType(c.card));
    const byCost = list => list.slice().sort((a, b) => costN(a) - costN(b));
    let breachLoop = false; // 直前の goOff で Breach のループが成立したか
    const goOff = () => {
      breachLoop = false;
      necroExile();
      const srcs = sources();
      const st = { R: srcs.reduce((s, x) => s + x.amt, 0), led: 0, ledN: 0, n: spellsNow, cols: new Set(srcs.flatMap(x => x.colors)) };
      const addCols = cs => cs.forEach(k => st.cols.add(k));
      const okCol = c => colPips(c).every(k => st.cols.has(k));
      const h = hand.filter(c => !c.land);
      const used = []; // このターンに唱えた儀式・Petal（墓地から唱え直せる）
      // 燃料を1枚使う: Lotus Petal 型・エルフの指導霊はタダ、儀式・Manamorphose は払えれば。Lion's Eye Diamond のマナは最後の支払いだけ
      const fuel = (c, R) => {
        const fh = c.fast && c.fast.hand;
        if (c.led) return { R, led: fh.amt, n: 1 };
        if (fh && fh.kind === 'exile') return { R: R + fh.amt, n: 0 };
        if (fh && fh.kind === 'petal') return { R: R + fh.amt, n: 1 };
        if (R < costN(c) || !okCol(c)) return null;
        // Jeska's Will: 出るマナが唱えるコストより多いとき（相手の手札4枚以上）だけマナのモードで使う
        if (c.jeska) { const m = oppHand(); return m > costN(c) ? { R: R - costN(c) + m, n: 1 } : null; }
        // 脱出したマナ・アーティファクト（Mox・Sol Ring）: 出たターンからタップできるので、出るマナからコストを引いた分だけ増える（1回きり）
        if (c.rock && !fh) return { R: R - costN(c) + c.rock.amt, n: 1 };
        // High Tide: アンタップの島1つにつき1つ増える（自分を払うために先にタップする島の分を引く）
        if (c.tide) return { R: R - costN(c) + Math.max(0, bf.filter(l => !l.sick && !l.used && (l.p.every || l.p.typeStr.includes(c.tide))).length - 1), n: 1 };
        // 土地のアンタップ（Frantic Search・Snap・Turnabout）: 戻る土地の数だけ増える（Snap は自分のクリーチャーが要る）
        if (c.untapLands) { if (c.needOwnCreature && !board.creatures.length) return null; return { R: R - costN(c) + Math.min(c.untapLands, bf.filter(l => !l.sick).length), n: 1 }; }
        // スレッショルド（Cabal Ritual）: 墓地が7枚以上なら増える（このターンに使った儀式・Petal も墓地に行く）
        const th = c.thresh && gy.n + used.length >= 7 ? c.thresh : 0;
        return { R: R + (fh ? fh.amt : 0) + th, n: 1 };
      };
      const freeLeft = new Map(sagaFree);
      const burn = (list, onUse) => {
        let pend = list.slice();
        for (let progress = true; progress;) {
          progress = false;
          for (const c of byCost(pend)) {
            const r = fuel(c, st.R);
            if (!r) continue;
            if (freeLeft.get(c.name) > 0) { freeLeft.set(c.name, freeLeft.get(c.name) - 1); r.n = 0; }
            st.R = r.R; st.n += r.n; st.led += r.led || 0; if (c.led) st.ledN++;
            addCols(c.fast && c.fast.hand ? c.fast.hand.colors : c.tide ? ['U'] : c.jeska ? ['R'] : ['W', 'U', 'B', 'R', 'G']);
            pend.splice(pend.indexOf(c), 1); onUse(c); progress = true;
          }
        }
      };
      burn(h.filter(isFuel), c => used.push(c));
      // Lurrus of the Dream-Den が戦場にいれば、使った Black Lotus などのマナ総量2以下のパーマネントを墓地からもう一度唱える（1ターンに1回）
      if (deck.companion && deck.companion.lurrus && compOnBf()) {
        const x = used.filter(c => PERM_RE.test(frontType(c.card)) && c.cmc <= 2 && isFuel(c)).sort((a, b) => ((b.fast && b.fast.hand && b.fast.hand.amt) || 0) - ((a.fast && a.fast.hand && a.fast.hand.amt) || 0))[0];
        const r = x && fuel(x, st.R);
        if (r) { st.R = r.R; st.n += r.n; }
      }
      // 手札に残っている Mox Opal（金属術が成立せず出さなかったもの）: 唱えてストーム1つ。
      // このターンの Petal・LED が戦場にあるうちにタップすれば、アーティファクト3つ以上でマナが出る（伝説なので戦場にない1枚だけ）
      const metalCast = () => {
        const m = h.find(c => c.rock && c.rock.metal && !rocks.some(r => r.name === c.name));
        if (!m) return;
        h.splice(h.indexOf(m), 1); st.n++;
        const arts = countFor('artifact') + used.filter(c => c.fast && c.fast.hand && c.fast.hand.kind === 'petal').length + 1;
        if (arts >= 3) { st.R += m.rock.amt; addCols(m.rock.colors); }
      };
      metalCast();
      // 大量ドロー（ライブラリーは見るだけで動かさない）: 引いた儀式・Petal はそのまま使い、勝ち手段も撃ち方に入る
      let li = 0;
      const pull = x => { if (!x.land) h.push(x); return x; };
      // Ad Nauseam: ライフ20から、稲妻1枚で落ちない4点を残すまで（めくったカードのマナ総量の合計16まで）手札に加える。
      // 4点を割るカードの手前で止める（次のカードを見て止める近似）
      const ad = h.find(c => c.adNaus && st.R >= costN(c) && okCol(c));
      if (ad) {
        st.R -= costN(ad); st.n++; h.splice(h.indexOf(ad), 1);
        const got = [];
        for (let mv = 0; li < lib.length;) {
          const v = lib[li].land ? 0 : Math.round(lib[li].cmc || 0);
          if (mv + v > 16) break;
          mv += v; got.push(pull(lib[li++]));
        }
        burn(got.filter(c => !c.land && isFuel(c)), c => used.push(c));
      }
      // Underworld Breach: 唱えられたら、墓地のカードを脱出で唱え続ける（下の「脱出」）。
      // ループ: 自分を削れる勝ち手段（Brain Freeze）と、脱出するたびにそのコスト以上のマナが出るカード（Black Lotus +3・儀式）がそろえば、
      // Brain Freeze で自分を削って墓地を補充しながら続けられる（ストームは実質無限）。成立した率を別に出す
      const gyObjs = () => [...used.filter(c => !(c.fast && c.fast.hand && c.fast.hand.kind === 'exile') && !c.led), ...gyList];
      const gain = c => { const fh = c.fast && c.fast.hand; if (fh && fh.kind === 'petal') return fh.amt; if (fh && fh.kind === 'ritual') return fh.amt; if (c.manaNeutral) return 0; return -costN(c); };
      // ループのパーツ（Breach・Brain Freeze・マナが出るカード）が手札にも墓地にもなければ、サーチで探す。
      // なんでも探せるサーチ（Demonic Tutor）は1枚、色・種類つき（Merchant Scroll）は合うものを1枚、Gifts Ungiven は Breach を唱えたあとなら残りのパーツを全部
      // （Breach がないときの Gifts は、相手が Breach を墓地に送るのでループは成立しない扱い）
      // Breach の下では墓地のカードを脱出で唱えられる（3枚追放）。決めに行くターンには、余ったマナで引く呪文を唱えて掘り、
      // Breach を唱えたあとは墓地の引く呪文・サーチも脱出して、パーツがそろうまで探す（2026-12-26）。
      // マナが出続けるカードがなくても、墓地の Mox・Mana Crypt を脱出したマナで Brain Freeze を相手に撃ち続け、相手のライブラリーを削り切れれば成立
      const isMillC = c => c.stormRole === 'finish' && c.selfMill;
      const oppLib = () => 54 - turn - (onPlay ? 0 : 1);
      const loopCheck = () => {
        const hh = h.slice(), gyAdd = [];
        let R0 = st.R, n0 = st.n, liL = li, exiled = 0, brPaid = false;
        const gyAll = () => [...gyObjs(), ...gyAdd];
        const gyN = () => gy.n + used.length + gyAdd.length - exiled; // 墓地の枚数（脱出の追放に使える）
        const libRest = () => lib.slice(liL);
        const attempt = () => {
          let R = R0, fod = gyN();
          const usedT = new Set();
          const handT = hh.filter(c => (c.tutorHand || c.tutorFind || c.gifts) && okCol(c));
          let brOn = brPaid;
          const fetch = (pred, gifts) => {
            const x = libRest().find(pred);
            if (!x) return null;
            const okT = t => !usedT.has(t) && (t.tutorHand || (t.tutorFind && findOk(t.tutorFind, x)) || (gifts && t.gifts));
            const t = byCost(handT.filter(okT))[0];
            if (t) { usedT.add(t); R -= costN(t); fod++; return x; }
            // Breach を唱えたあとは墓地のサーチを脱出（3枚追放。サーチは墓地に戻る）
            const tg = brOn && fod >= 4 && byCost(gyAll().filter(c => (c.tutorHand || (c.tutorFind && findOk(c.tutorFind, x))) && R >= costN(c)))[0];
            if (tg) { R -= costN(tg); fod -= 3; usedT.add({}); return x; }
            return null;
          };
          const pool = [...hh, ...gyAll()];
          if (!brOn) {
            const brc = hh.find(c => c.breach) || fetch(c => c.breach, false);
            if (!brc) return false;
            R -= costN(brc); brOn = true;
          }
          let mill = pool.find(isMillC);
          const millCost = mill ? costN(mill) : Math.min(99, ...libRest().filter(isMillC).map(costN));
          const isEngine = c => isFuel(c) && !c.led && gain(c) >= millCost;
          let engine = [...gyAll(), ...hh].find(isEngine);
          // 両方ないときは、Gifts 1枚で両方
          if (!mill && !engine) {
            const g = handT.find(t => t.gifts && !usedT.has(t));
            const m = libRest().find(isMillC), e = libRest().find(isEngine);
            if (g && m && e) { usedT.add(g); R -= costN(g); fod++; mill = m; engine = e; }
          }
          if (!mill) mill = fetch(isMillC, true);
          if (!mill) return false;
          if (!engine) engine = fetch(isEngine, true);
          const inHand = hh.includes(mill) || (!pool.includes(mill));  // サーチで手札に持ってきたものも手札
          const storm0 = n0 + usedT.size + (brPaid ? 0 : 1); // Brain Freeze より前の呪文
          if (engine) {
            // Brain Freeze のマナが足りなくても、墓地の Lotus を先に脱出すればそのマナで払える
            if (R < costN(mill) && R >= 0 && gain(engine) > 0 && gyAll().includes(engine) && fod >= 4) { R += gain(engine); fod -= 3; }
            if (R >= costN(mill) && (inHand || fod >= 4)) return true;
          }
          // 有限: Mox・Mana Crypt を脱出してマナとストームに（戦場に残るので1回ずつ）→ Brain Freeze を相手に撃ち続けて、相手のライブラリーを削り切れるか
          const okRock = c => c.rock && !c.rock.creature && !c.rock.metal && c.rock.amt >= costN(c);
          const finite = (R1, s, fod1, fromHand, rocks) => {
            let milled = 0;
            for (const r of rocks.slice().sort((a, b) => (b.rock.amt - costN(b)) - (a.rock.amt - costN(a)))) { if (fod1 < 4 + (fromHand ? 0 : 3) || R1 < costN(r)) break; R1 += r.rock.amt - costN(r); s++; fod1 -= 4; }
            for (let k = 0; k < 20 && R1 >= costN(mill) && milled < oppLib(); k++) {
              if (fromHand) { fromHand = false; fod1++; } else if (fod1 >= 4) fod1 -= 3; else break;
              R1 -= costN(mill); milled += 3 * (s + 1); s++;
            }
            return milled >= oppLib();
          };
          if (finite(R, storm0, fod, inHand, gyAll().filter(okRock))) return true;
          if (!engine) {
            // マナが出続けるカードが見えていなくても、Brain Freeze で自分を削った中にあれば脱出して続けられる（2026-12-21）。
            // 見つからなければ脱出してもう一度自分を削る（削るたびに墓地が増える）。削った Mox・Mana Crypt は脱出してマナに（2026-12-26）
            let R2 = R, s2 = storm0, off = liL, fromH = inHand, fod2 = fod;
            const milledRocks = [];
            for (let k = 0; k < 6; k++) {
              while (R2 < costN(mill) && milledRocks.length && fod2 >= 7) { const r = milledRocks.shift(); R2 += r.rock.amt - costN(r); s2++; fod2 -= 4; }
              if (R2 < costN(mill) || (!fromH && fod2 < 4)) break;
              R2 -= costN(mill); if (fromH) fromH = false; else fod2 -= 3;
              const m = lib.slice(off, off + 3 * (s2 + 1)); off += m.length; s2++; fod2 += m.length;
              if (m.some(isEngine)) return true;
              milledRocks.push(...m.filter(okRock));
              if (finite(R2, s2, fod2, false, [...gyAll().filter(okRock), ...milledRocks])) return true;
              if (!m.length) break;
            }
          }
          return false;
        };
        for (let k = 0; k < 10; k++) {
          if (attempt()) return true;
          // 掘る: 手札の引く呪文（安い順）。なければ Breach を唱えて墓地の引く呪文を脱出
          const digOk = c => c.dig && (c.dig.draw >= 1 || c.dig.dig >= 1) && isIS(c);
          let d = byCost(hh.filter(c => digOk(c) && costN(c) <= R0 && okCol(c)))[0], fromGy = false;
          if (!d) {
            const brx = !brPaid && hh.find(c => c.breach && okCol(c));
            const extra = brPaid ? 0 : brx ? costN(brx) : null;
            if (extra != null && gyN() >= 4) d = byCost(gyAll().filter(c => digOk(c) && costN(c) + extra <= R0))[0];
            if (d) { fromGy = true; if (!brPaid) { R0 -= costN(brx); n0++; hh.splice(hh.indexOf(brx), 1); brPaid = true; } }
          }
          if (!d) return false;
          R0 -= costN(d); n0++;
          if (fromGy) exiled += 3; else { hh.splice(hh.indexOf(d), 1); gyAdd.push(d); }
          const ps = c => c.breach || isMillC(c) ? 5 : c.fast && c.fast.hand ? 4 : c.tutorHand || c.tutorFind || c.gifts ? 3 : c.dig ? 2 : c.land ? -1 : 0;
          if (d.dig.draw) {
            const got = lib.slice(liL, liL + d.dig.draw); liL += got.length;
            got.forEach(x => { if (!x.land) hh.push(x); });
            // Brainstorm: 戻すのはパーツから遠いカード
            if (d.dig.putBack) for (let j = 0; j < d.dig.putBack.n && hh.length; j++) { let lo = 0; hh.forEach((c, i) => { if (ps(c) < ps(hh[lo])) lo = i; }); hh.splice(lo, 1); }
          } else {
            // 上から見て手札に入れる（Stock Up は2枚、Flow State は墓地にインスタントとソーサリーがあれば2枚）。残りはライブラリーの下へ（このあと引くことはない）
            const top = lib.slice(liL, liL + d.dig.dig); liL += top.length;
            const take = d.dig.digTake2 && [...gyAll(), d].some(x => /\bInstant\b/.test(frontType(x.card))) && [...gyAll(), d].some(x => /\bSorcery\b/.test(frontType(x.card))) ? 2 : (d.dig.digTake || 1);
            top.sort((a, b) => ps(b) - ps(a)).slice(0, take).forEach(x => { if (!x.land) hh.push(x); });
          }
        }
        return false;
      };
      const br = h.find(c => c.breach && st.R >= costN(c) && okCol(c));
      let breachOn = false;
      if (!br && h.some(c => c.tutorHand) && loopCheck()) breachLoop = true; // Breach もサーチで持ってくる
      if (br) {
        const R1 = st.R - costN(br);
        const loop = loopCheck();
        // 唱えるのは、ループが成立するか、脱出に使える墓地（3枚以上の追放＋脱出するカード）があるときだけ
        if (loop || gy.n + used.length >= 4) { st.R = R1; st.n++; h.splice(h.indexOf(br), 1); breachOn = true; breachLoop = loop; }
      }
      // 引き直し（Echo of Eons・Time Spiral）: 手札に撃ち方がないときだけ。手札を戻して7枚引く（Time Spiral は土地を6つアンタップ）
      const noShot = !h.some(c => STORM_SHOT.includes(c.stormRole) || c.tutorHand || c.tutorCast || c.wish);
      // 墓地の引き直しはフラッシュバックで（Echo of Eons）
      const fbCost = c => { const k = c.flashback; return k.generic + Object.values(k.pips).reduce((a, b) => a + b, 0); };
      const whHand = noShot && h.find(c => c.wheel && !c.endTurn && st.R >= costN(c) && okCol(c));
      const whGy = noShot && !whHand && gyList.find(c => c.wheel && c.flashback && !c.endTurn && st.R >= fbCost(c));
      const wh = whHand || whGy;
      if (wh) {
        st.R -= whHand ? costN(wh) : fbCost(wh); st.n++;
        if (wh.untapLands) st.R += Math.min(wh.untapLands, bf.filter(l => !l.sick).length);
        h.length = 0;
        const got = [];
        for (let k = 0; k < 7 && li < lib.length; k++) got.push(pull(lib[li++]));
        burn(got.filter(c => !c.land && isFuel(c)), c => used.push(c));
      }
      // 撃ち方: 手札のストームのカード ／ サーチで手札に持ってくる（Infernal Tutor）／ Beseech the Mirror（交換すればMV4以下をタダで唱える）
      const shots = h.filter(c => STORM_SHOT.includes(c.stormRole) && !c.noCost);
      const libShots = lib.filter(c => (c.stormRole === 'finish' || c.stormRole === 'engine') && !c.noCost);
      const petalUsed = () => used.some(c => c.fast && c.fast.hand && c.fast.hand.kind === 'petal');
      const bargainCost = t => !t.tutorCast.bargain || board.artifact + board.enchantment + (pool.n - pool.used) > 0 ? 0 : petalUsed() ? 1 : null; // Petal を交換に使うとそのマナは出せない
      const routes = [];
      const sc = byCost(shots)[0];
      if (sc) routes.push({ need: costN(sc), pips: colPips(sc), add: 0, by: null });
      const lf = byCost(libShots)[0];
      if (lf) {
        // 暗黒（Infernal Tutor）は手札が0枚で解決する必要がある（hb）。LED を対応して割れば手札を捨てられる
        h.filter(c => c.tutorHand).forEach(t => routes.push({ need: costN(t) + costN(lf), pips: [...colPips(t), ...colPips(lf)], add: 1, by: t, hb: !!t.hellbent }));
        // 色・種類つきのサーチ（Merchant Scroll で Brain Freeze）
        h.filter(c => c.tutorFind).forEach(t => { const x = byCost(libShots.filter(y => findOk(t.tutorFind, y)))[0]; if (x) routes.push({ need: costN(t) + costN(x), pips: [...colPips(t), ...colPips(x)], add: 1, by: t }); });
        h.filter(c => c.tutorCast).forEach(t => {
          const free = libShots.some(x => Math.round(x.cmc) <= t.tutorCast.mvMax) ? bargainCost(t) : null;
          routes.push(free != null ? { need: costN(t) + free, pips: colPips(t), add: 1, by: t } : { need: costN(t) + costN(lf), pips: [...colPips(t), ...colPips(lf)], add: 1, by: t });
        });
      }
      // Extrapolate the Impossible（pick2）: 違う名前の2枚（勝ち手段・交換でタダで唱えるサーチ）を見せ、相手は重いほうを渡す
      h.filter(c => c.wish === 'pick2').forEach(w => {
        const op = [];
        deck.sideShots.forEach(x => op.push({ name: x.name, need: costN(x), pips: colPips(x), add: 0 }));
        deck.sideTutors.forEach(x => {
          const bc = bargainCost(x);
          if (bc != null && libShots.some(y => Math.round(y.cmc) <= x.tutorCast.mvMax)) op.push({ name: x.name, need: costN(x) + bc, pips: colPips(x), add: 1 });
        });
        const byName = new Map();
        op.sort((a, b) => a.need - b.need).forEach(o => { if (!byName.has(o.name)) byName.set(o.name, o); });
        const two = [...byName.values()].slice(0, 2);
        if (two.length < 2) return;
        const worse = two[1].need > two[0].need || (two[1].need === two[0].need && two[1].add < two[0].add) ? two[1] : two[0];
        routes.push({ need: costN(w) + worse.need, pips: [...colPips(w), ...worse.pips], add: 1 + worse.add, by: w });
      });
      // Wish でサイドボードから持ってくる
      h.filter(c => c.wish && c.wish !== 'pick2').forEach(w => {
        const s0 = byCost(deck.sideShots.filter(x => deck.wishOk(w.wish, x)))[0];
        if (s0) routes.push({ need: costN(w) + costN(s0), pips: [...colPips(w), ...colPips(s0)], add: 1, by: w });
      });
      // Infernal Tutor（暗黒）→ Beseech the Mirror（交換）→ Gaea's Will → 墓地から唱え直す → 墓地の Infernal Tutor（暗黒）で勝ち手段（2026-12-13 合意）。
      // 手札は LED を Tutor に対応して割って捨てる（手札がほかに残っていなければ LED は要らない）。LED のマナはそのあとの支払いに使える。
      // 捨てた手札・このターンの儀式・Petal・LED・墓地のインスタント・ソーサリーを1枚1回ずつ唱え直す
      const gwChain = () => {
        const t = byCost(h.filter(c => c.tutorHand && c.hellbent && okCol(c)))[0];
        const bs = t && lib.find(x => x.tutorCast && x.tutorCast.bargain);
        const gw = bs && lib.find(x => x.recast === 'all' && x.noCost && Math.round(x.cmc || 0) <= bs.tutorCast.mvMax);
        if (!t || !bs || !gw || !lf) return null;
        const rest = h.filter(c => c !== t && !used.includes(c));
        if (!st.ledN && (rest.length || landsInHand())) return null;
        const bc = bargainCost(bs);
        if (bc == null || st.R < costN(t)) return null;
        let R = st.R - costN(t) + st.led - costN(bs) - bc, n = 3; // Tutor・Beseech・Gaea's Will
        if (R < 0) return null;
        const pool0 = [...used.filter(c => !(c.fast && c.fast.hand && c.fast.hand.kind === 'exile')), ...gyList, ...rest].filter(c => !c.land && !c.noCost);
        const finalNeed = costN(t) + costN(lf); // 墓地の Infernal Tutor（手札0枚）→ 勝ち手段
        const arts = () => countFor('artifact');
        let artsNow = arts();
        let pend = pool0.filter(c => isFuel(c) || (c.rock && !c.rock.creature));
        for (let progress = true; progress;) {
          progress = false;
          for (const c of byCost(pend)) {
            const fh = c.fast && c.fast.hand;
            if (c.led) { R += fh.amt; artsNow++; }
            else if (c.rock && !fh) { if (R < costN(c)) continue; artsNow++; R += (c.rock.metal && artsNow < 3 ? 0 : c.rock.amt) - costN(c); }
            else { const r = fuel(c, R); if (!r) continue; R = r.R; if (fh && fh.kind === 'petal') artsNow++; }
            n++; pend.splice(pend.indexOf(c), 1); progress = true;
          }
        }
        for (const c of byCost(pool0.filter(c => !pend.includes(c) && !isFuel(c) && !(c.rock && !c.rock.creature) && c.stormRole !== 'finish'))) {
          if (R - costN(c) < finalNeed) break;
          R -= costN(c); n++;
        }
        if (R < finalNeed) return null;
        return st.n + n + 1;
      };
      const chainRes = gwChain();
      if (!routes.length) return chainRes;
      // 暗黒の撃ち方は、LED を割れないときは後回し（ほかの撃ち方があればそちら）
      const route = routes.sort((a, b) => ((a.hb && !st.ledN) - (b.hb && !st.ledN)) || a.need - b.need)[0];
      const castNow = new Set(); // 手札から唱えたカード（暗黒の判定用）
      // 墓地から唱え直す: このターンの儀式・Petal と、それまでに墓地に置いたインスタント・ソーサリー
      const recast = (scope, cost, add) => {
        let R = st.R - cost, n = add;
        if (R < 0) return null;
        const pool0 = [...used.filter(c => !(c.fast && c.fast.hand && c.fast.hand.kind === 'exile') && !c.led), ...gyList].filter(c => scope === 'all' || isIS(c));
        let pend = pool0.filter(isFuel);
        for (let progress = true; progress;) {
          progress = false;
          for (const c of byCost(pend)) { const r = fuel(c, R); if (!r) continue; R = r.R; n += r.n; pend.splice(pend.indexOf(c), 1); progress = true; }
        }
        for (const c of byCost(pool0.filter(c => !isFuel(c) && !c.noCost))) { if (R - costN(c) + st.led < route.need) break; R -= costN(c); n++; }
        return { R, n };
      };
      const opts = [];
      if (recastNow) opts.push(recast(recastNow, 0, 0));
      h.filter(c => c.recast && !c.noCost && okCol(c)).forEach(c => { const o = recast(c.recast, costN(c), 1); if (o) o.by = c; opts.push(o); });
      // Beseech the Mirror で Gaea's Will を探してタダで唱える（撃ち方に使っていない Beseech があるとき）
      h.filter(c => c.tutorCast && c !== route.by && okCol(c)).forEach(t => {
        const bc = bargainCost(t);
        if (bc != null && lib.some(x => x.recast === 'all' && Math.round(x.cmc) <= t.tutorCast.mvMax)) opts.push(recast('all', costN(t) + bc, 2));
      });
      const best = opts.filter(o => o && o.R + st.led >= route.need).sort((a, b) => b.n - a.n)[0];
      if (best) { st.R = best.R; st.n += best.n; if (best.by) castNow.add(best.by); }
      // 脱出（Underworld Breach）: 追放するのは土地・役に立たないカードから。マナが増える・減らないもの（Black Lotus・Petal・儀式）、
      // 勝ち手段、軽い呪文（2マナ以下）は残して脱出に使う。マナが増えるものから脱出し、そのあと撃つ分を残して軽い呪文でストームを稼ぐ
      if (breachOn) {
        // Brain Freeze を自分に撃って墓地を増やす（2026-12-07 合意）: 撃ったあとも、決めに行く分と Brain Freeze を脱出で撃ち直す分のマナが残るときだけ。
        // 削ったカードは脱出のコスト（追放）にも、脱出して唱えるもの（Mox・Lotus・儀式）にもなる
        let milled = [];
        const fz = h.find(c => c.selfMill && c.stormRole === 'finish' && okCol(c));
        if (fz && st.R - 2 * costN(fz) + st.led >= route.need) {
          st.R -= costN(fz); st.n++; h.splice(h.indexOf(fz), 1);
          milled = lib.slice(li, li + 3 * st.n).concat([fz]);
        }
        const objs = gyObjs().concat(milled.filter(c => !c.land));
        const keepFuel = objs.filter(c => isFuel(c) && gain(c) >= 0);
        // 墓地のマナ・アーティファクト（Brain Freeze で削った Mox など）: 脱出すると戦場に残ってマナが出る（1回きり）
        const keepRock = objs.filter(c => c.rock && !c.rock.creature && !(c.fast && c.fast.hand) && c.rock.amt >= costN(c));
        const keepSpell = objs.filter(c => !isFuel(c) && !keepRock.includes(c) && !c.noCost && costN(c) <= 2 && !STORM_SHOT.includes(c.stormRole));
        let fodder = gy.n + used.length + milled.length - keepFuel.length - keepRock.length - keepSpell.length - objs.filter(c => STORM_SHOT.includes(c.stormRole)).length;
        for (let guard = 0; guard < 40 && fodder >= 3; guard++) {
          const rk = byCost(keepRock).find(c => st.R >= costN(c));
          if (rk) { const r = fuel(rk, st.R); st.R = r.R; st.n++; addCols(rk.rock.colors); keepRock.splice(keepRock.indexOf(rk), 1); fodder -= 3; continue; }
          const fe = byCost(keepFuel).find(c => { const r = fuel(c, st.R); return r && r.R >= st.R; });
          if (fe) { const r = fuel(fe, st.R); st.R = r.R; st.n++; fodder -= 3; continue; }
          const sp = byCost(keepSpell).find(c => st.R - costN(c) + st.led >= route.need && okCol(c));
          if (sp) { st.R -= costN(sp); st.n++; fodder -= 3; continue; }
          break;
        }
      }
      // 手札の残りの呪文（キャントリップ・妨害など）も、撃つ分のマナを残して軽い順に唱える
      for (const c of byCost(h.filter(c => !isFuel(c) && !c.noCost && !STORM_SHOT.includes(c.stormRole) && c !== route.by && !(c.recast && best)))) {
        if (st.R - costN(c) + st.led < route.need || !okCol(c)) continue;
        st.R -= costN(c); st.n++; castNow.add(c);
      }
      // 墓地のフラッシュバック（ストームが1つ増えるので、撃つ分のマナを残して唱える）
      const fbN = c => { const k = c.flashback; return k.generic + Object.values(k.pips).reduce((a, b) => a + b, 0); };
      for (const c of gyList.filter(c => c.flashback && !c.wheel && !c.disrupt).sort((a, b) => fbN(a) - fbN(b))) {
        if (st.R - fbN(c) + st.led < route.need) break;
        st.R -= fbN(c); st.n++;
      }
      // 暗黒: LED を割らないなら、手札（土地も含む）が撃ち方の Tutor のほかに残っていてはいけない
      const hbOk = !route.hb || st.ledN > 0 || (!landsInHand() && !h.some(c => c !== route.by && !used.includes(c) && !castNow.has(c)));
      const res = st.R + st.led < route.need || !route.pips.every(k => st.cols.has(k)) || !hbOk ? null : st.n + route.add;
      return res == null ? chainRes : chainRes == null ? res : Math.max(res, chainRes);
    };

    // 力線: 最初の手札にあれば戦場に置いて始める
    hand.filter(c => c.leyline).forEach(c => { fromHand(c, 'Leyline'); g.cast[c.name] = 1; addPerm(c); });
    // 初手公開（Devourer of Destiny）: 最初のアップキープに上 n 枚から1枚だけ上に残す
    hand.filter(c => c.dig && c.dig.reveal).forEach(c => {
      const top = lib.splice(0, Math.min(c.dig.reveal, lib.length));
      if (!top.length) return;
      top.sort((a, b) => value(b) - value(a));
      lib.unshift(top[0]); // 残りは追放
    });

    for (turn = 1; turn <= turns; turn++) {
      logTurn(turn);
      bf.forEach(l => { l.sick = !!l.p.noUntap; l.used = 0; l.condOn = !!(l.p.cond && rng() < deck.ratio(l.p.cond.kw)); });
      rocks.forEach(r => { r.sick = false; r.used = 0; });
      perms.forEach(x => { x.ready = true; });
      floated = null; landsLeft = 1 + extraDrops; landDrop = true; castThisTurn = 0; otherSpent = 0; spellsNow = 0; recastNow = null; turnEnded = false; drawnThisTurn = 0;
      if (au) { au.lands = 0; au.allowed = 1 + extraDrops; au.castNow = []; }
      ev = { fetch: 0, search: 0, draw: 0, life: 0, extra: 0, ld: 0, fire: 0 };
      hand.push(...dashBack.splice(0));
      // Urza's Saga の3章: マナ・コストが{0}か{1}のアーティファクトを戦場に出す（精力の護符を優先）。Saga は生け贄
      for (let i = bf.length - 1; i >= 0; i--) {
        const l = bf[i];
        if (!(l.p.saga && turn - l.entered === 2)) continue;
        bf.splice(i, 1); gy.n++;
        const ok = x => !x.land && /\bArtifact\b/.test(frontType(x.card)) && /^(\{0\}|\{1\}|)$/.test(String(x.card.manaCost || '').trim()) && !/X/.test(x.card.manaCost || '');
        let ai = lib.findIndex(x => ok(x) && x.perm && x.perm.amulet && !untapFx.amulet);
        if (ai < 0) ai = lib.findIndex(x => ok(x) && x.perm && x.perm.amulet);
        // ストームのデッキは Black Lotus 型（割ってマナ）→ マナの多いマナ・アーティファクトの順（2026-12-21）
        if (ai < 0 && deck.stormDeck) {
          const sc = x => x.fast && x.fast.hand && x.fast.hand.kind === 'petal' && !x.led ? 10 + x.fast.hand.amt : x.rock && !x.rock.creature && !x.rock.metal ? x.rock.amt : -1;
          let bs = -1;
          lib.forEach((x, j) => { if (ok(x) && sc(x) > bs) { bs = sc(x); ai = j; } });
          if (bs < 0) ai = -1;
        }
        if (ai < 0) ai = lib.findIndex(ok);
        if (ai >= 0) {
          const x = takeFromLib(ai);
          // Black Lotus 型は戦場に置いて好きなときに割る。手札の Lotus と同じく扱い、割ったときに呪文を唱えた数には入れない
          if (x.fast && x.fast.hand && x.fast.hand.kind === 'petal' && !x.rock) { hand.push(x); sagaFree.set(x.name, (sagaFree.get(x.name) || 0) + 1); if (lg && lg.cur) lg.cur.draws.push({ by: "Urza's Saga", names: [x.name] }); }
          else { addPerm(x); if (x.rock) rocks.push({ amt: x.rock.amt, colors: x.rock.colors, sick: false, used: 0 }); }
        }
      }
      // Summoner's Pact の支払い（払えなければ負け）
      while (pactDebt.length) { const d = pactDebt.shift(); if (!pay(d)) g.lost = g.lost || turn; }
      // 相手のターンに相手が唱えた呪文の数（環境の平均）だけ、Deep-Sea Kraken 型の時間カウンターを減らす
      // 自分が先手なら相手は後手で、自分の t ターン目の前に相手の t-1 ターン目がある。後手なら相手の t ターン目がある
      if (deck.oppSpells) {
        const ot = onPlay ? turn - 1 : turn;
        const arr = onPlay ? deck.oppSpells.draw : deck.oppSpells.play;
        const n = ot >= 1 ? (arr[ot - 1] || 0) * (deck.opponents || 1) : 0;
        if (n) { oppCastTotal += n; suspended.forEach(x => { if (x.c.selfTime === 'oppCast') x.n -= n; }); }
      }
      // アップキープ: 待機中のカードの時間カウンターを1つ取り除き、0になったら唱える
      for (let i = suspended.length - 1; i >= 0; i--) {
        if (--suspended[i].n <= 0) { const x = suspended.splice(i, 1)[0]; castFree(x.c, 'suspend'); }
      }
      plusUsers.forEach(x => addActs(x.a, x.src));
      // 毎ターン（攻撃時・終了時など）トークンを出すパーマネントは、1ターンに1回出したものとして近似
      board.makers.forEach(list => list.forEach(t => { board.creatures.push({ ...t }); creatureEntered(t.power, null); }));
      // 誘発のドロー・ライフ回復: アップキープ・相手のドロー・ステップ（前のターンまでに出たもの）、攻撃・戦闘ダメージ（出た次のターンから。
      // 相手は何もしない前提なので攻撃は通る。誘発元がクリーチャーでなければ、自分のクリーチャーがいるとき）
      trigs.forEach(x => {
        if (x.since >= turn) return;
        if (x.t.when === 'upkeep' || x.t.when === 'turn') fireTrig(x.t, x);
        else if (x.t.when === 'combat' && (x.creature || board.creatures.length)) fireTrig(x.t, x);
      });
      pool.n += combatTreasure; // 前のターンまでに出たクリーチャーが攻撃して宝物を出したものとする
      if (lg) lg.ctx = 'ドロー';
      if (!(onPlay && turn === 1) && !necroOn) draw(1); // Necrodominance があればドロー・ステップを飛ばす
      if (lg) lg.ctx = null;
      chk('ドローのあと');
      if (!landsInHand()) act(false); // 土地がなければ先に探す
      playLand();
      // ストーム: 土地を置いた直後（ほかの呪文にマナを使う前）に決めに行った場合も見積もる
      const stormPre = deck.stormDeck ? goOff() : null;
      const breachPre = breachLoop;
      act(false);
      for (let k = 0; k < 10 && playLand(); k++) act(false); // 追加の土地プレイ・バウンスで戻した土地
      act(true);
      // ストーム: このターンに決めに行ったら、ストームのカードを撃てるか・ストームはいくつか（見積もりだけで、実際には使わない）
      // 土地を置いた直後と、ほかの呪文を唱えたあとの、よいほう
      { const post = deck.stormDeck ? goOff() : null; g.storm.push(post == null ? stormPre : stormPre == null ? post : Math.max(stormPre, post)); g.breach.push(breachPre || breachLoop); }
      if (deck.companion) { g.compHand.push(compZone === 'hand'); g.compBf.push(compOnBf()); }
      g.spells.push(spellsNow);
      g.bargainOk.push(bargainAvail(null));
      // 終了ステップの発見（Chimil）
      endDiscover.forEach(k => doReveal(k, true, 'discover'));
      // 終了ステップの誘発と、自分が引くたびの誘発（Sheoldred: このターンに引いた枚数ぶん）
      trigs.forEach(x => { if (x.t.when === 'end') fireTrig(x.t, x); });
      trigs.forEach(x => { if (x.t.when === 'youDraw') { if (x.t.life) ev.life += x.t.life * drawnThisTurn; } });
      // めくってプレイしたカードのうち、期限が来て使わなかったものは消える
      for (const [x, until] of impulse) { if (until <= turn) { impulse.delete(x); if (hand.includes(x)) fromHand(x, 'めくった期限'); } }
      // Necrodominance: 終了ステップに手札が5枚になるまで引く（そのぶんライフを払う）
      if (necroOn && hand.length < 5) draw(5 - hand.length);
      // Necrodominance: 手札の上限は5枚（クリンナップで多い分を捨てる。捨てたカードは追放）
      if (necroOn && hand.length > 5) discardN(hand.length - 5);
      else if (!necroOn) cleanup(7);
      necroExile();
      chk('ターンの終わり');
      if (au && hand.filter(c => !impulse.has(c)).length > 7) au.over7++;
      g.oppCast.push(oppCastTotal);
      // 集計: 出せるマナ（使った分も含む）、何もできなかったか、使い残し、妨害を構えられたか
      const total = manaOf(bf) + rocks.reduce((s, r) => s + (rockOn(r) ? r.amt : 0), 0) + (floated ? floated.amt : 0);
      const left = sources().filter(x => !x.fast).reduce((s, x) => s + x.amt, 0);
      // 主力以外の呪文を我慢すれば構えられたか（使ったマナを好きな色で戻して判定する近似）
      if (otherSpent) floated = { amt: (floated ? floated.amt - floated.used : 0) + otherSpent, used: 0 };
      const held = hand.some(c => c.disrupt && (canPay(effCost(c)) || altOpt(c, { held: true })));
      if (otherSpent) { floated.amt -= otherSpent; if (floated.amt <= 0) floated = null; }
      hand.forEach(c => { if (!c.land && !(c.name in g.seen)) g.seen[c.name] = turn; });
      hand.forEach(c => seenNames.add(nk(c.name)));
      Object.keys(g.cast).forEach(n => seenNames.add(nk(n)));
      bf.forEach(l => l.card && seenNames.add(nk(l.card.name)));
      // マナ拒否型の土地（Wasteland など）: 一人回しでは起動せずに土地として残す（いつ割るかは相手しだいなので。2026-12-08 合意）。
      // 起動できる状態（召喚酔いでなく、このターン使っていない）のものが戦場にあれば、土地破壊の手段として1回数える
      if (bf.some(l => l.p.wasteland && !l.sick && !(l.used > 0))) ev.ld++;
      const cr = board.creatures;
      // 自分で時間カウンターを減らせる待機カード（Greater Gargadon）: 残りの時間カウンターと、生け贄にできるパーマネント（土地・クリーチャー・アーティファクト）の数
      g.selfTime.push(Object.fromEntries(suspended.filter(x => x.c.selfTime).map(x => [x.c.name, x.n])));
      g.oppGy.push(oppGyTotal);
      g.sacable.push(bf.length + cr.length + board.artifact);
      g.board.push({
        creatures: cr.length, power: cr.reduce((s, x) => s + x.power, 0), toughness: cr.reduce((s, x) => s + x.toughness, 0),
        t1: cr.filter(x => x.toughness <= 1).length, t2: cr.filter(x => x.toughness <= 2).length, t3: cr.filter(x => x.toughness <= 3).length,
        artifact: board.artifact, enchantment: board.enchantment, planeswalker: board.planeswalker
      });
      // 土地: 枚数・基本土地・名前と、土地への対策が効いたときのマナ（元のプロフィールで計算）
      const rockMana = rocks.reduce((s, r) => s + (rockOn(r) ? r.amt : 0), 0);
      const origBf = bf.map(l => ({ p: l.orig || l.p, sick: l.sick, condOn: l.condOn, dev: l.dev }));
      const isBasic = l => /\bBasic\b/.test(l.p.typeStr);
      const live = origBf.filter(l => !l.sick);
      const moonBf = origBf.map(l => isBasic(l) ? l : { p: MOON_P, sick: l.sick });
      const alt = {
        normal: manaOf(origBf) + rockMana,
        moon: manaOf(moonBf) + rockMana,
        sphere: live.reduce((s, l) => s + Math.min(landMana(l.p, origBf, l), 1), 0) + rockMana,
        b2b: live.filter(isBasic).reduce((s, l) => s + landMana(l.p, origBf, l), 0) + rockMana,
        ld: (origBf.length ? Math.min(...origBf.map((_, i) => manaOf(origBf.filter((__, j) => j !== i)))) : 0) + rockMana
      };
      g.lands.push({ n: bf.length, basic: origBf.filter(isBasic).length, alt });
      const landNames = new Set(bf.map(l => String((l.card && l.card.name) || l.p.name).split(' // ')[0]));
      // 対策札のグループ: そのターンに手札にあって唱えられる（またはすでに唱えた）か
      const grp = {};
      for (const [gname, list] of Object.entries(deck.groups || {})) {
        const set = new Set(list.map(nk));
        grp[gname] = hand.some(c => set.has(nk(c.name)) && (canPay(effCost(c)) || altOpt(c, { held: true, pitchOk: true }))) || Object.keys(g.cast).some(n => set.has(nk(n))) ||
          bf.some(l => l.card && set.has(nk(l.card.name)));
      }
      g.groups.push(grp);
      g.acts.push(ev);
      g.names.push({ land: landNames, creature: new Set(cr.map(x => x.name)), artifact: new Set(board.names.artifact), enchantment: new Set(board.names.enchantment), planeswalker: new Set(board.names.planeswalker) });
      g.combo.push((deck.combos || []).some(cb => cb.pieces.every(gr => gr.some(n => seenNames.has(nk(n))))));
      // カーブどおりに唱えられるか: MVと同じターンに、そのターンのマナを全部使えたとして（使った分も戻して）コストを払えるか。
      // 払えないとき、色を無視すれば払えるなら「色不足」（足りない色も記録）、それでも払えなければ「マナ不足」
      const cc = (deck.curveCards || []).filter(x => x.t === turn);
      const cyCards = (deck.curveCards || []).filter(x => x.c.cyc && x.ct === turn);
      if (cc.length || cyCards.length) {
        const saved = bf.map(l => l.used), savedR = rocks.map(r => r.used);
        bf.forEach(l => { l.used = 0; }); rocks.forEach(r => { r.used = 0; });
        cc.forEach(({ c }) => {
          // そのカードを手札に持っている（またはもう唱えた）ゲームだけで数える。手札にないゲームでは、
          // 一人回しがタップインの土地を先に置くなど、そのカードに合わせた土地の置き方をしないため
          if (c.name in g.cast) { g.curve[c.name] = { ok: true }; return; }
          if (!hand.some(x => x.name === c.name)) return;
          const cost = effCost(c);
          if (plan(cost)) { g.curve[c.name] = { ok: true }; return; }
          // 代替コストでも払えるならOK（2種類以上の支払い方があるカード）。ピッチは手札に追放できるカードがあるときだけ
          if (altOpt(c, { held: true, pitchOk: true })) { g.curve[c.name] = { ok: true, alt: true }; return; }
          const n = cost.generic + Object.values(cost.pips).reduce((a, b) => a + b, 0);
          if (!plan({ generic: n, pips: {} })) { g.curve[c.name] = { ok: false, why: 'mana' }; return; }
          const miss = Object.keys(cost.pips).filter(col => !plan({ generic: 0, pips: { [col]: cost.pips[col] } }));
          g.curve[c.name] = { ok: false, why: 'color', miss: miss.length ? miss : Object.keys(cost.pips) };
        });
        // サイクリングできるか（サイクリング・コストのMVと同じターン。0なら1ターン目）
        cyCards.forEach(({ c }) => { (g.cycOk = g.cycOk || {})[c.name] = canPay(c.cyc.cost); });
        bf.forEach((l, i) => { l.used = saved[i]; }); rocks.forEach((r, i) => { r.used = savedR[i]; });
      }
      // 目標のクリーチャーに届く手段（目標そのもの・Pact・GSZ・変成）を手札に持ったか、すでに出したか
      if (!g.access && (hand.some(c => c.goal || c.pact || c.gsz || c.transmute != null) || deck.cards.some(c => c.goal && c.name in g.cast))) g.access = turn;
      if (g.trace) g.trace.push({ t: turn, mana: total, left, lands: bf.map(l => (l.card && l.card.name || l.p.name) + (l.sick ? '(T)' : '')), hand: hand.map(c => c.name), cast: g.castNames.splice(0), amulet: untapFx.amulet, drops: 1 + extraDrops });
      if (lg && lg.cur) {
        const st = g.storm[g.storm.length - 1];
        g.log.turns.push({ ...lg.cur, mana: total, left, held: !!held, spells: spellsNow, storm: st == null ? null : st, hand: hand.length, lib: lib.length, landsOut: bf.length });
      }
      if (turn <= 2 && (castThisTurn > 0 || held)) g.early2 = true; // 2ターン目までに何か動けた（唱えた・構えた）
      g.mana.push(total);
      // 色ごとに出せるマナ（その色だけを出すとしたときの最大。土地とマナを出すパーマネント）
      const cm = { W: 0, U: 0, B: 0, R: 0, G: 0, C: 0 };
      bf.forEach(l => { if (l.sick) return; const a = landMana(l.p, bf, l); landColors(l, bf).forEach(k => { cm[k] += a; }); });
      rocks.forEach(r => { if (rockOn(r)) r.colors.forEach(k => { cm[k] += r.amt; }); });
      g.colorMana.push(cm);
      g.unused.push(held ? 0 : left);
      g.held.push(held);
      g.inHand.push(hand.some(c => c.disrupt));
      g.idle.push(castThisTurn === 0 && !held);
    }
    g.rm = rm;
    if (au) g.audit = { issues: au.issues, over7: au.over7 };
    return g;
  }

  function run(deck, onPlay, turns, iters, seed, keyNames) {
    const rng = rngFrom(seed);
    const sum = Array(turns).fill(0), unused = Array(turns).fill(0), idle = Array(turns).fill(0), held = Array(turns).fill(0), inHand = Array(turns).fill(0), keyBy = Array(turns).fill(0);
    const ge = Array.from({ length: turns }, () => Array(12).fill(0));
    const castBy = {}, seenBy = {};
    const traces = []; // 確認用: 最初の数ゲームのターンごとの様子（deck.traceN）
    const logs = []; // 確認用: 最初の数ゲームのゲームログ（deck.logN。先手・後手それぞれ）
    const audit = deck.auditN ? { games: 0, over7: 0, counts: {}, examples: {} } : null; // 確認用の監査（deck.auditN ゲーム）
    const BK = ['creatures', 'power', 'toughness', 't1', 't2', 't3', 'artifact', 'enchantment', 'planeswalker'];
    const board = Array.from({ length: turns }, () => Object.fromEntries(BK.map(k => [k, 0])));
    const wide = Array(turns).fill(0), combo = Array(turns).fill(0);
    const NT = ['land', 'creature', 'artifact', 'enchantment', 'planeswalker'];
    const AK = ['normal', 'moon', 'sphere', 'b2b', 'ld'];
    const landsAgg = Array.from({ length: turns }, () => ({ n: 0, basic: 0, alt: Object.fromEntries(AK.map(k => [k, 0])) }));
    const groupsAgg = {};
    const EK = ['fetch', 'search', 'draw', 'life', 'extra', 'ld', 'fire'];
    const CK = ['W', 'U', 'B', 'R', 'G', 'C'];
    const cmAgg = Array.from({ length: turns }, () => Object.fromEntries(CK.map(k => [k, 0])));
    const actsAgg = Array.from({ length: turns }, () => Object.fromEntries(EK.map(k => [k, 0])));
    const rmAgg = {};
    const selfTimeAgg = {}; // カード名 → { sus: 待機中だったゲーム数, left: 残りの時間カウンターの合計 }（ターンごと）
    const sacAgg = Array(turns).fill(0), oppGyAgg = Array(turns).fill(0), oppCastAgg = Array(turns).fill(0);
    const SK = [2, 4, 6, 8, 10];
    const bargainAgg = Array(turns).fill(0), bargainedAgg = {};
    const spellsAgg = Array(turns).fill(0), spellsGe = Array.from({ length: turns }, () => Object.fromEntries(SK.map(k => [k, 0])));
    const stormAgg = Array.from({ length: turns }, () => Object.assign({ can: 0, sum: 0 }, Object.fromEntries(SK.map(k => [k, 0]))));
    const breachAgg = Array(turns).fill(0); // Breach のループが成立したゲーム数
    const compHandAgg = Array(turns).fill(0), compBfAgg = Array(turns).fill(0); // 相棒を手札に加えた・戦場に出したゲーム数
    // 最初の手札の Gaea's Will（なし・ライブラリーにも残る・全部手札）で分けたストーム
    const GW_KEYS = ['none', 'some', 'all'];
    const stormGW = Object.fromEntries(GW_KEYS.map(k => [k, { games: 0, agg: Array.from({ length: turns }, () => Object.assign({ can: 0, sum: 0 }, Object.fromEntries(SK.map(k => [k, 0])))) }]));
    const curveAgg = {}; // カード名 → { ok, mana, color, miss: {色: 回数}, cyc, either }
    const cycledAgg = {}; // カード名 → サイクリングした回数
    const viaAgg = {};
    const hasteAgg = {}; // 目標のクリーチャー → 出たターンに速攻で攻撃した（そのターンまでの）回数
    const lostAgg = Array(turns).fill(0);
    const accessAgg = Array(turns).fill(0);
    const mullAgg = [0, 0, 0];
    let early2N = 0; // 7枚・6枚・5枚でキープした回数 // 目標のクリーチャーに届く手段を手札に持った（そのターンまでの）回数 // Summoner's Pact を払えずに負けた    // カード名 → 手段 → ターンごとの「そのターンまでに、その手段で最初に唱えた」回数 // カード名 → 唱えたターン r → ターン t → 行動の合計
    const names = Object.fromEntries(NT.map(k => [k, {}])); // 種類 → カード名 → ターンごとの「戦場にある」回数
    const keys = new Set(keyNames);
    for (let n = 0; n < iters; n++) {
      const r = playGame(deck, onPlay, turns, rng, onPlay && n < (deck.traceN || 0), !!audit && n < deck.auditN, n < (deck.logN || 0));
      if (r.trace) traces.push(r.trace);
      if (r.log) logs.push(r.log);
      if (r.audit) {
        audit.games++; if (r.audit.over7) audit.over7++;
        const seen = new Set();
        r.audit.issues.forEach(x => {
          const k = x.kind + '|' + x.msg; if (seen.has(k)) return; seen.add(k); // 同じゲームの同じ指摘は1回だけ数える
          audit.counts[x.kind] = (audit.counts[x.kind] || 0) + 1;
          const ex = audit.examples[x.kind] = audit.examples[x.kind] || [];
          if (ex.length < 8) ex.push({ game: n, onPlay, t: x.t, msg: x.msg, cast: x.cast });
        });
      }
      r.mana.forEach((m, t) => { sum[t] += m; for (let k = 0; k <= Math.min(11, m); k++) ge[t][k]++; });
      r.unused.forEach((m, t) => { unused[t] += m; });
      r.idle.forEach((x, t) => { if (x) idle[t]++; });
      r.held.forEach((x, t) => { if (x) held[t]++; });
      r.inHand.forEach((x, t) => { if (x) inHand[t]++; });
      r.board.forEach((b, t) => { BK.forEach(k => { board[t][k] += b[k]; }); if (b.creatures >= 3) wide[t]++; });
      r.combo.forEach((x, t) => { if (x) combo[t]++; });
      r.names.forEach((nm, t) => NT.forEach(k => nm[k].forEach(n => { (names[k][n] = names[k][n] || Array(turns).fill(0))[t]++; })));
      r.lands.forEach((l, t) => { landsAgg[t].n += l.n; landsAgg[t].basic += l.basic; AK.forEach(k => { landsAgg[t].alt[k] += l.alt[k]; }); });
      r.acts.forEach((a, t) => EK.forEach(k => { actsAgg[t][k] += a[k]; }));
      r.sacable.forEach((n, t) => { sacAgg[t] += n; });
      r.oppGy.forEach((n, t) => { oppGyAgg[t] += n; });
      r.oppCast.forEach((n, t) => { oppCastAgg[t] += n; });
      r.bargainOk.forEach((ok, t) => { if (ok) bargainAgg[t]++; });
      for (const [name, n] of Object.entries(r.bargained)) bargainedAgg[name] = (bargainedAgg[name] || 0) + n;
      r.spells.forEach((n, t) => { spellsAgg[t] += n; SK.forEach(k => { if (n >= k) spellsGe[t][k]++; }); });
      r.storm.forEach((v, t) => { if (v == null) return; const o = stormAgg[t]; o.can++; o.sum += v; SK.forEach(k => { if (v >= k) o[k]++; }); });
      (r.breach || []).forEach((v, t) => { if (v) breachAgg[t]++; });
      r.compHand.forEach((v, t) => { if (v) compHandAgg[t]++; });
      r.compBf.forEach((v, t) => { if (v) compBfAgg[t]++; });
      if (deck.gwNames && deck.gwNames.length) {
        const side = stormGW[r.gwHand];
        side.games++;
        r.storm.forEach((v, t) => { if (v == null) return; const o = side.agg[t]; o.can++; o.sum += v; SK.forEach(k => { if (v >= k) o[k]++; }); });
      }
      r.selfTime.forEach((m, t) => Object.entries(m).forEach(([name, n]) => {
        const o = selfTimeAgg[name] = selfTimeAgg[name] || { sus: Array(turns).fill(0), left: Array(turns).fill(0) };
        o.sus[t]++; o.left[t] += n;
      }));
      r.colorMana.forEach((a, t) => CK.forEach(k => { cmAgg[t][k] += a[k]; }));
      for (const [name, ok] of Object.entries(r.cycOk || {})) {
        const o = curveAgg[name] = curveAgg[name] || { ok: 0, alt: 0, mana: 0, color: 0, miss: {}, cyc: 0, either: 0 };
        if (ok) o.cyc = (o.cyc || 0) + 1;
        if (ok || (r.curve[name] && r.curve[name].ok)) o.either = (o.either || 0) + 1;
      }
      for (const [name, n] of Object.entries(r.cycled)) { cycledAgg[name] = (cycledAgg[name] || 0) + n; }
      for (const [name, t] of Object.entries(r.haste)) { const a = (hasteAgg[name] = hasteAgg[name] || Array(turns).fill(0)); for (let k = t - 1; k < turns; k++) a[k]++; }
      if (r.lost) for (let k = r.lost - 1; k < turns; k++) lostAgg[k]++;
      if (r.access) for (let k = r.access - 1; k < turns; k++) accessAgg[k]++;
      mullAgg[r.mull || 0]++;
      if (r.early2) early2N++;
      for (const [name, t] of Object.entries(r.cast)) {
        const v = r.via[name] || 'hard';
        const arr = ((viaAgg[name] = viaAgg[name] || {})[v] = viaAgg[name][v] || Array(turns).fill(0));
        for (let k = t - 1; k < turns; k++) arr[k]++;
      }
      for (const [name, x] of Object.entries(r.curve)) {
        const o = curveAgg[name] = curveAgg[name] || { ok: 0, alt: 0, mana: 0, color: 0, miss: {}, cyc: 0, either: 0 };
        o.n = (o.n || 0) + 1;
        if (x.ok) { o.ok++; if (x.alt) o.alt++; } else if (x.why === 'mana') o.mana++; else { o.color++; x.miss.forEach(col => { o.miss[col] = (o.miss[col] || 0) + 1; }); }
      }
      for (const [name, x] of Object.entries(r.rm)) for (const [t, b] of Object.entries(x.by)) {
        const key = `${x.r}-${t}`, o = ((rmAgg[name] = rmAgg[name] || {})[key] = rmAgg[name][key] || Object.fromEntries(EK.map(k => [k, 0])));
        EK.forEach(k => { o[k] += b[k]; });
      }
      r.groups.forEach((gr, t) => Object.entries(gr).forEach(([k, v]) => { (groupsAgg[k] = groupsAgg[k] || Array(turns).fill(0)); if (v) groupsAgg[k][t]++; }));
      for (const [name, t] of Object.entries(r.seen)) {
        (seenBy[name] = seenBy[name] || Array(turns).fill(0));
        for (let k = t - 1; k < turns; k++) seenBy[name][k]++;
      }
      let firstKey = Infinity;
      for (const [name, t] of Object.entries(r.cast)) {
        (castBy[name] = castBy[name] || Array(turns).fill(0));
        for (let k = t - 1; k < turns; k++) castBy[name][k]++;
        if (keys.has(name)) firstKey = Math.min(firstKey, t);
      }
      for (let k = firstKey - 1; k < turns; k++) if (k >= 0) keyBy[k]++;
    }
    const f = a => a.map(x => x / iters);
    return {
      avg: f(sum), ge: ge.map(f), unused: f(unused), idle: f(idle), held: f(held), inHand: f(inHand), keyBy: f(keyBy),
      castBy: Object.fromEntries(Object.entries(castBy).map(([k, v]) => [k, f(v)])),
      seenBy: Object.fromEntries(Object.entries(seenBy).map(([k, v]) => [k, f(v)])),
      board: board.map(b => Object.fromEntries(BK.map(k => [k, b[k] / iters]))),
      wide: f(wide), combo: f(combo),
      // 種類ごとに、そのターンに戦場に1枚以上ある確率（カード名・トークンは「P/T トークン（出したカード）」）
      names: Object.fromEntries(NT.map(k => [k, Object.fromEntries(Object.entries(names[k]).map(([n, v]) => [n, f(v)]))])),
      // 土地の平均枚数・基本土地の枚数と、Blood Moon／Damping Sphere／Back to Basics／土地1枚破壊のときの出せるマナ
      lands: landsAgg.map(l => ({ n: l.n / iters, basic: l.basic / iters, alt: Object.fromEntries(AK.map(k => [k, l.alt[k] / iters])) })),
      // 対策札のグループを、そのターンまでに手札に持って唱えられる率
      groups: Object.fromEntries(Object.entries(groupsAgg).map(([k, v]) => [k, f(v)])),
      // そのターンに行った行動の平均回数（フェッチ・呪文や能力でのサーチ・ドロー枚数・ライフ回復・追加ターン）
      acts: actsAgg.map(a => Object.fromEntries(EK.map(k => [k, a[k] / iters]))),
      // 自分で時間カウンターを減らせる待機カード: 待機中だった率と、待機中のときの残りの時間カウンター（＝出すのに必要な生け贄の数）の平均
      selfTime: Object.fromEntries(Object.entries(selfTimeAgg).map(([n, o]) => [n, { kind: (deck.cards.find(c => c.name === n) || {}).selfTime, suspended: f(o.suspended || o.sus), need: o.left.map((v, t) => o.sus[t] ? v / o.sus[t] : null) }])),
      oppGy: f(oppGyAgg), // 相手の墓地に送ったカードの枚数（そのターンまでの累計の平均）
      oppCast: f(oppCastAgg), // 相手が唱えた呪文の数（環境の平均。そのターンまでの累計）
      // そのターンに唱えた呪文の数（儀式・Lotus Petal・タダで唱えたものを含む）の平均と、N回以上唱えた率
      spells: { avg: f(spellsAgg), ge: spellsGe.map(o => Object.fromEntries(SK.map(k => [k, o[k] / iters]))) },
      // ストームのカードをそのターンの最後に撃てた率（can）、撃ったときのストームの平均（avg）、ストームが N 以上になった率（ゲーム全体に対して）
      storm: stormAgg.map(o => Object.assign({ can: o.can / iters, avg: o.can ? o.sum / o.can : null }, Object.fromEntries(SK.map(k => [k, o[k] / iters])))),
      // Underworld Breach のループ（Brain Freeze＋Black Lotus など）が成立した率（Breach 入りのストームのデッキだけ）
      breachLoop: deck.hasBreach ? breachAgg.map(n => n / iters) : null,
      // 相棒: そのターンの終わりまでに手札に加えていた率（hand）と、戦場にいた率（bf）
      companion: deck.companion ? { name: deck.companion.name, hand: compHandAgg.map(n => n / iters), bf: compBfAgg.map(n => n / iters) } : null,
      // 最初の手札の Gaea's Will で分けたストーム（率はそれぞれのゲームの数に対して）。groups の key: none なし・some 素引きしたがライブラリーにも残る・all 全部素引き（探せない）。
      // some は2枚以上入れているときだけ。share: 全体のうちそのゲームの割合、games: ゲーム数
      stormGW: deck.gwNames && deck.gwNames.length ? {
        names: deck.gwNames, copies: deck.gwCopies,
        groups: GW_KEYS.filter(k => k !== 'some' || deck.gwCopies > 1).map(k => {
          const o = stormGW[k], n = o.games;
          return { key: k, games: n, share: n / iters,
            rows: o.agg.map(a => Object.assign({ can: n ? a.can / n : null, avg: a.can ? a.sum / a.can : null }, Object.fromEntries(SK.map(q => [q, n ? a[q] / n : null])))) };
        }) } : null,
      sacable: f(sacAgg), // 生け贄にできるパーマネント（土地・クリーチャー・アーティファクト）の平均
      // 色ごとに出せるマナの平均（その色だけを出すとしたとき）
      colorMana: cmAgg.map(a => Object.fromEntries(CK.map(k => [k, a[k] / iters]))),
      // カーブどおり（MVと同じターン）にコストを払えた率と、払えなかった理由（マナ不足・色不足と足りない色）
      // 目標のクリーチャー（Primeval Titan など）を唱えた率・出たターンに速攻で攻撃した率、Summoner's Pact を払えずに負けた率
      goal: [...new Set(deck.cards.filter(c => c.goal).map(c => c.name))].map(n => ({ name: n, cast: f(castBy[n] || Array(turns).fill(0)), haste: f(hasteAgg[n] || Array(turns).fill(0)) })),
      pactLost: f(lostAgg),
      traces,
      logs, // 確認用のゲームログ（opts.log ゲーム分。先手・後手それぞれ）。formatLog で読める文にする
      audit, // 確認用の監査（opts.audit ゲーム分）: 起きてはいけないことの種類ごとの件数と例。over7 はターンの終わりに手札が8枚以上あったゲーム数
      goalAccess: f(accessAgg),
      mull: f(mullAgg), // 7枚・6枚・5枚でキープした率
      // 土地をサイクリングした回数（1ゲームあたり）: Triome などの余った土地・Ash Barrens の基本土地サイクリング
      // 協約（2026-12-07 合意）: 協約前提かはカードだけでは決められないので、協約に使える手段と、協約できる状態だった率だけ出す
      bargain: deck.cards.some(c => c.bargain || (c.tutorCast && c.tutorCast.bargain)) ? {
        cards: [...new Set(deck.cards.filter(c => c.bargain || (c.tutorCast && c.tutorCast.bargain)).map(c => c.name))],
        fodder: Object.entries(deck.cards.filter(c => c.bargainFodder).reduce((o, c) => { o[c.name] = (o[c.name] || 0) + 1; return o; }, {})).map(([name, qty]) => ({ name, qty })),
        ok: bargainAgg.map(v => v / iters),
        used: Object.fromEntries(Object.entries(bargainedAgg).map(([k, v]) => [k, v / iters]))
      } : null,
      landCycled: Object.fromEntries([...new Set(deck.cards.filter(c => c.land && c.landCyc).map(c => c.name))].map(n => [n, (cycledAgg[n] || 0) / iters])),
      early2: early2N / iters, // 2ターン目までに何か動けた率
      early: deck.cards.filter(c => !c.land && (c.cmc <= 2 && !c.noCost || c.leyline)).length, // 2ターン目までに使える土地以外のカードの枚数
      // 待機を持つカード・マナ・コストを持たないカードを、そのターンまでに唱えた率と手段の内訳（hard: 普通に、alt: 代替コスト、suspend: 待機、cascade: 続唱）
      suspend: deck.cards.filter((c, i, a) => (c.susp || c.noCost) && a.findIndex(x => x.name === c.name) === i).map(c => ({
        name: c.name, qty: deck.cards.filter(x => x.name === c.name).length, n: c.susp ? c.susp.n : null, noCost: c.noCost,
        via: Object.fromEntries(Object.entries(viaAgg[c.name] || {}).map(([k, v]) => [k, f(v)]))
      })),
      curve: (deck.curveCards || []).map(({ c, t, qty }) => {
        const o = curveAgg[c.name] || { ok: 0, alt: 0, mana: 0, color: 0, miss: {} };
        const n = o.n || 0, d = n || 1; // n: そのターンに手札に持っていた（またはもう唱えた）ゲームの数
        return { name: c.name, mv: Math.round(c.cmc), t, qty, n: n / iters, alts: (c.alts || []).map(a => a.kind),
          cyc: c.cyc ? { t: Math.max(1, Math.min(turns, c.cyc.mv)), land: !!c.cyc.spec, ok: (o.cyc || 0) / iters, either: (o.either || 0) / iters, used: (cycledAgg[c.name] || 0) / iters } : null,
          ok: n ? o.ok / d : null, alt: o.alt / d, mana: o.mana / d, color: o.color / d,
          miss: Object.fromEntries(Object.entries(o.miss).map(([k, v]) => [k, v / d])) };
      }),
      // 自分で除去できるカードの行動: カード名 → [{ r: 唱えたターン, t: 行動したターン, 行動の平均回数 }]
      rmActs: Object.fromEntries(Object.entries(rmAgg).map(([n, m]) => [n, Object.entries(m).map(([key, o]) => {
        const [r, t] = key.split('-').map(Number);
        return Object.assign({ r, t }, Object.fromEntries(EK.map(k => [k, o[k] / iters])));
      })]))
    };
  }

  /**
   * 一人回し
   * entries: [{qty, card, cat}]（メインデッキ。cat は大カテゴリ）
   * opts.keys: 主力カード名の配列（なければ大カテゴリが勝ち手段・コンボ/展開のカード）
   * 戻り値: { play, draw, keyNames, autoKey, hasDisrupt, enablers, ... }
   *   play/draw.avg[t-1]      = tターン目に出せるマナの平均
   *   play/draw.ge[t-1][k]    = tターン目に k マナ以上出せる確率
   *   play/draw.castBy[name]  = tターン目までにそのカードを唱えられた確率
   *   play/draw.seenBy[name]  = tターン目までにそのカードを手札に持っていた確率
   *   play/draw.keyBy         = tターン目までに主力のどれかを唱えられた確率
   *   play/draw.idle          = 何も唱えられず、妨害も構えられなかった確率
   *   play/draw.unused        = 使い残したマナの平均（妨害を構えたターンは0）
   *   play/draw.held          = 妨害を構えられた確率
   *   play/draw.inHand        = ターン終了時に妨害を手札に持っていた確率
   */
  const PERM_RE = /\b(Artifact|Creature|Enchantment|Planeswalker|Battle)\b/;
  // 相棒（2027-01-01）: サイドボードの相棒のカードのうち、メインデッキ（開始時のデッキ）が相棒の条件を満たしているもの。
  // 戻り値 { card, name, ok, why }。ok: true 満たす・false 満たさない・null 条件を読めない。相棒のカードがなければ null
  const COMP_TYPES = ['Artifact', 'Creature', 'Enchantment', 'Instant', 'Sorcery', 'Planeswalker', 'Battle', 'Kindred', 'Tribal'];
  const ACT_KW = /^(Equip|Cycling|\w+cycling|Ninjutsu|Crew|Reconfigure|Level up|Outlast|Scavenge|Unearth|Embalm|Eternalize|Transmute|Channel|Fortify|Boast|Forecast|Transfigure|Craft)$/i;
  function companionOf(main, side) {
    const cands = (side || []).filter(e => e.card && e.qty > 0 && /(^|\n)Companion —/.test(norm(e.card.oracle)));
    if (!cands.length) return null;
    const ms = (main || []).filter(e => e.card && e.qty > 0), cs = ms.map(e => e.card);
    const nonland = cs.filter(c => !isLandCard(c));
    const mv = c => Math.round(c.cmc || 0);
    const check = card => {
      const t = (norm(card.oracle).match(/Companion — ([^\n(]*)/) || [])[1] || '';
      let m;
      if (/Each permanent card in your starting deck has mana value 2 or less/i.test(t)) return cs.filter(c => PERM_RE.test(frontType(c)) || isLandCard(c)).every(c => mv(c) <= 2) ? null : 'マナ総量3以上のパーマネント・カードがある';
      if (/No card in your starting deck has more than one of the same mana symbol/i.test(t)) return cs.every(c => { const sy = String(c.manaCost || '').split('//')[0].match(/\{[^}]+\}/g) || []; return new Set(sy).size === sy.length; }) ? null : '同じマナ・シンボルが2つ以上あるカードがある';
      if (/Each permanent card in your starting deck has an activated ability/i.test(t)) return cs.filter(c => PERM_RE.test(frontType(c)) || isLandCard(c)).every(c => /(^|\n)[^"\n]*(\{[^}]+\}|Sacrifice|Pay|Discard|Exile|Remove|Tap)[^"\n:]*:/.test(norm(c.oracle)) || (c.keywords || []).some(k => ACT_KW.test(k))) ? null : '起動型能力のないパーマネント・カードがある';
      if ((m = t.match(/Each creature card in your starting deck is an? (.+?) card/i))) { const ts = m[1].split(/,\s*(?:or\s+)?|\s+or\s+/).map(x => x.trim()).filter(Boolean); return cs.filter(c => /\bCreature\b/.test(frontType(c))).every(c => ts.some(x => new RegExp(`\\b${x}\\b`).test(frontType(c)))) ? null : `${ts.join('・')}でないクリーチャー・カードがある`; }
      if (/at least twenty cards more than the minimum deck size/i.test(t)) return ms.reduce((a, e) => a + e.qty, 0) >= 80 ? null : 'メインデッキが80枚未満';
      if (/Each nonland card in your starting deck has a different name/i.test(t)) return ms.filter(e => !isLandCard(e.card)).every(e => e.qty === 1) ? null : '2枚以上入っている土地でないカードがある';
      if (/only cards with odd mana values and land cards/i.test(t)) return nonland.every(c => mv(c) % 2 === 1) ? null : 'マナ総量が偶数の土地でないカードがある';
      if (/Each nonland card in your starting deck shares a card type/i.test(t)) return COMP_TYPES.some(x => nonland.every(c => new RegExp(`\\b${x}\\b`).test(frontType(c)))) ? null : '土地でないカードに共通のカード・タイプがない';
      if (/only cards with mana value 3 or greater and land cards/i.test(t)) return nonland.every(c => mv(c) >= 3) ? null : 'マナ総量2以下の土地でないカードがある';
      if (/only cards with even mana values/i.test(t)) return cs.every(c => mv(c) % 2 === 0) ? null : 'マナ総量が奇数のカードがある';
      return undefined; // 読めない条件
    };
    const res = cands.map(e => { const why = check(e.card); return { card: e.card, name: e.card.name, ok: why === undefined ? null : !why, why: why || null }; });
    return res.find(x => x.ok === true) || res.find(x => x.ok === null) || res[0];
  }
  function simulate(entries, opts = {}) {
    const turns = opts.turns || 6, iters = opts.iters || 2000;
    const keyNames = (opts.keys || []).slice();
    const autoKey = false;
    const deck = prepare(entries, keyNames);
    deck.combos = opts.combos || []; // [{ name, pieces: [[カード名…], …] }]
    // 登録したコンボのパーツになっているストームのカード（Cycle Storm の Reaping the Graves）は、勝ち手段と同じく撃てばいくつかを出す
    const comboNames = new Set(deck.combos.flatMap(cb => cb.pieces.flat()).map(n => String(n).toLowerCase()));
    deck.cards.forEach(c => { if (c.storm && !c.stormRole && comboNames.has(String(c.name).toLowerCase())) c.stormRole = 'combo'; });
    // 条件つきのストームのカード: パンプ・ブロックできなくする（ストーム以外のクリーチャーが8枚以上なら勝ち手段）、増殖（毒カウンターを与えるカードがあればコンボのパーツ）
    const creatureN = deck.cards.filter(c => c.creature && !c.storm).length;
    const poison = deck.cards.some(c => !c.storm && /\bpoison counters?\b|\binfect\b|\btoxic \d/i.test(frontOracle(c.card)));
    deck.cards.forEach(c => {
      if (c.stormRole || !c.stormCond) return;
      if (c.stormCond === 'creatures' && creatureN >= 8) c.stormRole = 'finish';
      if (c.stormCond === 'poison' && poison) c.stormRole = 'combo';
    });
    // ブロックできなくするストームのカード（Ground Rift）: 効くのは相手のブロッカーの数まで（注記用）
    deck.stormNoBlock = [...new Set(deck.cards.filter(c => c.stormRole && /\bcan't block\b/i.test(frontOracle(c.card))).map(c => c.name))];
    // ストームで勝つデッキ（勝ち手段・始動役・エンジンのストームのカードがある）は、儀式・サーチ・唱え直しを決めに行くターンまで溜める
    // サイドボードの勝ち手段・エンジンのストームのカード（Wish で持ってくる）
    const wishOk = (w, x) => w === 'any' || w === 'pick2' || (w === 'noncreature' ? !x.creature : new RegExp(`\\b${w}\\b`, 'i').test(frontType(x.card)));
    const side = (opts.side || []).filter(e => e.card && e.qty > 0);
    const sidePrep = side.length ? prepare(side.map(e => ({ qty: 1, card: e.card, cat: 'x' })), []).cards : [];
    const sideCards = sidePrep.filter(x => x.stormRole === 'finish' || x.stormRole === 'engine');
    deck.sideShots = deck.cards.some(c => c.wish) ? sideCards.filter(x => deck.cards.some(c => c.wish && wishOk(c.wish, x))) : [];
    // Extrapolate the Impossible（pick2）: サイドの勝ち手段に加えて、交換でタダで唱えるサーチ（Beseech the Mirror）も見せられる。違う名前が2枚そろえば使える
    deck.sideTutors = deck.cards.some(c => c.wish === 'pick2') ? sidePrep.filter(x => x.tutorCast) : [];
    deck.pick2Ok = new Set([...deck.sideShots, ...deck.sideTutors].map(x => x.name)).size >= 2;
    deck.wishOk = wishOk;
    // 相棒（opts.companion: カード）。手札に加えたあとは普通のカードとして扱う。Lurrus は墓地のマナ総量2以下のパーマネントを唱え直す
    deck.companion = opts.companion ? prepare([{ qty: 1, card: opts.companion, cat: 'x' }], []).cards[0] : null;
    if (deck.companion) deck.companion.lurrus = /Once during each of your turns, you may cast a permanent spell with mana value 2 or less from your graveyard/i.test(norm(opts.companion.oracle));
    deck.stormDeck = deck.cards.some(c => STORM_SHOT.includes(c.stormRole)) || deck.sideShots.length > 0;
    deck.cards.forEach(c => { c.stormHold = deck.stormDeck && !c.land && !!((c.fast && c.fast.hand) || c.tutorCast || c.tutorHand || (c.recast && !c.noCost) || c.manaNeutral || c.tide || c.untapLands || c.jeska || c.adNaus || c.wheel || c.breach || c.tutorFind || c.gifts || (c.wish && (c.wish === 'pick2' ? deck.pick2Ok : deck.sideShots.length))); });
    deck.hasBreach = deck.stormDeck && deck.cards.some(c => c.breach);
    // 墓地から唱え直すカード（Gaea's Will）を素引きした手札かどうかで、ストームの結果を分けて出す
    deck.gwNames = deck.stormDeck ? [...new Set(deck.cards.filter(c => c.recast && c.noCost).map(c => c.name))] : [];
    deck.gwCopies = deck.cards.filter(c => deck.gwNames.includes(c.name)).length; // デッキに入っている枚数（全部が最初の手札にあればライブラリーから探せない）
    // 相手が唱える呪文の数（環境の平均。{ play: [1〜6T], draw: [...] }）と対戦相手の人数。Deep-Sea Kraken 型の待機に使う
    deck.oppSpells = opts.oppSpells || null;
    deck.opponents = opts.opponents || 1;
    deck.groups = opts.groups || {};
    deck.traceN = opts.trace || 0;
    deck.auditN = opts.audit || 0;
    deck.logN = opts.log || 0;
    // 既定でマリガンする。ただし2ターン目までに使えるカードがデッキに1枚もない（重いカードだけの）デッキには、基準を当てはめない
    const pipN = cost => cost ? cost.generic + Object.values(cost.pips || {}).reduce((a, b) => a + b, 0) : 99;
    const early = deck.cards.some(c => !c.land && ((!c.noCost && c.cmc <= 2) || (c.fast && c.fast.hand) || (c.alts || []).some(o => o.pitch || pipN(o.cost) <= 2) ||
      (c.susp && pipN(c.susp.cost) <= 2) || (c.cyc && c.cyc.mv <= 2)));
    // マリガン: opts.mulligan が true のときだけキープ基準でマリガンする（既定はノーマリガン）。opts.forceMull: 必ずその回数マリガンする
    deck.mulligan = opts.mulligan === true && early;
    deck.mullSkipped = opts.mulligan === true && !early;
    deck.forceMull = opts.forceMull || 0;  // { グループ名: [カード名…] }（対策札をそのターンに唱えられる率を見る）
    if (deck.cards.length < 8) return null; // 土地のないデッキ（Belcher・Oops! All Spells）も回す（Mox・儀式・Petal でマナを出す）
    // カーブどおりに唱えられるかを見るカード（土地以外・MV1以上。名前ごとに1枚。MV7以上は最後のターンで見る）
    const seenCurve = new Set();
    deck.curveCards = deck.cards.filter(c => !c.land && Math.round(c.cmc) >= 1 && !seenCurve.has(c.name) && seenCurve.add(c.name))
      .map(c => ({ c, t: Math.min(turns, Math.round(c.cmc)), ct: c.cyc ? Math.max(1, Math.min(turns, c.cyc.mv)) : null, qty: deck.cards.filter(x => x.name === c.name).length }));
    // 乱数はデッキから決める（同じデッキなら同じ結果）。opts.seed で別の乱数にずらせる（一人回しの例の「別のゲームを見る」など）
    const seed = (hashStr(entries.filter(e => e.card).map(e => e.qty + e.card.name).sort().join('|') + '#' + keyNames.join('|')) + (opts.seed || 0)) >>> 0;
    deck.mullSamples = [];
    const play = run(deck, true, turns, iters, seed, keyNames);
    play.mullSamples = deck.mullSamples;
    deck.mullSamples = null;
    // 待機カードへのアクセス手段（続唱・時間カウンターを取り除く・手札からタダで唱えさせる）
    const uniqNames = pred => [...new Set(deck.cards.filter(pred).map(c => c.name))];
    const access = { cascade: uniqNames(c => c.cascade), discover: uniqNames(c => c.discover), tutor: uniqNames(c => c.tutorCast), time: uniqNames(c => c.enabler === 'time'), free: uniqNames(c => c.enabler === 'free') };
    const draw = run(deck, false, turns, iters, seed + 1, keyNames);
    const tron = deck.tronTypes.length >= 2;
    const accel = deck.lands.some(l => l.p.base >= 2 || l.p.tron || l.p.count || (l.p.cond && l.p.cond.amt >= 2));
    const hasDisrupt = deck.cards.some(c => c.disrupt);
    // サーチ・ライブラリー操作・マナ加速のカードを1種類ずつ抜いたとき、4ターン目までに主力を唱えられる率がどう変わるか
    const T = Math.min(4, turns);
    const enablerNames = keyNames.length && opts.enablers === true
      ? [...new Set(deck.cards.filter(c => !c.land && !c.key && (c.search || c.dig || c.rock)).map(c => c.name))].slice(0, 5) : [];
    const enablers = enablerNames.map(name => {
      const blank = { name: '-', land: false, p: null, search: null, dig: null, rock: null, cost: GENERIC(0), cmc: 0, disrupt: false, key: false };
      const d2 = Object.assign({}, deck, { cards: deck.cards.map(c => c.name === name ? blank : c) });
      const r = run(d2, true, turns, Math.round(iters * 0.3), seed + 7, keyNames);
      const qty = deck.cards.filter(c => c.name === name).length;
      return { name, qty, without: r.keyBy[T - 1] };
    });
    const keyCmc = Object.fromEntries(keyNames.map(n => { const c = deck.cards.find(x => x.name === n); return [n, c ? c.cmc : 0]; }));
    const hasStorm = deck.stormDeck;
    // 墓地を使い切るデッキ（Bazaar of Baghdad・発掘）は、墓地をカード単位で覚えていない今の一人回しではまともに回せない（2026-12-08 合意: 画面に注記）
    // Bazaar of Baghdad があるか、発掘を持つクリーチャーが4枚以上（Life from the Loam だけの Lands などは含めない。2026-12-08）
    const gyEngine = deck.cards.some(c => c.name === 'Bazaar of Baghdad') || deck.cards.filter(c => /\bDredge \d/.test(frontOracle(c.card)) && /\bCreature\b/.test(frontType(c.card))).length >= 4;
    return { turns, iters, play, draw, tron, accel, hasDisrupt, hasStorm, gyEngine, stormNoBlock: deck.stormNoBlock, oppSpells: deck.oppSpells, keyNames, keyCmc, autoKey, keyTurn: T, enablers, access, mulligan: deck.mulligan, mullSkipped: deck.mullSkipped };
  }

  // カードが行う行動（行動干渉が効くもの）: fetch / search / draw / life / extra の配列
  function actionKinds(card) {
    if (isLandCard(card)) return landProfile(card).fetch ? ['fetch'] : [];
    const sp = searchSpec(card), a = actsOf(card, !!sp), pa = plusActsOf(card);
    [pa, ...a.cond].forEach(x => { if (x) ['search', 'draw', 'life', 'extra'].forEach(k => { a[k] += x[k]; }); });
    return [...(sp || a.search ? ['search'] : []), ...['draw', 'life', 'extra'].filter(k => a[k])];
  }
  // ---------- ゲームログを読める文にする（確認用。C・D で使う） ----------
  // 1ターン1行: 「3T: 引く Island ｜ Brainstorm で引く A, B, C ｜ 戻す: D, E ｜ 土地 Volcanic Island ｜ 唱える Brainstorm → Lightning Bolt ｜ マナ 3（残り 0）｜ 手札 5」
  function formatLog(log) {
    const lines = [];
    lines.push(`${log.mull ? `マリガン ${log.mull} 回、` : ''}初手: ${log.hand.join(', ')}`);
    for (const t of log.turns) {
      const parts = [];
      t.draws.forEach(d => parts.push(d.by === '相棒' ? `相棒を手札に加える（{3}） ${d.names.join(', ')}` : `${d.by === 'ドロー' || !d.by ? '引く' : d.by === '誘発' || d.by === 'サイクリング' ? d.by + 'で引く' : d.by + ' で引く'} ${d.names.join(', ')}`));
      if (t.lands.length) parts.push(`土地 ${t.lands.join(', ')}`);
      if (t.cast.length) parts.push(`唱える ${t.cast.join(' → ')}`);
      const outs = {};
      t.out.forEach(x => { const [k, v] = x.split(': '); (outs[k] = outs[k] || []).push(v); });
      Object.entries(outs).forEach(([k, v]) => parts.push(`${k}: ${v.join(', ')}`));
      parts.push(`マナ ${t.mana}（残り ${t.left}${t.held ? '・妨害を構える' : ''}）`);
      if (t.spells > 1) parts.push(`呪文 ${t.spells} 回`);
      if (t.storm != null) parts.push(`ストームの見積もり ${t.storm}`);
      parts.push(`手札 ${t.hand}・土地 ${t.landsOut}`);
      lines.push(`${t.t}T: ` + parts.join(' ｜ '));
    }
    return lines;
  }

  // ---------- 読み取り表（確認用。2026-12-07 合意の「一人回しの精査」B） ----------
  // カードごとに、一人回しがどう読んだか（reads）と、一人回しで扱う種類の効果が書かれているのに対応する読み取りがない文（unread）を返す。
  // unread は「読み落としの候補」で、一人回しで扱わなくてよい効果も混じる（人が効果文と突き合わせて判断する）
  const READ_KINDS = [
    // [種類, 効果文の正規表現, その種類を読んだとみなす読み取り]
    ['引く', /\bdraws? (a|an|one|two|three|four|five|six|seven|x|\d+|that many|cards)\b|\bdraw cards\b/i,
      i => (i.dig && (i.dig.draw || i.dig.dig || i.dig.impulse)) || (i.trigs || []).some(t => t.draw) || i.riddler || i.cyc || i.landCyc || i.wheel || i.adNaus || i.necro || i.plusActs || i.jeska],
    ['戻す・捨てる', /\bput (a|one|two|three|four|that many|x) cards? from your hand\b|\bdiscard (a|one|two|three|x|that many|your hand)\b/i,
      i => (i.dig && (i.dig.putBack || i.dig.discard)) || (i.trigs || []).some(t => t.discard) || i.led || i.moxD || i.wheel || (i.alts || []).some(a => a.discard) || i.cyc || i.landCyc],
    ['サーチ', /\bsearch your library\b/i,
      i => (i.p && i.p.saga) || i.search || i.tutorFind || i.tutorHand || i.tutorCast || i.pact || i.gsz || i.transmute || i.wish || i.gifts || i.landCyc || (i.p && i.p.fetch) || i.scapeshift],
    ['墓地から', /\b(return|put|cast|play)s?\b[^.]*\bfrom (your|a) graveyard\b|\bfrom your graveyard (to|onto)\b|\bescape\b|\bflashback\b|\bunearth\b|\bretrace\b|\bjump-start\b/i,
      i => i.recast || i.breach || i.flashback || i.oppGy],
    ['戦場に出す', /\bput[^.]*\bonto the battlefield\b/i,
      i => (i.p && i.p.saga) || i.moxD || (i.search && i.search.dest === 'battlefield') || (i.perm && (i.perm.putLand || i.perm.digLand)) || i.cascade || i.discover || i.tutorCast || i.leyline || i.gsz || i.mdfc || (i.p && i.p.fetch) || i.scapeshift || i.landCyc],
    ['マナ', /\badd (\{|one mana|two mana|three mana|an amount|x mana|mana)|\btreasure\b/i,
      i => i.land || i.rock || (i.fast && (i.fast.hand || i.fast.treasure || i.fast.combat)) || i.jeska || (i.bargain && i.bargain.mana) || i.tide || i.led || i.manaNeutral],
    ['トークン', /\bcreate\b[^.]*\btokens?\b/i,
      i => (i.p && i.p.saga) || i.perm && ((i.perm.etbTokens || []).length || (i.perm.turnTokens || []).length) || (i.fast && (i.fast.treasure || i.fast.combat))],
    ['タダで唱える', /\bwithout paying (its|their) mana cost\b|\bcascade\b|\bdiscover \d|\bdiscover x\b/i,
      i => i.cascade || i.discover || i.tutorCast || i.noCost || i.susp || (i.alts || []).length || i.leyline],
    ['追加の土地', /\bplay (an|one|two) additional lands?\b|\badditional land\b/i,
      i => i.extraNow || (i.perm && i.perm.extraDrops)],
    ['アンタップ', /\buntap (target|up to|all|each|those|two|three|four|five)\b[^.]*\blands?\b/i,
      i => i.untapLands || (i.perm && (i.perm.landsUntapped || i.perm.amulet)) || i.tide],
    ['コピー', /\bcopy (it|that spell|target)|\bstorm\b/i,
      i => i.storm || i.stormRole],
    ['ライフ', /\byou gain (\d+|x|that much|life)\b|\bgain (\d+|x) life\b/i,
      i => (i.trigs || []).some(t => t.life) || i.impact],
  ];
  const readSentences = text => text.split(/\n|(?<=\.)\s+(?=[A-Z])/).map(x => x.trim()).filter(Boolean);
  function readsOf(i) {
    const r = [];
    const costStr = k => k ? (k.generic ? `{${k.generic}}` : '') + Object.entries(k.pips || {}).map(([c, n]) => `{${c}}`.repeat(n)).join('') : '';
    if (i.land && i.p) {
      const p = i.p;
      r.push(`土地 ${p.base}マナ [${(p.colors || []).join('')}]` + (p.tapped === 'yes' ? ' タップイン' : typeof p.tapped === 'object' ? ' 条件付きタップイン' : '')
        + (p.fetch ? ' フェッチ' : '') + (p.bounce ? ' バウンス' : '') + (p.tron ? ' トロン' : '') + (p.count ? ` ${p.count.type}の数` : '') + (p.cond ? ` 条件付き${p.cond.amt}マナ` : '')
        + (p.devotion ? ' 信心' : '') + (p.grant ? ` 土地を${p.grant.type}に` : '') + (p.wasteland ? ' 土地破壊' : '') + (p.etbMana ? ' 出たときマナ' : '') + (p.saga ? ' 英雄譚' : ''));
    } else r.push(`コスト ${costStr(i.cost) || '0'}`);
    if (i.mdfc) r.push(`裏が土地 ${i.mdfc.p.base}マナ`);
    if ((i.alts || []).length) r.push('代替コスト: ' + i.alts.map(a => a.kind || Object.keys(a).filter(k => a[k]).join('+')).join('・'));
    if ((i.selfRed || []).length) r.push('軽減: ' + i.selfRed.map(x => x.kind || x.per).join('・'));
    if (i.cyc) r.push('サイクリング');
    if (i.landCyc) r.push('土地サイクリング');
    if (i.dig) { const d = i.dig; r.push('引く ' + [d.draw ? `${d.draw}枚` : '', d.dig ? `上${d.dig}枚から` : '', d.putBack ? `${d.putBack.n}枚戻す` : '', d.discard ? `${d.discard}枚捨てる` : '', d.impulse ? `${d.impulse.n}枚めくる` : '', d.scry ? `占術${d.scry}` : ''].filter(Boolean).join(' ')); }
    if (i.search) r.push(`サーチ（${i.search.dest || '手札'}${i.search.n > 1 ? `・${i.search.n}枚` : ''}）`);
    if (i.rock) r.push(`マナ ${i.rock.amt}（${i.rock.creature ? 'クリーチャー' : 'パーマネント'}）`);
    if (i.fast && (i.fast.hand || i.fast.treasure || i.fast.combat)) r.push('即席マナ' + (i.fast.hand ? ` 手札から${i.fast.hand.amt || ''}` : '') + (i.fast.treasure ? ` 宝物${i.fast.treasure}` : '') + (i.fast.combat ? ` 戦闘で宝物${i.fast.combat}` : ''));
    if (i.perm) {
      const pm = i.perm, ks = [];
      if ((pm.etbTokens || []).length) ks.push('出たときトークン');
      if ((pm.turnTokens || []).length) ks.push('毎ターントークン');
      ['amulet', 'landsUntapped', 'extraDrops', 'putLand', 'digLand', 'landFx', 'necro'].forEach(k => { if (pm[k]) ks.push(k === 'landFx' ? `土地への効果(${pm.landFx})` : k); });
      if ((pm.reduce || []).length) ks.push('コスト軽減');
      if (ks.length) r.push('パーマネント: ' + ks.join('・'));
    }
    if ((i.trigs || []).length) r.push('誘発: ' + i.trigs.map(t => `${t.when}${t.draw ? ` 引く${t.draw}` : ''}${t.discard ? ` 捨てる${t.discard}` : ''}${t.life ? ` ライフ${t.life}` : ''}`).join('・'));
    const flags = ['tutorFind', 'tutorHand', 'hellbent', 'tutorCast', 'pact', 'gsz', 'transmute', 'wish', 'gifts', 'scapeshift', 'cascade', 'discover', 'susp', 'noCost', 'flashback', 'recast', 'breach', 'storm', 'stormRole', 'wheel', 'adNaus', 'necro', 'jeska', 'tide', 'led', 'leyline', 'extraNow', 'untapLands', 'bargain', 'disrupt', 'impact', 'ld', 'goal', 'selfMill', 'oppGy', 'enabler', 'endTurn', 'riddler', 'moxD', 'handAttack'];
    const on = flags.filter(k => i[k] && !(Array.isArray(i[k]) && !i[k].length)).map(k => k === 'stormRole' ? `stormRole=${i.stormRole}` : k);
    if (on.length) r.push('ほか: ' + on.join(' '));
    return r;
  }
  function readTable(entries) {
    const deck = prepare(entries, []);
    const seen = new Set(), out = [];
    for (const i of deck.cards) {
      if (seen.has(i.name)) continue;
      seen.add(i.name);
      const text = frontOracle(i.card) + (i.mdfc ? '' : '');
      const unread = [];
      for (const [kind, re, ok] of READ_KINDS) {
        const hits = readSentences(text).filter(x => re.test(x));
        if (hits.length && !ok(i)) unread.push({ kind, text: hits.join(' / ') });
      }
      out.push({ name: i.name, type: frontType(i.card), reads: readsOf(i), unread });
    }
    return out;
  }

  const api = { _test: { prepare: (...a) => prepare(...a), keepable: (...a) => keepable(...a) }, simulate, companionOf, readTable, formatLog, landProfile, landTargetOf, ldOf, searchSpec, digSpec, rockSpec, costOf, actionKinds, selfRemovalOf, altCostsOf, selfReduceOf, cyclingOf, keepRates };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.ManaSim = api;
})(typeof window !== 'undefined' ? window : globalThis);

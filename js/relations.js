/*
 * カード同士の関係（ウェブマップの線）
 * デッキのカードの効果文を読んで、サーチ・アクセスやシナジーの関係を返す。
 * ブラウザ（window.Relations）と Node.js（require）の両方から使う。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Relations = api;
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  // 線の種類（並び順は凡例の順）。directed=false は向きのない線
  const TYPES = [
    { id: 'search', label: 'サーチ・アクセス', color: '#4c9be8', directed: true },
    { id: 'cost', label: 'コスト軽減', color: '#e8a33c', directed: true },
    { id: 'mana', label: 'マナの噛み合い', color: '#3fb27f', directed: true },
    { id: 'token', label: 'トークンと生け贄', color: '#b072e0', directed: true },
    { id: 'trigger', label: '誘発の噛み合い', color: '#e0629a', directed: true },
    { id: 'energy', label: 'エネルギー', color: '#e6d340', directed: true },
    { id: 'graveyard', label: '墓地', color: '#8a8f9c', directed: true },
    { id: 'combo', label: 'コンボ', color: '#e5484d', directed: false }
  ];
  const TYPE_MAP = Object.fromEntries(TYPES.map(t => [t.id, t]));

  const BASIC_TYPES = ['Plains', 'Island', 'Swamp', 'Mountain', 'Forest'];
  const MAIN_TYPES = ['Creature', 'Land', 'Artifact', 'Enchantment', 'Instant', 'Sorcery', 'Planeswalker', 'Battle'];
  const COLOR_WORDS = { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' };
  const NUM = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7 };
  // 「broad」なつながり（クリーチャー全般など）は線が多くなりすぎるので、この数を超えたら代表的なカードだけ結ぶ
  const BROAD = 8;

  const norm = s => String(s || '').replace(/[’‘]/g, "'");
  const nameOf = c => norm(c.name);
  const frontName = c => nameOf(c).split(' // ')[0];
  // 注釈文を除いた効果文（両面は両方の面）
  const textOf = c => norm(c.oracle).replace(/\([^)]*\)/g, '');
  const typeOf = c => norm(c.typeLine);
  const frontTypeOf = c => typeOf(c).split('//')[0];
  const isType = (c, t) => new RegExp(`\\b${t}\\b`).test(frontTypeOf(c));
  const isLand = c => isType(c, 'Land');
  const isPermanent = c => /\b(Creature|Land|Artifact|Enchantment|Planeswalker|Battle)\b/.test(frontTypeOf(c));
  const kw = (c, k) => (c.keywords || []).some(x => x.toLowerCase() === k.toLowerCase()) || new RegExp(`(^|\\n)${k}\\b`, 'i').test(textOf(c));
  const colorsOf = c => {
    if (c.colors && c.colors.length) return c.colors;
    return [...new Set((String(c.manaCost || '').match(/\{([WUBRG])(?:\/[WUBRGP])?\}/g) || []).map(s => s[1]))];
  };
  // 自分の名前を「this」に置きかえた効果文（名前の参照と区別するため）
  // 自分の名前・伝説の短い名前・「this creature」などを「~」に揃えた効果文（名前の参照と区別するため）
  const TagsApi = () => root.Tags || (typeof require === 'function' ? require('./tags.js') : null);
  const selfText = c => {
    const T = TagsApi();
    if (T && T.selfToTilde) return T.selfToTilde(textOf(c), c);
    let t = textOf(c);
    for (const n of [nameOf(c), frontName(c), ...(c.faceNames || [])]) {
      if (n) t = t.split(norm(n)).join('~');
      const short = n && n.split(',')[0];
      if (short && short.length >= 4 && short !== n) t = t.split(short).join('~');
    }
    return t;
  };

  // ---------- サーチ先の条件 ----------
  /** 「search your library for 〜」の〜の部分から、当てはまるカードを判定する関数を作る */
  function filterOf(phrase) {
    const p = phrase.replace(/\bcards?\b/gi, '').trim();
    const named = phrase.match(/named ([^,.]+?)(?:,|\.|$| and | or )/i);
    if (named) { const nm = named[1].trim().toLowerCase(); return { test: c => nameOf(c).toLowerCase() === nm || frontName(c).toLowerCase() === nm, label: named[1].trim(), generic: false }; }
    const lower = p.toLowerCase();
    const types = MAIN_TYPES.filter(t => new RegExp(`\\b${t.toLowerCase()}\\b`).test(lower) && !new RegExp(`\\bnon-?${t.toLowerCase()}\\b`).test(lower));
    const nonTypes = MAIN_TYPES.filter(t => new RegExp(`\\bnon-?${t.toLowerCase()}\\b`).test(lower));
    const basic = /\bbasic\b/.test(lower);
    const legendary = /\blegendary\b/.test(lower);
    const colors = Object.entries(COLOR_WORDS).filter(([w]) => new RegExp(`\\b${w}\\b`).test(lower)).map(([, c]) => c);
    const colorless = /\bcolorless\b/.test(lower);
    // サブタイプ（Forest、Equipment、Elf など）: 大文字で始まる語。種類の語は除く
    const subs = (p.match(/\b[A-Z][a-z']+(?:-[A-Z][a-z]+)?\b/g) || [])
      .filter(w => !MAIN_TYPES.includes(w) && !['Basic', 'Legendary', 'Snow', 'Aura'].includes(w) || w === 'Aura');
    const or = /\bor\b/.test(lower);
    let mvMax = null, mvSet = null;
    let m = lower.match(/mana value (\d+) or less/); if (m) mvMax = +m[1];
    m = lower.match(/mana value (\d+) or (\d+)\b(?! or less)/) || lower.match(/mana cost \{(\d+)\} or \{(\d+)\}/); if (m) mvSet = [+m[1], +m[2]];
    else { m = lower.match(/mana value (\d+)\b(?! or)/) || lower.match(/mana cost \{(\d+)\}/); if (m) mvSet = [+m[1]]; }
    if (/mana value x or less/.test(lower)) mvMax = null;
    const generic = !types.length && !subs.length && !colors.length && !colorless && !basic && !legendary && mvMax == null && !mvSet && !nonTypes.length;
    const test = c => {
      if (types.length) {
        const hit = types.filter(t => isType(c, t));
        if (or ? !hit.length : hit.length < types.length) return false;
      }
      if (nonTypes.some(t => isType(c, t))) return false;
      if (basic && !/\bBasic\b/.test(typeOf(c))) return false;
      if (legendary && !/\bLegendary\b/.test(typeOf(c))) return false;
      if (subs.length && !subs.some(s => new RegExp(`\\b${s}\\b`).test(typeOf(c)))) return false;
      if (colors.length && !colors.some(x => colorsOf(c).includes(x))) return false;
      if (colorless && colorsOf(c).length) return false;
      if (mvMax != null && (c.cmc || 0) > mvMax) return false;
      if (mvSet && !mvSet.includes(c.cmc || 0)) return false;
      return true;
    };
    const TJ = { Creature: 'クリーチャー', Land: '土地', Artifact: 'アーティファクト', Enchantment: 'エンチャント', Instant: 'インスタント', Sorcery: 'ソーサリー', Planeswalker: 'PW', Battle: 'バトル' };
    const CJ = { W: '白', U: '青', B: '黒', R: '赤', G: '緑' };
    const label = [
      legendary ? '伝説の' : '', basic ? '基本' : '',
      colors.length ? colors.map(x => CJ[x]).join('か') + 'の' : '', colorless ? '無色の' : '',
      nonTypes.length ? nonTypes.map(x => TJ[x]).join('・') + '以外の' : '',
      subs.length ? subs.join('か') + (types.length ? 'の' : '') : '',
      types.map(x => TJ[x]).join(or ? 'か' : ''),
      mvMax != null ? ` MV${mvMax}以下` : mvSet ? ` MV${mvSet.join('か')}` : /mana value x or less/.test(lower) ? ' MV X以下' : ''
    ].join('') || 'カード';
    return { test, label, generic };
  }

  /** そのカードが探せる・唱えられるカードの条件のリスト [{test, label, how}] */
  function accessOf(c) {
    const out = [];
    const t = selfText(c);
    // ライブラリーから探す（Summoner's Pact、GSZ、フェッチランド、Urza's Saga など）
    for (const m of t.matchAll(/search (?:your|their) library for ([^.]+?)(?:,? (?:and )?(?:put|reveal|exile|cast)|, then|\.|$)/gi)) {
      const f = filterOf(m[1]);
      if (f.generic) { out.push({ any: true, label: 'カード1枚', how: '万能サーチ' }); continue; }
      out.push({ ...f, how: 'サーチ' });
    }
    // 変成: 同じマナ総量
    if (/\bTransmute\b/i.test(norm(c.oracle))) out.push({ test: x => (x.cmc || 0) === (c.cmc || 0), label: `マナ総量${c.cmc || 0}`, how: '変成' });
    // 続唱: マナ総量が小さい土地でないカード
    if (kw(c, 'Cascade')) out.push({ test: x => !isLand(x) && (x.cmc || 0) < (c.cmc || 0), label: `マナ総量${c.cmc || 0}未満`, how: '続唱' });
    const d = t.match(/\bdiscover (\d+)\b/i);
    if (d) out.push({ test: x => !isLand(x) && (x.cmc || 0) <= +d[1], label: `マナ総量${d[1]}以下`, how: '発見' });
    // 上から見て選ぶ（Rumble、Ancient Stirrings など）。土地かどうかや種類の条件があるものだけ
    for (const m of t.matchAll(/look at the top (\w+) cards of your library[^.]*\.\s*(?:you may )?(?:reveal|put|exile) (?:a|an|up to \w+|any number of) ([^.]+?) (?:from among them|cards? from among)/gi)) {
      const f = filterOf(m[2]);
      if (!f.generic) out.push({ ...f, how: '上から探す' });
    }
    // 手札・墓地からの踏み倒し（Through the Breach など）はシナジー側で見る
    return out;
  }

  // ---------- カードの特徴 ----------
  function featuresOf(c) {
    const t = selfText(c);
    const lt = t.toLowerCase();
    const f = {};
    // トークンを作る（種類つき）
    f.tokens = [];
    for (const m of t.matchAll(/create[s]? ([^.]*?)\btokens?\b/gi)) {
      const s = m[1];
      if (/\bTreasure|Clue|Food|Blood|Map|Powerstone|Gold|Junk\b/.test(s) || /\bartifact\b/i.test(s)) f.tokens.push('artifact');
      if (/creature|\d+\/\d+|Spirit|Soldier|Goblin|Zombie|Construct|Servo|Thopter|Eldrazi|Germ|Cat|Saproling|Elemental/i.test(s)) f.tokens.push('creature');
      if (!f.tokens.length) f.tokens.push('other');
    }
    f.tokens = [...new Set(f.tokens)];
    f.amass = /\bamass\b/i.test(t) || /\bincubate\b/i.test(t) || /\bfabricate\b/i.test(t);
    if (f.amass && !f.tokens.includes('creature')) f.tokens.push('creature');
    // 生け贄の手段（起動型能力のコストとして他のパーマネントを生け贄に捧げる）
    f.sacOutlet = [];
    f.sacCost = []; // 起動コストで生け贄にできるもの（死亡誘発との線に使う）
    for (const line of t.split('\n')) {
      const colon = line.indexOf(':');
      const cost = colon > 0 ? line.slice(0, colon) : '';
      // 「Sacrifice an artifact, creature, or land」（Greater Gargadon）のように種類が並ぶときは全部拾う
      const sm = cost.match(/Sacrifice (?:an?|another|one or more|X|two|three) (?:other |untapped )?((?:creature|artifact|permanent|land|nonland permanent|token)(?:,? (?:or )?(?:an? )?(?:creature|artifact|permanent|land|nonland permanent|token))*)/i);
      if (sm && !/Sacrifice ~/.test(cost)) for (const k of sm[1].toLowerCase().split(/,? (?:or )?(?:an? )?/).filter(Boolean)) { f.sacOutlet.push(k); f.sacCost.push(k); }
      // 「〜を生け贄に捧げたとき」系
      const wm = line.match(/Whenever you sacrifice (?:an?|another|one or more) (creature|artifact|permanent|token|Food|Clue|Treasure)/i);
      if (wm) f.sacOutlet.push(/Food|Clue|Treasure/.test(wm[1]) ? 'artifact' : wm[1].toLowerCase());
    }
    // 出たときに誘発（他のクリーチャー・アーティファクト）
    f.etbPayoff = [];
    for (const m of t.matchAll(/Whenever (?:one or more )?(?:another |other )?(nontoken )?(creature|artifact|enchantment|permanent)s? (?:you control )?enters?(?: the battlefield)?(?: under your control)?/gi)) {
      if (m[1]) continue;
      f.etbPayoff.push(m[2].toLowerCase());
    }
    // 死亡したら誘発（他のパーマネント）。Ajani の「other Cats you control die」のようなタイプ指定も拾う
    f.deathPayoff = [];
    for (const m of t.matchAll(/Whenever (?:~ or )?(?:an? |one or more )?(?:another |other )?(nontoken )?((?:[A-Z][a-z]+ )?(?:creature|artifact|permanent)s?|[A-Z][a-z]+s?) (you control |an opponent controls )?(?:dies|die|(?:is|are) put into (?:a|your) graveyard from the battlefield)\b/g)) {
      if (m[3] && /opponent/.test(m[3])) continue;
      const w = m[2];
      const kind = /creature/i.test(w) ? 'creature' : /artifact/i.test(w) ? 'artifact' : /permanent/i.test(w) ? 'permanent' : 'creature';
      const sub = /^(creature|artifact|permanent)s?$/i.test(w) ? null : w.split(' ')[0].replace(/s$/, '');
      f.deathPayoff.push({ kind, sub: sub && !/^(creature|artifact|permanent)$/i.test(sub) ? sub : null, nontoken: !!m[1] });
    }
    // 自分が死亡したときの効果
    f.selfDies = /When(?:ever)? ~ dies|When(?:ever)? ~ is put into a graveyard from the battlefield/.test(t);
    f.landfall = /\blandfall\b/i.test(t) || /Whenever (?:a|one or more) lands? (?:you control )?enters?(?: the battlefield)?(?: under your control)?/i.test(t);
    f.lifePayoff = /Whenever you gain life/i.test(t) || /if you(?:'ve| have)? gained (?:\d+ or more )?life this turn/i.test(t);
    f.lifeGain = /\byou gain (?:\d+|x|that much|life equal)/i.test(lt) || /\bgain \d+ life\b/i.test(lt) || kw(c, 'Lifelink') || /creatures you control have lifelink/i.test(t) || /\bFood\b/.test(t);
    // 土地を戦場に出す（サーチ・追加の土地）
    f.landsOut = /search your library for [^.]*\bland\b[^.]*onto the battlefield/i.test(t) || /put (?:a|up to \w+) lands? cards? from your hand onto the battlefield/i.test(t) || /play (?:an|two|three) additional lands?/i.test(t);
    // エネルギー
    // 「you get {E}」のほか「you gain 1 life and get {E}」（Guide of Souls）のような書き方も拾う
    f.energyGet = /\bget (?:\{E\})+/i.test(t);
    f.energyUse = /pay \{E\}|pay (?:one|two|three|four|five|six|eight|x|any amount of) \{E\}|pay \w+ energy/i.test(t) || /Pay \{E\}/.test(t);
    // 墓地を肥やす
    f.gyFill = /\bmill\b|\bsurveil\b/i.test(t) || /discard (?:a|one|two|three|x|that many|your hand|any number)/i.test(t) || kw(c, 'Cycling') || /\bcycling\b/i.test(t)
      || /put (?:the rest|them|those cards|that card|the other|it) into your graveyard/i.test(t) || /\bdredge\b/i.test(t) || /\bconnive/i.test(t)
      || /Sacrifice ~/.test(t) && isLand(c) && /search your library/i.test(t);
    // 墓地を使う
    const gyUse = [];
    if (kw(c, 'Delve')) gyUse.push('探査');
    if (/\bFlashback\b/.test(t)) gyUse.push('フラッシュバック');
    if (/\bEscape\b/.test(t)) gyUse.push('脱出');
    if (/\bUnearth\b/.test(t)) gyUse.push('蘇生');
    if (/\bRetrace\b|\bJump-start\b|\bDisturb\b|\bEmbalm\b|\bEternalize\b|\bScavenge\b|\bAftermath\b/.test(t)) gyUse.push('墓地から使う');
    if (/(?:return|put) [^.]*from (?:your|a|all) graveyards? (?:to|onto|into)/i.test(t) && !/from your graveyard to your hand\b[^.]*\bat random/i.test(t)) gyUse.push('墓地から戻す');
    if (/(?:cast|play) [^.]*from your graveyard/i.test(t)) gyUse.push('墓地から唱える');
    if (/cards? in your graveyard|card types among cards in (?:your|all) graveyards?|\bthreshold\b|\bdelirium\b/i.test(t)) gyUse.push('墓地の枚数');
    f.gyUse = [...new Set(gyUse)];
    // コスト軽減（自分のコストが減る）
    f.selfReduce = [];
    if (/\bAffinity for artifacts\b/i.test(t) || kw(c, 'Improvise')) f.selfReduce.push({ kind: 'artifact', label: /Improvise/i.test(t) ? '即席' : '親和' });
    if (kw(c, 'Convoke')) f.selfReduce.push({ kind: 'creature', label: '召集' });
    if (kw(c, 'Delve')) f.selfReduce.push({ kind: 'gy', label: '探査' });
    const lessEach = t.match(/costs? \{\d+\} less to cast for each ([^.]+?)(?: you control| on the battlefield| in your graveyard|\.|,)/i);
    if (lessEach) {
      const w = lessEach[1].toLowerCase();
      const kind = /artifact/.test(w) ? 'artifact' : /creature/.test(w) ? 'creature' : /land/.test(w) ? 'land' : /card in your graveyard|instant and sorcery|instant or sorcery/.test(lessEach[0].toLowerCase()) ? 'gy' : /spell you've cast|instant|sorcery/.test(w) ? 'spell' : null;
      if (kind) f.selfReduce.push({ kind, label: '枚数で軽くなる' });
    }
    // ほかの呪文を軽くする（Goblin Electromancer など）
    f.reducer = null;
    const rm = t.match(/(?:^|[.\n]\s*)((?:[A-Za-z-]+,? )*?)spells? you cast (?:that [^.]+? )?costs? \{\d+\} less/i);
    if (rm && !/opponent/i.test(rm[0])) {
      const ph = (rm[1] || '').trim().replace(/\band\b/gi, 'or');
      f.reducer = ph ? filterOf(ph) : { test: () => true, label: '呪文', generic: true };
    }
    // 信心
    f.devotion = (t.match(/devotion to ((?:white|blue|black|red|green)(?: and (?:white|blue|black|red|green))?)/i) || [])[1] || null;
    // 精力の護符のように、タップ状態で出たパーマネントをアンタップする
    f.untapTapped = /Whenever (?:a|another) (?:permanent|land) (?:you control )?enters tapped/i.test(t) || /Whenever a land you control enters tapped/i.test(t);
    // タップ状態で出る・バウンスランド
    f.entersTapped = isLand(c) && (/~ enters tapped\.|enters the battlefield tapped\./i.test(t) && !/unless|if you control/i.test(t.match(/[^.]*enters (?:the battlefield )?tapped[^.]*/i)?.[0] || '') || /return a land you control to its owner's hand/i.test(t));
    f.bounceLand = isLand(c) && /return a land you control to its owner's hand/i.test(t);
    // 名前の参照（Urza's Tower と Urza's Mine など）
    f.namesRef = t;
    // 基本土地タイプの条件でアンタップで出る土地（Arena of Glory、チェックランドなど）
    f.landTypeCond = [];
    if (isLand(c)) {
      const m = t.match(/enters (?:the battlefield )?tapped unless you control ([^.]*)/i);
      if (m) f.landTypeCond = [...new Set(m[1].match(/\b(Plains|Island|Swamp|Mountain|Forest)\b/g) || [])];
    }
    // クリーチャーの数でマナが出る（Gaea's Cradle など）
    f.manaPerCreature = /Add [^.]*for each creature you control/i.test(t);
    f.manaPerArtifact = /Add [^.]*for each artifact you control/i.test(t);
    return f;
  }

  /** マナを出す・タップ状態で出る・ライフを払う以外の能力を持つ土地（Urza's Saga、Tolaria West、バウンスランドなど） */
  function utilityLand(c) {
    const lines = selfText(c).split('\n').map(l => l.trim()).filter(Boolean);
    return lines.some(l => !/^\{T\}(?:, Pay \d+ life)?: Add\b/i.test(l) && !/^~ enters (?:the battlefield )?tapped/i.test(l)
      && !/^As ~ enters, (?:you may (?:pay \d+ life|reveal)|choose)/i.test(l) && !/^\{T\}: Add \{\w\} or \{\w\}/i.test(l) && !/^Add\b/.test(l));
  }

  function devotionColors(s) { return Object.entries(COLOR_WORDS).filter(([w]) => new RegExp(w, 'i').test(s)).map(([, c]) => c); }
  const pips = (c, col) => (String(c.manaCost || '').match(/\{[^}]+\}/g) || []).filter(p => p.includes(col)).length;

  /**
   * entries: [{ name, qty, card }]（メインのみ）
   * opts.combos: [{ name, pieces: [[名前...], ...] }]（そろっているコンボ）
   * 戻り値: { nodes: [{name, qty, card}], edges: [{ from, to, type, note }], broad: { 名前: [説明] } }
   */
  function build(entries, opts = {}) {
    const nodes = entries.filter(e => e.card);
    const byName = new Map(nodes.map(e => [e.name, e]));
    const F = new Map(nodes.map(e => [e.name, featuresOf(e.card)]));
    const edges = [];
    const seen = new Set();
    const broad = {};
    const add = (from, to, type, note) => {
      if (from === to || !byName.has(from) || !byName.has(to)) return;
      const k = TYPE_MAP[type].directed ? `${from}>${to}>${type}` : `${[from, to].sort().join('|')}|${type}`;
      if (seen.has(k)) return;
      seen.add(k);
      edges.push({ from, to, type, note });
    };
    const addBroad = (name, txt) => { (broad[name] = broad[name] || []).push(txt); };
    /** sources からまとめて結ぶ。多すぎるときは prefer に当てはまるものだけにして、残りは説明に回す */
    const link = (sources, to, type, note, prefer, broadTxt) => {
      let list = sources.filter(e => e.name !== to);
      if (list.length > BROAD && prefer) {
        const few = list.filter(prefer);
        if (broadTxt) addBroad(to, `${broadTxt}（${list.length}種。線は代表的な${few.length}種だけ）`);
        list = few;
      }
      list.forEach(e => add(e.name, to, type, note));
    };
    const linkFrom = (from, targets, type, note) => targets.filter(e => e.name !== from).forEach(e => add(from, e.name, type, note));
    const cards = nodes;
    const tokenMakers = k => cards.filter(e => F.get(e.name).tokens.includes(k));

    for (const e of cards) {
      const c = e.card, f = F.get(e.name);
      // ---- サーチ・アクセス ----
      for (const a of accessOf(c)) {
        if (a.any) { addBroad(e.name, '何でも探せる（万能サーチ）'); continue; }
        let hits = cards.filter(x => x.name !== e.name && a.test(x.card));
        if (hits.length > BROAD) {
          // 多すぎるときは、土地以外と、マナを出す以外の能力を持つ土地だけ結ぶ
          const few = hits.filter(x => !isLand(x.card) || utilityLand(x.card));
          addBroad(e.name, `${a.how}で${a.label}を探せる（${hits.length}種。線は${few.length}種だけ）`);
          hits = few;
        }
        hits.forEach(x => add(e.name, x.name, 'search', `${a.how}（${a.label}）`));
      }
      // ---- コスト軽減 ----
      for (const r of f.selfReduce) {
        if (r.kind === 'artifact') link(cards.filter(x => isType(x.card, 'Artifact') || F.get(x.name).tokens.includes('artifact')), e.name, 'cost', `${r.label}（アーティファクト）`, x => !isType(x.card, 'Land') && ((x.card.cmc || 0) <= 1 || F.get(x.name).tokens.includes('artifact')), `${r.label}に使えるアーティファクト`);
        else if (r.kind === 'creature') link(cards.filter(x => isType(x.card, 'Creature') || F.get(x.name).tokens.includes('creature')), e.name, 'cost', `${r.label}（クリーチャー）`, x => F.get(x.name).tokens.includes('creature'), `${r.label}に使えるクリーチャー`);
        else if (r.kind === 'gy') link(cards.filter(x => F.get(x.name).gyFill), e.name, 'cost', `${r.label}（墓地のカード）`, null);
        else if (r.kind === 'land') link(cards.filter(x => isLand(x.card) && !/\bBasic\b/.test(typeOf(x.card))), e.name, 'cost', r.label, null);
      }
      if (f.reducer) {
        const hits = cards.filter(x => !isLand(x.card) && (x.card.cmc || 0) > 0 && x.name !== e.name && f.reducer.test(x.card));
        if (hits.length > BROAD * 2) addBroad(e.name, `呪文を軽くする（${hits.length}種）`);
        else hits.forEach(x => add(e.name, x.name, 'cost', '呪文を軽くする'));
      }
      // ---- マナの噛み合い ----
      if (f.untapTapped) linkFrom(e.name, cards.filter(x => F.get(x.name).entersTapped || F.get(x.name).bounceLand), 'mana', 'タップ状態で出てもすぐ使える');
      if (f.devotion) {
        const cols = devotionColors(f.devotion);
        const hits = cards.filter(x => isPermanent(x.card) && !isLand(x.card) && cols.some(col => pips(x.card, col)));
        hits.forEach(x => add(x.name, e.name, 'mana', `信心（${cols.map(cc => ({ W: '白', U: '青', B: '黒', R: '赤', G: '緑' })[cc]).join('と')}）`));
      }
      if (f.landTypeCond.length) {
        const hasType = x => isLand(x.card) && f.landTypeCond.some(lt => isType(x.card, lt));
        link(cards.filter(hasType), e.name, 'mana', `${f.landTypeCond.join('か')}があるとアンタップで出る`, x => !/\bBasic\b/.test(typeOf(x.card)), `${f.landTypeCond.join('か')}の土地`);
      }
      if (f.manaPerCreature) link(cards.filter(x => isType(x.card, 'Creature') || F.get(x.name).tokens.includes('creature')), e.name, 'mana', 'クリーチャーの数でマナが出る', x => F.get(x.name).tokens.includes('creature') || (x.card.cmc || 0) <= 1, 'マナを増やすクリーチャー');
      if (f.manaPerArtifact) link(cards.filter(x => isType(x.card, 'Artifact')), e.name, 'mana', 'アーティファクトの数でマナが出る', x => (x.card.cmc || 0) <= 1, 'マナを増やすアーティファクト');
      // 名前で参照している土地（Urza's Tower と Urza's Mine など）
      if (isLand(c)) {
        for (const x of cards) {
          if (x.name === e.name) continue;
          const nm = frontName(x.card);
          // 基本土地タイプ（Mountain など）は名前ではなくタイプの参照なので除く
          if (BASIC_TYPES.includes(nm)) continue;
          if (nm.length >= 4 && f.namesRef.includes(nm) && /\bAdd\b/.test(f.namesRef)) add(x.name, e.name, 'mana', `${nm}があるとマナが増える`);
        }
      }
      // ---- トークンと生け贄 ----
      for (const k of new Set(f.sacOutlet)) {
        const src = k === 'creature' ? tokenMakers('creature') : k === 'artifact' ? tokenMakers('artifact') : k === 'land' ? [] : cards.filter(x => F.get(x.name).tokens.length);
        src.forEach(x => add(x.name, e.name, 'token', `生け贄にする（${{ creature: 'クリーチャー', artifact: 'アーティファクト', permanent: 'パーマネント', token: 'トークン', 'nonland permanent': 'パーマネント' }[k] || k}）`));
      }
      // ---- 誘発の噛み合い ----
      for (const k of new Set(f.etbPayoff)) {
        const tk = k === 'creature' ? 'creature' : k === 'artifact' ? 'artifact' : null;
        const all = cards.filter(x => (k === 'permanent' ? isPermanent(x.card) : isType(x.card, k[0].toUpperCase() + k.slice(1))) || (tk && F.get(x.name).tokens.includes(tk)));
        link(all, e.name, 'trigger', `${{ creature: 'クリーチャー', artifact: 'アーティファクト', enchantment: 'エンチャント', permanent: 'パーマネント' }[k]}が出たら誘発`, x => tk ? F.get(x.name).tokens.includes(tk) : false, `${{ creature: 'クリーチャー', artifact: 'アーティファクト', enchantment: 'エンチャント', permanent: 'パーマネント' }[k]}全般で誘発`);
      }
      // 生け贄の手段 → 死亡誘発
      if (f.sacCost.length) {
        const can = kind => f.sacCost.some(k => k === kind || ['permanent', 'nonland permanent'].includes(k) || (k === 'token' && kind !== 'land') || kind === 'permanent');
        for (const x of cards) {
          const g = F.get(x.name);
          if (x.name === e.name) continue;
          const hit = g.deathPayoff.find(d => can(d.kind) && !(d.nontoken && f.sacCost.every(k => k === 'token')));
          if (hit) add(e.name, x.name, 'trigger', `死亡させて誘発（${hit.sub || { creature: 'クリーチャー', artifact: 'アーティファクト', permanent: 'パーマネント' }[hit.kind]}）`);
          else if (g.selfDies && isPermanent(x.card) && f.sacCost.some(k => k !== 'token' && (k === 'permanent' || (k === 'nonland permanent' && !isLand(x.card)) || isType(x.card, k[0].toUpperCase() + k.slice(1)))))
            add(e.name, x.name, 'trigger', '生け贄で死亡時の効果を使う');
        }
      }
      if (f.landfall) link(cards.filter(x => F.get(x.name).landsOut || (isLand(x.card) && /search your library/i.test(textOf(x.card)))), e.name, 'trigger', '土地が出たら誘発', x => !isLand(x.card), '土地を出すカード');
      if (f.lifePayoff) link(cards.filter(x => F.get(x.name).lifeGain), e.name, 'trigger', 'ライフを得たら誘発', null);
      // ---- エネルギー ----
      if (f.energyUse) cards.filter(x => F.get(x.name).energyGet).forEach(x => add(x.name, e.name, 'energy', 'エネルギーを使う'));
      // ---- 墓地 ----
      const gyUse = f.gyUse.filter(u => u !== '探査'); // 探査はコスト軽減の線で描く
      if (gyUse.length) link(cards.filter(x => F.get(x.name).gyFill), e.name, 'graveyard', gyUse.join('・'), null);
    }
    // ---- コンボ ----
    for (const cb of opts.combos || []) {
      const names = cb.pieces.map(g => g.map(n => nodes.find(x => x.name === n || frontName(x.card) === n || nameOf(x.card).toLowerCase() === String(n).toLowerCase())).filter(Boolean));
      const flat = names.flat();
      for (let i = 0; i < flat.length; i++) for (let j = i + 1; j < flat.length; j++) {
        // 同じグループ（どれか1枚でよいパーツ）どうしは結ばない
        if (names.some(g => g.includes(flat[i]) && g.includes(flat[j]))) continue;
        add(flat[i].name, flat[j].name, 'combo', cb.name);
      }
    }
    return { nodes, edges, broad };
  }

  return { TYPES, TYPE_MAP, build, accessOf, featuresOf, filterOf };
});

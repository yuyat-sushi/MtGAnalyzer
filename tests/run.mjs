// 判定のテスト。node tests/run.mjs で実行する（追加のライブラリは不要）
// カードの効果文は tests/fixtures/cards.json（Scryfall の今の効果文を CardModel.slim の形で保存したもの）
// todo: まだ直していない取りこぼし。落ちても全体は失敗にしないが、通るようになったら知らせる
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const Tags = require(path.join(ROOT, 'js/tags.js'));
globalThis.Tags = Tags; // manasim.js は Tags をグローバルから使う
const Roles = require(path.join(ROOT, 'js/roles.js'));
const ManaSim = require(path.join(ROOT, 'js/manasim.js'));
const Relations = require(path.join(ROOT, 'js/relations.js'));
Roles.setOverrides(JSON.parse(fs.readFileSync(path.join(ROOT, 'data/overrides.json'), 'utf8')));

const CARDS = new Map(JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/cards.json'), 'utf8')).map(c => [c.name, c]));
const card = name => {
  const c = CARDS.get(name) || [...CARDS.values()].find(x => x.name.split(' // ')[0] === name);
  if (!c) throw new Error(`fixture にないカード: ${name}`);
  return c;
};

let pass = 0, fail = 0, todoFail = 0, todoPass = 0;
const results = [];
function check(group, label, ok, detail, todo = false) {
  if (ok && !todo) pass++;
  else if (!ok && !todo) fail++;
  else if (ok && todo) todoPass++;
  else todoFail++;
  if (!ok || todo) results.push(`${!ok && !todo ? 'NG  ' : ok ? 'TODO→OK' : 'todo'} [${group}] ${label}${detail ? ` — ${detail}` : ''}`);
}
const eq = (group, label, got, want, todo) => check(group, label, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`, todo);

// ---------- 狙う価値のある土地（ManaSim.landTargetOf） ----------
{
  const target = name => {
    const c = card(name);
    const ov = Roles.overrideOf(c);
    return ManaSim.landTargetOf(c, ov && 'landTarget' in ov ? ov.landTarget : undefined);
  };
  const want = {
    creature: ['Mutavault'],
    mana: ["Urza's Tower", "Urza's Mine", 'Nykthos, Shrine to Nyx', "Gaea's Cradle", 'Eldrazi Temple', 'Simic Growth Chamber'],
    utility: ["Urza's Saga", 'Cavern of Souls', 'Karakas', 'Valakut, the Molten Pinnacle', 'Barbarian Ring', 'Bazaar of Baghdad', 'Petrified Hamlet',
      "Thespian's Stage", "Spymaster's Vault", 'Abundant Countryside', 'Yavimaya, Cradle of Growth', 'Hanweir Battlements'],
    none: ['City of Brass', 'Gemstone Mine', 'Multiversal Passage', 'Planar Nexus', 'Forbidden Orchard', 'Eumidian Hatchery', 'Talon Gates of Madara',
      'Gemstone Caverns', 'Field of Ruin', 'Wasteland', 'Indatha Triome', 'Raucous Theater', 'Crumbling Vestige', 'Fiery Islet', 'Ash Barrens',
      'Drossforge Bridge', 'Otawara, Soaring City', 'Boseiju, Who Endures', 'Arid Mesa', 'Elegant Parlor', 'Sacred Foundry', 'Mountain']
  };
  for (const [kind, names] of Object.entries(want)) for (const n of names) eq('狙える土地', n, target(n), kind === 'none' ? null : kind);
}

// ---------- 土地のマナ（ManaSim.landProfile） ----------
{
  const base = n => ManaSim.landProfile(card(n)).base;
  eq('土地のマナ', 'Indatha Triome は1マナ（{W}, {B}, or {G}）', base('Indatha Triome'), 1);
  eq('土地のマナ', 'Sacred Foundry は1マナ', base('Sacred Foundry'), 1);
  eq('土地のマナ', 'Simic Growth Chamber は2マナ', base('Simic Growth Chamber'), 2);
  eq('土地のマナ', 'Arena of Glory は疲労の2マナを数えない', base('Arena of Glory'), 1);
  check('土地のマナ', "Urza's Tower はトロンの条件つき", !!ManaSim.landProfile(card("Urza's Tower")).tron);
  const et = ManaSim.landProfile(card('Eldrazi Temple'));
  check('土地のマナ', 'Eldrazi Temple は条件つきの2マナ', !!et.cond && et.cond.amt === 2, JSON.stringify(et.cond));
  const wl = n => !!ManaSim.landProfile(card(n)).wasteland;
  for (const n of ['Wasteland', 'Strip Mine']) eq('マナ拒否型の土地', `${n} は起動する`, wl(n), true);
  for (const n of ['Field of Ruin', 'Ghost Quarter', 'Tectonic Edge']) eq('マナ拒否型の土地', `${n} は一人回しでは起動しない`, wl(n), false);
}

// ---------- 呪文の土地破壊（ManaSim.ldOf） ----------
{
  const ld = n => ManaSim.ldOf(card(n));
  eq('土地破壊', 'Stone Rain は毎回', ld('Stone Rain') && ld('Stone Rain').always, true);
  eq('土地破壊', 'White Orchid Phantom は毎回', ld('White Orchid Phantom') && ld('White Orchid Phantom').always, true);
  const sm = ld('Sowing Mycospawn');
  eq('土地破壊', 'Sowing Mycospawn はキッカーのときだけ', sm && { always: sm.always, kicker: sm.kicker }, { always: false, kicker: { generic: 1, pips: { C: 1 } } });
  for (const n of ["Liliana's Triumph", 'Galvanic Discharge', 'Boseiju, Who Endures']) eq('土地破壊', `${n} は数えない`, ld(n), null);
}

// ---------- ウェブマップの線（Relations.build） ----------
{
  const names = ['Arena of Glory', 'Sacred Foundry', 'Elegant Parlor', 'Mountain', 'Plains', 'Arid Mesa', 'Flooded Strand', 'Glacial Fortress',
    'Guide of Souls', 'Galvanic Discharge', 'Static Prison', 'Goblin Bombardment', 'Ajani, Nacatl Pariah', 'Ocelot Pride', 'Ranger-Captain of Eos',
    'Ragavan, Nimble Pilferer', 'Seasoned Pyromancer', 'Phlage, Titan of Fire\'s Fury', 'Solemn Simulacrum', 'Viscera Seer', 'Grim Haruspex',
    'Blood Artist', "Liliana's Triumph", 'Amulet of Vigor', 'Raucous Theater', 'Simic Growth Chamber', "Urza's Tower", "Urza's Mine"];
  const entries = names.map(n => ({ name: card(n).name, qty: 4, card: card(n) }));
  const { edges } = Relations.build(entries);
  const has = (from, to, type) => edges.some(e => e.from.split(' // ')[0] === from && e.to.split(' // ')[0] === to && e.type === type);
  const yes = (from, to, type, todo) => check('ウェブマップ', `${from} → ${to}（${type}）`, has(from, to, type), '', todo);
  const no = (from, to, type) => check('ウェブマップ', `${from} → ${to}（${type}）は結ばない`, !has(from, to, type));
  // マナ基盤
  yes('Sacred Foundry', 'Arena of Glory', 'mana'); yes('Mountain', 'Arena of Glory', 'mana'); yes('Elegant Parlor', 'Arena of Glory', 'mana');
  yes('Plains', 'Glacial Fortress', 'mana'); no('Mountain', 'Glacial Fortress', 'mana');
  yes("Urza's Mine", "Urza's Tower", 'mana');
  yes('Amulet of Vigor', 'Simic Growth Chamber', 'mana');
  yes('Amulet of Vigor', 'Raucous Theater', 'mana'); // 「This land enters tapped.」の書き方
  // エネルギー
  yes('Galvanic Discharge', 'Guide of Souls', 'energy'); yes('Guide of Souls', 'Galvanic Discharge', 'energy'); yes('Static Prison', 'Guide of Souls', 'energy');
  // 死亡誘発
  yes('Goblin Bombardment', 'Ajani, Nacatl Pariah', 'trigger'); yes('Viscera Seer', 'Grim Haruspex', 'trigger');
  // 「When this creature dies」「Whenever this creature or another creature dies」の書き方
  yes('Goblin Bombardment', 'Solemn Simulacrum', 'trigger'); yes('Viscera Seer', 'Blood Artist', 'trigger');
  check('ウェブマップ', "Liliana's Triumph からは線を引かない", !edges.some(e => e.from === "Liliana's Triumph"));
  // サーチ
  yes('Ranger-Captain of Eos', 'Ragavan, Nimble Pilferer', 'search'); yes('Ranger-Captain of Eos', 'Ocelot Pride', 'search');
  no('Ranger-Captain of Eos', 'Ajani, Nacatl Pariah', 'search');
  yes('Arid Mesa', 'Sacred Foundry', 'search'); yes('Flooded Strand', 'Plains', 'search'); no('Flooded Strand', 'Mountain', 'search');
  // 墓地（フェッチは「Sacrifice this land」の書き方）
  yes('Arid Mesa', 'Phlage, Titan of Fire\'s Fury', 'graveyard');
  yes('Seasoned Pyromancer', 'Phlage, Titan of Fire\'s Fury', 'graveyard');
}

// ---------- 自分を指す言葉（Tags.selfToTilde / selfToThis） ----------
{
  const T = Tags;
  eq('自分を指す言葉', '名前', T.selfToTilde('When Blood Artist enters, draw.', card('Blood Artist')), 'When ~ enters, draw.');
  eq('自分を指す言葉', 'this creature', T.selfToTilde('Whenever this creature or another creature dies', card('Blood Artist')), 'Whenever ~ or another creature dies');
  eq('自分を指す言葉', 'this land / this card', T.selfToTilde('If this card is in your opening hand, put this land onto the battlefield.', card('Gemstone Caverns')), 'If ~ is in your opening hand, put ~ onto the battlefield.');
  eq('自分を指す言葉', '伝説の短い名前', T.selfToTilde('When Ajani enters, exile Ajani.', card('Ajani, Nacatl Pariah')), 'When ~ enters, exile ~.');
  eq('自分を指す言葉', 'this token は自分ではない', T.selfToTilde('This token gets +1/+1.', card("Urza's Saga")), 'This token gets +1/+1.');
  eq('自分を指す言葉', 'ほかのカード名は置き換えない', T.selfToTilde("If you control an Urza's Mine, add {C}{C}.", card("Urza's Tower")), "If you control an Urza's Mine, add {C}{C}.");
  eq('自分を指す言葉', '名前だけ ~（this はそのまま）', T.namesToTilde('When Phlage enters, this creature deals 3 damage.', card("Phlage, Titan of Fire's Fury")), 'When ~ enters, this creature deals 3 damage.');
  // 名前の書き方と this の書き方で、ウェブマップの線が同じになる
  const old = (n, text) => Object.assign({}, card(n), { oracle: text });
  const mk = list => Relations.build(list.map(c => ({ name: c.name, qty: 4, card: c }))).edges.map(e => `${e.from}>${e.to}>${e.type}`).sort();
  const thisForm = mk([card('Viscera Seer'), card('Blood Artist'), card('Solemn Simulacrum'), card('Amulet of Vigor'), card('Raucous Theater')]);
  const nameForm = mk([card('Viscera Seer'), old('Blood Artist', 'Whenever Blood Artist or another creature dies, target player loses 1 life and you gain 1 life.'),
    old('Solemn Simulacrum', 'When Solemn Simulacrum enters, you may search your library for a basic land card, put that card onto the battlefield tapped, then shuffle.\nWhen Solemn Simulacrum dies, you may draw a card.'),
    card('Amulet of Vigor'), old('Raucous Theater', '({T}: Add {B} or {R}.)\nRaucous Theater enters tapped.\nWhen Raucous Theater enters, surveil 1.')]);
  eq('自分を指す言葉', '名前の書き方と this の書き方で線が同じ', nameForm, thisForm);
}

// ---------- 役割（Roles.inspect） ----------
{
  const roles = n => Roles.inspect(card(n)).roles;
  // 名前を「this spell」に置き換えると、火力が呪文干渉に見えてしまっていた（#54 の再集計で発覚）
  for (const n of ['Lightning Bolt', 'Fireblast', "Kolaghan's Command", 'Grapeshot']) {
    check('役割', `${n} は呪文干渉ではない`, !roles(n).includes('spell'), JSON.stringify(roles(n)));
    check('役割', `${n} は除去`, roles(n).includes('removal'), JSON.stringify(roles(n)));
  }
  check('役割', 'Counterspell は呪文干渉', roles('Counterspell').includes('spell'), JSON.stringify(roles('Counterspell')));
  check('役割', 'The Blackstaff of Waterdeep はアンタップではない（アンタップしないことを選べるだけ）', !roles('The Blackstaff of Waterdeep').includes('untap'), JSON.stringify(roles('The Blackstaff of Waterdeep')));
}

// ---------- 土地の役割（2026-12-04 合意） ----------
{
  const roles = n => Roles.inspect(card(n)).roles;
  const has = (n, r, want, why) => check('土地の役割', `${n} は${want ? '' : '「'+r+'」ではない：'}${want ? r : ''}${why ? '（' + why + '）' : ''}`, roles(n).includes(r) === want, JSON.stringify(roles(n)));
  has('Mutavault', 'beater', true);
  has("Urza's Saga", 'tutor', true); has("Urza's Saga", 'tokens', true);
  has('Bazaar of Baghdad', 'draw', true); has('Fiery Islet', 'draw', true);
  has('Valakut, the Molten Pinnacle', 'reach', true);
  has('Indatha Triome', 'draw', true, 'サイクリングも数える（2026-12-06）');
  has('Forbidden Orchard', 'tokens', false, '相手がトークンを得る');
  has('Raucous Theater', 'topmanip', true, 'ETBの諜報も数える（2026-12-06）'); has('Raucous Theater', 'selfmill', true);
  has('Ash Barrens', 'tutor', false, '基本土地サイクリングは土地サーチ');
  has('Arid Mesa', 'tutor', false, 'フェッチは数えない');
  for (const n of ['Mutavault', "Urza's Saga", 'Bazaar of Baghdad']) check('土地の役割', `${n} の大カテゴリは土地（マナ）のまま`, Roles.primary(roles(n)) === 'land' && Roles.categoryOf(roles(n)) === 'mana');
  // 役割の枚数には土地も含め、うち土地の枚数を別に持つ
  const ents = [['Otawara, Soaring City', 1], ['Lightning Bolt', 4], ['Mutavault', 4], ['Island', 20]].map(([n, q]) => {
    const r = Roles.inspect(card(n)).roles; return { qty: q, card: card(n), roles: r, cat: Roles.categoryOf(r) };
  });
  const a = Roles.analyze(ents, 'modern');
  eq('土地の役割', '除去は土地も含めて数える', a.roleCount.removal, 5);
  eq('土地の役割', 'うち土地の除去', a.landRoleCount.removal, 1);
  eq('土地の役割', 'うち土地の打点', a.landRoleCount.beater, 4);
  check('土地の役割', '土地の数は役割があっても土地のまま', a.lands === 25, a.lands);
}

// ---------- 呪禁を消す土地は保護ではない（2026-12-06） ----------
{
  for (const n of ['Arcane Lighthouse', 'Detection Tower']) {
    const r = Roles.inspect(card(n)).roles;
    check('保護の判定', `${n} は保護ではない（相手の呪禁を消す）`, !r.includes('protection'), JSON.stringify(r));
  }
}

// ---------- {C} は無色マナでしか払えない（2026-12-07 合意） ----------
{
  const deck = l => l.map(([q, n]) => ({ qty: q, card: card(n), cat: /Land/.test(card(n).typeLine) ? 'land' : 'x' }));
  const prep = n => ManaSim._test.prepare(deck([[4, n], [4, 'Island']]), []).cards.find(c => c.name === n);
  eq('無色', 'Thought-Knot Seer の {C} は無色の支払い', JSON.stringify(prep('Thought-Knot Seer').cost), JSON.stringify({ generic: 3, pips: { C: 1 } }));
  // 好きな色を出す City of Brass では {C} を払えない
  const brass = ManaSim.simulate(deck([[8, 'Thought-Knot Seer'], [20, 'City of Brass'], [32, 'Fireblast']]), { iters: 300 });
  const wastes = ManaSim.simulate(deck([[8, 'Thought-Knot Seer'], [20, 'Wastes'], [32, 'Fireblast']]), { iters: 300 });
  check('無色', 'City of Brass だけでは Thought-Knot Seer を唱えられない', !(brass.play.castBy['Thought-Knot Seer'] || [0, 0, 0, 0, 0, 0])[5], JSON.stringify(brass.play.castBy['Thought-Knot Seer']));
  check('無色', 'Wastes なら唱えられる', wastes.play.castBy['Thought-Knot Seer'][5] > 0.3, JSON.stringify(wastes.play.castBy['Thought-Knot Seer']));
  // 分析: 無色のシンボルと無色マナの源
  const ents = deck([[8, 'Thought-Knot Seer'], [16, 'City of Brass'], [4, 'Eldrazi Temple']]).map(e => ({ ...e, roles: Roles.inspect(e.card).roles }));
  const a = Roles.analyze(ents.map(e => ({ ...e, cat: Roles.categoryOf(e.roles) })), 'modern');
  eq('無色', '無色のシンボルを数える', a.pips.C, 8);
  eq('無色', '無色マナの源を数える（City of Brass は数えない）', a.sources.C, 4);
  check('無色', '無色マナの源が足りないと警告', a.advice.some(x => /無色/.test(x.text || x)), JSON.stringify(a.advice.map(x => x.text || x)));
}

// ---------- 土地の性質タグ（2026-12-04 合意） ----------
{
  const lp = n => Roles.landProps(card(n));
  const same = (n, want) => eq('土地の性質', n, JSON.stringify(lp(n)), JSON.stringify(want));
  same('Volcanic Island', ['t:Mountain', 't:Island']); // 基本土地タイプを色より優先
  same('Sacred Foundry', ['t:Mountain', 't:Plains', 'cond']); // ショックは条件付き
  same('Glacial Fortress', ['c:U', 'c:W', 'cond']); // チェックランド
  same('Indatha Triome', ['t:Plains', 't:Forest', 't:Swamp', 'tapped']);
  same('Simic Growth Chamber', ['c:G', 'c:U', 'tapped']); // バウンスランド
  same('Arid Mesa', ['fetch']);
  same('Mutavault', ['c:C']);
  same('Lightning Bolt', []);
  const fabled = { name: 'Test Fabled Fetch', typeLine: 'Land', oracle: '{T}, Sacrifice this land: Search your library for a basic land card, put it onto the battlefield tapped, then shuffle.', producedMana: [], layout: 'normal' };
  eq('土地の性質', 'タップインで出すフェッチは確定タップインも付く', JSON.stringify(Roles.landProps(fabled)), JSON.stringify(['tapped', 'fetch']));
  const ents = [['Volcanic Island', 4], ['Sacred Foundry', 2], ['Arid Mesa', 4], ['Lightning Bolt', 4]].map(([n, q]) => {
    const r = Roles.inspect(card(n)).roles; return { qty: q, card: card(n), roles: r, cat: Roles.categoryOf(r) };
  });
  const a = Roles.analyze(ents, 'modern');
  eq('土地の性質', '内訳: 山', a.landPropCount['t:Mountain'], 6);
  eq('土地の性質', '内訳: フェッチ', a.landPropCount.fetch, 4);
  eq('土地の性質', '内訳: 条件付き', a.landPropCount.cond, 2);
}

// ---------- 一人回し（ManaSim.simulate） ----------
{
  const deck = list => list.map(([qty, n, cat]) => ({ qty, card: card(n), cat }));
  const ldTotal = r => r.play.acts.reduce((s, a) => s + a.ld, 0);
  const base = [[4, 'Llanowar Elves', 'mana'], [4, 'Grim Haruspex', 'resource'], [4, 'Blood Artist', 'win'], [10, 'Forest', 'land'], [8, 'Mountain', 'land']];
  const noC = ManaSim.simulate(deck([...base, [4, 'Sowing Mycospawn', 'mana'], [4, 'Seasoned Pyromancer', 'resource']]), { iters: 600 });
  eq('一人回し', '無色マナがないと Sowing Mycospawn のキッカーは払えない', ldTotal(noC), 0);
  const withC = ManaSim.simulate(deck([...base.slice(0, 4), [4, 'Mountain', 'land'], [4, 'Eldrazi Temple', 'land'], [4, 'Sowing Mycospawn', 'mana'], [4, 'Seasoned Pyromancer', 'resource']]), { iters: 600 });
  check('一人回し', 'Eldrazi Temple があればキッカーを払うことがある', ldTotal(withC) > 0, `合計 ${ldTotal(withC).toFixed(2)}`);
  const sr = ManaSim.simulate(deck([...base, [4, 'Stone Rain', 'disrupt'], [4, 'Seasoned Pyromancer', 'resource']]), { iters: 600 });
  check('一人回し', 'Stone Rain は唱えて土地妨害に数える', sr.play.acts[2].ld > 0.1, `3T ${sr.play.acts[2].ld.toFixed(2)}`);
  const wl = ManaSim.simulate(deck([[4, 'Wasteland', 'land'], [4, 'Field of Ruin', 'land'], [12, 'Plains', 'land'], [20, 'Ocelot Pride', 'win'], [20, 'Guide of Souls', 'win']]), { iters: 600 });
  check('一人回し', 'Wasteland は余ったら起動する', ldTotal(wl) > 0, `合計 ${ldTotal(wl).toFixed(2)}`);
}

// ---------- 待機（Rift Bolt・Greater Gargadon）とマリガン ----------
{
  const deck = list => list.map(([qty, n, cat]) => ({ qty, card: card(n), cat }));
  const prep = list => ManaSim._test.prepare(deck(list), []);
  const info = (d, n) => d.cards.find(c => c.name === n);
  // Rift Bolt: 待機のほうが安い妨害は、構えずに待機する
  const burn = [[4, 'Rift Bolt', 'disrupt'], [4, 'Lightning Bolt', 'disrupt'], [4, 'Ragavan, Nimble Pilferer', 'win'], [4, 'Ocelot Pride', 'win'], [24, 'Mountain', 'land'], [20, 'Goblin Bombardment', 'win']];
  const pb = prep(burn);
  check('待機', 'Rift Bolt は待機する妨害', !!info(pb, 'Rift Bolt').suspDisrupt && !info(pb, 'Rift Bolt').disrupt);
  check('待機', 'Lightning Bolt は構える妨害のまま', !!info(pb, 'Lightning Bolt').disrupt && !info(pb, 'Lightning Bolt').suspDisrupt);
  const rb = ManaSim.simulate(deck(burn), { iters: 800 });
  check('待機', 'Rift Bolt を待機して2ターン目に撃つ', rb.play.acts[1].fire > 0.2, `2T ${rb.play.acts[1].fire.toFixed(2)}`);
  check('待機', 'Rift Bolt を待機で唱えた', ((rb.play.suspend.find(x => x.name === 'Rift Bolt') || {}).via || {}).suspend != null);
  // Greater Gargadon: 時間カウンター10でも自分で減らせるので待機する。出すかどうかは決めず、必要な生け贄の数を出す
  const garg = [[4, 'Greater Gargadon', 'win'], [4, 'Ragavan, Nimble Pilferer', 'win'], [4, 'Ocelot Pride', 'win'], [24, 'Mountain', 'land'], [24, 'Seasoned Pyromancer', 'resource']];
  check('待機', 'Greater Gargadon は自分で時間カウンターを減らせる', !!info(prep(garg), 'Greater Gargadon').selfTime);
  const gg = ManaSim.simulate(deck(garg), { iters: 800 });
  const st = gg.play.selfTime['Greater Gargadon'];
  check('待機', 'Greater Gargadon を待機する', !!st && st.suspended[2] > 0.3, st && `3T ${st.suspended[2].toFixed(2)}`);
  check('待機', '必要な生け贄の数は時間カウンターの残り（10から減る）', !!st && st.need[2] > 5 && st.need[2] < 10, st && `3T ${st.need[2] && st.need[2].toFixed(1)}`);
  check('待機', '生け贄にできるパーマネントの数を出す', gg.play.sacable[2] > 2, gg.play.sacable[2].toFixed(1));
  // 減らす手段のない長い待機は、一人回しのうちに解決しないので待機しない
  const slow = Object.assign({}, card('Greater Gargadon'), { name: 'Slow Gargadon', oracle: 'Suspend 10—{R}' });
  const sd = ManaSim.simulate([{ qty: 4, card: slow, cat: 'win' }, ...deck(garg.slice(1))], { iters: 400 });
  check('待機', '減らす手段のない時間カウンター10は待機しない', !(sd.play.suspend.find(x => x.name === 'Slow Gargadon') || { via: {} }).via.suspend);
  // マリガン: 続唱で直接唱える構築では、マナ・コストのない待機カードの素引きは、ライブラリーに戻す手段がなければマリガン
  const rhinos = [[4, 'Crashing Footfalls', 'win'], [4, 'Violent Outburst', 'combo'], [4, 'Shardless Agent', 'combo'], [4, 'Brainstorm', 'resource'], [20, 'Forest', 'land'], [24, 'Llanowar Elves', 'mana']];
  const pr = prep(rhinos);
  check('マリガン', '続唱と待機カードがあるので直接唱える構築', !!pr.directCast);
  const hand = names => names.map(n => info(pr, n));
  const base = ['Forest', 'Forest', 'Forest', 'Violent Outburst', 'Shardless Agent', 'Llanowar Elves'];
  eq('マリガン', 'Crashing Footfalls を素引き・Brainstorm なしはマリガン', ManaSim._test.keepable(hand([...base, 'Crashing Footfalls']), pr), false);
  eq('マリガン', 'Crashing Footfalls を素引き・Brainstorm ありはキープ', ManaSim._test.keepable(hand([...base.slice(0, 5), 'Brainstorm', 'Crashing Footfalls']), pr), true);
  eq('マリガン', 'Crashing Footfalls がなければキープ', ManaSim._test.keepable(hand([...base, 'Llanowar Elves']), pr), true);
  const noCascade = prep([[4, 'Ancestral Vision', 'resource'], [4, 'Brainstorm', 'resource'], [20, 'Forest', 'land'], [32, 'Ocelot Pride', 'win']]);
  check('マリガン', '続唱のない構築（Ancestral Vision を待機する）は対象外', !noCascade.directCast);
}

// ---------- 時間カウンターが減る手段（Nihilith・Deep-Sea Kraken）とストームのマリガン ----------
{
  const deck = list => list.map(([qty, n, cat]) => ({ qty, card: card(n), cat }));
  const prep = list => ManaSim._test.prepare(deck(list), []);
  const info = (d, n) => d.cards.find(c => c.name === n);
  const p0 = prep([[4, 'Greater Gargadon', 'win'], [4, 'Nihilith', 'win'], [4, 'Deep-Sea Kraken', 'win'], [4, 'Shivan Sand-Mage', 'win'], [44, 'Mountain', 'land']]);
  eq('時間カウンター', 'Greater Gargadon は自分の起動型能力', info(p0, 'Greater Gargadon').selfTime, 'activated');
  eq('時間カウンター', 'Nihilith は相手の墓地', info(p0, 'Nihilith').selfTime, 'oppGy');
  eq('時間カウンター', 'Deep-Sea Kraken は相手が唱えた呪文で減る', info(p0, 'Deep-Sea Kraken').selfTime, 'oppCast');
  eq('時間カウンター', 'Shivan Sand-Mage はほかのカードを減らす側', [info(p0, 'Shivan Sand-Mage').selfTime, info(p0, 'Shivan Sand-Mage').enabler], [null, 'time']);
  // 自分だけを減らすカードは「ほかのカードの時間カウンターを取り除く手段」として表示しない
  for (const n of ['Greater Gargadon', 'Nihilith', 'Deep-Sea Kraken']) eq('時間カウンター', `${n} はほかのカードを減らす手段ではない`, info(p0, n).enabler, null);
  const og = n => ManaSim._test.prepare(deck([[4, n, 'disrupt'], [4, 'Mountain', 'land'], [4, 'Forest', 'land']]), []).cards.find(c => c.name === n).oppGy;
  const wantGy = { Duress: 1, Thoughtseize: 1, Stupor: 2, 'Funeral Charm': 1, 'Hymn to Tourach': 2, 'Glimpse the Unthinkable': 10, Smallpox: 2, 'Lightning Bolt': 0, 'Liliana\'s Triumph': 0 };
  for (const [n, w] of Object.entries(wantGy)) eq('相手の墓地', `${n} は ${w} 枚`, og(n), w);
  // Nihilith: 手札破壊で減らして、一人回しのうちに出せる。Kraken は待機しない
  const nih = [[4, 'Nihilith', 'win'], [4, 'Hymn to Tourach', 'disrupt'], [4, 'Stupor', 'disrupt'], [4, 'Duress', 'disrupt'], [4, 'Funeral Charm', 'disrupt'], [4, 'Smallpox', 'disrupt'], [24, 'Swamp', 'land'], [12, 'Deep-Sea Kraken', 'win']];
  const nd = ManaSim.simulate(nih.map(([q, n, cat]) => ({ qty: q, card: n === 'Swamp' ? Object.assign({}, card('Plains'), { name: 'Swamp', typeLine: 'Basic Land — Swamp', oracle: '({T}: Add {B}.)', producedMana: ['B'] }) : card(n), cat })), { iters: 800 });
  const ns = nd.play.suspend.find(x => x.name === 'Nihilith');
  check('時間カウンター', 'Nihilith を待機して、6ターン目までに出せることがある', !!ns && (ns.via.suspend || [])[5] > 0.05, ns && JSON.stringify(ns.via));
  check('時間カウンター', '相手の墓地に送った枚数を数える', nd.play.oppGy[3] > 1, nd.play.oppGy[3].toFixed(1));
  check('時間カウンター', '相手の呪文の数がなければ Deep-Sea Kraken は待機しない', !((nd.play.suspend.find(x => x.name === 'Deep-Sea Kraken') || { via: {} }).via.suspend));
  // ストーム: Beseech the Mirror ＋ Gaea's Will も直接唱える構築。Gaea's Will の素引きは戻す手段がなければマリガン（墓地の儀式・サーチを使い直せないとストームが足りない）
  const storm = [[4, "Gaea's Will", 'combo'], [4, 'Beseech the Mirror', 'combo'], [4, 'Dark Ritual', 'mana'], [4, 'Tendrils of Agony', 'win'], [4, 'Brainstorm', 'resource'], [4, 'Duress', 'disrupt'], [20, 'Forest', 'land'], [16, 'Llanowar Elves', 'mana']];
  const ps = prep(storm);
  check('マリガン', 'Beseech the Mirror ＋ Gaea\'s Will は直接唱える構築', !!ps.directCast);
  const hs = names => names.map(n => info(ps, n));
  eq('マリガン', "Gaea's Will を素引き・Brainstorm なしはマリガン", ManaSim._test.keepable(hs(['Forest', 'Forest', 'Forest', 'Dark Ritual', 'Duress', 'Llanowar Elves', "Gaea's Will"]), ps), false);
  eq('マリガン', "Gaea's Will を素引き・Brainstorm ありはキープ", ManaSim._test.keepable(hs(['Forest', 'Forest', 'Forest', 'Dark Ritual', 'Brainstorm', 'Llanowar Elves', "Gaea's Will"]), ps), true);
}

// ---------- 唱えた呪文の数・ストーム・Deep-Sea Kraken ----------
{
  const deck = list => list.map(([qty, n, cat]) => ({ qty, card: card(n), cat }));
  const swamp = Object.assign({}, card('Plains'), { name: 'Swamp', typeLine: 'Basic Land — Swamp', oracle: '({T}: Add {B}.)', producedMana: ['B'] });
  const withSwamp = list => list.map(([q, n, cat]) => ({ qty: q, card: n === 'Swamp' ? swamp : card(n), cat }));
  // 儀式は呪文として数える
  const rit = ManaSim.simulate(withSwamp([[12, 'Dark Ritual', 'mana'], [24, 'Swamp', 'land'], [12, 'Ranger-Captain of Eos', 'win'], [12, 'Blood Artist', 'win']]), { iters: 600 });
  // 1ターン目に2回唱えられるのは、Dark Ritual で Ranger-Captain of Eos を唱えたときだけ（儀式を数えていれば 2回以上の率が出る）
  check('呪文の数', 'Dark Ritual を使ったら唱えた呪文に数える', rit.play.spells.ge[0][2] > 0.05, JSON.stringify(rit.play.spells.ge[0]));
  check('呪文の数', 'ターンごとの平均を出す', rit.play.spells.avg[1] > 0.3, rit.play.spells.avg[1].toFixed(2));
  // ストーム: ストームのカードは唱えずに、そのターンの最後に撃てばいくつかを出す
  const storm = withSwamp([[4, 'Tendrils of Agony', 'win'], [12, 'Dark Ritual', 'mana'], [4, 'Duress', 'disrupt'], [4, 'Thoughtseize', 'disrupt'], [20, 'Swamp', 'land'], [16, 'Blood Artist', 'win']]);
  const st = ManaSim.simulate(storm, { iters: 800 });
  check('ストーム', 'ストームのカードを持つデッキ', !!st.hasStorm);
  check('ストーム', 'Tendrils of Agony は一人回しでは唱えない（撃つかどうかは決めない）', !(st.play.castBy['Tendrils of Agony'] || [0])[5]);
  check('ストーム', '4ターン目に撃てる率とストームの平均を出す', st.play.storm[3].can > 0.2 && st.play.storm[3].avg >= 1, JSON.stringify(st.play.storm[3]));
  // Deep-Sea Kraken: 相手が唱えた呪文の数（環境の平均）だけ時間カウンターを減らす
  const kr = withSwamp([[4, 'Deep-Sea Kraken', 'win'], [4, 'Brainstorm', 'resource'], [24, 'Swamp', 'land'], [28, 'Blood Artist', 'win']]).map(e => e.card.name === 'Swamp' ? Object.assign({}, e, { card: Object.assign({}, e.card, { name: 'Island', typeLine: 'Basic Land — Island', oracle: '({T}: Add {U}.)', producedMana: ['U'] }) }) : e);
  const opp = { play: [1, 2, 2.5, 3, 3, 3], draw: [1, 2, 2.5, 3, 3, 3] };
  const k1 = ManaSim.simulate(kr, { iters: 600, oppSpells: opp });
  const ks = k1.play.selfTime['Deep-Sea Kraken'];
  check('Deep-Sea Kraken', '相手の呪文の数があれば待機する', !!ks && Math.max(...ks.suspended) > 0.2, ks && JSON.stringify(ks.suspended));
  check('Deep-Sea Kraken', '相手が唱えた呪文の累計を出す', k1.play.oppCast[4] > 5, k1.play.oppCast[4].toFixed(1));
  const k3 = ManaSim.simulate(kr, { iters: 600, oppSpells: opp, opponents: 3 });
  const s3 = k3.play.suspend.find(x => x.name === 'Deep-Sea Kraken'), s1 = k1.play.suspend.find(x => x.name === 'Deep-Sea Kraken');
  check('Deep-Sea Kraken', '対戦相手が3人なら早く出る（統率者）', (s3.via.suspend || [])[5] > ((s1.via.suspend || [])[5] || 0), `${(s1.via.suspend || [])[5]} → ${(s3.via.suspend || [])[5]}`);
}

// ---------- ストームのカードの使われ方・Cycle Storm ----------
{
  const Combos = require(path.join(ROOT, 'js/combos.js'));
  Combos.setCombos(JSON.parse(fs.readFileSync(path.join(ROOT, 'data/combos.json'), 'utf8')));
  const deck = list => list.map(([qty, n, cat]) => ({ qty, card: card(n), cat }));
  const role = n => ManaSim._test.prepare(deck([[4, n, 'combo'], [4, 'Mountain', 'land']]), []).cards.find(c => c.name === n).stormRole;
  const want = { 'Tendrils of Agony': 'finish', Grapeshot: 'finish', 'Empty the Warrens': 'finish', 'Brain Freeze': 'finish', 'Weather the Storm': 'react', Flusterstorm: 'react', 'Reaping the Graves': null, "Mind's Desire": 'engine', 'Storm of Memories': 'engine', 'Galvanic Relay': 'engine' };
  for (const [n, w] of Object.entries(want)) eq('ストームの使われ方', n, role(n), w);
  const swamp = Object.assign({}, card('Plains'), { name: 'Swamp', typeLine: 'Basic Land — Swamp', oracle: '({T}: Add {B}.)', producedMana: ['B'] });
  const cyc = [[4, 'Reaping the Graves', 'combo'], [4, 'Drannith Stinger', 'win'], [4, 'Drannith Healer', 'resource'], [8, 'Dark Ritual', 'mana'], [4, 'Songs of the Damned', 'mana'], [12, 'Mountain', 'land'], [12, 'Swamp', 'land'], [12, 'Llanowar Elves', 'mana']];
  const ents = cyc.map(([q, n, cat]) => ({ qty: q, card: n === 'Swamp' ? swamp : card(n), cat }));
  // コンボの登録なし: Reaping the Graves は墓地回収として普通に唱える
  const plain = ManaSim.simulate(ents, { iters: 500 });
  check('ストームの使われ方', 'コンボでなければ Reaping the Graves を普通に唱える', (plain.play.castBy['Reaping the Graves'] || [0])[5] > 0, JSON.stringify((plain.play.castBy['Reaping the Graves'] || []).slice(3)));
  check('ストームの使われ方', 'コンボでなければストームの表は出さない', !plain.hasStorm);
  // Cycle Storm として登録したコンボがそろう: 唱えずに撃てばいくつかを出す
  const found = Combos.detect({ main: cyc.map(([qty, name]) => ({ name, qty })) }, 24).filter(x => x.complete).map(x => ({ name: x.combo.name, pieces: x.combo.pieces }));
  check('Cycle Storm', 'Reaping the Graves + Drannith Stinger でコンボがそろう', found.some(x => /Cycle Storm/.test(x.name)), JSON.stringify(found.map(x => x.name)));
  const combo = ManaSim.simulate(ents, { iters: 500, combos: found });
  check('Cycle Storm', 'コンボのパーツなら Reaping the Graves は唱えず、撃てばいくつかを出す', !(combo.play.castBy['Reaping the Graves'] || [0])[5] && combo.hasStorm && combo.play.storm[3].can > 0, JSON.stringify(combo.play.storm[3]));
  // Weather the Storm: 相手に合わせて撃つので唱えず、ストームの表にも出さない
  const fog = ManaSim.simulate(deck([[4, 'Weather the Storm', 'resource'], [24, 'Forest', 'land'], [32, 'Llanowar Elves', 'mana']]), { iters: 300 });
  check('ストームの使われ方', 'Weather the Storm は構えたまま（唱えず、ストームの表にも出さない）', !(fog.play.castBy['Weather the Storm'] || [0])[5] && !fog.hasStorm);
  // Galvanic Relay: エンジンなので唱えず、撃てばいくつかを出す
  const relay = ManaSim.simulate(deck([[4, 'Galvanic Relay', 'combo'], [36, 'Mountain', 'land'], [20, 'Lightning Bolt', 'removal']]), { iters: 300 });
  check('ストームの使われ方', 'Galvanic Relay はエンジンとして唱えず、ストームの表を出す', !(relay.play.castBy['Galvanic Relay'] || [0])[5] && relay.hasStorm && relay.play.storm[3].can > 0, JSON.stringify(relay.play.storm[3]));
}

// ---------- ストームの段階2（決めに行くターン・唱え直し・Gaea's Will の素引き） ----------
{
  const deck = list => list.map(([qty, n]) => ({ qty, card: card(n), cat: /^(Swamp|Island|Mountain|Forest|Plains)$/.test(n) ? 'land' : 'x' }));
  const prep = n => ManaSim._test.prepare(deck([[4, n], [4, 'Swamp']]), []).cards.find(c => c.name === n);
  eq('ストームの燃料', 'Cabal Ritual は深淵なしで1つ増える', prep('Cabal Ritual').fast.hand.amt, 1);
  eq('ストームの燃料', "Lion's Eye Diamond は3つ", prep("Lion's Eye Diamond").fast.hand.amt, 3);
  check('ストームの燃料', "Lion's Eye Diamond は好きな色", prep("Lion's Eye Diamond").fast.hand.colors.length === 5 && prep("Lion's Eye Diamond").led);
  eq('ストームの燃料', 'Manamorphose はマナが増えない儀式', prep('Manamorphose').manaNeutral, true);
  eq('ストームの燃料', "Gaea's Will は墓地から唱え直せる", prep("Gaea's Will").recast, 'all');
  eq('ストームの燃料', "Yawgmoth's Will は墓地から唱え直せる", prep("Yawgmoth's Will").recast, 'all');
  eq('ストームの燃料', 'Past in Flames はインスタント・ソーサリーだけ', prep('Past in Flames').recast, 'is');
  eq('ストームの燃料', 'Demonic Tutor は手札に持ってくるサーチ', prep('Demonic Tutor').tutorHand, true);
  eq('ストームの燃料', 'Infernal Tutor（暗黒）は手札に持ってくるサーチ', prep('Infernal Tutor').tutorHand, true);
  eq('ストームの燃料', 'Beseech the Mirror は手札に持ってくるサーチではない（タダで唱える）', prep('Beseech the Mirror').tutorHand, false);
  const at = (r, t) => r.play.storm[t];
  // 儀式を溜める: 1ターン目に使わず、決めに行くターンにまとめて使う
  const rit = ManaSim.simulate(deck([[20, 'Dark Ritual'], [4, 'Tendrils of Agony'], [36, 'Swamp']]), { iters: 600 });
  check('決めに行くターン', 'ストームのデッキでは儀式を普段は唱えない', rit.play.spells.avg[0] < 0.2, rit.play.spells.avg.slice(0, 3).map(v => v.toFixed(2)).join(','));
  check('決めに行くターン', '溜めた儀式で2ターン目に Tendrils を撃てる', at(rit, 1).can > 0.3 && at(rit, 1).avg >= 1.5, JSON.stringify(at(rit, 1)));
  // Past in Flames: 儀式を唱え直してストームが増える
  const pif = ManaSim.simulate(deck([[16, 'Dark Ritual'], [4, 'Tendrils of Agony'], [6, 'Past in Flames'], [14, 'Swamp'], [10, 'Mountain'], [10, 'Swamp']]), { iters: 600 });
  const noPif = ManaSim.simulate(deck([[16, 'Dark Ritual'], [4, 'Tendrils of Agony'], [6, 'Swamp'], [14, 'Swamp'], [10, 'Mountain'], [10, 'Swamp']]), { iters: 600 });
  check('唱え直し', 'Past in Flames があるとストームが増える', at(pif, 4).avg > at(noPif, 4).avg + 0.3, `${at(noPif, 4).avg.toFixed(1)} → ${at(pif, 4).avg.toFixed(1)}`);
  // Beseech the Mirror で Gaea's Will を探してタダで唱える
  const base = [[12, 'Dark Ritual'], [4, 'Lotus Petal'], [4, 'Beseech the Mirror'], [4, 'Tendrils of Agony'], [24, 'Swamp']];
  const gw = ManaSim.simulate(deck([...base, [4, "Gaea's Will"], [8, 'Ponder']]), { iters: 600 });
  const noGw = ManaSim.simulate(deck([...base, [4, 'Ponder'], [8, 'Ponder']]), { iters: 600 });
  check('唱え直し', "Beseech the Mirror から Gaea's Will で唱え直してストームが増える", at(gw, 3).avg > at(noGw, 3).avg + 0.3, `${at(noGw, 3).avg.toFixed(1)} → ${at(gw, 3).avg.toFixed(1)}`);
  // Gaea's Will の素引きを分けて出す
  {
    const g = gw.play.stormGW, by = k => g && g.groups.find(o => o.key === k);
    check("Gaea's Willの素引き", '初手の枚数で分けたストームを出す（なし・残る・探せない）', !!g && g.names.includes("Gaea's Will") && g.copies === 4 && g.groups.map(o => o.key).join() === 'none,some,all' && by('some').share > 0.1 && by('some').rows[3].can != null,
      g && g.groups.map(o => `${o.key}:${o.share.toFixed(3)}`).join(' '));
    check("Gaea's Willの素引き", '4枚とも初手に来るのは「残る」よりずっと少ない', !!g && by('all').share < by('some').share / 10, g && `${by('all').share} / ${by('some').share}`);
    check("Gaea's Willの素引き", '割合の合計は 1', !!g && Math.abs(g.groups.reduce((a, o) => a + o.share, 0) - 1) < 1e-9);
    const one = ManaSim.simulate(deck([...base, [1, "Gaea's Will"], [11, 'Ponder']]), { iters: 600 }).play.stormGW;
    check("Gaea's Willの素引き", '1枚だけなら「残る」の行はない', !!one && one.copies === 1 && one.groups.map(o => o.key).join() === 'none,all', one && one.groups.map(o => o.key).join());
  }
  check("Gaea's Willの素引き", 'Gaea\'s Will がなければ分けない', !noGw.play.stormGW);
  // サーチで勝ち手段を持ってくる
  const tut = ManaSim.simulate(deck([[12, 'Dark Ritual'], [1, 'Tendrils of Agony'], [8, 'Demonic Tutor'], [15, 'Ponder'], [24, 'Swamp']]), { iters: 600 });
  const noTut = ManaSim.simulate(deck([[12, 'Dark Ritual'], [1, 'Tendrils of Agony'], [23, 'Ponder'], [24, 'Swamp']]), { iters: 600 });
  check('決めに行くターン', 'Demonic Tutor で勝ち手段を持ってきて撃てる', at(tut, 3).can > at(noTut, 3).can + 0.2, `${at(noTut, 3).can.toFixed(2)} → ${at(tut, 3).can.toFixed(2)}`);
}

// ---------- ストームの段階2の後半（High Tide・Wish でサイドボードから） ----------
{
  const deck = list => list.map(([qty, n]) => ({ qty, card: card(n), cat: /^(Swamp|Island|Mountain|Forest|Plains)$/.test(n) ? 'land' : 'x' }));
  const prep = n => ManaSim._test.prepare(deck([[4, n], [4, 'Island']]), []).cards.find(c => c.name === n);
  eq('High Tide', 'High Tide は島で増える', prep('High Tide').tide, 'Island');
  eq('Wish', 'Burning Wish はソーサリーを持ってくる', prep('Burning Wish').wish, 'sorcery');
  eq('Wish', 'Cunning Wish はインスタントを持ってくる', prep('Cunning Wish').wish, 'instant');
  eq('Wish', 'Wish はなんでも', prep('Wish').wish, 'any');
  const at = (r, t) => r.play.storm[t];
  // High Tide: 島が4枚あれば Mind's Desire（6マナ）に届く
  const md = [[4, "Mind's Desire"], [8, 'Brainstorm'], [8, 'Ponder'], [24, 'Island']];
  const tide = ManaSim.simulate(deck([...md, [8, 'High Tide'], [8, 'Island']]), { iters: 600 });
  const noTide = ManaSim.simulate(deck([...md, [16, 'Island']]), { iters: 600 });
  check('High Tide', "High Tide があると Mind's Desire を早く撃てる", at(tide, 3).can > at(noTide, 3).can + 0.2, `${at(noTide, 3).can.toFixed(2)} → ${at(tide, 3).can.toFixed(2)}`);
  // Wish: メインに勝ち手段がなくても、サイドボードから持ってきて撃てる
  const main = [[12, 'Desperate Ritual'], [4, 'Rite of Flame'], [4, 'Burning Wish'], [16, 'Ponder'], [24, 'Mountain']];
  const side = [{ qty: 1, card: card('Grapeshot') }, { qty: 1, card: card('Empty the Warrens') }];
  const w = ManaSim.simulate(deck(main), { iters: 600, side });
  check('Wish', 'サイドボードの勝ち手段を Burning Wish で持ってきて撃てる', w.hasStorm && at(w, 3).can > 0.3, w.hasStorm && JSON.stringify(at(w, 3)));
  const noSide = ManaSim.simulate(deck(main), { iters: 300 });
  check('Wish', 'サイドボードに勝ち手段がなければストームの表は出さない', !noSide.hasStorm);
  const cw = ManaSim.simulate(deck([...main.slice(0, 2), [4, 'Cunning Wish'], ...main.slice(3)]), { iters: 300, side });
  check('Wish', 'Cunning Wish ではソーサリーの勝ち手段を持ってこられない', !cw.hasStorm);
  // Lion's Eye Diamond: ストームでないデッキでは、手札がたくさんあるうちは使わない
  const led = ManaSim.simulate(deck([[4, "Lion's Eye Diamond"], [20, 'Ponder'], [12, 'Lightning Bolt'], [24, 'Mountain']]), { iters: 300 });
  const led0 = ManaSim.simulate(deck([[4, 'Ponder'], [20, 'Ponder'], [12, 'Lightning Bolt'], [24, 'Mountain']]), { iters: 300 });
  check("Lion's Eye Diamond", 'ストームでないデッキでは1ターン目のマナを大きく増やさない', led.play.avg[0] < led0.play.avg[0] + 0.3, `${led0.play.avg[0].toFixed(2)} → ${led.play.avg[0].toFixed(2)}`);
}

// ---------- ストームのカードの使われ方（2026-12-03 合意） ----------
{
  const deck = list => list.map(([qty, n]) => ({ qty, card: card(n), cat: /^(Swamp|Island|Mountain|Forest|Plains)$/.test(n) ? 'land' : 'x' }));
  const role = n => ManaSim._test.prepare(deck([[4, n], [4, 'Island']]), []).cards.find(c => c.name === n).stormRole;
  eq('ストームの使われ方2', 'Stormscale Scion はコピーがトークンになる勝ち手段', role('Stormscale Scion'), 'finish');
  eq('ストームの使われ方2', 'Aeve, Progenitor Ooze も勝ち手段', role('Aeve, Progenitor Ooze'), 'finish');
  eq('ストームの使われ方2', 'Dragonstorm はドラゴンを戦場に出す勝ち手段', role('Dragonstorm'), 'finish');
  eq('ストームの使われ方2', 'Sprouting Vines はコンボのパーツ', role('Sprouting Vines'), 'combo');
  // 条件つき: パンプ・ブロックできなくする（クリーチャー8枚以上）、増殖（毒カウンター）
  const sim = (list, n) => ManaSim.simulate(deck(list), { iters: 50 });
  const withCr = n => sim([[4, n], [12, 'Llanowar Elves'], [20, 'Ponder'], [12, 'Mountain'], [12, 'Forest']]);
  const noCr = n => sim([[4, n], [32, 'Ponder'], [12, 'Mountain'], [12, 'Forest']]);
  for (const n of ['Haze of Rage', 'Astral Steel', 'Ground Rift']) {
    check('ストームの使われ方2', `${n} はクリーチャーが8枚以上あれば勝ち手段`, withCr(n).hasStorm);
    check('ストームの使われ方2', `${n} はクリーチャーがなければ普通に唱える`, !noCr(n).hasStorm);
  }
  check('ストームの使われ方2', 'Ground Rift はブロッカーの数までの注記を出す', (withCr('Ground Rift').stormNoBlock || []).includes('Ground Rift'));
  check('ストームの使われ方2', 'Radstorm は毒カウンターを与えるカードがあればコンボのパーツ', sim([[4, 'Radstorm'], [8, 'Prologue to Phyresis'], [24, 'Ponder'], [24, 'Island']]).hasStorm);
  check('ストームの使われ方2', 'Radstorm は毒カウンターがなければ普通に唱える', !sim([[4, 'Radstorm'], [32, 'Ponder'], [24, 'Island']]).hasStorm);
}

// ---------- メカニズムの洗い出し（2026-12-03）で見つかった読み落とし ----------
{
  const prep = n => ManaSim._test.prepare([{ qty: 4, card: card(n), cat: 'x' }, { qty: 4, card: card('Island'), cat: 'land' }], []).cards.find(c => c.name === n);
  const hasAlt = n => (prep(n).alts || []).some(a => a.kind === 'alt');
  // ピッチ・代替コスト: 島を戻す・土地を生け贄・2枚追放・捨てる・手札を公開する
  check('代替コスト', 'Daze（島を1つ戻す）', hasAlt('Daze'), '');
  check('代替コスト', 'Gush（島を2つ戻す）', hasAlt('Gush'), '');
  check('代替コスト', 'Thwart（島を3つ戻す）', hasAlt('Thwart'), '');
  check('代替コスト', 'Fireblast（山を2つ生け贄）', hasAlt('Fireblast'), '');
  check('代替コスト', 'Commandeer（青いカードを2枚追放）', hasAlt('Commandeer'), '');
  check('代替コスト', 'Soul Spike（黒いカードを2枚追放）', hasAlt('Soul Spike'), '');
  check('代替コスト', 'Allosaurus Rider（緑のカードを2枚追放）', hasAlt('Allosaurus Rider'), '');
  check('代替コスト', 'Disrupting Shoal（MV X の青いカードを追放）', hasAlt('Disrupting Shoal'), '');
  check('代替コスト', 'Foil（島と別のカードを捨てる）', hasAlt('Foil'), '');
  check('代替コスト', 'Land Grant（土地がなければ手札を公開）', hasAlt('Land Grant'), '');
  check('代替コスト', 'Flare of Malice（黒いクリーチャーを生け贄）', hasAlt('Flare of Malice'), '');
  // 親和: アーティファクト以外
  check('コスト軽減', 'Salt Road Packbeast（クリーチャーへの親和）', (prep('Salt Road Packbeast').selfRed || []).some(r => r.kind === 'affinity' && r.per === 'creature'), '');
  // サイクリング: 土地を生け贄にするコスト
  check('サイクリング', 'Edge of Autumn（サイクリング—土地を生け贄）', !!prep('Edge of Autumn').cyc, '');
  // 追加の支払いつきの疾駆・出現
  check('代替コスト', 'Tenacious Underdog（威迫—{2}{B}{B}、2点）', (prep('Tenacious Underdog').alts || []).some(a => a.kind === 'blitz'), '');
  check('代替コスト', 'Crabomination（アーティファクトからの出現）', (prep('Crabomination').alts || []).some(a => a.kind === 'emerge'), '');
  // 一人回しでの使い方
  const deck = l => l.map(([q, n]) => ({ qty: q, card: card(n), cat: /^(Island|Mountain|Forest|Swamp)$/.test(n) ? 'land' : /^(Daze|Thwart)$/.test(n) ? 'disrupt' : 'x' }));
  const daze = ManaSim.simulate(deck([[4, 'Daze'], [20, 'Ponder'], [36, 'Island']]), { iters: 300 });
  check('代替コスト', 'Daze は島が1つあれば1ターン目から構えられる', daze.play.held[0] > daze.play.inHand[0] - 0.05, daze.play.held.slice(0, 2).map(v => v.toFixed(2)).join(','));
  const thwart = ManaSim.simulate(deck([[4, 'Thwart'], [20, 'Ponder'], [36, 'Island']]), { iters: 300 });
  check('代替コスト', 'Thwart は島が3つになるまで構えられない', thwart.play.held[1] === 0 && thwart.play.held[2] > 0.6, thwart.play.held.slice(0, 3).map(v => v.toFixed(2)).join(','));
  const gush = ManaSim.simulate(deck([[4, 'Gush'], [20, 'Ponder'], [36, 'Island']]), { iters: 300 });
  check('代替コスト', 'Gush は島を2つ戻して一人回しでも唱える', gush.play.castBy.Gush[1] > 0.4, gush.play.castBy.Gush.slice(0, 3).map(v => v.toFixed(2)).join(','));
  const fb = ManaSim.simulate(deck([[4, 'Fireblast'], [20, 'Ponder'], [36, 'Mountain']]), { iters: 300 });
  check('代替コスト', 'Fireblast（妨害でない）は山を生け贄にして一人回しでは唱えない', !(fb.play.castBy.Fireblast || [0, 0, 0, 0])[3], (fb.play.castBy.Fireblast || []).slice(0, 4).join(','));
}

// ---------- 引く・めくる・アンタップ（2026-12-03 合意） ----------
{
  const deck = l => l.map(([q, n]) => ({ qty: q, card: card(n), cat: /^(Island|Mountain|Forest|Swamp)$/.test(n) ? 'land' : 'x' }));
  const prep = n => ManaSim._test.prepare(deck([[4, n], [4, 'Island']]), []).cards.find(c => c.name === n);
  eq('引く', 'Deep Analysis（Target player draws two cards）は2枚引く', (prep('Deep Analysis').dig || {}).draw, 2);
  eq('引く', 'Faithless Looting は2枚引いて2枚捨てる', (prep('Faithless Looting').dig || {}).discard, 2);
  eq('めくる', 'Reckless Impulse は2枚を次のターンの終わりまで', JSON.stringify((prep('Reckless Impulse').dig || {}).impulse), JSON.stringify({ n: 2, next: true }));
  eq('めくる', 'Glimpse the Impossible は3枚をこのターン', JSON.stringify((prep('Glimpse the Impossible').dig || {}).impulse), JSON.stringify({ n: 3, next: false }));
  eq('アンタップ', 'Frantic Search は土地を3つアンタップ', prep('Frantic Search').untapLands, 3);
  eq('アンタップ', 'Turnabout は土地をすべてアンタップ', prep('Turnabout').untapLands, 99);
  check('アンタップ', 'Snap は戻す自分のクリーチャーが要る', prep('Snap').untapLands === 2 && prep('Snap').needOwnCreature);
  // 重いドロー（4マナ）も唱える
  const da = ManaSim.simulate(deck([[8, 'Deep Analysis'], [24, 'Ponder'], [28, 'Island']]), { iters: 300 });
  check('引く', 'Deep Analysis（4マナ）を一人回しで唱える', da.play.castBy['Deep Analysis'][4] > 0.5, da.play.castBy['Deep Analysis'].slice(0, 5).map(v => v.toFixed(2)).join(','));
  // めくったカードもプレイできる
  const imp = ManaSim.simulate(deck([[16, 'Reckless Impulse'], [4, 'Lightning Bolt'], [16, 'Daze'], [24, 'Mountain']]), { iters: 600 });
  const noImp = ManaSim.simulate(deck([[16, 'Daze'], [4, 'Lightning Bolt'], [16, 'Daze'], [24, 'Mountain']]), { iters: 600 });
  check('めくる', 'めくったカードもプレイできる（Lightning Bolt を唱える率が上がる）', imp.play.castBy['Lightning Bolt'][3] > noImp.play.castBy['Lightning Bolt'][3] + 0.03, `${noImp.play.castBy['Lightning Bolt'][3].toFixed(2)} → ${imp.play.castBy['Lightning Bolt'][3].toFixed(2)}`);
  // 2マナ以下の妨害のドロー（Prismari Charm）は今までどおりキャントリップとして唱える（#67 で唱えなくなっていた）
  const pc = ManaSim.simulate([[8, 'Prismari Charm', 'disrupt'], [24, 'Mind\'s Desire', 'x'], [14, 'Island', 'land'], [14, 'Mountain', 'land']].map(([q, n, cat]) => ({ qty: q, card: card(n), cat })), { iters: 300 });
  check('引く', '2マナ以下の妨害のドロー（Prismari Charm）は唱える', (pc.play.castBy['Prismari Charm'] || [0, 0, 0, 0])[3] > 0.3, (pc.play.castBy['Prismari Charm'] || []).slice(0, 4).map(v => v.toFixed(2)).join(','));
  // Snap: 自分のクリーチャーがいなければ唱えない
  const sn = ManaSim.simulate(deck([[8, 'Snap'], [24, 'Ponder'], [28, 'Island']]), { iters: 200 });
  check('アンタップ', 'Snap は自分のクリーチャーがいなければ唱えない', !(sn.play.castBy.Snap || [0, 0, 0, 0, 0, 0])[5]);
}

// ---------- ストームの大量ドロー（2026-12-03 合意） ----------
{
  const deck = l => l.map(([q, n]) => ({ qty: q, card: card(n), cat: /^(Island|Mountain|Forest|Swamp)$/.test(n) ? 'land' : 'x' }));
  const prep = n => ManaSim._test.prepare(deck([[4, n], [4, 'Island']]), []).cards.find(c => c.name === n);
  check('大量ドロー', 'Ad Nauseam を読む', prep('Ad Nauseam').adNaus);
  check('大量ドロー', 'Echo of Eons は引き直し', prep('Echo of Eons').wheel && !prep('Echo of Eons').untapLands);
  check('大量ドロー', 'Time Spiral は引き直し＋土地を6つアンタップ', prep('Time Spiral').wheel && prep('Time Spiral').untapLands === 6);
  check('大量ドロー', 'Necrodominance を読む', prep('Necrodominance').necro);
  const at = (r, t) => r.play.storm[t];
  // Ad Nauseam: 決めに行くターンに引いた儀式・勝ち手段を使える
  const base = [[12, 'Dark Ritual'], [4, 'Lotus Petal'], [2, 'Tendrils of Agony'], [18, 'Ponder'], [20, 'Swamp']];
  const ad = ManaSim.simulate(deck([...base, [4, 'Ad Nauseam']]), { iters: 500 });
  const noAd = ManaSim.simulate(deck([...base, [4, 'Ponder']]), { iters: 500 });
  check('大量ドロー', 'Ad Nauseam があると撃てる率とストームが上がる', at(ad, 4).can > at(noAd, 4).can + 0.05 && at(ad, 4).avg > at(noAd, 4).avg, `${at(noAd, 4).can.toFixed(2)}/${at(noAd, 4).avg.toFixed(1)} → ${at(ad, 4).can.toFixed(2)}/${at(ad, 4).avg.toFixed(1)}`);
  // Necrodominance: ドロー・ステップを飛ばし、終了ステップに手札5枚まで引く
  const nd = ManaSim.simulate(deck([[12, 'Necrodominance'], [24, 'Ponder'], [24, 'Swamp']]), { iters: 300 });
  check('大量ドロー', 'Necrodominance を唱える', nd.play.castBy.Necrodominance[3] > 0.5);
  // 引き直し: 手札が多いうちは唱えない
  const ec = ManaSim.simulate(deck([[20, 'Echo of Eons'], [40, 'Island']]), { iters: 300 });
  check('大量ドロー', 'Echo of Eons は手札が多いうちは唱えない（6ターン目までほぼ唱えない）', (ec.play.castBy['Echo of Eons'] || [0, 0, 0, 0, 0, 0])[5] < 0.2, (ec.play.castBy['Echo of Eons'] || []).join(','));
}

// ---------- Underworld Breach（2026-12-03 合意） ----------
{
  const deck = l => l.map(([q, n]) => ({ qty: q, card: card(n), cat: /^(Island|Mountain|Swamp|Volcanic Island)$/.test(n) ? 'land' : 'x' }));
  const prep = n => ManaSim._test.prepare(deck([[4, n], [4, 'Island']]), []).cards.find(c => c.name === n);
  check('Breach', 'Underworld Breach を読む', prep('Underworld Breach').breach);
  check('Breach', 'Brain Freeze は自分にも撃てる勝ち手段', prep('Brain Freeze').selfMill && prep('Brain Freeze').stormRole === 'finish');
  const base = [[4, 'Brain Freeze'], [4, 'Black Lotus'], [8, 'Dark Ritual'], [16, 'Ponder'], [8, 'Brainstorm'], [20, 'Volcanic Island']];
  const br = ManaSim.simulate(deck([...base, [8, 'Underworld Breach']]), { iters: 500 });
  const noBr = ManaSim.simulate(deck([...base, [8, 'Fireblast']]), { iters: 500 });
  check('Breach', 'Breach 入りのストームのデッキはループの率を出す', Array.isArray(br.play.breachLoop) && br.play.breachLoop[4] > 0.05, br.play.breachLoop && br.play.breachLoop.map(v => v.toFixed(2)).join(','));
  check('Breach', 'Breach がなければループの率は出さない', noBr.play.breachLoop == null);
  check('Breach', '脱出でストームが増える（唱えられない埋め草と比べて）', br.play.storm[4].avg > noBr.play.storm[4].avg, `${noBr.play.storm[4].avg.toFixed(1)} → ${br.play.storm[4].avg.toFixed(1)}`);
}

// ---------- Breach のループのパーツをサーチで探す（2026-12-03 合意） ----------
{
  const deck = l => l.map(([q, n]) => ({ qty: q, card: card(n), cat: /^(Island|Volcanic Island)$/.test(n) ? 'land' : 'x' }));
  const prep = n => ManaSim._test.prepare(deck([[4, n], [4, 'Island']]), []).cards.find(c => c.name === n);
  eq('サーチ', 'Merchant Scroll は青いインスタントを探す', JSON.stringify(prep('Merchant Scroll').tutorFind), JSON.stringify({ color: 'U', type: 'Instant' }));
  check('サーチ', 'Gifts Ungiven を読む', prep('Gifts Ungiven').gifts);
  const base = [[1, 'Brain Freeze'], [1, 'Black Lotus'], [2, 'Underworld Breach'], [8, 'Ponder'], [8, 'Brainstorm'], [8, 'Dark Ritual'], [20, 'Volcanic Island']];
  const tut = ManaSim.simulate(deck([...base, [4, 'Demonic Tutor'], [4, 'Merchant Scroll'], [4, 'Gifts Ungiven']]), { iters: 600 });
  const noTut = ManaSim.simulate(deck([...base, [12, 'Fireblast']]), { iters: 600 });
  check('サーチ', 'サーチでループのパーツを探すとループの率が上がる', tut.play.breachLoop[4] > noTut.play.breachLoop[4] + 0.05, `${noTut.play.breachLoop[4].toFixed(2)} → ${tut.play.breachLoop[4].toFixed(2)}`);
  // Merchant Scroll で Brain Freeze を持ってきて撃つ（ループでない普段の撃ち方）
  const ms = ManaSim.simulate(deck([[1, 'Brain Freeze'], [8, 'Merchant Scroll'], [12, 'Dark Ritual'], [19, 'Ponder'], [20, 'Volcanic Island']]), { iters: 600 });
  const noMs = ManaSim.simulate(deck([[1, 'Brain Freeze'], [8, 'Fireblast'], [12, 'Dark Ritual'], [19, 'Ponder'], [20, 'Volcanic Island']]), { iters: 600 });
  check('サーチ', 'Merchant Scroll で Brain Freeze を持ってきて撃てる', ms.play.storm[3].can > noMs.play.storm[3].can + 0.2, `${noMs.play.storm[3].can.toFixed(2)} → ${ms.play.storm[3].can.toFixed(2)}`);
}

// ---------- 誘発のドロー・ライフ回復（2026-12-07 合意） ----------
{
  const deck = l => l.map(([q, n]) => ({ qty: q, card: card(n), cat: /Land/.test(card(n).typeLine) ? 'land' : 'x' }));
  const prep = n => ManaSim._test.prepare(deck([[4, n], [4, 'Island']]), []).cards.find(c => c.name === n);
  const w = n => (prep(n).trigs || []).map(t => t.when).join(',');
  eq('誘発', 'Guide of Souls はほかのクリーチャーが出るたびにライフ', JSON.stringify(prep('Guide of Souls').trigs[0]), JSON.stringify({ draw: 0, life: 1, when: 'creature', another: true, minPower: 0 }));
  eq('誘発', 'The Theorist は相手のドロー・ステップに引く', w('The Theorist, Jace Beleren'), 'turn');
  eq('誘発', 'Psychic Frog は戦闘ダメージで引く', w('Psychic Frog'), 'combat');
  eq('誘発', 'Sheoldred は自分が引くたびにライフ', w('Sheoldred, the Apocalypse'), 'youDraw');
  eq('誘発', 'The Endstone は呪文を唱えるたび・土地を置くたびに引く', JSON.stringify(prep('The Endstone').trigs), JSON.stringify([{ draw: 1, life: 0, when: 'cast', noncreature: false, land: true }]));
  check('誘発', 'Phlage は出たら生け贄になるので、出たときの分だけ', prep("Phlage, Titan of Fire's Fury").trigs[0].once === true && prep("Phlage, Titan of Fire's Fury").trigs[0].etb === true);
  eq('誘発', 'Orcish Bowmasters（相手が引くたび）は数えない', w('Orcish Bowmasters'), '');
  // 呪文の種類の条件と「1ターンに1回だけ」（2026-12-07 再集計で Grixis Affinity の Basim を数えすぎていた）
  const bs = prep('Basim Ibn Ishaq').trigs[0];
  check('誘発', 'Basim Ibn Ishaq は歴史的な呪文だけ・1ターンに1回', bs.spellType === 'historic' && bs.oncePerTurn === true, JSON.stringify(bs));
  const ei = prep('Enduring Innocence').trigs[0];
  check('誘発', 'Enduring Innocence はパワー2以下・1ターンに1回', ei.maxPower === 2 && ei.oncePerTurn === true, JSON.stringify(ei));
  const ba = ManaSim.simulate(deck([[8, 'Basim Ibn Ishaq'], [16, 'Mox Sapphire'], [20, 'Island'], [16, 'Lightning Bolt']]), { iters: 400 });
  check('誘発', 'Basim のドローは1ターンに1回まで（同じターンに何枚 Mox を唱えても）', ba.play.acts.every(a => a.draw <= 1.05), ba.play.acts.map(a => a.draw.toFixed(2)).join(','));
  // 一人回しで行動として数える
  const acts = (r, t, k) => r.play.acts[t - 1][k];
  const gs = ManaSim.simulate(deck([[8, 'Guide of Souls'], [12, 'Psychic Frog'], [20, 'City of Brass'], [20, 'Fireblast']]), { iters: 400 });
  check('誘発', 'Guide of Souls のライフ回復を数える（3ターン目）', acts(gs, 3, 'life') > 0.1, acts(gs, 3, 'life'));
  check('誘発', 'Psychic Frog の戦闘ダメージのドローを数える（4ターン目）', acts(gs, 4, 'draw') > 0.3, acts(gs, 4, 'draw'));
  const sh = ManaSim.simulate(deck([[12, 'Sheoldred, the Apocalypse'], [24, 'Swamp'], [24, 'Fireblast']]), { iters: 400 });
  check('誘発', 'Sheoldred は引くたびにライフ（6ターン目）', acts(sh, 6, 'life') > 0.5, acts(sh, 6, 'life'));
}

// ---------- Jeska's Will のモードと Mox の脱出（2026-12-07 合意） ----------
{
  const deck = l => l.map(([q, n]) => ({ qty: q, card: card(n), cat: /^(Island|Mountain|Volcanic Island)$/.test(n) ? 'land' : 'x' }));
  const prep = n => ManaSim._test.prepare(deck([[4, n], [4, 'Island']]), []).cards.find(c => c.name === n);
  check('Jeska', "Jeska's Will のマナのモードを読む", prep("Jeska's Will").jeska);
  check('Jeska', "Jeska's Will のめくるモードも残す", prep("Jeska's Will").dig && prep("Jeska's Will").dig.impulse && prep("Jeska's Will").dig.impulse.n === 3);
  // 相手の手札（自分の1ターン目7枚、毎ターン1枚ずつ減る）の分だけマナが出るので、決めに行くときのストームが増える
  const base = [[4, 'Grapeshot'], [8, 'Dark Ritual'], [4, 'Lotus Petal'], [16, 'Ponder'], [8, 'Brainstorm'], [20, 'Volcanic Island']];
  // 撃てたゲームの平均なので差は +1 前後（直す前のコードでも同じ乱数で 0.96）。乱数を固定して +0.7 で見る（2026-12-07: 乱数しだいで落ちることがあった）
  const jw = ManaSim.simulate(deck([...base, [8, "Jeska's Will"]]), { iters: 1000, seed: 1 });
  const noJw = ManaSim.simulate(deck([...base, [8, 'Fireblast']]), { iters: 1000, seed: 1 });
  check('Jeska', "Jeska's Will のマナでストームが増える（3ターン目。相手の手札5枚で+2）", jw.play.storm[2].avg > noJw.play.storm[2].avg + 0.7, `${noJw.play.storm[2].avg.toFixed(1)} → ${jw.play.storm[2].avg.toFixed(1)}`);
  check('Jeska', "相手の手札が3枚以下になったら、めくるモードで使う（6ターン目もストームが落ちない）", jw.play.storm[5].avg > noJw.play.storm[5].avg, `${noJw.play.storm[5].avg.toFixed(1)} → ${jw.play.storm[5].avg.toFixed(1)}`);
  // Breach: Brain Freeze で自分を削り、削った Mox を脱出してマナにする
  const bb = [[4, 'Brain Freeze'], [8, 'Underworld Breach'], [8, 'Dark Ritual'], [12, 'Ponder'], [8, 'Brainstorm'], [20, 'Volcanic Island']];
  const mox = ManaSim.simulate(deck([...bb, [12, 'Mox Sapphire']]), { iters: 600 });
  const noMox = ManaSim.simulate(deck([...bb, [12, 'Fireblast']]), { iters: 600 });
  check('Breach', '削った Mox を脱出してマナにする（ストームが増える）', mox.play.storm[3].avg > noMox.play.storm[3].avg, `${noMox.play.storm[3].avg.toFixed(1)} → ${mox.play.storm[3].avg.toFixed(1)}`);
}

// ---------- 発見は踏み倒し（2026-12-07 合意） ----------
{
  const roles = n => Roles.inspect(card(n)).roles;
  check('発見の役割', 'Trumpeting Carnosaur（出たときに発見）は踏み倒し', roles('Trumpeting Carnosaur').includes('cheat'), JSON.stringify(roles('Trumpeting Carnosaur')));
  check('発見の役割', 'Primordial Gnawer（死亡時に発見）は踏み倒し', roles('Primordial Gnawer').includes('cheat'), JSON.stringify(roles('Primordial Gnawer')));
  check('発見の役割', 'Chimil（毎ターン発見）は踏み倒し', roles('Chimil, the Inner Sun').includes('cheat'), JSON.stringify(roles('Chimil, the Inner Sun')));
  check('発見の役割', 'U.S.S. Discovery（出たとき・攻撃したとき）は踏み倒し', roles('U.S.S. Discovery, at Black Alert').includes('cheat'), JSON.stringify(roles('U.S.S. Discovery, at Black Alert')));
  check('発見の役割', '続唱も踏み倒し', roles('Shardless Agent').includes('cheat'), JSON.stringify(roles('Shardless Agent')));
}

// ---------- Brainstorm は2枚戻す（2026-12-07 合意） ----------
{
  const deck = l => l.map(([q, n]) => ({ qty: q, card: card(n), cat: /Island/.test(n) ? 'land' : 'x' }));
  const prep = n => ManaSim._test.prepare(deck([[4, n], [4, 'Island']]), []).cards.find(c => c.name === n);
  eq('Brainstorm', 'Brainstorm は3枚引いて2枚を上に戻す', JSON.stringify(prep('Brainstorm').dig.putBack), JSON.stringify({ n: 2, top: true }));
  const r = ManaSim.simulate(deck([[20, 'Island'], [16, 'Brainstorm'], [24, "Gaea's Will"]]), { iters: 60, trace: 40, seed: 3 });
  const t1 = r.play.traces.map(g => g[0]).filter(t => t.cast.length === 1 && t.cast[0] === 'Brainstorm' && t.drops === 1);
  check('Brainstorm', '1ターン目に Brainstorm を1回唱えたら手札は6枚（7−土地−Brainstorm＋3−2）', t1.length > 0 && t1.every(t => t.hand.length === 6), JSON.stringify(t1.map(t => t.hand.length)));
  // 戻すのは手札では使えないカード（マナ・コストのない待機カード）から: 島40枚・Brainstorm 16枚・Gaea's Will 4枚で、
  // 1ターン目に Brainstorm を唱えたゲームでは Gaea's Will を手札に残さない（土地は1枚使って、余った島は戻す候補の2番目）
  const r2 = ManaSim.simulate(deck([[40, 'Island'], [16, 'Brainstorm'], [4, "Gaea's Will"]]), { iters: 300, trace: 300, seed: 5 });
  const g1 = r2.play.traces.map(g => g[0]).filter(t => t.cast.includes('Brainstorm'));
  check('Brainstorm', "1ターン目の Brainstorm のあと Gaea's Will を手札に残さない", g1.length > 50 && g1.filter(t => t.hand.includes("Gaea's Will")).length <= g1.length * 0.05, /* 3枚以上抱えたときだけ残る */ `${g1.filter(t => t.hand.includes("Gaea's Will")).length}/${g1.length}`);
}

// ---------- 踏み倒しの統合（2026-12-07 合意） ----------
{
  check('踏み倒し', '小カテゴリは「踏み倒し」の1つ', !Roles.ROLES.some(r => r.id === 'cheatloop') && Roles.ROLES.find(r => r.id === 'cheat').label === '踏み倒し');
  eq('踏み倒し', '保存済みの「継続的な踏み倒し」は「踏み倒し」に読み替える', JSON.stringify(Roles.normalizeRoles(['cheatloop', 'tutor'])), JSON.stringify(['cheat', 'tutor']));
  const r = Roles.inspect(card('U.S.S. Discovery, at Black Alert')).roles;
  check('踏み倒し', '1回きりと繰り返しの両方を持つカードも1つとして数える', r.filter(x => x === 'cheat').length === 1 && !r.includes('cheatloop'), JSON.stringify(r));
}

// ---------- 発見の読み方と協約（2026-12-07 合意） ----------
{
  const deck = l => l.map(([q, n]) => ({ qty: q, card: card(n), cat: /^(Island|Forest|Mountain)$/.test(n) ? 'land' : 'x' }));
  const prep = n => ManaSim._test.prepare(deck([[4, n], [4, 'Island']]), []).cards.find(c => c.name === n);
  eq('発見', 'Trumpeting Carnosaur は出たときに発見5', prep('Trumpeting Carnosaur').discover, 5);
  eq('発見', 'U.S.S. Discovery は「出たとき・攻撃したとき」の出たときで発見5', prep('U.S.S. Discovery, at Black Alert').discover, 5);
  eq('発見', 'Quintorius Kand は忠誠度能力の発見4（出たターンに使える）', prep('Quintorius Kand').discover, 4);
  eq('発見', "Swashbuckler's Whip の起動型の発見10は数えない", prep("Swashbuckler's Whip").discover, 0);
  eq('発見', 'Primordial Gnawer の死亡時の発見は数えない', prep('Primordial Gnawer').discover, 0);
  eq('発見', 'Chimil は終了ステップに毎ターン発見5', prep('Chimil, the Inner Sun').discoverEnd, 5);
  eq('協約', 'Hamlet Glutton は協約で2軽くなる', JSON.stringify(prep('Hamlet Glutton').bargain), JSON.stringify({ red: 2, mana: 0 }));
  eq('協約', 'Ice Out は協約で1軽くなる', (prep('Ice Out').bargain || {}).red, 1);
  eq('協約', 'Realm-Scorcher Hellkite は協約で4マナ出る', (prep('Realm-Scorcher Hellkite').bargain || {}).mana, 4);
  // Mox（戦場のアーティファクト）を協約に使って Hamlet Glutton を軽く唱える
  const gl = ManaSim.simulate(deck([[8, 'Hamlet Glutton'], [8, 'Mox Sapphire'], [20, 'Forest'], [24, 'Fireblast']]), { iters: 600 });
  check('協約', 'アーティファクトを協約に使って Hamlet Glutton を早く唱える（6ターン目に4割以上）', gl.play.castBy['Hamlet Glutton'][5] > 0.4, gl.play.castBy['Hamlet Glutton'].join(','));
  check('協約', '協約に使える手段を出す', gl.play.bargain && gl.play.bargain.fodder.some(x => x.name === 'Mox Sapphire' && x.qty === 8) && gl.play.bargain.ok[2] > 0.5, JSON.stringify(gl.play.bargain && gl.play.bargain.ok));
  const noBg = ManaSim.simulate(deck([[8, 'Fireblast'], [20, 'Forest'], [32, 'Fireblast']]), { iters: 100 });
  check('協約', '協約のカードがなければ出さない', noBg.play.bargain == null);
}

// ---------- 土地のないデッキ・両面カードの土地（2026-12-03 合意） ----------
{
  // テスト用の架空のカード（両面の裏が土地）
  const mdfc = { name: 'Test Flood // Test Cove', faceNames: ['Test Flood', 'Test Cove'], typeLine: 'Sorcery // Land', oracle: 'Draw seven cards.\n//\n{T}: Add {U}.', manaCost: '{6}{U} // ', cmc: 7, colors: ['U'], producedMana: ['U'], layout: 'modal_dfc' };
  const deck = l => l.map(([q, n]) => ({ qty: q, card: typeof n === 'string' ? card(n) : n, cat: n === 'Island' ? 'land' : 'x' }));
  const md = ManaSim._test.prepare(deck([[4, mdfc]]), []).cards[0];
  check('両面の土地', '裏が土地の両面カードを読む', !!md.mdfc && md.mdfc.p.colors.includes('U') && !md.land);
  // 土地0枚・両面カードだけのデッキも一人回しする
  const r = ManaSim.simulate(deck([[20, mdfc], [20, 'Ponder'], [20, 'Lotus Petal']]), { iters: 300 });
  check('両面の土地', '土地が0枚のデッキも一人回しする', !!r);
  check('両面の土地', '手札に土地がなければ両面カードを土地として置く', r && r.play.avg[2] >= 2, r && r.play.avg.slice(0, 3).map(v => v.toFixed(2)).join(','));
  // 土地があれば両面カードは土地として置かない（土地を優先）
  const r2 = ManaSim.simulate(deck([[4, mdfc], [24, 'Island'], [32, 'Ponder']]), { iters: 300 });
  const r3 = ManaSim.simulate(deck([[4, 'Fireblast'], [24, 'Island'], [32, 'Ponder']]), { iters: 300 });
  check('両面の土地', '土地が足りるデッキではマナはほとんど変わらない', Math.abs(r2.play.avg[2] - r3.play.avg[2]) < 0.15, `${r3.play.avg[2].toFixed(2)} → ${r2.play.avg[2].toFixed(2)}`);
  // キープ: 両面カードを土地として数える
  const hand = ManaSim._test.prepare(deck([[1, mdfc], [1, 'Island'], [5, 'Ponder']]), []).cards;
  const hand2 = ManaSim._test.prepare(deck([[2, mdfc], [5, 'Ponder']]), []).cards;
  check('両面の土地', '両面カードの土地でもキープできる', ManaSim._test.keepable(hand2, { cards: hand2, lands: [] }) === true);
}

// ---------- ターンを終える引き直し（Day's Undoing 型） ----------
{
  // テスト用の架空のカード（Day's Undoing と同じ書き方）
  const undo = { name: 'Test Undoing', typeLine: 'Sorcery', oracle: "Each player shuffles their hand and graveyard into their library, then draws seven cards. If it's your turn, end the turn.", manaCost: '{2}{U}', cmc: 3, colors: ['U'], layout: 'normal' };
  const deck = l => l.map(([q, n]) => ({ qty: q, card: typeof n === 'string' ? card(n) : n, cat: /Island/.test(n) ? 'land' : 'x' }));
  const u = ManaSim._test.prepare(deck([[4, undo]]), []).cards[0];
  check('ターン終了', '「If it\'s your turn, end the turn」を読む', u.endTurn && u.wheel);
  // 手札が多いうちは唱えない。手札が減ったら唱える（ほかに唱えるものがなくなってから）
  const r = ManaSim.simulate(deck([[8, undo], [22, 'Volcanic Island'], [30, 'Lightning Bolt']]), { iters: 300 });
  check('ターン終了', '手札が減ってから唱える', (r.play.castBy['Test Undoing'] || [0, 0, 0, 0, 0, 0])[1] < 0.2 && (r.play.castBy['Test Undoing'] || [0, 0, 0, 0, 0, 0])[5] > 0.3, (r.play.castBy['Test Undoing'] || []).map(v => v.toFixed(2)).join(','));
}

// ---------- 引き直しのフラッシュバック（Echo of Eons） ----------
{
  const deck = l => l.map(([q, n]) => ({ qty: q, card: typeof n === 'string' ? card(n) : n, cat: /Island/.test(n) ? 'land' : 'x' }));
  const echo = ManaSim._test.prepare(deck([[4, 'Echo of Eons']]), []).cards[0];
  check('フラッシュバック', 'Echo of Eons のフラッシュバック {2}{U} を読む', !!echo.flashback && echo.flashback.generic === 2 && echo.flashback.pips.U === 1);
  // Faithless Looting で捨てた Echo of Eons を、手札が減ったらフラッシュバックで唱える
  const noFb = Object.assign({}, card('Echo of Eons'), { name: 'Echo Without Flashback', oracle: card('Echo of Eons').oracle.split('\n')[0] });
  const base = [[8, 'Faithless Looting'], [22, 'Volcanic Island'], [22, 'Lightning Bolt']];
  const fb = ManaSim.simulate(deck([[8, 'Echo of Eons'], ...base]), { iters: 400 });
  const nofb = ManaSim.simulate(deck([[8, noFb], ...base]), { iters: 400 });
  const at = (r, n) => (r.play.castBy[n] || [0, 0, 0, 0, 0, 0])[5];
  check('フラッシュバック', '捨てた Echo of Eons をフラッシュバックで唱える', at(fb, 'Echo of Eons') > at(nofb, 'Echo Without Flashback') + 0.05, `${at(nofb, 'Echo Without Flashback').toFixed(2)} → ${at(fb, 'Echo of Eons').toFixed(2)}`);
}

// ---------- Necrodominance の手札の上限 ----------
{
  const deck = l => l.map(([q, n]) => ({ qty: q, card: card(n), cat: /Swamp|Island/.test(n) ? 'land' : 'x' }));
  const r = ManaSim.simulate(deck([[12, 'Necrodominance'], [12, 'Brainstorm'], [12, 'Dark Ritual'], [12, 'Swamp'], [12, 'Volcanic Island']]), { iters: 200, trace: 20 });
  let over = 0, turns = 0;
  r.play.traces.forEach(g => { let on = false; g.forEach(t => { if ((t.cast || []).includes('Necrodominance')) on = true; else if (on) { turns++; if (t.hand.length > 5) over++; } }); });
  check('Necrodominance', 'Necrodominance が出たあとは手札が5枚を超えない', turns > 10 && over === 0, `${over}/${turns}`);
}

// ---------- 公開して山分け（Fact or Fiction） ----------
{
  const fof = ManaSim._test.prepare([{ qty: 4, card: card('Fact or Fiction'), cat: 'x' }], []).cards[0];
  eq('山分け', 'Fact or Fiction は2枚引く扱い', (fof.dig || {}).draw, 2);
}

// ---------- フラッシュバック（2026-12-04 合意） ----------
{
  const deck = l => l.map(([q, n]) => ({ qty: q, card: typeof n === 'string' ? card(n) : n, cat: /Island|Mountain/.test(n) ? 'land' : 'x' }));
  const fbOf = n => ManaSim._test.prepare(deck([[1, n]]), []).cards[0].flashback;
  check('フラッシュバック', 'Deep Analysis の「Flashback—{1}{U}, Pay 3 life」を読む（ライフは数えない）', JSON.stringify(fbOf('Deep Analysis')) === JSON.stringify({ generic: 1, pips: { U: 1 } }));
  check('フラッシュバック', 'Faithless Looting の「Flashback {2}{R}」を読む', JSON.stringify(fbOf('Faithless Looting')) === JSON.stringify({ generic: 2, pips: { R: 1 } }));
  // テスト用の架空のカード: マナ以外の追加コストのフラッシュバックは読まない
  const sac = { name: 'Test Sac Flashback', typeLine: 'Sorcery', oracle: 'Draw two cards.\nFlashback—{1}{B}, Sacrifice a creature.', manaCost: '{2}{B}', cmc: 3, colors: ['B'], layout: 'normal' };
  check('フラッシュバック', '生け贄などの追加コストつきは読まない', fbOf(sac) == null);
  // ほかに動きがないとき（マナが余ったとき）に墓地からフラッシュバックする
  const noFb = Object.assign({}, card('Deep Analysis'), { name: 'Deep Analysis Without Flashback', oracle: 'Target player draws two cards.' });
  const fb = ManaSim.simulate(deck([[8, 'Deep Analysis'], [30, 'Island'], [22, 'Fireblast']]), { iters: 300 });
  const nofb = ManaSim.simulate(deck([[8, noFb], [30, 'Island'], [22, 'Fireblast']]), { iters: 300 });
  check('フラッシュバック', '余ったマナで墓地の Deep Analysis をフラッシュバックする', fb.play.spells.avg[5] > nofb.play.spells.avg[5] + 0.3, `${nofb.play.spells.avg[5].toFixed(2)} → ${fb.play.spells.avg[5].toFixed(2)}`);
}

// ---------- 土地のサイクリング（2026-12-04 合意） ----------
{
  const ent = l => l.map(([q, c]) => ({ qty: q, card: typeof c === 'string' ? card(c) : c, cat: /Land/.test((typeof c === 'string' ? card(c) : c).typeLine) ? 'land' : 'x' }));
  const lc = (r, n) => r.play.landCycled[n];
  // A: 戦場の土地がいちばん重い呪文のマナ総量に届いたら、余った Triome をサイクリングする
  const rA = ManaSim.simulate(ent([[8, 'Indatha Triome'], [16, 'Plains'], [36, 'Lightning Bolt']]), { iters: 300 });
  check('土地のサイクリング', '1マナの呪文だけのデッキでは余った Triome をサイクリングする', lc(rA, 'Indatha Triome') > 0.5, lc(rA, 'Indatha Triome'));
  const big = { name: 'Test Big Spell', typeLine: 'Sorcery', oracle: 'You gain 1 life.', manaCost: '{6}', cmc: 6, colors: [], layout: 'normal' };
  const rA2 = ManaSim.simulate(ent([[8, 'Indatha Triome'], [16, 'Plains'], [36, big]]), { iters: 300 });
  check('土地のサイクリング', '6マナの呪文があるデッキでは6つ目の土地まで置く（ほぼサイクリングしない）', lc(rA2, 'Indatha Triome') < lc(rA, 'Indatha Triome') / 3, `${lc(rA2, 'Indatha Triome')} vs ${lc(rA, 'Indatha Triome')}`);
  // B: 足りない色があれば Ash Barrens で基本土地を探す。足りていれば土地として置く
  const bear = { name: 'Test Blue Bear', typeLine: 'Creature — Bear', oracle: '', manaCost: '{1}{U}', cmc: 2, colors: ['U'], power: '2', toughness: '2', layout: 'normal' };
  const rB = ManaSim.simulate(ent([[4, 'Ash Barrens'], [16, 'Mountain'], [4, 'Island'], [36, bear]]), { iters: 300 });
  check('土地のサイクリング', '青が足りないときは Ash Barrens で島を探す', lc(rB, 'Ash Barrens') > 0.2, lc(rB, 'Ash Barrens'));
  const rB2 = ManaSim.simulate(ent([[4, 'Ash Barrens'], [20, 'Island'], [36, bear]]), { iters: 300 });
  check('土地のサイクリング', '色が足りていれば Ash Barrens は土地として置く', lc(rB2, 'Ash Barrens') < 0.05, lc(rB2, 'Ash Barrens'));
}

// ---------- 一人回しの監査（2026-12-07 合意） ----------
{
  const deck = l => l.map(([q, n]) => ({ qty: q, card: card(n), cat: /Land/.test(card(n).typeLine) ? 'land' : 'x' }));
  const list = [[4, 'Brainstorm'], [4, 'Ponder'], [4, 'Dark Ritual'], [4, 'Lotus Petal'], [4, 'Faithless Looting'], [4, 'Reckless Impulse'], [4, 'Snap'],
    [4, 'Amulet of Vigor'], [4, 'Simic Growth Chamber'], [4, 'Lightning Bolt'], [4, 'Fireblast'], [8, 'Volcanic Island'], [8, 'Island']];
  const plain = ManaSim.simulate(deck(list), { iters: 200, seed: 11, mulligan: true });
  const au = ManaSim.simulate(deck(list), { iters: 200, seed: 11, mulligan: true, audit: 200 });
  eq('監査', '監査しても一人回しの数字は変わらない', au.play.avg, plain.play.avg);
  eq('監査', '監査したゲーム数', au.play.audit.games, 200);
  eq('監査', 'ふつうのデッキでは起きてはいけないことが起きない', au.play.audit.counts, {});
  check('監査', '監査しないときは結果に audit がない', plain.play.audit == null);
}

// ---------- 監査で見つかったもの（2026-12-07 合意） ----------
{
  const deck = l => l.map(([q, n]) => { const c = typeof n === 'string' ? card(n) : n; return { qty: q, card: c, cat: /Land/.test(c.typeLine) ? 'land' : 'x' }; });
  // Yavimaya, Cradle of Growth（架空のカードで代用）: 自分も〈フォレスト〉なので {G} を出し、ほかの土地も {G} を出せる
  const yav = { name: 'Test Yavimaya', typeLine: 'Legendary Land', oracle: 'Each land is a Forest in addition to its other land types.', manaCost: '', cmc: 0, colors: [], producedMana: ['G'], layout: 'normal' };
  const yp = ManaSim.landProfile(yav);
  check('監査の指摘', 'Yavimaya は {G} を出す土地', yp.base === 1 && yp.colors.includes('G') && yp.grant && yp.grant.type === 'Forest', JSON.stringify({ base: yp.base, colors: yp.colors }));
  const gg = { name: 'Test Green Bear', typeLine: 'Creature — Bear', oracle: '', manaCost: '{G}{G}', cmc: 2, colors: ['G'], power: '2', toughness: '2', layout: 'normal' };
  const withY = ManaSim.simulate(deck([[8, yav], [16, 'Wastes'], [36, gg]]), { iters: 400, seed: 2 });
  const noY = ManaSim.simulate(deck([[8, 'Forest'], [16, 'Wastes'], [36, gg]]), { iters: 400, seed: 2 });
  check('監査の指摘', 'Yavimaya があれば Wastes も {G} を出す（森8枚より緑2マナが出やすい）', withY.play.colorMana[1].G > noY.play.colorMana[1].G + 0.2, `${noY.play.colorMana[1].G} vs ${withY.play.colorMana[1].G}`);
  // 探査で追放したインスタント・ソーサリーは、墓地からフラッシュバックしない（Hogaak と Faithless Looting）
  const cruise = { name: 'Test Cruise', typeLine: 'Sorcery', oracle: 'Delve (Each card you exile from your graveyard while casting this spell pays for {1}.)\nDraw three cards.', manaCost: '{7}{U}', cmc: 8, colors: ['U'], layout: 'normal' };
  // （起きるのはまれで、このテストは直す前のコードでも通る。本番の確認は Audit simulation の Jund Hogaak）
  const lo = ManaSim.simulate(deck([[12, 'Faithless Looting'], [16, 'Lightning Bolt'], [12, cruise], [20, 'Volcanic Island']]), { iters: 400, seed: 4, audit: 400 });
  eq('監査の指摘', '探査で追放したものを墓地から唱えない（墓地の数がおかしくならない）', lo.play.audit.counts.graveyard || 0, 0);
  // クリンナップ: 手札は7枚まで。捨てるのは墓地に置いてもよいカードから
  const cl = ManaSim.simulate(deck([[44, 'Fireblast'], [4, 'Ponder'], [12, 'Island']]), { iters: 300, seed: 5, audit: 300 });
  eq('監査の指摘', 'ターンの終わりに手札が8枚以上残らない', cl.play.audit.over7, 0);
}

// ---------- 読み取り表（2026-12-07 合意の「一人回しの精査」B） ----------
{
  const t = ManaSim.readTable(['Brainstorm', 'Reaping the Graves', 'Simic Growth Chamber'].map(n => ({ qty: 4, card: card(n), cat: 'x' })));
  const row = n => t.find(x => x.name === n);
  check('読み取り表', 'Brainstorm は「3枚引いて2枚戻す」と読み、読み落としの候補はない', row('Brainstorm').reads.some(r => /3枚 2枚戻す/.test(r)) && !row('Brainstorm').unread.length, JSON.stringify(row('Brainstorm')));
  check('読み取り表', '墓地から戻す効果を読んでいなければ候補に出る（Reaping the Graves）', row('Reaping the Graves').unread.some(u => u.kind === '墓地から'), JSON.stringify(row('Reaping the Graves').unread));
  check('読み取り表', '土地はマナと性質を出す（Simic Growth Chamber）', /2マナ \[GU\] タップイン バウンス/.test(row('Simic Growth Chamber').reads[0]), row('Simic Growth Chamber').reads[0]);
}

// ---------- 読み取り表で見つかったもの（2026-12-08 合意） ----------
{
  const deck = l => l.map(([q, n]) => { const c = typeof n === 'string' ? card(n) : n; return { qty: q, card: c, cat: /Land/.test(c.typeLine) ? 'land' : 'x' }; });
  const sum = (r, k) => r.play.acts.reduce((a, x) => a + (x[k] || 0), 0);
  // 出たときに引く（Baleful Strix・Mulldrifter）、引いて捨てる（Seasoned Cryomancer）
  // 今までは行動の数（acts）として数えるだけで、実際には引いていなかった。引いた分だけ次の呪文を唱えられる
  const strixPlain = { ...card('Baleful Strix'), name: 'Test Strix', oracle: 'Flying, deathtouch' };
  const strix = ManaSim.simulate(deck([[16, 'Baleful Strix'], [24, 'City of Brass'], [20, 'Fireblast']]), { iters: 400, seed: 3 });
  const plainS = ManaSim.simulate(deck([[16, strixPlain], [24, 'City of Brass'], [20, 'Fireblast']]), { iters: 400, seed: 3 });
  const spells6 = r => r.play.spells.avg[5];
  check('読み取りの修正', 'Baleful Strix は出たときに実際に1枚引く（引いた分だけ呪文を多く唱える）', spells6(strix) > spells6(plainS) + 0.1 && sum(strix, 'draw') > 1, `${spells6(plainS)} → ${spells6(strix)}`);
  const cryo = ManaSim.simulate(deck([[16, 'Seasoned Cryomancer'], [24, 'Island'], [20, 'Fireblast']]), { iters: 300, seed: 3, audit: 300 });
  check('読み取りの修正', 'Seasoned Cryomancer は2枚引いて2枚捨てる（手札の数え間違いなし）', sum(cryo, 'draw') > 1 && !Object.keys(cryo.play.audit.counts).length, JSON.stringify(cryo.play.audit.counts));
  // Quantum Riddler: 手札が1枚以下なら1枚多く引く
  const zero = { name: 'Test Zero', typeLine: 'Artifact Creature — Construct', oracle: '', manaCost: '{0}', cmc: 0, colors: [], layout: 'normal', power: '1', toughness: '1' };
  const rid = card('Quantum Riddler');
  const ridPlain = { ...rid, name: 'Test Riddler', oracle: 'Flying\nWhen this creature enters, draw a card.' };
  const withR = ManaSim.simulate(deck([[12, rid], [24, 'Island'], [24, zero]]), { iters: 400, seed: 6 });
  const noR = ManaSim.simulate(deck([[12, ridPlain], [24, 'Island'], [24, zero]]), { iters: 400, seed: 6 });
  check('読み取りの修正', 'Quantum Riddler は手札が1枚以下なら1枚多く引く', sum(withR, 'draw') > sum(noR, 'draw') + 0.3, `${sum(noR, 'draw')} → ${sum(withR, 'draw')}`);
  // Simian Spirit Guide: 手札から追放して {R}。クリーチャーとしては唱えない
  const ssg = ManaSim._test.prepare(deck([[4, 'Simian Spirit Guide']])).cards[0];
  check('読み取りの修正', 'Simian Spirit Guide は手札から使うマナ', ssg.fast && ssg.fast.hand && ssg.fast.hand.kind === 'exile', JSON.stringify(ssg.fast));
  // Mox Diamond: 土地を1枚捨てる（捨てずに出していた）
  const freeMox = { ...card('Mox Diamond'), name: 'Test Mox', oracle: '{T}: Add one mana of any color.' };
  const md = ManaSim.simulate(deck([[8, 'Mox Diamond'], [20, 'Volcanic Island'], [32, 'Fireblast']]), { iters: 400, seed: 8 });
  const fm = ManaSim.simulate(deck([[8, freeMox], [20, 'Volcanic Island'], [32, 'Fireblast']]), { iters: 400, seed: 8 });
  check('読み取りの修正', 'Mox Diamond は土地を捨てるので、捨てない Mox よりマナが少ない（3ターン目）', md.play.avg[2] < fm.play.avg[2] - 0.1, `${fm.play.avg[2]} vs ${md.play.avg[2]}`);
}

// ---------- Scapeshift と Summoner's Pact（2026-12-08: 再集計が落ちた件） ----------
{
  const deck = l => l.map(([q, n]) => { const c = card(n); return { qty: q, card: c, cat: /Land/.test(c.typeLine) ? 'land' : 'x' }; });
  let err = null;
  try { ManaSim.simulate(deck([[1, 'Primeval Titan'], [8, "Summoner's Pact"], [8, 'Scapeshift'], [4, 'Amulet of Vigor'], [8, 'Simic Growth Chamber'], [23, 'Forest'], [8, 'Fireblast']]), { iters: 2000, seed: 1 }); } catch (e) { err = e.message; }
  check('Scapeshift', 'Pact だけ手札にあり、目標のタイタンがライブラリーにないときも落ちない', !err, err);
}

// ---------- ゲームログ（2026-12-08 合意の「一人回しの精査」C） ----------
{
  const deck = l => l.map(([q, n]) => { const c = card(n); return { qty: q, card: c, cat: /Land/.test(c.typeLine) ? 'land' : 'x' }; });
  const list = [[8, 'Brainstorm'], [4, 'Lightning Bolt'], [8, 'Fireblast'], [20, 'Volcanic Island'], [20, 'Island']];
  const plain = ManaSim.simulate(deck(list), { iters: 100, seed: 2 });
  const lg = ManaSim.simulate(deck(list), { iters: 100, seed: 2, log: 2 });
  eq('ゲームログ', 'ログを取っても一人回しの数字は変わらない', lg.play.avg, plain.play.avg);
  eq('ゲームログ', 'ログは先手・後手それぞれ最初の2ゲーム', [lg.play.logs.length, lg.draw.logs.length], [2, 2]);
  const other = ManaSim.simulate(deck(list), { iters: 1, seed: 99, log: 1 });
  const same = ManaSim.simulate(deck(list), { iters: 1, seed: 2, log: 1 });
  check('ゲームログ', 'seed を変えると別のゲームになる（同じ seed なら同じ）', JSON.stringify(other.play.logs[0]) !== JSON.stringify(same.play.logs[0]) && JSON.stringify(same.play.logs[0]) === JSON.stringify(lg.play.logs[0]));
  const lines = ManaSim.formatLog(lg.play.logs[0]);
  check('ゲームログ', '初手と6ターン分の行がある', /^初手: /.test(lines[0]) && lines.length === 7 && /^6T: /.test(lines[6]), lines.join('\n'));
  const all = lg.play.logs.concat(ManaSim.simulate(deck(list), { iters: 100, seed: 5, log: 20 }).play.logs).flatMap(l => ManaSim.formatLog(l)).join('\n');
  check('ゲームログ', 'Brainstorm で引いたカードと戻したカードが書かれる', /Brainstorm で引く [^｜]+｜/.test(all) && /戻す: /.test(all), all.slice(0, 600));
}

// ---------- ゲームログで見つかったもの（2026-12-08 合意） ----------
{
  const deck = l => l.map(([q, n, cat]) => { const c = typeof n === 'string' ? card(n) : n; return { qty: q, card: c, cat: cat || (/Land/.test(c.typeLine) ? 'land' : 'x') }; });
  // Wasteland・Strip Mine は起動せずに土地として残す。土地破壊の手段としては数える
  const ws = ManaSim.simulate(deck([[12, 'Wasteland'], [12, 'Strip Mine'], [36, 'Fireblast']]), { iters: 300, seed: 4 });
  check('ログの指摘', 'Wasteland・Strip Mine を割らずに残す（5ターン目の土地が4枚以上）', ws.play.lands[4].n > 3.5, ws.play.lands[4].n);
  check('ログの指摘', '起動できる Wasteland は土地破壊の手段として数える', ws.play.acts[2].ld > 0.5, ws.play.acts[2].ld);
  // ソーサリーの手札破壊は構えずに唱える
  const ts = ManaSim.simulate(deck([[4, 'Thoughtseize', 'disrupt'], [4, 'Duress', 'disrupt'], [20, 'Swamp'], [32, 'Fireblast']]), { iters: 300, seed: 4 });
  check('ログの指摘', 'Thoughtseize・Duress は早めに唱える（3ターン目までに唱えた割合が5割以上）', (ts.play.castBy.Thoughtseize || [])[2] > 0.5 * (ts.play.seenBy.Thoughtseize || [])[2], JSON.stringify([ts.play.castBy.Thoughtseize, ts.play.seenBy.Thoughtseize]));
  // Seasoned Pyromancer は捨ててから引く
  const sp = ManaSim._test.prepare(deck([[4, 'Seasoned Pyromancer']])).cards[0];
  check('ログの指摘', 'Seasoned Pyromancer は2枚捨ててから2枚引く', sp.trigs.some(t => t.when === 'self' && t.draw === 2 && t.discard === 2 && t.discardFirst), JSON.stringify(sp.trigs));
  // 墓地を使い切るデッキ（Bazaar・発掘）は注記
  const dredger = { name: 'Test Dredger', typeLine: 'Creature — Zombie', oracle: 'Dredge 5', manaCost: '{3}{B}', cmc: 4, colors: ['B'], layout: 'normal', power: '2', toughness: '2' };
  const dr = ManaSim.simulate(deck([[4, 'Bazaar of Baghdad'], [8, dredger], [20, 'Swamp'], [28, 'Fireblast']]), { iters: 50, seed: 1 });
  check('ログの指摘', 'Bazaar・発掘のデッキは gyEngine', dr.gyEngine === true && !ws.gyEngine);
  const loam = { name: 'Test Loam', typeLine: 'Sorcery', oracle: 'Return up to two target land cards from your graveyard to your hand.\nDredge 3', manaCost: '{1}{G}', cmc: 2, colors: ['G'], layout: 'normal' };
  const lands = ManaSim.simulate(deck([[4, loam], [24, 'Forest'], [32, 'Fireblast']]), { iters: 20, seed: 1 });
  const dredgeOnly = ManaSim.simulate(deck([[8, dredger], [24, 'Swamp'], [28, 'Fireblast']]), { iters: 20, seed: 1 });
  check('ログの指摘', 'Life from the Loam だけ（発掘を持つソーサリー）は gyEngine にしない。発掘クリーチャー4枚以上ならする', !lands.gyEngine && dredgeOnly.gyEngine === true);
  // ログ: サイクリングで引いたカード
  const cycler = { name: 'Test Cycler', typeLine: 'Creature — Beast', oracle: 'Cycling {1}', manaCost: '{7}{B}', cmc: 8, colors: ['B'], layout: 'normal', power: '5', toughness: '5', keywords: ['Cycling'] };
  const cyc = ManaSim.simulate(deck([[12, cycler], [20, 'Swamp'], [28, 'Fireblast']]), { iters: 30, seed: 2, log: 10 });
  const cl = cyc.play.logs.flatMap(l => ManaSim.formatLog(l));
  check('ログの指摘', 'サイクリングで引いたカードは「サイクリングで引く」と書く', cl.some(x => /サイクリングで引く/.test(x)), cl.slice(0, 8).join('\n'));
}

// ---------- ANT の見積もり（2026-12-13）: 暗黒・金属術・刻印・Extrapolate・Gaea's Will の連鎖 ----------
{
  const deck = list => list.map(([qty, n, cat]) => ({ qty, card: card(n), cat: cat || (/Land/.test(card(n).typeLine) ? 'land' : 'x') }));
  const prep = list => ManaSim._test.prepare(deck(list), []).cards;
  const one = n => prep([[4, n], [4, 'Swamp']]).find(c => c.name === n);
  eq('ANT', 'Infernal Tutor は暗黒（手札0枚で何でも探せる）', !!(one('Infernal Tutor').tutorHand && one('Infernal Tutor').hellbent), true);
  eq('ANT', 'Mox Opal は金属術', !!one('Mox Opal').rock.metal, true);
  eq('ANT', 'Chrome Mox は刻印', !!one('Chrome Mox').rock.imprint, true);
  eq('ANT', 'Extrapolate the Impossible は2枚から相手が選ぶウィッシュ', one('Extrapolate the Impossible').wish, 'pick2');
  eq('ANT', 'Malevolent Rumble は上4枚からパーマネントを手札に、残りは墓地', [one('Malevolent Rumble').digPerm, one('Malevolent Rumble').digPermGy], [4, true]);
  eq('ANT', 'Cabal Ritual はスレッショルドで2つ増える', one('Cabal Ritual').thresh, 2);

  // 金属術: Mox Opal だけではマナが出ない（2枚目は出さない）
  const opal = ManaSim.simulate(deck([[4, 'Mox Opal'], [20, 'Swamp'], [36, 'Fireblast']]), { iters: 400, seed: 3 });
  const base = ManaSim.simulate(deck([[20, 'Swamp'], [40, 'Fireblast']]), { iters: 400, seed: 3 });
  check('ANT', 'Mox Opal だけでは金属術が成立せずマナが増えない', Math.abs(opal.play.avg[2] - base.play.avg[2]) < 0.15, JSON.stringify([opal.play.avg[2], base.play.avg[2]]));
  // 金属術が成立するデッキ（アーティファクトが多いストームのデッキ）では Mox Opal を早めに出してマナを使う（2026-12-14）
  const artBase = [[12, 'Amulet of Vigor'], [4, 'Tendrils of Agony'], [8, 'Dark Ritual'], [18, 'Swamp']];
  const artOpal = ManaSim.simulate(deck([...artBase, [4, 'Mox Opal'], [14, 'Fireblast']]), { iters: 400, seed: 9 });
  const artNone = ManaSim.simulate(deck([...artBase, [18, 'Fireblast']]), { iters: 400, seed: 9 });
  check('ANT', 'アーティファクトが多いストームのデッキでは Mox Opal を出して4ターン目のマナが増える', artOpal.hasStorm && artOpal.play.avg[3] > artNone.play.avg[3] + 0.15, JSON.stringify([artOpal.play.avg[3], artNone.play.avg[3]]));
  // 刻印: 色のあるカードがなければ Chrome Mox はマナを出さない
  const crNo = ManaSim.simulate(deck([[4, 'Chrome Mox'], [20, 'Wastes'], [36, 'Thought-Knot Seer']]), { iters: 400, seed: 3 });
  const crBase = ManaSim.simulate(deck([[20, 'Wastes'], [40, 'Thought-Knot Seer']]), { iters: 400, seed: 3 });
  const crYes = ManaSim.simulate(deck([[4, 'Chrome Mox'], [20, 'Wastes'], [36, 'Fireblast']]), { iters: 400, seed: 3 });
  check('ANT', 'Chrome Mox は刻印するカードがなければマナを出さない', Math.abs(crNo.play.avg[1] - crBase.play.avg[1]) < 0.15, JSON.stringify([crNo.play.avg[1], crBase.play.avg[1]]));
  check('ANT', 'Chrome Mox は色のあるカードを刻印してマナを出す', crYes.play.avg[1] > crBase.play.avg[1] + 0.2, JSON.stringify([crYes.play.avg[1], crBase.play.avg[1]]));

  // 暗黒: 手札に唱えられないカード（待機できない Ancestral Vision）が残ると Infernal Tutor で勝ち手段を探せない。LED を割れば探せる
  const hbList = extra => [[4, 'Infernal Tutor'], [1, 'Tendrils of Agony'], [8, 'Dark Ritual'], [20, 'Swamp'], ...extra];
  const hbNo = ManaSim.simulate(deck(hbList([[27, 'Ancestral Vision']])), { iters: 400, seed: 5 });
  const hbLed = ManaSim.simulate(deck(hbList([[4, "Lion's Eye Diamond"], [23, 'Ancestral Vision']])), { iters: 400, seed: 5 });
  check('ANT', '手札が残ると暗黒で探せない（4ターン目に撃てる率は Tendrils を引いた分だけ）', hbNo.play.storm[3].can < 0.15, JSON.stringify(hbNo.play.storm[3]));
  check('ANT', 'マナ・コストのない Ancestral Vision は手札から唱えない（待機できなければ持ったまま）', !(hbNo.play.castBy['Ancestral Vision'] || [0, 0, 0, 0])[3], JSON.stringify(hbNo.play.castBy['Ancestral Vision']));
  check('ANT', 'LED を対応して割れば暗黒で探せる', hbLed.play.storm[3].can > hbNo.play.storm[3].can + 0.1, JSON.stringify([hbLed.play.storm[3].can, hbNo.play.storm[3].can]));

  // Extrapolate the Impossible: 違う名前の勝ち手段が2枚あれば撃ち方になる。1種類だけなら相手はもう片方（勝ち手段でないカード）を渡す
  const exMain = deck([[4, 'Extrapolate the Impossible'], [8, 'Dark Ritual'], [20, 'Swamp'], [28, 'Fireblast']]);
  const ex2 = ManaSim.simulate(exMain, { iters: 400, seed: 6, side: deck([[1, 'Tendrils of Agony'], [1, 'Grapeshot']]) });
  const ex1 = ManaSim.simulate(exMain, { iters: 400, seed: 6, side: deck([[1, 'Tendrils of Agony'], [1, 'Duress']]) });
  check('ANT', 'Extrapolate は違う名前の勝ち手段2枚で撃ち方になる', ex2.play.storm[3].can > 0.2, JSON.stringify(ex2.play.storm[3]));
  check('ANT', 'Extrapolate は勝ち手段が1種類だけなら撃ち方にならない', !ex1.hasStorm || !(ex1.play.storm[3].can > 0), JSON.stringify(ex1.play.storm && ex1.play.storm[3]));

  // ANT（ユーザーのリスト）: Infernal Tutor → Beseech → Gaea's Will の連鎖で3ターン目のストームが伸びる
  const ant = [[4, 'Polluted Delta'], [3, 'Verdant Catacombs'], [1, 'Swamp'], [1, 'Undercity Sewers'], [1, 'Hedge Maze'], [1, 'Underground Sea'], [1, 'Tropical Island'], [1, 'Bayou'], [2, 'Boseiju, Who Endures'],
    [3, 'Cabal Therapy', 'disrupt'], [2, 'Duress', 'disrupt'], [3, 'Veil of Summer', 'disrupt'], [4, 'Brainstorm'], [4, 'Dark Ritual'], [1, 'Cabal Ritual'], [4, "Lion's Eye Diamond"], [4, 'Lotus Petal'],
    [3, 'Chrome Mox'], [2, 'Mox Opal'], [4, 'Infernal Tutor'], [3, 'Extrapolate the Impossible'], [2, "Gaea's Will"], [1, 'Beseech the Mirror'], [1, 'Ad Nauseam'], [1, 'Tendrils of Agony'], [3, 'Malevolent Rumble']];
  const antSide = deck([[1, 'Duress'], [1, 'Thoughtseize'], [1, 'Beseech the Mirror'], [1, 'Tendrils of Agony']]);
  const withGW = ManaSim.simulate(deck(ant), { iters: 1500, seed: 7, side: antSide });
  const noGW = ManaSim.simulate(deck(ant.map(([q, n, c]) => n === "Gaea's Will" ? [q, 'Swamp'] : [q, n, c])), { iters: 1500, seed: 7, side: antSide });
  check('ANT', 'ANT: 3ターン目に動いてストーム8以上が15%以上', withGW.play.storm[2][8] > 0.15, JSON.stringify(withGW.play.storm[2]));
  check('ANT', 'ANT: Gaea\'s Will の連鎖で3ターン目のストーム8以上が増える', withGW.play.storm[2][8] > noGW.play.storm[2][8] + 0.04, JSON.stringify([withGW.play.storm[2][8], noGW.play.storm[2][8]]));
}

// ---------- Breach のループの率（2026-12-21: ヴィンテージ Lurrus Breach で低すぎた） ----------
{
  const deck = l => l.map(([q, n]) => ({ qty: q, card: card(n), cat: /Land/.test(card(n).typeLine) ? 'land' : 'x' }));
  eq('Breach', 'Stock Up は上5枚から2枚を手札に', [ManaSim.digSpec(card('Stock Up')).dig, ManaSim.digSpec(card('Stock Up')).digTake], [5, 2]);
  check('Breach', 'Flow State は墓地にインスタントとソーサリーがあれば2枚', ManaSim.digSpec(card('Flow State')).digTake2 === true && ManaSim.digSpec(card('Flow State')).digTake === 1);
  // 2枚取れるので手札と戦場の土地の合計が増える（1枚だけのつもりの同じカードと比べる。4ターン目の終わり）
  const one = Object.assign({}, card('Stock Up'), { name: 'Test Stock One', oracle: card('Stock Up').oracle.replace('Put two of them', 'Put one of them') });
  const su = l => l.map(([q, c]) => ({ qty: q, card: c, cat: /Land/.test(c.typeLine) ? 'land' : 'x' }));
  const cards4 = c => { const r = ManaSim.simulate(su([[20, c], [20, card('Island')], [20, card('Fireblast')]]), { iters: 300, seed: 3, log: 300 }); return r.play.logs.reduce((a, l) => a + l.turns[3].hand + l.turns[3].landsOut, 0) / r.play.logs.length; };
  const two = cards4(card('Stock Up')), one1 = cards4(one);
  check('Breach', 'Stock Up で2枚取るので手札が増える', two > one1 + 0.3, `${one1.toFixed(2)} → ${two.toFixed(2)}`);
  // Brain Freeze で自分を削った中の Black Lotus を脱出して続けられる: Lotus 1枚がデッキにあるだけでループの率が上がる
  // （Dark Ritual もマナが出るカードになるので入れない）
  const base = [[4, 'Underworld Breach'], [4, 'Brain Freeze'], [16, 'Ponder'], [8, 'Brainstorm'], [20, 'Volcanic Island']];
  const lotus = ManaSim.simulate(deck([...base, [1, 'Black Lotus'], [7, 'Fireblast']]), { iters: 1500, seed: 5 });
  const noLotus = ManaSim.simulate(deck([...base, [8, 'Fireblast']]), { iters: 1500, seed: 5 });
  check('Breach', '削った山札の Black Lotus でループする（5ターン目）', lotus.play.breachLoop[4] > noLotus.play.breachLoop[4] + 0.25, `${noLotus.play.breachLoop[4].toFixed(3)} → ${lotus.play.breachLoop[4].toFixed(3)}`);
  // Urza's Saga の3章でストームのデッキは Black Lotus を持ってきてマナにする
  const saga = ManaSim.simulate(deck([[8, "Urza's Saga"], [12, 'Volcanic Island'], [4, 'Black Lotus'], [4, 'Mox Sapphire'], [4, 'Grapeshot'], [8, 'Dark Ritual'], [20, 'Ponder']]), { iters: 40, seed: 2, log: 40 });
  check('Breach', "Urza's Saga で Black Lotus を持ってくる", saga.play.logs.some(lg => ManaSim.formatLog(lg).join('\n').includes("Urza's Saga で引く Black Lotus")));
}

// ---------- Breach の第2弾（2026-12-26）: 決めに行くターンに掘る・墓地の脱出・Mox のマナ・準備ターンのサーチ ----------
{
  const deck = l => l.map(([q, n]) => ({ qty: q, card: card(n), cat: /Land/.test(card(n).typeLine) ? 'land' : 'x' }));
  // マナが出続けるカードがなくても、Brain Freeze で自分を削って Mox を脱出し、相手のライブラリーを削り切れることがある
  const moxen = ManaSim.simulate(deck([[4, 'Underworld Breach'], [4, 'Brain Freeze'], [12, 'Mox Sapphire'], [16, 'Ponder'], [24, 'Volcanic Island']]), { iters: 1500, seed: 4 });
  check('Breach2', 'Lotus・儀式なしでも Mox の脱出で削り切る（6ターン目）', moxen.play.breachLoop[5] > 0.02, moxen.play.breachLoop[5].toFixed(3));
  // 決めに行くターンに Ancestral Recall を唱えて掘る: Ancestral があるとループの率が上がる
  const base = [[4, 'Underworld Breach'], [4, 'Brain Freeze'], [4, 'Black Lotus'], [20, 'Volcanic Island']];
  const anc = ManaSim.simulate(deck([...base, [16, 'Ancestral Recall'], [12, 'Fireblast']]), { iters: 1500, seed: 6 });
  const noAnc = ManaSim.simulate(deck([...base, [28, 'Fireblast']]), { iters: 1500, seed: 6 });
  check('Breach2', 'Ancestral Recall で掘りながら探す（2ターン目）', anc.play.breachLoop[1] > noAnc.play.breachLoop[1] + 0.25, `${noAnc.play.breachLoop[1].toFixed(3)} → ${anc.play.breachLoop[1].toFixed(3)}`);
  // 準備ターンに Merchant Scroll で Brain Freeze を探す
  const sc = ManaSim.simulate(deck([[4, 'Underworld Breach'], [2, 'Brain Freeze'], [4, 'Merchant Scroll'], [4, 'Black Lotus'], [24, 'Volcanic Island'], [22, 'Fireblast']]), { iters: 40, seed: 2, log: 40 });
  check('Breach2', '準備ターンに Merchant Scroll を唱える', sc.play.logs.some(lg => /唱える[^\n]*Merchant Scroll/.test(ManaSim.formatLog(lg).join('\n'))));
}

// ---------- 相棒（2027-01-01） ----------
{
  const DeckIO = require(path.join(ROOT, 'js/deckio.js'));
  const ar = DeckIO.parseText('Companion\n1 Lurrus of the Dream-Den\n\nDeck\n4 Island\n\nSideboard\n1 Pyroblast');
  eq('相棒', 'Arena 形式の Companion はサイドボードへ', [ar.main.map(e => e.name), ar.side.map(e => e.name).sort()], [['Island'], ['Lurrus of the Dream-Den', 'Pyroblast']]);
  const E = l => l.map(([q, n]) => ({ qty: q, card: card(n) }));
  const co = (m, sd) => { const r = ManaSim.companionOf(E(m), E(sd)); return r && [r.name, r.ok]; };
  eq('相棒', '相棒のカードがなければ null', ManaSim.companionOf(E([[4, 'Island']]), E([[2, 'Brainstorm']])), null);
  eq('相棒', 'Lurrus: パーマネントが全部マナ総量2以下', co([[20, 'Island'], [4, 'Mox Sapphire'], [4, 'Brainstorm'], [4, 'Force of Will']], [[1, 'Lurrus of the Dream-Den']]), ['Lurrus of the Dream-Den', true]);
  eq('相棒', 'Lurrus: マナ総量3のパーマネントがあると満たさない', co([[20, 'Island'], [4, 'Dress Down'], [4, 'Seasoned Pyromancer']], [[1, 'Lurrus of the Dream-Den']]), ['Lurrus of the Dream-Den', false]);
  eq('相棒', 'Yorion: 80枚以上', [co([[60, 'Island']], [[1, 'Yorion, Sky Nomad']]), co([[80, 'Island']], [[1, 'Yorion, Sky Nomad']])], [['Yorion, Sky Nomad', false], ['Yorion, Sky Nomad', true]]);
  eq('相棒', 'Lutri: 土地でないカードは1枚ずつ', [co([[20, 'Island'], [1, 'Brainstorm'], [1, 'Ponder']], [[1, 'Lutri, the Spellchaser']]), co([[20, 'Island'], [2, 'Brainstorm']], [[1, 'Lutri, the Spellchaser']])], [['Lutri, the Spellchaser', true], ['Lutri, the Spellchaser', false]]);
  eq('相棒', 'Jegantha: 同じマナ・シンボルが2つ', [co([[20, 'Island'], [4, 'Stock Up']], [[1, 'Jegantha, the Wellspring']]), co([[20, 'Island'], [4, 'Force of Will']], [[1, 'Jegantha, the Wellspring']])], [['Jegantha, the Wellspring', true], ['Jegantha, the Wellspring', false]]);
  eq('相棒', 'Keruga・Obosh・Gyruda: マナ総量の条件', [co([[20, 'Island'], [4, 'Stock Up']], [[1, 'Keruga, the Macrosage']]), co([[20, 'Island'], [4, 'Stock Up'], [4, 'Brainstorm']], [[1, 'Obosh, the Preypiercer']]), co([[20, 'Island'], [4, 'Time Walk']], [[1, 'Gyruda, Doom of Depths']])], [['Keruga, the Macrosage', true], ['Obosh, the Preypiercer', true], ['Gyruda, Doom of Depths', true]]);
  // 一人回し: 相棒を手札に加えて唱える（監査で出所不明にならない）。ヴィンテージ Lurrus Breach（2026-12 のユーザーのリスト）
  const lb = [[1, 'Mox Ruby'], [1, 'Flooded Strand'], [2, 'Tundra'], [1, 'Mox Sapphire'], [1, 'Merchant Scroll'], [4, 'Force of Will'], [1, 'Underground Sea'], [1, 'Mox Jet'], [1, 'Ancestral Recall'], [1, 'Brain Freeze'], [1, 'Mana Crypt'], [1, 'Scalding Tarn'], [1, 'Mental Misstep'], [1, 'Mox Pearl'], [2, 'Flusterstorm'], [4, 'Flow State'], [2, 'Force of Negation'], [1, 'Island'], [1, 'Mox Emerald'], [1, 'Time Walk'], [1, 'Gitaxian Probe'], [3, 'Underworld Breach'], [1, 'Meticulous Archive'], [1, 'Brainstorm'], [4, 'Stock Up'], [3, 'Prismatic Ending'], [1, 'Vexing Bauble'], [1, 'Gifts Ungiven'], [1, 'Demonic Tutor'], [1, 'Black Lotus'], [1, 'Sink into Stupor // Soporific Springs'], [2, 'Hexing Squelcher'], [3, 'Volcanic Island'], [1, "Urza's Saga"], [1, 'Dress Down'], [1, 'Tolarian Academy'], [1, 'Sol Ring'], [4, 'Lórien Revealed']];
  const lbE = lb.map(([q, n]) => ({ qty: q, card: card(n), cat: /Land/.test(card(n).typeLine) ? 'land' : 'x' }));
  eq('相棒', 'Lurrus Breach のリストは 60枚で Lurrus の条件を満たす', [lbE.reduce((a, e) => a + e.qty, 0), ManaSim.companionOf(lbE, E([[1, 'Lurrus of the Dream-Den'], [3, 'Force of Will']])).ok], [60, true]);
  const withL = ManaSim.simulate(lbE, { iters: 600, seed: 1, companion: card('Lurrus of the Dream-Den'), audit: 100 });
  check('相棒', 'Lurrus を手札に加えて戦場に出す（6ターン目）', withL.play.companion && withL.play.companion.hand[5] > 0.5 && withL.play.companion.bf[5] > 0.4, withL.play.companion && `${withL.play.companion.hand[5].toFixed(2)} / ${withL.play.companion.bf[5].toFixed(2)}`);
  check('相棒', '監査で相棒が出所不明にならない', !Object.keys((withL.play.audit || {}).counts || {}).length, JSON.stringify((withL.play.audit || {}).counts));
  eq('相棒', '相棒を渡さなければ行は出ない', ManaSim.simulate(lbE, { iters: 50, seed: 1 }).play.companion, null);
  const lg = ManaSim.simulate(lbE, { iters: 30, seed: 2, companion: card('Lurrus of the Dream-Den'), log: 30 });
  check('相棒', 'ゲームログに相棒を手札に加えた行', lg.play.logs.some(l => ManaSim.formatLog(l).join('\n').includes('相棒を手札に加える（{3}） Lurrus of the Dream-Den')));
  // Lurrus が戦場にいれば、決めに行くターンに使った Black Lotus を墓地からもう一度唱える（能力のない同じ重さの相棒と比べる）
  const plain = Object.assign({}, card('Lurrus of the Dream-Den'), { name: 'Test Companion Cat', oracle: card('Lurrus of the Dream-Den').oracle.split('\nOnce during')[0] });
  const sE = [[4, 'Black Lotus'], [4, 'Grapeshot'], [24, 'Volcanic Island'], [4, 'Mox Sapphire'], [24, 'Fireblast']].map(([q, n]) => ({ qty: q, card: card(n), cat: /Land/.test(card(n).typeLine) ? 'land' : 'x' }));
  const a = ManaSim.simulate(sE, { iters: 800, seed: 3, companion: card('Lurrus of the Dream-Den') }), b = ManaSim.simulate(sE, { iters: 800, seed: 3, companion: plain });
  check('相棒', 'Lurrus で Black Lotus を唱え直してストームが増える（6ターン目）', a.play.storm[5].avg > b.play.storm[5].avg + 0.3, `${b.play.storm[5].avg.toFixed(2)} → ${a.play.storm[5].avg.toFixed(2)}`);
}

// ---------- 結果 ----------
for (const r of results) console.log(r);
console.log(`\n${pass} passed, ${fail} failed` + (todoFail + todoPass ? `, todo ${todoFail}（通るようになった todo: ${todoPass}）` : ''));
if (todoPass) console.log('通るようになった todo があるよ。テストの todo を外してね。');
process.exit(fail ? 1 : 0);

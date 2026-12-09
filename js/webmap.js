/*
 * デッキのウェブマップ（カードをノード、関係を線で描く。ドラッグで位置を動かせる）
 * window.WebMap.render(root, opts)
 */
(function (root) {
  'use strict';

  let W = 900; // 描くたびに表示幅に合わせる（文字の大きさを実寸に保つ）
  // ノードの大きさ。画像表示ではカードの上半分（名前とイラスト）＋名前の帯、名前表示では横長の箱
  const TXT_H = 28;
  const IMG_W = 84, IMG_ART = 54, IMG_BAR = 14, IMG_H = IMG_ART + IMG_BAR;
  let IMG = false;
  let NODE_H = TXT_H;
  // 描き直しても保つ状態: 選んでいるカード、タッチで配置を編集中か
  let selName = null;
  let editing = false;
  const MAX_TXT = 118;
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const chW = ch => (/[\x00-\x7f]/.test(ch) ? 7 : 12);
  const short = s => {
    let w = 0, out = '';
    for (const ch of s) { if (w + chW(ch) > MAX_TXT) return out + '…'; w += chW(ch); out += ch; }
    return out;
  };
  const widthOf = s => 34 + [...short(s)].reduce((w, ch) => w + chW(ch), 0);
  const nodeW = n => (IMG ? IMG_W : widthOf(n.label));
  // 画像の下の帯に入る長さに切る（帯は10pxの文字）
  const shortBar = s => {
    let w = 0, out = '';
    for (const ch of s) { const cw = /[\x00-\x7f]/.test(ch) ? 5.6 : 10; if (w + cw > IMG_W - 8) return out + '…'; w += cw; out += ch; }
    return out;
  };

  // 決まった種から作る乱数（毎回同じ初期配置にする）
  function rng(seed) { let x = seed || 1; return () => { x = (x * 1103515245 + 12345) & 0x7fffffff; return x / 0x7fffffff; }; }

  /** 関係のあるカードはばねモデルで並べ、関係のないカードは下に並べる */
  function layout(nodes, edges, catIndex) {
    const linked = new Set(edges.flatMap(e => [e.from, e.to]));
    const A = nodes.filter(n => linked.has(n.name)), B = nodes.filter(n => !linked.has(n.name));
    // 関係のないカードの段。狭い画面では隙間を詰め、名前表示は一番長い名前に合わせて列を増やす
    const narrow = W < 600;
    const rowH = NODE_H + (narrow ? 8 : 14);
    const cellW = IMG ? IMG_W + (narrow ? 6 : 14) : Math.min(160, Math.max(60, ...B.map(nodeW)) + (narrow ? 8 : 12));
    const cols = Math.max(1, Math.floor(W / cellW));
    const loneH = B.length ? Math.ceil(B.length / cols) * rowH + (narrow ? 22 : 30) : 0;
    const per = (W < 600 ? 36 : 26) * (IMG ? 1.9 : 1);
    const top = Math.max(300, Math.min(IMG ? 2200 : 1400, 120 + A.length * per));
    const H = top + loneH;
    const pos = {};
    const rand = rng(A.length * 7 + edges.length);
    const nCat = Math.max(1, ...A.map(n => catIndex(n) + 1));
    A.forEach((n, i) => {
      const ang = (catIndex(n) / nCat) * Math.PI * 2 + rand() * 0.8;
      const r = 0.25 + rand() * 0.2;
      pos[n.name] = { x: W / 2 + Math.cos(ang) * W * r, y: top / 2 + Math.sin(ang) * top * r };
    });
    const k = Math.sqrt((W * top) / Math.max(1, A.length)) * 0.75;
    for (let it = 0; it < 300; it++) {
      const temp = 30 * (1 - it / 300) + 1;
      const d = {};
      A.forEach(n => { d[n.name] = { x: 0, y: 0 }; });
      for (let i = 0; i < A.length; i++) for (let j = i + 1; j < A.length; j++) {
        const p = pos[A[i].name], q = pos[A[j].name];
        let dx = p.x - q.x, dy = (p.y - q.y) * (IMG ? 1.1 : 1.6); // 横長のノードなので縦方向を強めに離す
        const dist = Math.max(1, Math.hypot(dx, dy));
        const f = (k * k) / dist;
        dx = dx / dist * f; dy = dy / dist * f;
        d[A[i].name].x += dx; d[A[i].name].y += dy; d[A[j].name].x -= dx; d[A[j].name].y -= dy;
      }
      for (const e of edges) {
        const p = pos[e.from], q = pos[e.to];
        if (!p || !q) continue;
        const dx = p.x - q.x, dy = p.y - q.y;
        const dist = Math.max(1, Math.hypot(dx, dy));
        const f = (dist * dist) / k / 2;
        d[e.from].x -= dx / dist * f; d[e.from].y -= dy / dist * f;
        d[e.to].x += dx / dist * f; d[e.to].y += dy / dist * f;
      }
      A.forEach(n => {
        const p = pos[n.name], v = d[n.name];
        v.x += (W / 2 - p.x) * 0.04; v.y += (top / 2 - p.y) * 0.04;
        const len = Math.max(1, Math.hypot(v.x, v.y));
        p.x += v.x / len * Math.min(len, temp);
        p.y += v.y / len * Math.min(len, temp);
        const hw = nodeW(n) / 2 + 4;
        p.x = Math.min(W - hw, Math.max(hw, p.x));
        p.y = Math.min(top - NODE_H, Math.max(NODE_H, p.y));
      });
    }
    // 重なったノードを押し離す
    for (let it = 0; it < 80; it++) {
      let moved = false;
      for (let i = 0; i < A.length; i++) for (let j = i + 1; j < A.length; j++) {
        const p = pos[A[i].name], q = pos[A[j].name];
        const ox = (nodeW(A[i]) + nodeW(A[j])) / 2 + 8 - Math.abs(p.x - q.x);
        const oy = NODE_H + 10 - Math.abs(p.y - q.y);
        if (ox <= 0 || oy <= 0) continue;
        moved = true;
        if (oy < ox) { const s = (p.y <= q.y ? -1 : 1) * oy / 2; p.y += s; q.y -= s; }
        else { const s = (p.x <= q.x ? -1 : 1) * ox / 2; p.x += s; q.x -= s; }
        for (const [n, r] of [[A[i], p], [A[j], q]]) {
          const hw = nodeW(n) / 2 + 4;
          r.x = Math.min(W - hw, Math.max(hw, r.x));
          r.y = Math.min(top - NODE_H / 2, Math.max(NODE_H / 2 + 2, r.y));
        }
      }
      if (!moved) break;
    }
    // 関係のないカード: カテゴリ順・MV順で下に並べる
    B.forEach((n, i) => {
      pos[n.name] = { x: (i % cols) * (W / cols) + W / cols / 2, y: top + (narrow ? 18 : 24) + Math.floor(i / cols) * rowH + NODE_H / 2 };
    });
    return { pos, H, top, loneCount: B.length };
  }

  /** 長方形の縁と、中心から外へ向かう線との交点 */
  function clip(p, q, hw, hh) {
    const dx = q.x - p.x, dy = q.y - p.y;
    if (!dx && !dy) return { x: p.x, y: p.y };
    const s = Math.min(hw / Math.abs(dx || 1e-9), hh / Math.abs(dy || 1e-9), 1);
    return { x: p.x + dx * s, y: p.y + dy * s };
  }

  /**
   * opts: {
   *   nodes: [{ name, qty, label, color, cat, catLabel, img }], image: 画像で描くか, edges: [{from,to,type,note}], types: [{id,label,color,directed}],
   *   broad: {name: [txt]}, saved: {name: [x,y]} | null, hidden: Set(type),
   *   catIndex(node), onMove(posMap), onEdit(name, el): 役割を編集, onZoom(name): カードを拡大,
   *   onToggle(type, on), onReset(), onHover(name|null, ev), onMode(image: bool)
   * タップ（クリック）でカードを選ぶと線を強調し、下のパネルにつながりと「役割を編集」「拡大」を出す。
   * マウスはいつでもドラッグで動かせる。タッチはふだんはページのスクロールを優先し、「配置を編集」中だけドラッグで動かす
   * }
   */
  function render(rootEl, opts) {
    const { nodes, edges, types } = opts;
    const hidden = opts.hidden || new Set();
    W = Math.max(320, Math.min(1100, Math.round(rootEl.clientWidth || 900)));
    IMG = !!opts.image;
    NODE_H = IMG ? IMG_H : TXT_H;
    const L = layout(nodes, edges, opts.catIndex);
    const pos = {};
    let H = L.H;
    // 保存する位置は、横は幅に対する割合（千分率）、縦はそのまま
    for (const n of nodes) {
      const s = opts.saved && opts.saved[n.name];
      const hw = nodeW(n) / 2;
      pos[n.name] = s ? { x: Math.min(W - hw, Math.max(hw, s[0] / 1000 * W)), y: s[1] } : { ...L.pos[n.name] };
      H = Math.max(H, pos[n.name].y + NODE_H);
    }
    const byName = Object.fromEntries(nodes.map(n => [n.name, n]));
    const tmap = Object.fromEntries(types.map(t => [t.id, t]));
    const counts = Object.fromEntries(types.map(t => [t.id, edges.filter(e => e.type === t.id).length]));
    const vis = edges.filter(e => !hidden.has(e.type));

    // 同じ2枚のあいだの線は少しずつ曲げて重ならないようにする
    const pairIdx = {}, pairN = {};
    vis.forEach(e => { const k = [e.from, e.to].sort().join('|'); pairN[k] = (pairN[k] || 0) + 1; });
    vis.forEach(e => { const k = [e.from, e.to].sort().join('|'); e._i = pairIdx[k] = (pairIdx[k] || 0) + 1; e._n = pairN[k]; });

    const pathOf = e => {
      const a = pos[e.from], b = pos[e.to];
      const na = byName[e.from], nb = byName[e.to];
      const off = (e._i - (e._n + 1) / 2) * 22 * (e.from < e.to ? 1 : -1);
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const len = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
      const cx = mx - (b.y - a.y) / len * off, cy = my + (b.x - a.x) / len * off;
      const p = clip(a, { x: cx, y: cy }, na.w / 2, NODE_H / 2);
      const q = clip(b, { x: cx, y: cy }, nb.w / 2 + 3, NODE_H / 2 + 3);
      return `M${p.x.toFixed(1)},${p.y.toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${q.x.toFixed(1)},${q.y.toFixed(1)}`;
    };
    nodes.forEach(n => { n.w = nodeW(n); });

    const legend = types.map(t => `<label class="map-type${counts[t.id] ? '' : ' none'}"><input type="checkbox" data-type="${t.id}" ${hidden.has(t.id) ? '' : 'checked'} ${counts[t.id] ? '' : 'disabled'}>
      <span class="map-sw" style="background:${t.color}${t.directed ? '' : ';background:repeating-linear-gradient(90deg,' + t.color + ' 0 5px,transparent 5px 8px)'}"></span>${esc(t.label)} <span class="muted">${counts[t.id]}</span></label>`).join('');

    const markers = types.filter(t => t.directed).map(t => `<marker id="mk-${t.id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="${t.color}"/></marker>`).join('');

    const edgeSvg = vis.map((e, i) => {
      const t = tmap[e.type];
      return `<path class="map-edge" data-i="${i}" data-from="${esc(e.from)}" data-to="${esc(e.to)}" d="${pathOf(e)}" stroke="${t.color}" ${t.directed ? `marker-end="url(#mk-${t.id})"` : 'stroke-dasharray="6 4"'}><title>${esc(byName[e.from].label)} ${t.directed ? '→' : '⇄'} ${esc(byName[e.to].label)}：${esc(t.label)}（${esc(e.note)}）</title></path>`;
    }).join('');

    const nodeSvg = nodes.map(n => {
      const p = pos[n.name];
      const broad = (opts.broad && opts.broad[n.name]) || [];
      const head = `<g class="map-node${IMG ? ' img' : ''}" data-name="${esc(n.name)}" transform="translate(${p.x.toFixed(1)},${p.y.toFixed(1)})">
        <title>${esc(n.label)}${n.qty ? ' ×' + n.qty : ''}${broad.length ? '\n' + broad.map(esc).join('\n') : ''}</title>`;
      if (IMG) {
        const x0 = -IMG_W / 2, y0 = -IMG_H / 2;
        // カードの画像（small は 146×204）を幅に合わせて置き、上の部分だけ見せる。少し下げて枠の余白を切る
        const ih = IMG_W * 204 / 146;
        return `${head}
        <rect x="${x0}" y="${y0}" width="${IMG_W}" height="${IMG_H}" rx="6" class="map-card-bg"></rect>
        ${n.img ? `<image href="${esc(n.img)}" x="${x0}" y="${y0 - 3}" width="${IMG_W}" height="${ih.toFixed(1)}" clip-path="url(#map-clip-art)" preserveAspectRatio="xMidYMin slice"></image>`
          : `<rect x="${x0}" y="${y0}" width="${IMG_W}" height="${IMG_ART}" rx="6" fill="${n.color}" fill-opacity="0.22"></rect>`}
        <rect x="${x0}" y="${y0 + IMG_ART}" width="${IMG_W}" height="${IMG_BAR}" class="map-bar"></rect>
        <text x="0" y="${y0 + IMG_ART + 10.5}" class="map-bar-text" text-anchor="middle">${esc(shortBar(n.label))}</text>
        <rect x="${x0}" y="${y0}" width="${IMG_W}" height="${IMG_H}" rx="6" fill="none" stroke="${n.color}" stroke-width="2.5"></rect>
        <rect x="${x0 + 2}" y="${y0 + 2}" width="15" height="15" rx="4" class="map-badge"></rect>
        <text x="${x0 + 9.5}" y="${y0 + 13.5}" class="map-qty" text-anchor="middle">${n.qty}</text>
        ${broad.length ? `<rect x="${-x0 - 17}" y="${y0 + 2}" width="15" height="15" rx="4" class="map-badge"></rect><text x="${-x0 - 9.5}" y="${y0 + 14}" class="map-star" text-anchor="middle">＊</text>` : ''}
      </g>`;
      }
      return `${head}
        <rect x="${-n.w / 2}" y="${-NODE_H / 2}" width="${n.w}" height="${NODE_H}" rx="7" fill="${n.color}" fill-opacity="0.22" stroke="${n.color}"></rect>
        <text x="${-n.w / 2 + 8}" y="4" class="map-qty">${n.qty}</text>
        <text x="${-n.w / 2 + 22}" y="4">${esc(short(n.label))}${broad.length ? ' ＊' : ''}</text>
      </g>`;
    }).join('');

    // 関係の一覧（スマホでも読めるように文字でも出す）
    const listHTML = types.filter(t => counts[t.id]).map(t => `<div class="map-list-group"><div class="map-list-head" style="color:${t.color}">${esc(t.label)}（${counts[t.id]}）</div>
      ${edges.filter(e => e.type === t.id).map(e => `<div>${esc(byName[e.from].label)} ${t.directed ? '→' : '⇄'} ${esc(byName[e.to].label)} <span class="muted">${esc(e.note)}</span></div>`).join('')}</div>`).join('')
      + (opts.broad && Object.keys(opts.broad).length ? `<div class="map-list-group"><div class="map-list-head">線を省いたつながり（＊）</div>${Object.entries(opts.broad).filter(([nm]) => byName[nm]).map(([nm, l]) => `<div>${esc(byName[nm].label)} <span class="muted">${l.map(esc).join('／')}</span></div>`).join('')}</div>` : '');

    if (selName && !byName[selName]) selName = null;

    rootEl.innerHTML = `<div class="map-wrap">
      <div class="map-tools"><div class="map-legend">${legend}</div><div class="map-btns">
        <div class="seg map-mode"><button type="button" data-mode="image" class="seg-btn${IMG ? " active" : ""}">画像</button><button type="button" data-mode="text" class="seg-btn${IMG ? "" : " active"}">名前</button></div>
        <button type="button" class="map-edit${editing ? ' primary' : ''}" data-map="edit" aria-pressed="${editing}" title="タッチでカードをドラッグして動かせるようにする">${editing ? '編集を終わる' : '配置を編集'}</button>
        <button type="button" class="map-reset" data-map="reset" title="ドラッグで動かした位置を最初の並びに戻す">配置を戻す</button></div></div>
      <svg class="map-svg${editing ? ' editing' : ''}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMin meet">
        <defs>${markers}${IMG ? `<clipPath id="map-clip-art" clipPathUnits="userSpaceOnUse"><rect x="${-IMG_W / 2}" y="${-IMG_H / 2}" width="${IMG_W}" height="${IMG_ART}" rx="6"></rect></clipPath>` : ''}</defs>
        ${L.loneCount && !opts.saved ? `<text x="8" y="${L.top + (W < 600 ? 8 : 10)}" class="map-note">関係の見つからないカード</text>` : ''}
        <g class="map-edges">${edgeSvg}</g><g class="map-nodes">${nodeSvg}</g>
      </svg>
      <div class="map-panel" hidden></div>
      <p class="hint map-hint-mouse">カードはドラッグで動かせます。クリックでつながりを表示（役割の編集・拡大もここから）。線の上にカーソルを置くと理由が出ます。＊は線を省いたつながりがあるカード。</p>
      <p class="hint map-hint-touch">${editing ? 'カードをドラッグして動かせます。終わったら「編集を終わる」。' : 'タップでつながりを表示（役割の編集・拡大もここから）、長押しでカードを拡大。動かすときは「配置を編集」。'}＊は線を省いたつながりがあるカード。</p>
      <details class="map-list"><summary>関係の一覧（${edges.length}本）</summary>${listHTML || '<div class="muted">関係は見つかりませんでした</div>'}</details>
    </div>`;

    const svg = rootEl.querySelector('svg');
    const panel = rootEl.querySelector('.map-panel');
    const edgeEls = [...svg.querySelectorAll('.map-edge')];
    const nodeEls = Object.fromEntries([...svg.querySelectorAll('.map-node')].map(g => [g.dataset.name, g]));
    const redraw = name => {
      edgeEls.forEach(el => { if (!name || el.dataset.from === name || el.dataset.to === name) el.setAttribute('d', pathOf(vis[+el.dataset.i])); });
    };
    const focus = name => {
      svg.classList.toggle('focus', !!name);
      const nb = new Set(name ? [name] : []);
      edgeEls.forEach(el => {
        const on = name && (el.dataset.from === name || el.dataset.to === name);
        el.classList.toggle('on', !!on);
        if (on) { nb.add(el.dataset.from); nb.add(el.dataset.to); }
      });
      Object.entries(nodeEls).forEach(([nm, g]) => {
        g.classList.toggle('on', nb.has(nm));
        g.classList.toggle('sel', nm === selName);
      });
    };

    // 選んだカードのパネル: つながり（理由つき）と「役割を編集」「拡大」
    const showPanel = () => {
      if (!selName) { panel.hidden = true; panel.innerHTML = ''; return; }
      const n = byName[selName];
      const mine = edges.filter(e => e.from === selName || e.to === selName);
      const rows = mine.map(e => {
        const t = tmap[e.type], other = e.from === selName ? e.to : e.from;
        const arrow = !t.directed ? '⇄' : e.from === selName ? '→' : '←';
        return `<li class="${hidden.has(e.type) ? 'off' : ''}"><span class="map-sw" style="background:${t.color}"></span><span class="map-p-type" style="color:${t.color}">${esc(t.label)}</span>
          ${arrow} <button type="button" class="link" data-goto="${esc(other)}">${esc(byName[other].label)}</button> <span class="muted">${esc(e.note)}</span></li>`;
      }).join('');
      const broad = (opts.broad && opts.broad[selName]) || [];
      panel.innerHTML = `<div class="map-p-head"><span class="map-p-dot" style="background:${n.color}"></span><b>${esc(n.label)}</b> <span class="muted">×${n.qty}${n.catLabel ? '・' + esc(n.catLabel) : ''}</span>
          <button type="button" class="map-p-close" data-p="close" aria-label="閉じる">×</button></div>
        ${rows ? `<ul class="map-p-list">${rows}</ul>` : '<div class="muted">線でつながっているカードはありません</div>'}
        ${broad.length ? `<div class="map-p-broad muted">＊ ${broad.map(esc).join('／')}</div>` : ''}
        <div class="map-p-btns"><button type="button" data-p="edit">役割を編集</button>${opts.onZoom ? '<button type="button" data-p="zoom">拡大</button>' : ''}</div>`;
      panel.hidden = false;
    };
    const select = name => {
      selName = name || null;
      focus(selName);
      showPanel();
    };
    panel.addEventListener('click', ev => {
      const b = ev.target.closest('button');
      if (!b || !selName) return;
      if (b.dataset.goto) select(b.dataset.goto);
      else if (b.dataset.p === 'close') select(null);
      else if (b.dataset.p === 'edit' && opts.onEdit) opts.onEdit(selName, b);
      else if (b.dataset.p === 'zoom') opts.onZoom(selName);
    });
    if (selName) select(selName);

    const toSvg = ev => {
      const m = svg.getScreenCTM();
      if (!m) return { x: 0, y: 0 };
      const pt = new DOMPoint(ev.clientX, ev.clientY).matrixTransform(m.inverse());
      return { x: pt.x, y: pt.y };
    };

    // drag.canMove: マウス、またはタッチで「配置を編集」中。そうでないタッチはスクロールに任せ、タップと長押しだけ拾う
    let drag = null;
    svg.addEventListener('pointerdown', ev => {
      const g = ev.target.closest('.map-node');
      if (!g) { drag = { bg: true, sx: ev.clientX, sy: ev.clientY, moved: false }; return; }
      const name = g.dataset.name, p0 = toSvg(ev);
      const touch = ev.pointerType !== 'mouse';
      const canMove = !touch || editing;
      drag = { name, g, dx: pos[name].x - p0.x, dy: pos[name].y - p0.y, sx: ev.clientX, sy: ev.clientY, moved: false, canMove };
      // 長押し（タッチ・編集中でないとき）でカードを拡大
      if (touch && !editing && opts.onZoom) {
        const d = drag;
        d.timer = setTimeout(() => { if (drag === d && !d.moved) { d.long = true; opts.onZoom(name); } }, 500);
      }
      if (canMove) {
        g.setPointerCapture(ev.pointerId);
        focus(name);
        ev.preventDefault();
      }
    });
    svg.addEventListener('pointermove', ev => {
      if (!drag) {
        const g = ev.pointerType === 'mouse' && ev.target.closest('.map-node');
        focus(g ? g.dataset.name : selName);
        if (opts.onHover) opts.onHover(g ? g.dataset.name : null, ev);
        return;
      }
      if (!drag.moved && Math.hypot(ev.clientX - drag.sx, ev.clientY - drag.sy) < (drag.canMove ? 5 : 10)) return;
      drag.moved = true;
      clearTimeout(drag.timer);
      if (!drag.canMove) return; // スクロール中
      if (opts.onHover) opts.onHover(null, ev);
      const p = toSvg(ev), n = byName[drag.name];
      const x = Math.min(W - n.w / 2, Math.max(n.w / 2, p.x + drag.dx));
      const y = Math.max(NODE_H / 2, p.y + drag.dy);
      pos[drag.name] = { x, y };
      drag.g.setAttribute('transform', `translate(${x.toFixed(1)},${y.toFixed(1)})`);
      if (y + NODE_H > H) { H = y + NODE_H; svg.setAttribute('viewBox', `0 0 ${W} ${H}`); }
      redraw(drag.name);
    });
    const end = ev => {
      if (!drag) return;
      const d = drag; drag = null;
      clearTimeout(d.timer);
      const tap = ev.type === 'pointerup' && !d.moved;
      if (d.bg) { if (tap) select(null); return; }
      if (d.long) { /* 長押しで拡大した */ } else if (d.moved && d.canMove) {
        const out = {};
        for (const n of nodes) out[n.name] = [Math.round(pos[n.name].x / W * 1000), Math.round(pos[n.name].y)];
        if (opts.onMove) opts.onMove(out);
        focus(selName);
      } else if (tap) select(d.name === selName ? null : d.name);
      else focus(selName);
    };
    svg.addEventListener('pointerup', end);
    svg.addEventListener('pointercancel', end);
    svg.addEventListener('pointerleave', ev => { if (!drag && ev.pointerType === 'mouse') { focus(selName); if (opts.onHover) opts.onHover(null); } });
    // 長押しで出るメニュー（Android）を出さない
    svg.addEventListener('contextmenu', ev => { if (ev.target.closest('.map-node')) ev.preventDefault(); });

    rootEl.querySelector('.map-legend').addEventListener('change', ev => {
      const t = ev.target.dataset.type;
      if (t && opts.onToggle) opts.onToggle(t, ev.target.checked);
    });
    rootEl.querySelector('.map-mode').addEventListener('click', ev => {
      const m = ev.target.dataset.mode;
      if (m && (m === 'image') !== IMG && opts.onMode) opts.onMode(m === 'image');
    });
    rootEl.querySelector('[data-map="edit"]').addEventListener('click', ev => {
      editing = !editing;
      const b = ev.currentTarget;
      b.textContent = editing ? '編集を終わる' : '配置を編集';
      b.classList.toggle('primary', editing);
      b.setAttribute('aria-pressed', String(editing));
      svg.classList.toggle('editing', editing);
      rootEl.querySelector('.map-hint-touch').innerHTML = (editing ? 'カードをドラッグして動かせます。終わったら「編集を終わる」。' : 'タップでつながりを表示（役割の編集・拡大もここから）、長押しでカードを拡大。動かすときは「配置を編集」。') + '＊は線を省いたつながりがあるカード。';
    });
    rootEl.querySelector('[data-map="reset"]').addEventListener('click', () => { if (opts.onReset) opts.onReset(); });
  }

  root.WebMap = { render, layout };
})(typeof window !== 'undefined' ? window : globalThis);

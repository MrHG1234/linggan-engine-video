/* 灵感引擎·短视频版 理想成品流程图 —— 页面行为
 * 1) 给每一屏套上客户端外壳（标题栏 + 左侧导航 + 顶部胶囊 + 头像）
 * 2) 按容器宽度缩放截图
 * 3) 自动对准目标元素画红圈（data-pin），说明行悬停时高亮对应红圈
 * 4) 目录高亮、跳转闪一下
 * 5) 页尾页面跳转总图（SVG，节点可点击）
 */
(function () {
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const ic = (name, extra) => `<svg class="i"${extra || ''}><use href="#i-${name}"/></svg>`;

  /* ---------------- 外壳 ---------------- */
  const NAV = [['home', '首页'], ['search', '找爆款'], ['grid', '我的作品'], ['box', '素材库'], ['gear', '设置']];
  const CAP_SCENES = {
    b: 'data-scene="vanity" data-variant="warm" data-person="xiaoya" data-product="jinping"',
    h: 'data-scene="bedroom" data-product="candle"',
    c: 'data-scene="closeup" data-variant="warm" data-product="cushion"',
    f: ''
  };

  function capsHTML(spec, pins) {
    if (!spec) return '';
    return spec.split(';').map((c, i) => {
      const [kind, title, st, pct, sc, cur] = c.split('|');
      const pin = pins['cap' + i] ? ` data-pin="${pins['cap' + i]}"` : '';
      const cover = kind === 'find'
        ? `<span class="cv" style="display:grid;place-items:center;background:rgba(255,255,255,.08)">${ic('search', ' style="width:14px;height:14px;color:#c4bdff"')}</span>`
        : `<span class="cv"><span class="vf" ${CAP_SCENES[sc || 'b']}></span></span>`;
      const spin = (kind === 'run' || kind === 'find') ? '<span class="spin"></span>' : '';
      const bar = pct ? `<span class="bar"><i style="width:${pct}%"></i></span>` : '';
      return `<span class="cap ${kind}${cur ? ' cur' : ''}"${pin}>${cover}<span>${title}</span><span class="st">${st}</span>${bar}${spin}</span>`;
    }).join('');
  }

  function shell(win) {
    const d = win.dataset;
    const mode = d.shell;
    const pins = {};
    (d.pins || '').split(',').filter(Boolean).forEach(p => { const [k, v] = p.split(':'); pins[k] = v; });
    const content = win.innerHTML;
    const tb = `<div class="tb"><span class="lights"><i></i><i></i><i></i></span>灵感引擎·短视频版</div>`;
    if (mode === 'full') { win.innerHTML = tb + `<div class="app full">${content}</div>`; return; }
    if (mode === 'tile') { return; }
    const nav = NAV.map(([icn, label], i) => {
      let n = '';
      if (i === 2) n = d.worksN ? `<span class="n${d.worksLive ? ' live' : ''}">${d.worksN}</span>` : '';
      return `<a class="${+d.nav === i ? 'on' : ''}"${pins['nav' + i] ? ` data-pin="${pins['nav' + i]}"` : ''}>${ic(icn)}<span>${label}</span>${n}</a>`;
    }).join('');
    const dy = d.dy || 'on';
    const dyText = dy === 'off' ? '抖音未连接' : dy === 'warn' ? '抖音需要验证' : '抖音已连接';
    const dyAct = dy === 'off' ? '连接' : dy === 'warn' ? '去验证' : '';
    const pts = d.pts || '12,480';
    const rail = `<nav class="rail">
        <div class="brand"><span class="mark">${ic('bolt', ' style="width:18px;height:18px"')}</span><div><b>灵感引擎</b><small>短视频版 · 阿珍美妆小店</small></div></div>
        <div class="nav">${nav}</div>
        <div class="sp"></div>
        <div class="stat"${pins.dy ? ` data-pin="${pins.dy}"` : ''}><span class="dot ${dy === 'on' ? 'on' : dy === 'warn' ? 'warn' : ''}"></span>${dyText}<span class="r">${dyAct}</span></div>
        <div class="stat${d.low !== undefined ? ' low' : ''}"${pins.pts ? ` data-pin="${pins.pts}"` : ''}>${ic('coin')}积分 <b>${pts}</b><span class="r">明细</span></div>
      </nav>`;
    const top = `<div class="top">
        ${d.back ? `<span class="back">${ic('chev-l')}${d.back}</span>` : ''}
        ${d.title ? `<span class="tt">${d.title}</span>` : ''}
        <div class="caps">${capsHTML(d.caps, pins)}</div>
        <div class="right">
          <span class="icon-btn">${ic('bell')}${d.bell ? '<span class="badge"></span>' : ''}</span>
          <span class="avatar"${pins.avatar ? ` data-pin="${pins.avatar}"` : ''}>珍</span>
        </div>
      </div>`;
    win.innerHTML = tb + `<div class="app">${rail}<div class="main">${top}<div class="page">${content}</div></div></div>`;
    // 弹窗、遮罩、浮在最前面的窗口：提到整个客户端窗口这一层
    const app = win.querySelector('.app');
    win.querySelectorAll('.page > .scrim, .page > .modal, .page > [data-lift]').forEach(el => app.appendChild(el));
  }

  /* ---------------- 二维码（示意，不可扫） ---------------- */
  function qrSVG(seed) {
    let x = seed || 7;
    const rnd = () => (x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const N = 29; let r = '';
    const finder = (cx, cy) => `<rect x="${cx}" y="${cy}" width="7" height="7" fill="#111"/><rect x="${cx + 1}" y="${cy + 1}" width="5" height="5" fill="#fff"/><rect x="${cx + 2}" y="${cy + 2}" width="3" height="3" fill="#111"/>`;
    for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
      const inF = (i < 8 && j < 8) || (i < 8 && j > N - 9) || (i > N - 9 && j < 8);
      if (inF) continue;
      if (i > 11 && i < 17 && j > 11 && j < 17) continue;
      if (rnd() > .52) r += `<rect x="${j}" y="${i}" width="1" height="1" fill="#111"/>`;
    }
    return `<svg viewBox="0 0 ${N} ${N}" shape-rendering="crispEdges">${r}${finder(0, 0)}${finder(N - 7, 0)}${finder(0, N - 7)}
      <rect x="12" y="12" width="5" height="5" rx="1.2" fill="#fff"/><rect x="12.6" y="12.6" width="3.8" height="3.8" rx="1" fill="url(#qrg)"/>
      <defs><linearGradient id="qrg" x1="0" x2="1" y1="0" y2="1"><stop offset="0" stop-color="#D92B4B"/><stop offset="1" stop-color="#6C5CE7"/></linearGradient></defs></svg>`;
  }

  /* ---------------- 缩放 ---------------- */
  function fit() {
    $$('.shot-box').forEach(box => {
      const win = box.firstElementChild;
      const s = box.clientWidth / win.offsetWidth;
      box.style.setProperty('--s', s);
      box.style.height = (win.offsetHeight * s) + 'px';
      box._s = s;
    });
    $$('.mini').forEach(m => {
      const inner = m.firstElementChild;
      const w = +m.dataset.w, h = +m.dataset.h, tw = +m.dataset.tw;
      const s = tw / w;
      m.style.width = tw + 'px'; m.style.height = (h * s) + 'px';
      inner.style.width = w + 'px'; inner.style.height = h + 'px';
      inner.style.transform = `scale(${s})`;
    });
  }

  /* ---------------- 红圈 ---------------- */
  function rings() {
    $$('.shot-box').forEach(box => {
      const win = box.firstElementChild;
      $$('.ring', win).forEach(r => r.remove());
      const s = box._s || 1;
      const wr = win.getBoundingClientRect();
      $$('[data-pin]', win).forEach(t => {
        const tr = t.getBoundingClientRect();
        const pad = +(t.dataset.pinPad || 6);
        const left = (tr.left - wr.left) / s - pad, top = (tr.top - wr.top) / s - pad;
        const w = tr.width / s + pad * 2, h = tr.height / s + pad * 2;
        const cs = getComputedStyle(t);
        const br = parseFloat(cs.borderTopLeftRadius) || 0;
        const ring = document.createElement('div');
        ring.className = 'ring' + (t.dataset.pinSide === 'right' ? ' r-right' : '');
        ring.dataset.n = t.dataset.pin;
        ring.style.cssText = `left:${left}px;top:${top}px;width:${w}px;height:${h}px;border-radius:${br >= tr.height / s / 2 - 1 ? (h / 2) : (br + pad)}px`;
        win.appendChild(ring);
      });
    });
  }

  function linkCalls() {
    $$('.step').forEach(step => {
      $$('.calls li[data-n]', step).forEach(li => {
        const n = li.dataset.n;
        const on = v => $$(`.ring[data-n="${n}"]`, step).forEach(r => r.classList.toggle('hl', v));
        li.addEventListener('mouseenter', () => on(true));
        li.addEventListener('mouseleave', () => on(false));
      });
    });
  }

  /* ---------------- 目录 / 跳转 ---------------- */
  function toc() {
    const links = $$('.toc a[href^="#"]');
    const map = new Map(links.map(a => [a.getAttribute('href').slice(1), a]));
    const io = new IntersectionObserver(es => {
      es.forEach(e => {
        if (e.isIntersecting) {
          links.forEach(a => a.classList.remove('on'));
          const a = map.get(e.target.id);
          if (a) {
            a.classList.add('on');
            const toc = a.closest('.toc'), ar = a.getBoundingClientRect(), tr = toc.getBoundingClientRect();
            if (ar.top < tr.top + 60 || ar.bottom > tr.bottom - 60) toc.scrollTop += (ar.top - tr.top) - tr.height / 2;
          }
        }
      });
    }, { rootMargin: '-35% 0px -60% 0px' });
    $$('.step, #map, #decided').forEach(s => io.observe(s));
    document.addEventListener('click', e => {
      const a = e.target.closest('a[href^="#"]');
      if (!a) return;
      const t = document.getElementById(a.getAttribute('href').slice(1));
      if (!t) return;
      setTimeout(() => { t.classList.add('flash'); setTimeout(() => t.classList.remove('flash'), 1600); }, 450);
    });
  }

  /* ---------------- 页面跳转总图 ---------------- */
  // 行：0 主线一（登录→找爆款→详情）  1 找爆款的分支  2 素材与人物  3 主线二（制作→成片）  4 制作的分支  5 计费 / 异常 / 设置
  const NODES = [
    ['01', '登录', 0, 0], ['02', '首次选行业', 1, 0], ['03', '首页 · @', 2, 0], ['05', '连接抖音', 3, 0], ['06', '找爆款进行中', 4, 0], ['08', '对标列表', 5, 0], ['09', '对标详情', 6, 0],
    ['04', '积分不足', 3, 1], ['07', '抖音验证', 4, 1], ['09b', '确认要求', 6, 1],
    ['13', '人物/场景/文案', 1, 2], ['10', '产品上传', 2, 2], ['11', '引导·粉底液', 3, 2], ['12', '引导·香薰', 4, 2], ['14', '人物·认证', 5, 2],
    ['15', '制作中·文案', 0, 3], ['16', '制作中·配音', 1, 3], ['17', '制作中·分段', 2, 3], ['21', '合成成片', 4, 3], ['22', '成片页', 5, 3], ['23', '我的作品', 6, 3],
    ['18', '重做某一段', 1, 4], ['19', '全部暂停', 2, 4], ['20', '余额不足+充值', 3, 4], ['24', '多任务', 6, 4],
    ['25', '积分明细', 3, 5], ['26', '异常与空状态', 5, 5], ['27', '设置', 6, 5]
  ];
  const CW = 160, NW = 136, NH = 44, X0 = 24, ROWY = [48, 140, 262, 380, 472, 576];
  const P = {};
  NODES.forEach(([id, t, c, r]) => { P[id] = { x: X0 + c * CW, y: ROWY[r], t }; });
  const W = X0 * 2 + 6 * CW + NW + 40, H = ROWY[5] + NH + 26;
  // 节点边上的点
  const L = id => [P[id].x, P[id].y + NH / 2], R = id => [P[id].x + NW, P[id].y + NH / 2];
  const T = (id, f) => [P[id].x + NW * (f == null ? .5 : f), P[id].y], B = (id, f) => [P[id].x + NW * (f == null ? .5 : f), P[id].y + NH];

  // 每条线：类型 m 主线 / b 分支 / x 异常，点列（直角折线，自动圆角），标签位置
  const E = [];
  const e = (t, pts, label, lp) => E.push({ t, pts, label, lp });
  const YM = ROWY[1] + NH + 42; // 详情 →「用这条做」→ 制作 的主线走这条横线
  // 主线一
  e('m', [R('01'), L('02')], '首次', 'mid');
  e('m', [R('02'), L('03')], '', '');
  e('m', [T('01', .7), [P['01'].x + NW * .7, 26], [P['03'].x + NW * .3, 26], T('03', .3)], '老用户直接进', [P['02'].x + NW / 2, 22]);
  e('m', [R('03'), L('05')], '一键找爆款', 'mid');
  e('m', [R('05'), L('06')], '扫码成功', 'mid');
  e('m', [R('06'), L('08')], '找到 5 条', 'mid');
  e('m', [R('08'), L('09')], '点卡片', 'mid');
  // 找爆款分支
  e('b', [B('03', .95), [P['03'].x + NW * .95, ROWY[1] + NH / 2], L('04')], '余额不够', [P['03'].x + NW - 6, ROWY[1] + NH / 2 + 20]);
  e('b', [B('06', .35), T('07', .35)], '遇到验证', [P['06'].x + 14, ROWY[0] + NH + 26]);
  e('b', [T('07', .7), B('06', .7)], '验证完继续', [P['06'].x + NW - 4, ROWY[0] + NH + 26]);
  e('b', [R('07'), [P['08'].x + NW * .5, ROWY[1] + NH / 2], B('08', .5)], '先用已找到的', [P['08'].x + 36, ROWY[1] + NH / 2 - 6]);
  e('b', [T('08', .3), [P['08'].x + NW * .3, 26], [P['06'].x + NW * .7, 26], T('06', .7)], '换一批', [P['06'].x + NW + 12, 22]);
  // 主线：详情 →「用这条做」→ 确认要求 →「就按这个做」才开始做（确认这一步不扣钱）
  // 09 → 09b 是竖线：标签放在两框之间的空档里（用 'mid' 会往上挪 28px，压进 09 的框里）
  e('m', [B('09', .5), T('09b', .5)], '用这条做', [P['09b'].x + NW / 2, (ROWY[0] + NH + ROWY[1]) / 2 + 6]);
  e('m', [B('09b', .5), [P['09b'].x + NW / 2, YM], [12, YM], [12, ROWY[3] + NH / 2], L('15')], '就按这个做 → 先看原视频 → 制作', [P['08'].x + NW / 2 + 10, YM]);
  e('b', [L('09b'), [P['08'].x + NW * .5, ROWY[1] + NH / 2], B('08', .5)], '换一条', [P['09b'].x - 42, ROWY[1] + NH / 2 + 18]);
  // 素材与人物
  e('b', [B('03', .5), T('10', .5)], '+ 新加一个', [P['03'].x + NW / 2 - 42, ROWY[1] + NH / 2]);
  e('b', [R('10'), L('11')], '识别好了', [P['10'].x + NW + 12, ROWY[2] + NH + 2]);
  e('b', [B('10', .7), [P['10'].x + NW * .7, ROWY[2] + NH + 16], [P['12'].x + NW * .4, ROWY[2] + NH + 16], B('12', .4)], '家居产品', [P['11'].x + NW / 2, ROWY[2] + NH + 12]);
  e('b', [T('11', .5), [P['11'].x + NW * .5, ROWY[2] - 12], [P['03'].x + NW * .75, ROWY[2] - 12], B('03', .75)], '保存后回到首页', [P['11'].x + NW / 2 + 30, ROWY[2] - 12]);
  e('b', [B('13', .5), [P['13'].x + NW * .5, ROWY[2] + NH + 32], [P['14'].x + NW * .5, ROWY[2] + NH + 32], B('14', .5)], '新加人物 · 建议认证', [P['12'].x + NW / 2 + 40, ROWY[2] + NH + 32]);
  // 主线二
  e('m', [R('15'), L('16')], '自动', 'mid');
  e('m', [R('16'), L('17')], '自动', 'mid');
  e('m', [R('17'), L('21')], '每段都好了', 'mid');
  e('m', [R('21'), L('22')], '成片好了', 'mid');
  e('m', [R('22'), L('23')], '我的作品', 'mid');
  // 制作分支
  e('b', [B('17', .12), [P['17'].x + NW * .12, ROWY[3] + NH + 22], [P['18'].x + NW * .6, ROWY[3] + NH + 22], T('18', .6)], '重做这段', [P['18'].x + NW * .6 + 2, ROWY[3] + NH + 18]);
  e('b', [T('18', .85), [P['18'].x + NW * .85, ROWY[3] + NH + 34], [P['17'].x + NW * .02, ROWY[3] + NH + 34], [P['17'].x + NW * .02, ROWY[3] + NH]], '', '');
  e('b', [B('17', .42), T('19', .42)], '暂停', [P['17'].x + NW * .42 - 22, ROWY[4] - 14]);
  e('b', [T('19', .6), B('17', .6)], '继续', [P['17'].x + NW * .6 + 18, ROWY[4] - 14]);
  e('b', [B('17', .82), [P['17'].x + NW * .82, ROWY[3] + NH + 22], [P['20'].x + NW * .3, ROWY[3] + NH + 22], T('20', .3)], '余额不足', [P['20'].x + NW * .3 + 2, ROWY[3] + NH + 18]);
  e('b', [T('20', .7), [P['20'].x + NW * .7, ROWY[3] + NH + 36], [P['17'].x + NW * .95, ROWY[3] + NH + 36], [P['17'].x + NW * .95, ROWY[3] + NH]], '到账自动继续', [P['20'].x + NW * .7 + 30, ROWY[3] + NH + 40]);
  e('b', [B('04', .5), [P['04'].x + NW * .5, ROWY[1] + NH + 14], [P['04'].x - 12, ROWY[1] + NH + 14], [P['04'].x - 12, ROWY[4] + NH / 2], L('20')], '去充值', [P['04'].x + NW * .5 + 30, ROWY[1] + NH + 14]);
  e('b', [T('23', .3), [P['23'].x + NW * .3, ROWY[3] - 16], [P['17'].x + NW * .7, ROWY[3] - 16], T('17', .7)], '继续看进度', [P['22'].x - 12, ROWY[3] - 20]);
  e('b', [L('24'), [P['17'].x + NW + 30, ROWY[4] + NH / 2], [P['17'].x + NW + 30, ROWY[3] + NH * .75], [P['17'].x + NW, ROWY[3] + NH * .75]], '点胶囊', [P['21'].x + NW / 2, ROWY[4] + NH / 2 - 6]);
  e('b', [R('24'), [W - 30, ROWY[4] + NH / 2], [W - 30, 14], [P['06'].x + NW * .9, 14], T('06', .9)], '边做边找下一条', [W - 92, 300]);
  e('b', [T('25', .5), B('20', .5)], '充值', [P['25'].x + NW / 2 + 22, ROWY[5] - 18]);
  e('b', [R('27'), [W - 18, ROWY[5] + NH / 2], [W - 18, 6], [P['05'].x + NW * .5, 6], T('05', .5)], '换抖音号', [W - 58, 520]);
  e('b', [B('27', .5), [P['27'].x + NW * .5, ROWY[5] + NH + 14], [W - 6, ROWY[5] + NH + 14], [W - 6, ROWY[2] + NH / 2], R('14')], '人物 · 发起认证', [P['23'].x + NW / 2, ROWY[2] + NH / 2 - 8]);
  // 异常
  e('x', [[P['17'].x, ROWY[3] + NH * .8], [P['17'].x - 8, ROWY[3] + NH * .8], [P['17'].x - 8, ROWY[5] + NH + 12], [P['26'].x + NW * .3, ROWY[5] + NH + 12], B('26', .3)], '某段没做出来 / 断网', [P['24'].x - 70, ROWY[5] + NH + 16]);
  e('x', [R('09'), [W - 42, ROWY[0] + NH / 2], [W - 42, ROWY[5] - 14], [P['26'].x + NW * .7, ROWY[5] - 14], T('26', .7)], '没找到 / 登录过期 / 原视频打不开', [P['26'].x + 30, ROWY[5] - 18]);

  function roundPath(pts) {
    if (pts.length === 2) return `M${pts[0][0]} ${pts[0][1]} L${pts[1][0]} ${pts[1][1]}`;
    let d = `M${pts[0][0]} ${pts[0][1]}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const [x0, y0] = pts[i - 1], [x1, y1] = pts[i], [x2, y2] = pts[i + 1];
      const r = Math.min(10, Math.hypot(x1 - x0, y1 - y0) / 2, Math.hypot(x2 - x1, y2 - y1) / 2);
      const ax = x1 - Math.sign(x1 - x0) * r, ay = y1 - Math.sign(y1 - y0) * r;
      const bx = x1 + Math.sign(x2 - x1) * r, by = y1 + Math.sign(y2 - y1) * r;
      d += ` L${ax} ${ay} Q${x1} ${y1} ${bx} ${by}`;
    }
    const z = pts[pts.length - 1];
    return d + ` L${z[0]} ${z[1]}`;
  }

  function flowMap() {
    const host = $('#flowmap'); if (!host) return;
    const col = { m: '#8a84d8', b: '#ffc85c', x: '#ff6b84' };
    let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="页面跳转总图">
      <defs>${['m', 'b', 'x'].map(k => `<marker id="a${k}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10z" fill="${col[k]}"/></marker>`).join('')}</defs>`;
    const bands = [['开通与登录 · 找爆款', 0, 1], ['素材与人物', 2, 2], ['制作 · 成片与作品', 3, 4], ['计费 · 异常 · 设置', 5, 5]];
    bands.forEach(([t, r0, r1], i) => {
      const y0 = ROWY[r0] - 16, y1 = ROWY[r1] + NH + 16;
      s += `<rect x="4" y="${y0}" width="${W - 60}" height="${y1 - y0}" rx="14" fill="${i % 2 ? 'rgba(255,255,255,.018)' : 'rgba(124,108,255,.035)'}"/>`;
    });
    const labels = [];
    E.forEach(({ t, pts, label, lp }) => {
      s += `<path d="${roundPath(pts)}" fill="none" stroke="${col[t]}" stroke-width="${t === 'm' ? 2.2 : 1.6}" ${t === 'm' ? '' : 'stroke-dasharray="5 4"'} marker-end="url(#a${t})"/>`;
      if (!label || !lp) return;
      let p = lp;
      if (lp === 'mid') p = [(pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2 - NH / 2 - 6];
      labels.push([p[0], p[1], label, col[t]]);
    });
    NODES.forEach(([id, t]) => {
      const p = P[id];
      s += `<a href="#s${id}" class="map-node"><g><rect x="${p.x}" y="${p.y}" width="${NW}" height="${NH}" rx="11" fill="#1c1c26" stroke="#3a3a4c"/>
        <text x="${p.x + 12}" y="${p.y + 27}" font-size="12.5" font-weight="800" fill="#ff3b5c">${id}</text>
        <text x="${p.x + 36}" y="${p.y + 27}" font-size="13" font-weight="600" fill="#f4f4f7">${t}</text></g></a>`;
    });
    labels.forEach(([x, y, l, c]) => {
      const w = l.length * 11.2 + 12;
      s += `<g pointer-events="none"><rect x="${x - w / 2}" y="${y - 11}" width="${w}" height="16" rx="5" fill="#101016" opacity=".95"/><text x="${x}" y="${y + 1}" text-anchor="middle" font-size="11" fill="${c}">${l}</text></g>`;
    });
    s += '</svg>';
    host.innerHTML = s;
  }

  /* ---------------- 启动 ---------------- */
  function boot() {
    $$('.win[data-shell]').forEach(shell);
    $$('.qr[data-seed]').forEach(q => { q.innerHTML = qrSVG(+q.dataset.seed); });
    if (window.VF) VF.renderAll();
    flowMap();
    fit();
    requestAnimationFrame(() => { rings(); });
    linkCalls();
    toc();
    let t; window.addEventListener('resize', () => { clearTimeout(t); t = setTimeout(() => { fit(); rings(); }, 120); });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { fit(); rings(); });
    document.documentElement.classList.add('ready');
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();

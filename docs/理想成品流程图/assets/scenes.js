/* 灵感引擎·短视频版 理想成品流程图 —— 9:16 示意画面生成器
 * 全部用本地代码画（SVG），不引用任何外部图片，不使用真人照片。
 * 用法：<div class="vf" data-scene="vanity" data-person="xiaoya" data-product="jinping"
 *            data-hz="一瓶搞定" data-sub="早八也能十分钟出门"></div>
 */
(function () {
  let uid = 0;

  const PEOPLE = {
    // 原片博主：黑长直、白色上衣
    orig:   { hair: '#1d1714', hair2: '#3a2c25', skin: '#f1cfb8', skin2: '#d9a98e', top: '#f4f1ec', top2: '#d9d3ca', style: 'long' },
    // 主播小雅：栗色短发、杏色针织开衫
    xiaoya: { hair: '#5a3424', hair2: '#8a5638', skin: '#f3d3bf', skin2: '#dcae93', top: '#e9b98f', top2: '#c98f63', style: 'bob' },
    // 店员小周：深棕扎发、浅绿上衣（人物认证那屏用）
    xiaozhou: { hair: '#2b1e18', hair2: '#4a3529', skin: '#efc9b0', skin2: '#d6a184', top: '#a9cdb5', top2: '#7fa98d', style: 'tied' },
    // 原片家居博主
    home:   { hair: '#2a211c', hair2: '#4b3a30', skin: '#eecbb4', skin2: '#d4a488', top: '#8ea3b8', top2: '#6a8096', style: 'tied' },
    // 手模·阿晴（只出手）
    hand:   { skin: '#f2d0ba', skin2: '#d8a88c' }
  };

  function defs(id, extra) {
    return `<defs>
      <filter id="b1${id}" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="1.2"/></filter>
      <filter id="b3${id}" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="3.5"/></filter>
      <filter id="b8${id}" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="9"/></filter>
      <filter id="sh${id}" x="-30%" y="-30%" width="160%" height="160%"><feDropShadow dx="0" dy="2" stdDeviation="2" flood-color="#000" flood-opacity=".28"/></filter>
      <radialGradient id="vig${id}" cx="50%" cy="45%" r="75%"><stop offset="60%" stop-color="#000" stop-opacity="0"/><stop offset="100%" stop-color="#000" stop-opacity=".38"/></radialGradient>
      ${extra || ''}
    </defs>`;
  }

  /* ---------- 产品 ---------- */
  function product(kind, id, x, y, s) {
    s = s || 1;
    const t = `transform="translate(${x} ${y}) scale(${s})"`;
    if (kind === 'jinping') {
      // 小金瓶·持妆粉底液：磨砂玻璃瓶 + 暖杏色液体 + 金色泵头
      return `<g ${t} filter="url(#sh${id})">
        <linearGradient id="gold${id}" x1="0" x2="1"><stop offset="0" stop-color="#9b6b1f"/><stop offset=".35" stop-color="#f3d27a"/><stop offset=".6" stop-color="#c8912e"/><stop offset="1" stop-color="#7d5416"/></linearGradient>
        <linearGradient id="glass${id}" x1="0" x2="1"><stop offset="0" stop-color="#e7c1a0"/><stop offset=".3" stop-color="#f6dcc4"/><stop offset=".7" stop-color="#e2b48f"/><stop offset="1" stop-color="#c99a74"/></linearGradient>
        <rect x="-4" y="-38" width="8" height="6" rx="1" fill="url(#gold${id})"/>
        <path d="M4 -36 h9 v3 h-9z" fill="url(#gold${id})"/>
        <rect x="-7" y="-32" width="14" height="12" rx="2" fill="url(#gold${id})"/>
        <rect x="-15" y="-20" width="30" height="46" rx="6" fill="url(#glass${id})"/>
        <rect x="-15" y="-20" width="30" height="46" rx="6" fill="#fff" opacity=".18"/>
        <rect x="-11" y="-16" width="4" height="36" rx="2" fill="#fff" opacity=".35"/>
        <rect x="-9" y="2" width="18" height="10" rx="1.5" fill="#fff8ee" opacity=".75"/>
        <text x="0" y="9" text-anchor="middle" font-size="4.2" font-weight="700" fill="#9b6b1f" font-family="-apple-system,'PingFang SC',sans-serif">小金瓶</text>
      </g>`;
    }
    if (kind === 'origBottle') {
      // 原片里的粉底液：白色塑料瓶 + 银色盖
      return `<g ${t} filter="url(#sh${id})">
        <linearGradient id="sil${id}" x1="0" x2="1"><stop offset="0" stop-color="#8d939c"/><stop offset=".4" stop-color="#eef1f4"/><stop offset="1" stop-color="#7c828b"/></linearGradient>
        <linearGradient id="wb${id}" x1="0" x2="1"><stop offset="0" stop-color="#d8d8dc"/><stop offset=".35" stop-color="#ffffff"/><stop offset="1" stop-color="#c4c4ca"/></linearGradient>
        <rect x="-8" y="-40" width="16" height="16" rx="3" fill="url(#sil${id})"/>
        <rect x="-12" y="-25" width="24" height="52" rx="5" fill="url(#wb${id})"/>
        <rect x="-8" y="-6" width="16" height="16" rx="1" fill="#d7c3b5"/>
        <rect x="-6" y="-2" width="12" height="2" fill="#8a6f60" opacity=".8"/>
        <rect x="-6" y="2" width="8" height="1.5" fill="#8a6f60" opacity=".6"/>
      </g>`;
    }
    if (kind === 'cushion') {
      return `<g ${t} filter="url(#sh${id})">
        <ellipse cx="0" cy="6" rx="24" ry="9" fill="#d9b98a"/>
        <ellipse cx="0" cy="2" rx="24" ry="9" fill="#f6ece0"/>
        <ellipse cx="0" cy="1" rx="17" ry="5.5" fill="#efd8bd"/>
        <ellipse cx="-5" cy="0" rx="6" ry="1.6" fill="#fff" opacity=".6"/>
      </g>`;
    }
    if (kind === 'candle') {
      // 雪松香薰蜡烛 200g：琥珀玻璃杯 + 木质灯芯 + 牛皮纸标签
      return `<g ${t} filter="url(#sh${id})">
        <radialGradient id="fl${id}" cx="50%" cy="60%" r="50%"><stop offset="0" stop-color="#fff6d6"/><stop offset=".5" stop-color="#ffc85c" stop-opacity=".7"/><stop offset="1" stop-color="#ff9a3c" stop-opacity="0"/></radialGradient>
        <linearGradient id="amb${id}" x1="0" x2="1"><stop offset="0" stop-color="#6b3410"/><stop offset=".35" stop-color="#b8682a"/><stop offset=".7" stop-color="#8a4a19"/><stop offset="1" stop-color="#5a2b0c"/></linearGradient>
        <circle cx="0" cy="-30" r="22" fill="url(#fl${id})"/>
        <path d="M0 -40 C3 -34 3.5 -30 0 -26 C-3.5 -30 -3 -34 0 -40Z" fill="#fff3c4"/>
        <rect x="-3" y="-27" width="6" height="4" rx=".6" fill="#6b4a2c"/>
        <rect x="-20" y="-24" width="40" height="46" rx="5" fill="url(#amb${id})"/>
        <rect x="-20" y="-24" width="40" height="7" rx="3" fill="#f0e3cf" opacity=".9"/>
        <rect x="-15" y="-20" width="4" height="38" rx="2" fill="#fff" opacity=".22"/>
        <rect x="-12" y="-6" width="24" height="16" rx="1" fill="#d9c4a0"/>
        <text x="0" y="1" text-anchor="middle" font-size="4" font-weight="700" fill="#4a3320" font-family="-apple-system,'PingFang SC',sans-serif">雪松</text>
        <text x="0" y="6.5" text-anchor="middle" font-size="2.6" fill="#4a3320" font-family="-apple-system,sans-serif">CEDAR 200g</text>
      </g>`;
    }
    if (kind === 'origCandle') {
      return `<g ${t} filter="url(#sh${id})">
        <radialGradient id="fl${id}" cx="50%" cy="60%" r="50%"><stop offset="0" stop-color="#fff6d6"/><stop offset=".5" stop-color="#ffc85c" stop-opacity=".6"/><stop offset="1" stop-color="#ff9a3c" stop-opacity="0"/></radialGradient>
        <circle cx="0" cy="-28" r="18" fill="url(#fl${id})"/>
        <path d="M0 -37 C2.6 -32 3 -29 0 -25 C-3 -29 -2.6 -32 0 -37Z" fill="#fff3c4"/>
        <rect x="-18" y="-24" width="36" height="42" rx="12" fill="#f2efe9"/>
        <rect x="-13" y="-20" width="4" height="34" rx="2" fill="#fff" opacity=".7"/>
      </g>`;
    }
    if (kind === 'bedding') {
      // 天丝四件套 1.8m：叠好的床品
      return `<g ${t} filter="url(#sh${id})">
        <rect x="-34" y="4" width="68" height="16" rx="4" fill="#8fa58a"/>
        <rect x="-34" y="4" width="68" height="4" rx="2" fill="#a9bea4"/>
        <rect x="-32" y="-10" width="64" height="15" rx="4" fill="#eef0e8"/>
        <rect x="-32" y="-10" width="64" height="3" rx="2" fill="#fff"/>
        <rect x="-30" y="-24" width="60" height="15" rx="4" fill="#c8a882"/>
        <rect x="-30" y="-24" width="60" height="3" rx="2" fill="#dcc09c"/>
        <rect x="8" y="-20" width="16" height="9" rx="1" fill="#fff" opacity=".85"/>
      </g>`;
    }
    return '';
  }

  /* ---------- 人物 ---------- */
  function person(key, id, cx, cy, s, opts) {
    const p = PEOPLE[key] || PEOPLE.orig;
    s = s || 1;
    opts = opts || {};
    const g = `transform="translate(${cx} ${cy}) scale(${s})"`;
    let hairBack = '', hairFront = '';
    if (p.style === 'long') {
      hairBack = `<path d="M-30 -18 C-36 20 -40 70 -34 112 L34 112 C40 70 36 20 30 -18 C24 -46 -24 -46 -30 -18Z" fill="${p.hair}"/>`;
      hairFront = `<path d="M-27 -8 C-28 -36 -8 -48 4 -46 C22 -44 30 -30 27 -6 C22 -22 12 -30 -2 -30 C-14 -28 -22 -20 -27 -8Z" fill="${p.hair}"/>
                   <path d="M-6 -44 C6 -46 18 -40 22 -30" stroke="${p.hair2}" stroke-width="1.4" fill="none" opacity=".7"/>`;
    } else if (p.style === 'bob') {
      hairBack = `<path d="M-32 -12 C-38 14 -36 34 -30 44 L30 44 C36 34 38 14 32 -12 C26 -48 -26 -48 -32 -12Z" fill="${p.hair}"/>`;
      hairFront = `<path d="M-29 -2 C-32 -34 -12 -48 4 -46 C24 -44 32 -28 29 -2 C26 -16 18 -24 10 -26 C4 -18 -8 -14 -20 -16 C-24 -12 -27 -7 -29 -2Z" fill="${p.hair}"/>
                   <path d="M-14 -40 C0 -46 16 -42 24 -30" stroke="${p.hair2}" stroke-width="1.6" fill="none" opacity=".8"/>`;
    } else {
      hairBack = `<circle cx="10" cy="-44" r="11" fill="${p.hair}"/>`;
      hairFront = `<path d="M-27 -6 C-28 -36 -8 -48 4 -46 C22 -44 30 -30 27 -6 C22 -24 10 -32 -2 -30 C-14 -28 -22 -20 -27 -6Z" fill="${p.hair}"/>`;
    }
    const arm = opts.arm === false ? '' :
      `<path d="M42 76 L60 116" stroke="${p.top2}" stroke-width="21" stroke-linecap="round"/>
       <path d="M42 76 L60 116" stroke="${p.top}" stroke-width="17" stroke-linecap="round"/>
       <path d="M60 116 L40 32" stroke="${p.top2}" stroke-width="15" stroke-linecap="round"/>
       <path d="M60 116 L46 56" stroke="${p.top}" stroke-width="12" stroke-linecap="round"/>
       <path d="M46 56 L40 32" stroke="${p.skin2}" stroke-width="9" stroke-linecap="round"/>`;
    const hand = opts.arm === false ? '' :
      `<g><ellipse cx="38" cy="22" rx="7.5" ry="9" fill="${p.skin}"/><path d="M31 18 q6 -5 13 -1" stroke="${p.skin2}" stroke-width="1" fill="none"/></g>`;
    return `<g ${g}>
      <radialGradient id="sk${id}${key}" cx="40%" cy="35%" r="70%"><stop offset="0" stop-color="${p.skin}"/><stop offset="1" stop-color="${p.skin2}"/></radialGradient>
      <linearGradient id="tp${id}${key}" x1="0" x2="1"><stop offset="0" stop-color="${p.top2}"/><stop offset=".45" stop-color="${p.top}"/><stop offset="1" stop-color="${p.top2}"/></linearGradient>
      ${hairBack}
      <path d="M-62 160 C-62 96 -46 70 -12 62 L12 62 C46 70 62 96 62 160Z" fill="url(#tp${id}${key})"/>
      <path d="M-12 62 C-6 72 6 72 12 62" stroke="${p.top2}" stroke-width="2" fill="none" opacity=".6"/>
      <rect x="-9" y="22" width="18" height="44" rx="8" fill="${p.skin2}"/>
      <ellipse cx="0" cy="0" rx="25" ry="31" fill="url(#sk${id}${key})"/>
      <ellipse cx="-10" cy="10" rx="6" ry="3.5" fill="#f08a8a" opacity=".22"/>
      <ellipse cx="10" cy="10" rx="6" ry="3.5" fill="#f08a8a" opacity=".22"/>
      <path d="M-5 20 q5 3 10 0" stroke="#b46a5c" stroke-width="1.6" fill="none" stroke-linecap="round" opacity=".7"/>
      ${hairFront}
      ${arm}${hand}
    </g>`;
  }

  /* ---------- 场景 ---------- */
  function sceneVanity(id, o) {
    const warm = o.variant === 'warm'; // 我们的「通勤卧室梳妆台」：暖木色；原片：白色简约
    const wallA = warm ? '#ead2bb' : '#ecebe8', wallB = warm ? '#c99f7f' : '#cfcac4';
    const table = warm ? '#a8754d' : '#f2efea', table2 = warm ? '#7c5232' : '#d8d2ca';
    return `
      <linearGradient id="wall${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${wallA}"/><stop offset="1" stop-color="${wallB}"/></linearGradient>
      <rect width="180" height="320" fill="url(#wall${id})"/>
      <rect x="-20" y="10" width="70" height="140" fill="#fffaf0" opacity=".55" filter="url(#b8${id})"/>
      ${warm
        ? `<ellipse cx="128" cy="118" rx="40" ry="56" fill="#b48a64" filter="url(#b1${id})"/><ellipse cx="128" cy="118" rx="35" ry="51" fill="#e9dccd" filter="url(#b3${id})"/>`
        : `<circle cx="130" cy="112" r="46" fill="#f8f6f2" filter="url(#b3${id})"/>${[0,1,2,3,4,5,6,7,8,9].map(i=>{const a=i/10*Math.PI*2;return `<circle cx="${130+Math.cos(a)*46}" cy="${112+Math.sin(a)*46}" r="4" fill="#fff8e1" filter="url(#b1${id})"/>`}).join('')}`}
      <g filter="url(#b3${id})"><path d="M18 196 c-4 -20 6 -34 14 -40 c-2 12 2 22 -2 40z" fill="#6f8a5a"/><path d="M22 196 c4 -18 14 -26 22 -28 c-6 10 -8 20 -14 28z" fill="#86a06c"/><rect x="14" y="194" width="20" height="16" rx="3" fill="#e9e3da"/></g>
      ${person(o.person || 'orig', id, 88, 132, 1, { arm: o.product ? undefined : false })}
      <rect x="0" y="252" width="180" height="68" fill="${table}"/>
      <rect x="0" y="250" width="180" height="5" fill="${table2}" opacity=".6"/>
      <g filter="url(#b1${id})"><rect x="140" y="232" width="7" height="22" rx="2" fill="#c0392b"/><rect x="140" y="226" width="7" height="8" rx="1" fill="#d4af37"/><ellipse cx="160" cy="250" rx="10" ry="4" fill="#efe6da"/></g>
      ${o.product ? product(o.product, id, 126, 136, .8) : ''}
    `;
  }

  function sceneCloseup(id, o) {
    const warm = o.variant === 'warm';
    return `
      <linearGradient id="bg${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${warm ? '#d9b392' : '#e4e1dc'}"/><stop offset="1" stop-color="${warm ? '#8e5d3c' : '#b9b3ab'}"/></linearGradient>
      <rect width="180" height="320" fill="url(#bg${id})"/>
      ${[[30,60,16],[150,40,22],[120,110,12],[40,150,10],[160,170,14]].map(c=>`<circle cx="${c[0]}" cy="${c[1]}" r="${c[2]}" fill="#fff6e6" opacity=".35" filter="url(#b3${id})"/>`).join('')}
      <rect x="0" y="236" width="180" height="84" fill="${warm ? '#6e4529' : '#efebe5'}"/>
      <ellipse cx="90" cy="238" rx="120" ry="8" fill="#000" opacity=".12" filter="url(#b3${id})"/>
      <g>
        <path d="M118 320 C112 280 104 250 98 226 C96 214 106 208 112 218 L126 250" fill="${PEOPLE.hand.skin2}"/>
        <path d="M60 320 C58 280 62 246 70 224 C74 214 84 214 86 224 L84 250 C96 244 110 246 118 254 C126 266 124 296 120 320Z" fill="${PEOPLE.hand.skin}"/>
      </g>
      ${product(o.product || 'jinping', id, 92, 186, 1.9)}
      <g><path d="M70 238 C64 226 66 214 76 214 C82 214 84 224 84 232" fill="${PEOPLE.hand.skin}"/><path d="M84 236 C80 222 86 212 94 214 C100 216 100 226 98 236" fill="${PEOPLE.hand.skin}"/></g>
    `;
  }

  function sceneFace(id, o) {
    const p = PEOPLE[o.person || 'orig'];
    return `
      <linearGradient id="bg${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${o.variant==='warm' ? '#f0d9c4' : '#efedea'}"/><stop offset="1" stop-color="${o.variant==='warm' ? '#c69a78' : '#c9c4bd'}"/></linearGradient>
      <rect width="180" height="320" fill="url(#bg${id})"/>
      <rect x="110" y="0" width="80" height="320" fill="#fff" opacity=".25" filter="url(#b8${id})"/>
      ${person(o.person || 'orig', id, 84, 150, 2.05, { arm: false })}
      <g transform="translate(128 196)">
        <ellipse cx="0" cy="0" rx="14" ry="16" fill="${p.skin}"/>
        <rect x="-5" y="-30" width="9" height="30" rx="4.5" fill="${p.skin}"/>
        <ellipse cx="0" cy="-30" rx="5" ry="4" fill="${p.skin2}" opacity=".5"/>
        <path d="M8 14 C20 40 28 80 30 130" stroke="${p.top}" stroke-width="26" fill="none"/>
      </g>
      <circle cx="122" cy="166" r="3" fill="${o.variant==='warm' ? '#e8b996' : '#e7d2c2'}" opacity=".9"/>
    `;
  }

  function sceneBedroom(id, o) {
    const nice = o.variant !== 'plain';
    return `
      <linearGradient id="wall${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${nice ? '#d9cbb7' : '#d2d2cf'}"/><stop offset="1" stop-color="${nice ? '#a8927a' : '#a9a8a3'}"/></linearGradient>
      <radialGradient id="lamp${id}" cx="20%" cy="38%" r="40%"><stop offset="0" stop-color="#ffd99a" stop-opacity="${nice ? .85 : .25}"/><stop offset="1" stop-color="#ffd99a" stop-opacity="0"/></radialGradient>
      <rect width="180" height="320" fill="url(#wall${id})"/>
      <rect width="180" height="320" fill="url(#lamp${id})"/>
      <rect x="22" y="102" width="136" height="88" rx="8" fill="${nice ? '#6b5442' : '#bdb8b0'}"/>
      <rect x="28" y="108" width="124" height="76" rx="5" fill="${nice ? '#7d6450' : '#c9c5be'}"/>
      ${nice ? `<path d="M20 70 l14 -18 h8 l14 18z" fill="#f3e3c4"/><rect x="30" y="70" width="2" height="50" fill="#5b4636"/>` : ''}
      <rect x="2" y="182" width="176" height="80" rx="6" fill="${nice ? '#eef0e8' : '#f0efec'}"/>
      <path d="M2 206 C40 196 80 214 120 204 C150 198 170 206 178 204 L178 262 L2 262Z" fill="${nice ? '#9fb29a' : '#d9d6cf'}"/>
      <path d="M2 220 C50 212 90 230 178 216" stroke="${nice ? '#8a9e85' : '#cbc7c0'}" stroke-width="2" fill="none"/>
      <rect x="34" y="166" width="48" height="24" rx="9" fill="#f7f5ef"/>
      <rect x="98" y="166" width="48" height="24" rx="9" fill="#f7f5ef"/>
      ${nice ? `<rect x="68" y="176" width="44" height="18" rx="7" fill="#c8a882"/>` : ''}
      <rect x="0" y="262" width="180" height="58" fill="${nice ? '#8b6a4e' : '#b7b2aa'}"/>
      ${o.product ? product(o.product, id, 152, 248, .62) : ''}
      ${nice ? '' : `<rect x="120" y="230" width="40" height="30" fill="#c2bdb5"/><rect x="10" y="236" width="30" height="24" fill="#bcb6ad"/>`}
    `;
  }

  function sceneCandle(id, o) {
    return `
      <radialGradient id="bg${id}" cx="50%" cy="40%" r="80%"><stop offset="0" stop-color="#6c4a32"/><stop offset="1" stop-color="#22160f"/></radialGradient>
      <rect width="180" height="320" fill="url(#bg${id})"/>
      ${[[30,70,10],[150,60,14],[140,140,8],[30,170,9]].map(c=>`<circle cx="${c[0]}" cy="${c[1]}" r="${c[2]}" fill="#ffcf8a" opacity=".25" filter="url(#b3${id})"/>`).join('')}
      <ellipse cx="90" cy="236" rx="80" ry="16" fill="#4a3020"/>
      <rect x="0" y="236" width="180" height="84" fill="#5e3e28"/>
      <path d="M0 250 C60 244 120 258 180 248" stroke="#6e4b33" stroke-width="3" fill="none"/>
      ${product(o.product || 'candle', id, 90, 200, 1.8)}
      <g opacity=".7"><path d="M40 238 h28 v6 h-28z" fill="#d9c4a0"/><circle cx="140" cy="234" r="6" fill="#8aa07a"/></g>
    `;
  }

  function sceneStudio(id, o) {
    const home = o.variant === 'home';
    return `
      <radialGradient id="bg${id}" cx="50%" cy="42%" r="70%"><stop offset="0" stop-color="${home ? '#f3ece2' : '#f7efe8'}"/><stop offset="1" stop-color="${home ? '#cdbfae' : '#dcc7b8'}"/></radialGradient>
      <rect width="180" height="320" fill="url(#bg${id})"/>
      <ellipse cx="90" cy="206" rx="54" ry="8" fill="#000" opacity=".16" filter="url(#b3${id})"/>
      ${product(o.product || 'jinping', id, 90, 170, o.product === 'bedding' ? 1.5 : o.product === 'cushion' ? 1.8 : 1.6)}
    `;
  }

  const SCENES = { vanity: sceneVanity, closeup: sceneCloseup, face: sceneFace, bedroom: sceneBedroom, candle: sceneCandle, studio: sceneStudio };

  function huazi(text, style, id, y) {
    if (!text) return '';
    y = y || 64;
    const lines = String(text).split('|');
    const fs = lines.some(l => l.length > 7) ? 17 : 21;
    const font = `font-family="-apple-system,'PingFang SC','Microsoft YaHei',sans-serif" font-weight="900"`;
    if (style === 'box') {
      return lines.map((l, i) => {
        const w = l.length * fs * 1.02 + 14;
        return `<g transform="translate(90 ${y + i * (fs + 9)}) rotate(-3)"><rect x="${-w/2}" y="${-fs + 1}" width="${w}" height="${fs + 8}" rx="3" fill="#ff3b5c"/><text text-anchor="middle" y="2" font-size="${fs}" ${font} fill="#fff">${l}</text></g>`;
      }).join('');
    }
    const fill = style === 'white' ? '#ffffff' : '#ffe14d';
    return lines.map((l, i) =>
      `<text x="90" y="${y + i * (fs + 6)}" text-anchor="middle" font-size="${fs}" ${font} fill="${fill}" stroke="#1a1a1a" stroke-width="3.4" paint-order="stroke" stroke-linejoin="round">${l}</text>`).join('');
  }

  function subtitle(text) {
    if (!text) return '';
    const fs = text.length > 14 ? 9 : 10.5;
    return `<text x="90" y="292" text-anchor="middle" font-size="${fs}" font-weight="700" font-family="-apple-system,'PingFang SC',sans-serif" fill="#fff" stroke="#000" stroke-opacity=".75" stroke-width="2.4" paint-order="stroke" stroke-linejoin="round">${text}</text>`;
  }

  function render(el) {
    const id = 'v' + (++uid);
    const d = el.dataset;
    const fn = SCENES[d.scene] || sceneVanity;
    const o = { person: d.person, product: d.product, variant: d.variant };
    const body = fn(id, o);
    const svg = `<svg viewBox="0 0 180 320" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      ${defs(id)}
      <g${d.blur ? ` filter="url(#b3${id})"` : ''}>${body}</g>
      <rect width="180" height="320" fill="url(#vig${id})"/>
      ${huazi(d.hz, d.hzs, id, d.hzy ? +d.hzy : undefined)}
      ${subtitle(d.sub)}
    </svg>`;
    el.insertAdjacentHTML('afterbegin', svg);
  }

  window.VF = {
    renderAll(root) { (root || document).querySelectorAll('.vf[data-scene]:not([data-done])').forEach(el => { el.dataset.done = 1; render(el); }); }
  };
})();

// 二维码（无第三方依赖）：字节模式、纠错等级 M、版本 1~8 自动选择。
// 只给「本人认证扫码」这类短链接用（60~90 字符）；输出布尔矩阵，React 侧画成 SVG。
const EXP = new Array(512); const LOG = new Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}
const gfMul = (a, b) => (!a || !b ? 0 : EXP[LOG[a] + LOG[b]]);

/** 纠错等级 M 的容量（字节）与分块表（[每块纠错码字, 组1块数, 组1数据码字, 组2块数?, 组2数据码字?]） */
const CAPACITY = { 1: 14, 2: 26, 3: 42, 4: 62, 5: 84, 6: 106, 7: 122, 8: 152 };
const BLOCKS = {
  1: [[10, 1, 16]],
  2: [[16, 1, 28]],
  3: [[26, 1, 44]],
  4: [[18, 2, 32]],
  5: [[24, 2, 43]],
  6: [[16, 4, 27]],
  7: [[18, 4, 31]],
  8: [[22, 2, 38, 2, 39]],
};
const ALIGN = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42] };

function rsEcc(data, ecLen) {
  let g = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) { next[j] ^= gfMul(g[j], 1); next[j + 1] ^= gfMul(g[j], EXP[i]); }
    g = next;
  }
  const buf = data.concat(new Array(ecLen).fill(0));
  for (let i = 0; i < data.length; i++) {
    const f = buf[i];
    if (!f) continue;
    for (let j = 0; j < g.length; j++) buf[i + j] ^= gfMul(g[j], f);
  }
  return buf.slice(data.length);
}

function encodeData(bytes, ver) {
  const dataCodewords = BLOCKS[ver].reduce((n, [ec, n1, d1, n2 = 0, d2 = 0]) => n + n1 * d1 + n2 * d2, 0);
  const bits = [];
  const push = (v, len) => { for (let i = len - 1; i >= 0; i--) bits.push((v >> i) & 1); };
  push(0b0100, 4);
  push(bytes.length, 8); // 版本 1~8 一律 8 位字符计数
  for (const b of bytes) push(b, 8);
  const totalBits = dataCodewords * 8;
  for (let i = 0; i < 4 && bits.length < totalBits; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);
  const words = [];
  for (let i = 0; i < bits.length; i += 8) words.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let i = 0; words.length < dataCodewords; i++) words.push(i % 2 ? 0x11 : 0xec);
  // 分块 + 纠错 + 交错
  const groups = [];
  for (const [ec, n1, d1, n2 = 0, d2 = 0] of BLOCKS[ver]) {
    for (let i = 0; i < n1; i++) groups.push({ ec, data: words.splice(0, d1) });
    for (let i = 0; i < n2; i++) groups.push({ ec, data: words.splice(0, d2) });
  }
  const eccs = groups.map((g) => rsEcc(g.data, g.ec));
  const out = [];
  const maxData = Math.max(...groups.map((g) => g.data.length));
  for (let i = 0; i < maxData; i++) for (const g of groups) if (i < g.data.length) out.push(g.data[i]);
  const maxEc = Math.max(...groups.map((g) => g.ec));
  for (let i = 0; i < maxEc; i++) for (const e of eccs) if (i < e.length) out.push(e[i]);
  return out;
}

function maskFn(k, i, j) {
  switch (k) {
    case 0: return (i + j) % 2 === 0;
    case 1: return i % 2 === 0;
    case 2: return j % 3 === 0;
    case 3: return (i + j) % 3 === 0;
    case 4: return (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0;
    case 5: return ((i * j) % 2) + ((i * j) % 3) === 0;
    case 6: return (((i * j) % 2) + ((i * j) % 3)) % 2 === 0;
    default: return (((i * j) % 3) + ((i + j) % 2)) % 2 === 0;
  }
}

function typeInfo(mask) {
  const data = (0 << 3) | mask; // 纠错等级 M = 0b00
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  return ((data << 10) | rem) ^ 0x5412;
}
function versionInfo(ver) {
  let rem = ver << 12;
  for (let i = 17; i >= 12; i--) if ((rem >> i) & 1) rem ^= 0x1f25 << (i - 12);
  return (ver << 12) | rem;
}

function base(n, ver) {
  const m = Array.from({ length: n }, () => new Array(n).fill(null));
  const finder = (row, col) => {
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
      const y = row + r, x = col + c;
      if (y < 0 || y >= n || x < 0 || x >= n) continue;
      const on = (r >= 0 && r <= 6 && (c === 0 || c === 6)) || (c >= 0 && c <= 6 && (r === 0 || r === 6)) || (r >= 2 && r <= 4 && c >= 2 && c <= 4);
      m[y][x] = on;
    }
  };
  finder(0, 0); finder(0, n - 7); finder(n - 7, 0);
  for (let i = 8; i < n - 8; i++) { m[6][i] = i % 2 === 0; m[i][6] = i % 2 === 0; }
  const centers = ALIGN[ver] || [];
  for (const r of centers) for (const c of centers) {
    if ((r === 6 && c === 6) || (r === 6 && c === n - 7) || (r === n - 7 && c === 6)) continue;
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) m[r + dr][c + dc] = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
  }
  // 预留格式信息区（先占位，最后写）
  for (let i = 0; i < 9; i++) { if (m[8][i] === null) m[8][i] = false; if (m[i][8] === null) m[i][8] = false; }
  for (let i = 0; i < 8; i++) { m[8][n - 1 - i] = false; m[n - 1 - i][8] = false; }
  m[n - 8][8] = true;
  if (ver >= 7) {
    for (let i = 0; i < 6; i++) for (let j = 0; j < 3; j++) { m[n - 11 + j][i] = false; m[i][n - 11 + j] = false; }
  }
  return m;
}

function place(m, words, mask) {
  const n = m.length;
  let inc = -1, row = n - 1, bit = 7, idx = 0;
  for (let col = n - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (;;) {
      for (let c = 0; c < 2; c++) {
        const x = col - c;
        if (m[row][x] === null) {
          let dark = false;
          if (idx < words.length) dark = ((words[idx] >> bit) & 1) === 1;
          if (maskFn(mask, row, x)) dark = !dark;
          m[row][x] = dark;
          bit--; if (bit < 0) { idx++; bit = 7; }
        }
      }
      row += inc;
      if (row < 0 || row >= n) { row -= inc; inc = -inc; break; }
    }
  }
  return m;
}

function writeInfo(m, ver, mask) {
  const n = m.length;
  const bits = typeInfo(mask);
  for (let i = 0; i < 15; i++) {
    const on = ((bits >> i) & 1) === 1;
    if (i < 6) m[i][8] = on; else if (i < 8) m[i + 1][8] = on; else m[n - 15 + i][8] = on;
  }
  for (let i = 0; i < 15; i++) {
    const on = ((bits >> i) & 1) === 1;
    if (i < 8) m[8][n - 1 - i] = on; else if (i < 9) m[8][15 - i - 1 + 1] = on; else m[8][15 - i - 1] = on;
  }
  m[n - 8][8] = true;
  if (ver >= 7) {
    const v = versionInfo(ver);
    for (let i = 0; i < 18; i++) {
      const on = ((v >> i) & 1) === 1;
      m[Math.floor(i / 3)][n - 11 + (i % 3)] = on;
      m[n - 11 + (i % 3)][Math.floor(i / 3)] = on;
    }
  }
  return m;
}

function penalty(m) {
  const n = m.length; let p = 0;
  const run = (get) => {
    for (let a = 0; a < n; a++) {
      let len = 1;
      for (let b = 1; b < n; b++) {
        if (get(a, b) === get(a, b - 1)) { len++; if (len === 5) p += 3; else if (len > 5) p += 1; }
        else len = 1;
      }
    }
  };
  run((a, b) => m[a][b]); run((a, b) => m[b][a]);
  for (let r = 0; r < n - 1; r++) for (let c = 0; c < n - 1; c++) {
    const v = m[r][c]; if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) p += 3;
  }
  const pat = (arr) => {
    const s = arr.map((v) => (v ? 1 : 0)).join('');
    let c = 0; for (let i = 0; i + 11 <= s.length; i++) { const t = s.slice(i, i + 11); if (t === '10111010000' || t === '00001011101') c++; }
    return c;
  };
  for (let r = 0; r < n; r++) { p += 40 * pat(m[r]); p += 40 * pat(Array.from({ length: n }, (_, c) => m[c][r])); }
  const dark = m.flat().filter(Boolean).length;
  p += 10 * Math.floor(Math.abs((dark * 100) / (n * n) - 50) / 5);
  return p;
}

/** 文本 → 布尔矩阵（true = 深色） */
export function qrMatrix(text) {
  const bytes = [...new TextEncoder().encode(String(text || ''))];
  let ver = 1;
  while (ver <= 8 && CAPACITY[ver] < bytes.length) ver++;
  if (ver > 8) throw new Error('内容太长，画不成二维码');
  const n = ver * 4 + 17;
  const words = encodeData(bytes, ver);
  let best = null, bestScore = Infinity;
  for (let k = 0; k < 8; k++) {
    const m = writeInfo(place(base(n, ver), words, k), ver, k);
    const score = penalty(m);
    if (score < bestScore) { bestScore = score; best = m; }
  }
  return best;
}

/**
 * 生成应用图标（纯 Node 手写 PNG，系统里没有 PIL / ImageMagick）。
 * 画一个 Minecraft 风格的草方块 + 一点 AI 光点，缩到 64px 也认得出。
 *
 * 用法: node tools/make-icons.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIRS = {
  'mc-ai': { dir: path.resolve(__dirname, '..', 'fnos-app'), draw: 'drawMcIcon' },
  'gpt-sovits': { dir: path.resolve(__dirname, '..', 'fnos-app-sovits'), draw: 'drawVoiceIcon' },
  jizhangben: { dir: path.resolve(__dirname, '..', 'fnos-app-jizhangben'), draw: 'drawLedgerIcon' }
};

/* ----------------------------- PNG 编码 ----------------------------- */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePNG(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

/* ----------------------------- 画图 ----------------------------- */

const SS = 4; // 超采样倍数，用来做抗锯齿

function makeCanvas(size) {
  const n = size * SS;
  return { n, size, buf: Buffer.alloc(n * n * 4) };
}

function px(c, x, y, [r, g, b], a = 1) {
  if (x < 0 || y < 0 || x >= c.n || y >= c.n) return;
  const i = (y * c.n + x) * 4;
  const src = a;
  const dst = c.buf[i + 3] / 255;
  const out = src + dst * (1 - src);
  if (out <= 0) return;
  c.buf[i] = Math.round((r * src + c.buf[i] * dst * (1 - src)) / out);
  c.buf[i + 1] = Math.round((g * src + c.buf[i + 1] * dst * (1 - src)) / out);
  c.buf[i + 2] = Math.round((b * src + c.buf[i + 2] * dst * (1 - src)) / out);
  c.buf[i + 3] = Math.round(out * 255);
}

function rect(c, x0, y0, x1, y1, color, a = 1) {
  for (let y = Math.floor(y0); y < Math.ceil(y1); y++) {
    for (let x = Math.floor(x0); x < Math.ceil(x1); x++) px(c, x, y, color, a);
  }
}

/** 圆角矩形（超采样下按像素判定，天然抗锯齿） */
function roundRect(c, x0, y0, x1, y1, r, color, a = 1) {
  for (let y = Math.floor(y0); y < Math.ceil(y1); y++) {
    for (let x = Math.floor(x0); x < Math.ceil(x1); x++) {
      const cx = Math.min(Math.max(x, x0 + r), x1 - r);
      const cy = Math.min(Math.max(y, y0 + r), y1 - r);
      const d = Math.hypot(x - cx, y - cy);
      if (d <= r) px(c, x, y, color, a);
    }
  }
}

/** 粗线段，用来画对角笔画 */
function line(c, x0, y0, x1, y1, thickness, color, a = 1) {
  const h = thickness / 2;
  const minx = Math.floor(Math.min(x0, x1) - h - 1);
  const maxx = Math.ceil(Math.max(x0, x1) + h + 1);
  const miny = Math.floor(Math.min(y0, y1) - h - 1);
  const maxy = Math.ceil(Math.max(y0, y1) + h + 1);
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len2 = dx * dx + dy * dy || 1;
  for (let y = miny; y <= maxy; y++) {
    for (let x = minx; x <= maxx; x++) {
      let t = ((x - x0) * dx + (y - y0) * dy) / len2;
      t = Math.max(0, Math.min(1, t));
      const px_ = x0 + t * dx;
      const py_ = y0 + t * dy;
      if (Math.hypot(x - px_, y - py_) <= h) px(c, x, y, color, a);
    }
  }
}

/** 圆弧/圆环（角度制，0 = 正右方，顺时针） */
function ring(c, cx, cy, r, thickness, color, a0 = 0, a1 = 360, a = 1) {
  const inner = r - thickness / 2;
  const outer = r + thickness / 2;
  const R = outer + 1;
  for (let y = Math.floor(cy - R); y <= Math.ceil(cy + R); y++) {
    for (let x = Math.floor(cx - R); x <= Math.ceil(cx + R); x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d < inner || d > outer) continue;
      let ang = (Math.atan2(y - cy, x - cx) * 180) / Math.PI;
      if (ang < 0) ang += 360;
      if (a1 - a0 >= 360) {
        px(c, x, y, color, a);
        continue;
      }
      if (a0 <= a1 ? ang >= a0 && ang <= a1 : ang >= a0 || ang <= a1) px(c, x, y, color, a);
    }
  }
}

/** 确定性伪随机，保证每次生成的图标一致 */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** 带像素噪点的方块 */
function texturedBlock(c, x0, y0, x1, y1, base, shades, seed, cell) {
  const r = rng(seed);
  const cols = Math.round((x1 - x0) / cell);
  const rows = Math.round((y1 - y0) / cell);
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const s = shades[Math.floor(r() * shades.length)];
      rect(c, x0 + i * cell, y0 + j * cell, x0 + (i + 1) * cell, y0 + (j + 1) * cell, s || base);
    }
  }
}

function downsample(c) {
  const out = Buffer.alloc(c.size * c.size * 4);
  const k = SS * SS;
  for (let y = 0; y < c.size; y++) {
    for (let x = 0; x < c.size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let dy = 0; dy < SS; dy++) {
        for (let dx = 0; dx < SS; dx++) {
          const i = ((y * SS + dy) * c.n + (x * SS + dx)) * 4;
          const al = c.buf[i + 3] / 255;
          r += c.buf[i] * al;
          g += c.buf[i + 1] * al;
          b += c.buf[i + 2] * al;
          a += al;
        }
      }
      const o = (y * c.size + x) * 4;
      if (a > 0) {
        out[o] = Math.round(r / a);
        out[o + 1] = Math.round(g / a);
        out[o + 2] = Math.round(b / a);
      }
      out[o + 3] = Math.round((a / k) * 255);
    }
  }
  return out;
}

function drawMcIcon(size) {
  const c = makeCanvas(size);
  const u = c.n / 64; // 以 64 为设计基准

  const BG1 = [16, 20, 28];
  const BG2 = [26, 34, 48];

  // 背景：圆角方块 + 竖向渐变
  for (let y = 0; y < c.n; y++) {
    const t = y / c.n;
    const col = [
      Math.round(BG1[0] + (BG2[0] - BG1[0]) * t),
      Math.round(BG1[1] + (BG2[1] - BG1[1]) * t),
      Math.round(BG1[2] + (BG2[2] - BG1[2]) * t)
    ];
    rect(c, 0, y, c.n, y + 1, col, 1);
  }
  // 用圆角遮罩裁出外形：先画圆角矩形，再清除外部
  const mask = makeCanvas(size);
  roundRect(mask, 2 * u, 2 * u, 62 * u, 62 * u, 13 * u, [255, 255, 255], 1);
  for (let i = 0; i < c.n * c.n; i++) {
    const m = mask.buf[i * 4 + 3];
    if (m < 255) c.buf[i * 4 + 3] = Math.round((c.buf[i * 4 + 3] * m) / 255);
  }

  // 草方块：顶面（草）+ 正面（泥土），整体居中
  const bx0 = 13 * u, bx1 = 51 * u;
  const byTop = 16 * u, byMid = 27 * u, byBot = 49 * u;

  // 顶面绿色
  texturedBlock(c, bx0, byTop, bx1, byMid, null,
    [[90, 168, 50], [104, 186, 60], [78, 150, 44], [116, 199, 70], [70, 138, 40]],
    12345, 4 * u);
  // 正面泥土
  texturedBlock(c, bx0, byMid, bx1, byBot, null,
    [[139, 90, 43], [124, 79, 37], [152, 101, 51], [112, 71, 33], [160, 108, 56]],
    777, 4 * u);

  // 方块描边，边界更清晰
  rect(c, bx0, byTop, bx1, byTop + 1 * u, [46, 78, 26], 0.95);
  rect(c, bx0, byMid - 1 * u, bx1, byMid, [58, 104, 32], 0.95);
  rect(c, bx0, byBot - 1.2 * u, bx1, byBot, [66, 41, 20], 0.95);
  rect(c, bx0, byTop, bx0 + 1 * u, byBot, [48, 31, 15], 0.6);
  rect(c, bx1 - 1 * u, byTop, bx1, byBot, [48, 31, 15], 0.6);

  // AI 核心：正面中央一个发光的青色圆点（像一只眼睛），完全收在方块内
  const cx = 32 * u, cy = 37.5 * u, rr = 6.2 * u;
  const halo = rr * 1.7;
  for (let y = Math.floor(cy - halo); y < Math.ceil(cy + halo); y++) {
    for (let x = Math.floor(cx - halo); x < Math.ceil(cx + halo); x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d <= halo) {
        const t = 1 - d / halo;
        px(c, x, y, [70, 190, 255], t * t * 0.5);
      }
    }
  }
  for (let y = Math.floor(cy - rr); y < Math.ceil(cy + rr); y++) {
    for (let x = Math.floor(cx - rr); x < Math.ceil(cx + rr); x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d <= rr) px(c, x, y, [96, 214, 255], Math.min(1, (rr - d) / (1.4 * u)));
    }
  }
  // 高光点，让圆点有立体感
  for (let y = Math.floor(cy - rr); y < Math.ceil(cy); y++) {
    for (let x = Math.floor(cx - rr); x < Math.ceil(cx); x++) {
      if (Math.hypot(x - cx + rr * 0.32, y - cy + rr * 0.32) <= rr * 0.34) {
        px(c, x, y, [255, 255, 255], 0.9);
      }
    }
  }

  return encodePNG(size, size, downsample(c));
}

/** 声音工坊图标：麦克风 + 声波 */
function drawVoiceIcon(size) {
  const c = makeCanvas(size);
  const u = c.n / 64;

  const BG1 = [17, 15, 29];
  const BG2 = [34, 27, 56];

  for (let y = 0; y < c.n; y++) {
    const t = y / c.n;
    rect(c, 0, y, c.n, y + 1, [
      Math.round(BG1[0] + (BG2[0] - BG1[0]) * t),
      Math.round(BG1[1] + (BG2[1] - BG1[1]) * t),
      Math.round(BG1[2] + (BG2[2] - BG1[2]) * t)
    ], 1);
  }

  const mask = makeCanvas(size);
  roundRect(mask, 2 * u, 2 * u, 62 * u, 62 * u, 13 * u, [255, 255, 255], 1);
  for (let i = 0; i < c.n * c.n; i++) {
    const m = mask.buf[i * 4 + 3];
    if (m < 255) c.buf[i * 4 + 3] = Math.round((c.buf[i * 4 + 3] * m) / 255);
  }

  const VIO = [167, 139, 250];
  const CYAN = [96, 214, 255];
  const WHITE = [238, 240, 248];

  // 两侧声波
  ring(c, 32 * u, 31 * u, 20 * u, 1.7 * u, CYAN, 320, 40, 0.6);
  ring(c, 32 * u, 31 * u, 25 * u, 1.6 * u, CYAN, 330, 30, 0.32);
  ring(c, 32 * u, 31 * u, 20 * u, 1.7 * u, CYAN, 140, 220, 0.6);
  ring(c, 32 * u, 31 * u, 25 * u, 1.6 * u, CYAN, 150, 210, 0.32);

  // 麦克风胶囊
  roundRect(c, 26.5 * u, 13 * u, 37.5 * u, 35 * u, 5.5 * u, WHITE, 1);
  roundRect(c, 26.5 * u, 13 * u, 37.5 * u, 35 * u, 5.5 * u, VIO, 0.16);
  rect(c, 28.6 * u, 16 * u, 30.4 * u, 24 * u, [255, 255, 255], 0.55);

  // 支架弧
  ring(c, 32 * u, 33 * u, 13.5 * u, 2.6 * u, VIO, 0, 180, 1);
  // 立杆与底座
  rect(c, 30.7 * u, 46 * u, 33.3 * u, 52 * u, VIO, 1);
  roundRect(c, 23.5 * u, 51 * u, 40.5 * u, 54.5 * u, 1.7 * u, VIO, 1);

  return encodePNG(size, size, downsample(c));
}

/** 记账本图标：绿色账本 + 封面上的金色 ¥ */
function drawLedgerIcon(size) {
  const c = makeCanvas(size);
  const u = c.n / 64;

  const BG1 = [13, 22, 20];
  const BG2 = [22, 42, 36];

  for (let y = 0; y < c.n; y++) {
    const t = y / c.n;
    rect(c, 0, y, c.n, y + 1, [
      Math.round(BG1[0] + (BG2[0] - BG1[0]) * t),
      Math.round(BG1[1] + (BG2[1] - BG1[1]) * t),
      Math.round(BG1[2] + (BG2[2] - BG1[2]) * t)
    ], 1);
  }

  const mask = makeCanvas(size);
  roundRect(mask, 2 * u, 2 * u, 62 * u, 62 * u, 13 * u, [255, 255, 255], 1);
  for (let i = 0; i < c.n * c.n; i++) {
    const m = mask.buf[i * 4 + 3];
    if (m < 255) c.buf[i * 4 + 3] = Math.round((c.buf[i * 4 + 3] * m) / 255);
  }

  const COVER = [46, 140, 92];
  const COVER_D = [30, 104, 68];
  const SPINE = [22, 82, 54];
  const PAGE = [232, 238, 235];
  const GOLD = [243, 199, 74];
  const GOLD_D = [150, 112, 26];

  // 书页（右侧露出的白边）
  roundRect(c, 15 * u, 13 * u, 51 * u, 53 * u, 3.5 * u, PAGE, 1);
  // 封面
  roundRect(c, 13 * u, 12 * u, 48 * u, 52 * u, 3.5 * u, COVER, 1);
  // 封面暗部，做出厚度
  rect(c, 13 * u, 47 * u, 48 * u, 52 * u, COVER_D, 0.55);
  // 书脊
  roundRect(c, 13 * u, 12 * u, 19 * u, 52 * u, 3.5 * u, SPINE, 1);
  rect(c, 19 * u, 13 * u, 20.2 * u, 51 * u, SPINE, 0.5);

  // 封面上的金色 ¥
  const cx = 34 * u;
  const cy = 32 * u;
  const w = 6.2 * u;
  const th = 2.5 * u;
  line(c, cx - w, cy - 8.5 * u, cx, cy - 1.2 * u, th, GOLD);
  line(c, cx + w, cy - 8.5 * u, cx, cy - 1.2 * u, th, GOLD);
  line(c, cx, cy - 2 * u, cx, cy + 9 * u, th, GOLD);
  line(c, cx - 6 * u, cy + 1.6 * u, cx + 6 * u, cy + 1.6 * u, th, GOLD);
  line(c, cx - 6 * u, cy + 5.6 * u, cx + 6 * u, cy + 5.6 * u, th, GOLD);
  // ¥ 的暗描边，增加对比
  line(c, cx, cy - 2 * u, cx, cy + 9 * u, th + 1.6 * u, GOLD_D, 0.35);

  return encodePNG(size, size, downsample(c));
}

/* ----------------------------- 输出 ----------------------------- */

function writeIcons(appDir, icon64, icon256) {
  const imgDir = path.join(appDir, 'app', 'ui', 'images');
  fs.mkdirSync(imgDir, { recursive: true });
  const targets = [
    [path.join(imgDir, 'icon_64.png'), icon64],
    [path.join(imgDir, 'icon_256.png'), icon256],
    [path.join(appDir, 'ICON.PNG'), icon256],
    [path.join(appDir, 'ICON_256.PNG'), icon256]
  ];
  for (const [p, data] of targets) {
    fs.writeFileSync(p, data);
    console.log(`\u2705 ${p}  (${data.length} bytes)`);
  }
}

for (const [name, cfg] of Object.entries(APP_DIRS)) {
  const draw = { drawMcIcon, drawVoiceIcon, drawLedgerIcon }[cfg.draw];
  console.log(`== ${name} ==`);
  writeIcons(cfg.dir, draw(64), draw(256));
}

// Generates the app icons (app/icon.png 80x80, app/largeIcon.png 130x130)
// and the Homebrew Channel catalog icon (assets/icon160.png)
// without external dependencies: simple shapes rasterized with 4x4
// supersampling and written as RGBA PNG.
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(w, h, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = w * 4 + 1;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    raw[y * stride] = 0; // filter: none
    rgba.copy(raw, y * stride + 1, y * w * 4, (y + 1) * w * 4);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- Drawing (unit coordinates, 0..1) ---

const NODES = [[0.5, 0.29], [0.28, 0.69], [0.72, 0.69]];
const NODE_R = 0.1;
const LINE_HALF_W = 0.024;
const CORNER_R = 0.22;

function hex(c) {
  return [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];
}
const BG_TOP = hex('#2e2e2e');
const BG_BOTTOM = hex('#141414');
const LINE = hex('#7a7a7a');
const NODE = hex('#ffffff');

function inRoundedSquare(x, y) {
  const r = CORNER_R;
  const cx = Math.min(Math.max(x, r), 1 - r);
  const cy = Math.min(Math.max(y, r), 1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// Returns [r, g, b, a] for a single sample point.
function sample(x, y) {
  if (!inRoundedSquare(x, y)) return [0, 0, 0, 0];
  for (const [nx, ny] of NODES) {
    if (Math.hypot(x - nx, y - ny) <= NODE_R) return [...NODE, 255];
  }
  for (let i = 0; i < NODES.length; i++) {
    const a = NODES[i], b = NODES[(i + 1) % NODES.length];
    if (segDist(x, y, a[0], a[1], b[0], b[1]) <= LINE_HALF_W) return [...LINE, 255];
  }
  return [0, 1, 2].map(i => BG_TOP[i] + (BG_BOTTOM[i] - BG_TOP[i]) * y).concat(255);
}

function render(size) {
  const SS = 4;
  const out = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const s = sample((px + (sx + 0.5) / SS) / size, (py + (sy + 0.5) / SS) / size);
          r += s[0] * s[3]; g += s[1] * s[3]; b += s[2] * s[3]; a += s[3];
        }
      }
      const o = (py * size + px) * 4;
      out[o] = a ? Math.round(r / a) : 0;
      out[o + 1] = a ? Math.round(g / a) : 0;
      out[o + 2] = a ? Math.round(b / a) : 0;
      out[o + 3] = Math.round(a / (SS * SS));
    }
  }
  return encodePng(size, size, out);
}

const appDir = path.join(__dirname, '..', 'app');
fs.writeFileSync(path.join(appDir, 'icon.png'), render(80));
fs.writeFileSync(path.join(appDir, 'largeIcon.png'), render(130));
const assetsDir = path.join(__dirname, '..', 'assets');
if (!fs.existsSync(assetsDir)) fs.mkdirSync(assetsDir);
fs.writeFileSync(path.join(assetsDir, 'icon160.png'), render(160));
console.log('Icons written to app/icon.png, app/largeIcon.png and assets/icon160.png');

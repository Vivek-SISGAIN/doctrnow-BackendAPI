'use strict';

/**
 * Minimal, zero-dependency ISO/IEC 18004 QR Code generator (Byte mode, ECC Level L).
 * Generates a boolean[][] matrix (true = dark module) for rendering crisp vector QR
 * codes directly in PDFKit. Supports payloads up to ~127 bytes (Versions 1-6).
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(deg) {
  let poly = [1];
  for (let i = 0; i < deg; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data, eccLen) {
  const gen = rsGeneratorPoly(eccLen);
  const res = new Array(data.length + eccLen).fill(0);
  for (let i = 0; i < data.length; i++) res[i] = data[i];
  for (let i = 0; i < data.length; i++) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        res[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return res.slice(data.length);
}

// Version specs for ECC Level L: [totalDataCodewords, eccPerBlock, alignmentCenters]
const VERSIONS = {
  1: [19, 7, []],
  2: [34, 10, [6, 18]],
  3: [55, 15, [6, 22]],
  4: [80, 20, [6, 26]],
  5: [108, 26, [6, 30]],
  6: [136, 36, [6, 34]],
};

function chooseVersion(byteLen) {
  for (let v = 1; v <= 6; v++) {
    const [cap] = VERSIONS[v];
    // 4 bits mode + 8 bits len + 8*byteLen + 4 bits terminator
    if (4 + 8 + byteLen * 8 <= cap * 8) return v;
  }
  return 6;
}

function buildCodewords(bytes, version) {
  const [dataCap, eccLen] = VERSIONS[version];
  const maxBytes = Math.min(bytes.length, dataCap - 2);
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(maxBytes, 8);
  for (let i = 0; i < maxBytes; i++) pushBits(bytes[i], 8);
  const term = Math.min(4, dataCap * 8 - bits.length);
  pushBits(0, term);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    data.push(b);
  }
  const padBytes = [0xec, 0x11];
  let pi = 0;
  while (data.length < dataCap) {
    data.push(padBytes[pi % 2]);
    pi++;
  }

  // Versions 1-4 use 1 block for ECC-L; 5-6 use 1 or 2 blocks (for v5: 1 block 108/26, v6: 2 blocks 68/18)
  if (version <= 5) {
    const ecc = rsComputeEcc(data, eccLen);
    return data.concat(ecc);
  }
  // Version 6 ECC-L: 2 blocks of 68 data + 18 ecc each
  const b1 = data.slice(0, 68);
  const b2 = data.slice(68, 136);
  const e1 = rsComputeEcc(b1, 18);
  const e2 = rsComputeEcc(b2, 18);
  const out = [];
  for (let i = 0; i < 68; i++) out.push(b1[i], b2[i]);
  for (let i = 0; i < 18; i++) out.push(e1[i], e2[i]);
  return out;
}

function generateQrMatrix(text) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  const version = chooseVersion(bytes.length);
  const size = 17 + version * 4;
  const grid = Array.from({ length: size }, () => new Array(size).fill(null));
  const reserved = Array.from({ length: size }, () => new Array(size).fill(false));

  const setModule = (r, c, val, isFunc = true) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    grid[r][c] = val;
    if (isFunc) reserved[r][c] = true;
  };

  const drawFinder = (r0, c0) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = r0 + r;
        const cc = c0 + c;
        if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
        const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const dark =
          inOuter &&
          (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
        setModule(rr, cc, dark, true);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setModule(6, i, i % 2 === 0, true);
    setModule(i, 6, i % 2 === 0, true);
  }

  // Alignment pattern
  const centers = VERSIONS[version][2];
  for (const r of centers) {
    for (const c of centers) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
          setModule(r + dr, c + dc, dark, true);
        }
      }
    }
  }

  // Dark module & reserve format info areas
  setModule(size - 8, 8, true, true);
  for (let i = 0; i < 9; i++) {
    if (!reserved[8][i]) setModule(8, i, false, true);
    if (!reserved[i][8]) setModule(i, 8, false, true);
  }
  for (let i = 0; i < 8; i++) {
    setModule(8, size - 1 - i, false, true);
    if (i < 7) setModule(size - 1 - i, 8, false, true);
  }

  // Place data bits (mask 0: (r + c) % 2 === 0)
  const codewords = buildCodewords(bytes, version);
  let bitIdx = 0;
  let dir = -1;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let i = 0; i < size; i++) {
      const r = dir === -1 ? size - 1 - i : i;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (reserved[r][c]) continue;
        const cwIdx = bitIdx >> 3;
        const cwBit = 7 - (bitIdx & 7);
        const bit = cwIdx < codewords.length ? ((codewords[cwIdx] >> cwBit) & 1) === 1 : false;
        bitIdx++;
        const masked = (r + c) % 2 === 0 ? !bit : bit;
        grid[r][c] = masked;
      }
    }
    dir *= -1;
  }

  // Format string for ECC L (01) + Mask 0 (000) => 01000 -> BCH + mask 101010000010010 = 111011111000100
  const FORMAT_L_M0 = 0b111011111000100;
  for (let i = 0; i < 15; i++) {
    const bit = ((FORMAT_L_M0 >> i) & 1) === 1;
    if (i < 6) grid[i][8] = bit;
    else if (i < 8) grid[i + 1][8] = bit;
    else grid[size - 15 + i][8] = bit;

    if (i < 8) grid[8][size - 1 - i] = bit;
    else if (i < 9) grid[8][7] = bit;
    else grid[8][14 - i] = bit;
  }

  return grid.map((row) => row.map(Boolean));
}

module.exports = { generateQrMatrix };

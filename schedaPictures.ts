// Pictures inside the purchasing spreadsheets (SCHEDA …xlsx): which picture belongs to which barcode.
// Same rules as tools/excel-image-exporter (the Python tool): WPS cell pictures (=DISPIMG("ID_…") + xl/cellimages.xml)
// and ordinary pictures placed on the sheet (drawing anchors); a picture belongs to the row it sits in, and the row's
// barcode comes from the barcode column (found by its header: EAN / Codice EAN / GENCOD / Barcode / 条码 …) or, without
// such a column, from a valid EAN anywhere in the row.
import posix from 'path/posix';
import zlib from 'zlib';
import JSZip from 'jszip';
import * as XLSX from 'xlsx';

export interface SheetPicture {
  barcode: string;
  sheet: string;
  row: number; // 1-based, as Excel shows it
  ext: string; // .jpg / .png / .gif / .webp / .bmp …
  data: Buffer;
  /** the picture sits on another row and covers this one too (one picture for several sizes / colours) */
  shared?: boolean;
}

/** A barcode of the table that got no picture, and why. */
export interface SheetMiss {
  barcode: string;
  sheet: string;
  row: number;
  reason: 'no-picture' | 'format';
  detail?: string;
}

const BARCODE_HEADER = /\b(ean|gtin|gencod|bar\s*code|barcode|codice\s*a\s*barre|cod\.?\s*barre|codbarre|upc)\b|条码|条形码|商品码/i;
const DISPIMG = /DISPIMG\(\s*"([^"]+)"/i;
// formats a web picture can be made from (WMF / EMF / SVG drawings are left out)
const USABLE = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.tif', '.tiff']);

export function eanOk(code: string): boolean {
  if (!/^\d{8}$|^\d{12,14}$/.test(code)) return false;
  const d = code.split('').map(Number);
  const check = d.pop()!;
  let sum = 0;
  d.reverse().forEach((x, i) => (sum += x * (i % 2 === 0 ? 3 : 1)));
  return (10 - (sum % 10)) % 10 === check;
}

/** A cell value as a code: 8.0123456789e12 / 8012345678901.0 / " 8012 345678901 " → "8012345678901". */
function asCode(v: unknown): string {
  if (v == null || typeof v === 'boolean') return '';
  if (typeof v === 'number') return v > 0 && Number.isFinite(v) ? (Number.isInteger(v) || v > 1e7 ? String(Math.round(v)) : String(v)) : '';
  const s = String(v).trim();
  if (s.startsWith('=')) return '';
  return s.replace(/\s+/g, '');
}

// ---- EMF pictures (Excel keeps some pasted pictures as EMF): most only wrap a bitmap, taken out as PNG ----
function crc32(buf: Buffer): number {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}
function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** RGB rows → PNG file. */
function encodePng(w: number, h: number, rgb: Buffer): Buffer {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}
/** A device-independent bitmap (BITMAPINFOHEADER + pixels) → RGB, for 8 / 24 / 32-bit uncompressed bitmaps. */
function dibToRgb(bmi: Buffer, bits: Buffer): { w: number; h: number; rgb: Buffer } | null {
  if (bmi.length < 40) return null;
  const hdr = bmi.readUInt32LE(0);
  const w = bmi.readInt32LE(4);
  const hRaw = bmi.readInt32LE(8);
  const bpp = bmi.readUInt16LE(14);
  const comp = bmi.readUInt32LE(16);
  const h = Math.abs(hRaw);
  if (w <= 0 || h <= 0 || w > 12000 || h > 12000 || (comp !== 0 && comp !== 3) || ![8, 24, 32].includes(bpp)) return null;
  const stride = Math.ceil((w * bpp) / 32) * 4;
  if (bits.length < stride * h) return null;
  let palette: Buffer | null = null;
  if (bpp === 8) {
    const used = bmi.readUInt32LE(32) || 256;
    palette = bmi.subarray(hdr, hdr + used * 4);
  }
  const rgb = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    const src = (hRaw > 0 ? h - 1 - y : y) * stride; // positive height = rows stored bottom-up
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 3;
      if (bpp === 8) {
        const i = bits[src + x] * 4;
        rgb[o] = palette![i + 2] ?? 0;
        rgb[o + 1] = palette![i + 1] ?? 0;
        rgb[o + 2] = palette![i] ?? 0;
      } else {
        const i = src + x * (bpp / 8);
        rgb[o] = bits[i + 2];
        rgb[o + 1] = bits[i + 1];
        rgb[o + 2] = bits[i];
      }
    }
  }
  return { w, h, rgb };
}
/** The biggest bitmap inside an EMF picture, as PNG (null when it holds only vector drawing). */
export function emfToPng(emf: Buffer): Buffer | null {
  let best: { w: number; h: number; rgb: Buffer } | null = null;
  // record → offsets of [offBmi, cbBmi, offBits, cbBits] inside it
  const at: Record<number, number> = { 81: 48, 80: 48, 76: 84, 77: 92 }; // STRETCHDIBITS, SETDIBITSTODEVICE, BITBLT, STRETCHBLT
  for (let i = 0; i + 8 <= emf.length; ) {
    const type = emf.readUInt32LE(i);
    const size = emf.readUInt32LE(i + 4);
    if (size < 8 || i + size > emf.length) break;
    const o = at[type];
    if (o !== undefined && size >= o + 16) {
      const offBmi = emf.readUInt32LE(i + o);
      const cbBmi = emf.readUInt32LE(i + o + 4);
      const offBits = emf.readUInt32LE(i + o + 8);
      const cbBits = emf.readUInt32LE(i + o + 12);
      if (cbBmi && cbBits && offBmi + cbBmi <= size && offBits + cbBits <= size) {
        const r = dibToRgb(emf.subarray(i + offBmi, i + offBmi + cbBmi), emf.subarray(i + offBits, i + offBits + cbBits));
        if (r && (!best || r.w * r.h > best.w * best.h)) best = r;
      }
    }
    if (type === 14) break; // EMR_EOF
    i += size;
  }
  return best && best.w * best.h >= 400 ? encodePng(best.w, best.h, best.rgb) : null;
}

/** Relationship id → part path (inside the zip) of one part. */
async function rels(zip: JSZip, part: string): Promise<Record<string, string>> {
  const dir = posix.dirname(part);
  const f = zip.file(posix.join(dir, '_rels', posix.basename(part) + '.rels'));
  if (!f) return {};
  const xml = await f.async('string');
  const out: Record<string, string> = {};
  for (const m of xml.matchAll(/<(?:\w+:)?Relationship\b([^>]*)\/?>/g)) {
    const id = /\bId="([^"]+)"/.exec(m[1])?.[1];
    const target = /\bTarget="([^"]+)"/.exec(m[1])?.[1];
    if (!id || !target) continue;
    out[id] = target.startsWith('/') ? target.slice(1) : posix.normalize(posix.join(dir, target));
  }
  return out;
}

const attr = (s: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(s)?.[1];
const tagText = (s: string, tag: string) => new RegExp(`<(?:\\w+:)?${tag}>([^<]*)</(?:\\w+:)?${tag}>`).exec(s)?.[1];

/** Every picture of the workbook with the barcode of its row (rows without a barcode are left out). */
export async function sheetPictures(buf: Buffer): Promise<SheetPicture[]> {
  return (await sheetPictureReport(buf)).pictures;
}

/**
 * The pictures by barcode, and the barcodes of the table that got none (and why).
 * A picture belongs to the row it is anchored in; a picture spanning several rows (or sitting in a merged cell
 * over several rows: one picture for all the sizes of a pan) also belongs to the covered rows that have no
 * picture of their own.
 */
export async function sheetPictureReport(buf: Buffer): Promise<{ pictures: SheetPicture[]; missing: SheetMiss[] }> {
  const zip = await JSZip.loadAsync(buf);
  const wb = XLSX.read(buf, { type: 'buffer', cellFormula: true, cellHTML: false, cellStyles: false, bookImages: false } as any);
  // sheet name → its part (xl/worksheets/sheetN.xml)
  const wbXml = (await zip.file('xl/workbook.xml')?.async('string')) || '';
  const wbRels = await rels(zip, 'xl/workbook.xml');
  const partOf = new Map<string, string>();
  for (const m of wbXml.matchAll(/<(?:\w+:)?sheet\b([^>]*)\/?>/g)) {
    const name = attr(m[1], 'name');
    const rid = /\br:id="([^"]+)"/.exec(m[1])?.[1] || /\b\w+:id="([^"]+)"/.exec(m[1])?.[1];
    if (name && rid && wbRels[rid]) partOf.set(name.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'"), wbRels[rid]);
  }
  // WPS cell pictures: picture name → media file
  const cellImg = new Map<string, string>();
  const ci = zip.file('xl/cellimages.xml');
  if (ci) {
    const xml = await ci.async('string');
    const media = await rels(zip, 'xl/cellimages.xml');
    for (const m of xml.matchAll(/<(\w+:)?cellImage\b[\s\S]*?<\/\1?cellImage>/g)) {
      const name = /<(?:\w+:)?cNvPr\b[^>]*\bname="([^"]+)"/.exec(m[0])?.[1];
      const rid = /<(?:\w+:)?blip\b[^>]*\b\w+:embed="([^"]+)"/.exec(m[0])?.[1];
      if (name && rid && media[rid]) cellImg.set(name, media[rid]);
    }
  }

  const out: SheetPicture[] = [];
  const missing: SheetMiss[] = [];
  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName];
    if (!ws || !ws['!ref']) continue;
    const range = XLSX.utils.decode_range(ws['!ref']);
    const cell = (r: number, c: number) => ws[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined;
    // pictures of this sheet: {row, col (0-based), media, last covered row}
    const pics: { row: number; col: number; media: string; last: number }[] = [];
    const merges = (ws['!merges'] || []) as XLSX.Range[];
    const mergeEnd = (r: number, c: number) => merges.find((m) => m.s.r <= r && r <= m.e.r && m.s.c <= c && c <= m.e.c)?.e.r ?? r;
    if (cellImg.size) {
      for (let r = range.s.r; r <= range.e.r; r++)
        for (let c = range.s.c; c <= range.e.c; c++) {
          const x = cell(r, c);
          const f = `${x?.f || ''} ${typeof x?.v === 'string' ? x.v : ''}`;
          const id = f.includes('DISPIMG') || f.includes('dispimg') ? DISPIMG.exec(f)?.[1] : undefined;
          if (id && cellImg.has(id)) pics.push({ row: r, col: c, media: cellImg.get(id)!, last: mergeEnd(r, c) });
        }
    }
    const part = partOf.get(sheetName);
    if (part) {
      for (const drawing of Object.values(await rels(zip, part))) {
        if (!drawing.startsWith('xl/drawings/') || !drawing.endsWith('.xml')) continue;
        const dz = zip.file(drawing);
        if (!dz) continue;
        const xml = await dz.async('string');
        const media = await rels(zip, drawing);
        for (const m of xml.matchAll(/<(\w+:)?(twoCellAnchor|oneCellAnchor)\b[\s\S]*?<\/\1?\2>/g)) {
          const a = m[0];
          const from = /<(?:\w+:)?from>([\s\S]*?)<\/(?:\w+:)?from>/.exec(a)?.[1];
          if (!from) continue;
          let row = Number(tagText(from, 'row'));
          const col = Number(tagText(from, 'col'));
          // a picture hanging slightly over the line above: count it for the row it mostly covers
          const to = /<(?:\w+:)?to>([\s\S]*?)<\/(?:\w+:)?to>/.exec(a)?.[1];
          const toRow = to ? Number(tagText(to, 'row')) : row;
          if (to && toRow > row && Number(tagText(from, 'rowOff') || 0) > 190500 * 0.6) row += 1;
          // last row it covers: the "to" row counts when the picture reaches well into it
          let last = Math.max(row, to && Number(tagText(to, 'rowOff') || 0) > 190500 * 0.3 ? toRow : toRow - 1);
          last = Math.max(last, mergeEnd(row, col));
          for (const b of a.matchAll(/<(?:\w+:)?blip\b[^>]*\b\w+:embed="([^"]+)"/g)) if (media[b[1]]) pics.push({ row, col, media: media[b[1]], last });
        }
      }
    }

    // the barcode column: a short header cell with a barcode word in the first 30 rows ("EAN" wins over generic words)
    let head: { row: number; col: number } | null = null;
    let best = 0;
    for (let r = range.s.r; r <= Math.min(range.e.r, range.s.r + 30) && !head; r++) {
      for (let c = range.s.c; c <= range.e.c; c++) {
        const v = cell(r, c)?.v;
        if (typeof v !== 'string' || v.trim().length > 40 || !BARCODE_HEADER.test(v)) continue;
        const score = /ean|gencod|gtin/i.test(v) ? 2 : 1;
        if (score > best) {
          best = score;
          head = { row: r, col: c };
        }
      }
    }
    const barcodeOf = (r: number): string => {
      if (head) {
        if (r <= head.row) return ''; // above the table: logos, headings
        const v = asCode(cell(r, head.col)?.v);
        if (/^\d{6,14}$/.test(v)) return v;
      }
      for (let c = range.s.c; c <= range.e.c; c++) {
        const v = asCode(cell(r, c)?.v);
        if (eanOk(v)) return v;
      }
      return '';
    };
    // a sheet without any picture is not the picture grid (a price list, a shop's copy, a history sheet): its
    // barcodes are not "missing a picture"
    if (!pics.length) continue;
    pics.sort((a, b) => a.row - b.row || a.col - b.col);
    const own = new Map<number, (typeof pics)[number]>();
    for (const p of pics) if (!own.has(p.row)) own.set(p.row, p);
    const firstRow = head ? head.row + 1 : range.s.r;
    for (let r = firstRow; r <= range.e.r; r++) {
      const bc = barcodeOf(r);
      if (!bc) continue;
      // its own picture, else a picture from a row above that reaches down over this one
      let p = own.get(r);
      let shared = false;
      if (!p) {
        p = pics.filter((x) => x.row < r && x.last >= r).sort((a, b) => b.row - a.row)[0];
        shared = !!p;
      }
      if (!p) {
        missing.push({ barcode: bc, sheet: sheetName, row: r + 1, reason: 'no-picture' });
        continue;
      }
      let ext = (posix.extname(p.media) || '.png').toLowerCase();
      const f = zip.file(p.media);
      let data = f && (USABLE.has(ext) || ext === '.emf') ? await f.async('nodebuffer') : null;
      if (data && ext === '.emf') {
        data = emfToPng(data);
        ext = '.png';
      }
      if (!data) {
        missing.push({ barcode: bc, sheet: sheetName, row: r + 1, reason: 'format', detail: ext });
        continue;
      }
      out.push({ barcode: bc, sheet: sheetName, row: r + 1, ext: ext === '.jpeg' ? '.jpg' : ext, data, ...(shared ? { shared } : {}) });
    }
  }
  // a barcode pictured on one sheet is not missing because another sheet (a shop's copy) has no picture
  const have = new Set(out.map((x) => x.barcode));
  const seen = new Set<string>();
  return { pictures: out, missing: missing.filter((m) => !have.has(m.barcode) && !seen.has(m.barcode) && seen.add(m.barcode)) };
}


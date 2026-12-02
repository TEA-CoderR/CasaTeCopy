// Pictures inside the purchasing spreadsheets (SCHEDA …xlsx): which picture belongs to which barcode.
// Same rules as tools/excel-image-exporter (the Python tool): WPS cell pictures (=DISPIMG("ID_…") + xl/cellimages.xml)
// and ordinary pictures placed on the sheet (drawing anchors); a picture belongs to the row it sits in, and the row's
// barcode comes from the barcode column (found by its header: EAN / Codice EAN / GENCOD / Barcode / 条码 …) or, without
// such a column, from a valid EAN anywhere in the row.
import posix from 'path/posix';
import JSZip from 'jszip';
import * as XLSX from 'xlsx';

export interface SheetPicture {
  barcode: string;
  sheet: string;
  row: number; // 1-based, as Excel shows it
  ext: string; // .jpg / .png / .gif / .webp / .bmp …
  data: Buffer;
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
  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName];
    if (!ws || !ws['!ref']) continue;
    const range = XLSX.utils.decode_range(ws['!ref']);
    const cell = (r: number, c: number) => ws[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined;
    // pictures of this sheet: {row, col (0-based), media}
    const pics: { row: number; col: number; media: string }[] = [];
    if (cellImg.size) {
      for (let r = range.s.r; r <= range.e.r; r++)
        for (let c = range.s.c; c <= range.e.c; c++) {
          const x = cell(r, c);
          const f = `${x?.f || ''} ${typeof x?.v === 'string' ? x.v : ''}`;
          const id = f.includes('DISPIMG') || f.includes('dispimg') ? DISPIMG.exec(f)?.[1] : undefined;
          if (id && cellImg.has(id)) pics.push({ row: r, col: c, media: cellImg.get(id)! });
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
          if (to && Number(tagText(to, 'row')) > row && Number(tagText(from, 'rowOff') || 0) > 190500 * 0.6) row += 1;
          for (const b of a.matchAll(/<(?:\w+:)?blip\b[^>]*\b\w+:embed="([^"]+)"/g)) if (media[b[1]]) pics.push({ row, col, media: media[b[1]] });
        }
      }
    }
    if (!pics.length) continue;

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
    pics.sort((a, b) => a.row - b.row || a.col - b.col);
    for (const p of pics) {
      const bc = barcodeOf(p.row);
      if (!bc) continue;
      const ext = (posix.extname(p.media) || '.png').toLowerCase();
      if (!USABLE.has(ext)) continue;
      const f = zip.file(p.media);
      if (!f) continue;
      out.push({ barcode: bc, sheet: sheetName, row: p.row + 1, ext: ext === '.jpeg' ? '.jpg' : ext, data: await f.async('nodebuffer') });
    }
  }
  return out;
}

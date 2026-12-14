/*
 * Tiny Excel (.xlsx) writer - no extra software needed.
 * An .xlsx file is a zip of a few XML files; this builds them directly.
 *
 *   writeXlsx([{ name: 'Visits', columns: [{ header: 'Date', key: 'visit_date', type: 'date', width: 12 }, ...], rows: [...] }])
 *   -> Buffer (save it with fs.writeFileSync, or send it to the browser)
 *
 * Column types: 'text' (default), 'number', 'date' (value "yyyy-mm-dd", shown dd/mm/yyyy).
 */
'use strict';
const zlib = require('zlib');

const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

function zip(files) { // files: [{ name, data: Buffer }]
  const parts = [], central = []; let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8'), data = f.data, comp = zlib.deflateRawSync(data, { level: 6 }), crc = crc32(data);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14); local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    parts.push(local, name, comp);
    const cen = Buffer.alloc(46); cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8); cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(0, 12); cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(comp.length, 20); cen.writeUInt32LE(data.length, 24); cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42); central.push(cen, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
function colName(i) { let s = ''; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; }
function excelSerial(iso) { const [y, m, d] = iso.split('-').map(Number); return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000); }
function sheetName(n, used) { let s = String(n || 'Sheet').replace(/[\\\/\?\*\[\]:]/g, ' ').slice(0, 31) || 'Sheet'; let k = s, i = 2; while (used.has(k)) k = s.slice(0, 28) + ' ' + i++; used.add(k); return k; }

function sheetXml(sh) {
  const cols = sh.columns, rows = sh.rows || [];
  const top = sh.title ? 2 : 0;           // optional title line + empty line
  let xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">';
  xml += '<sheetViews><sheetView workbookViewId="0"><pane ySplit="' + (top + 1) + '" topLeftCell="A' + (top + 2) + '" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>';
  xml += '<cols>' + cols.map((c, i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + (c.width || Math.min(45, Math.max(10, String(c.header).length + 2))) + '" customWidth="1"/>').join('') + '</cols><sheetData>';
  let r = 1;
  if (sh.title) { xml += '<row r="1"><c r="A1" t="inlineStr" s="3"><is><t>' + esc(sh.title) + '</t></is></c></row>'; r = 3; }
  xml += '<row r="' + r + '">' + cols.map((c, i) => '<c r="' + colName(i) + r + '" t="inlineStr" s="1"><is><t>' + esc(c.header) + '</t></is></c>').join('') + '</row>';
  for (const row of rows) {
    r++;
    xml += '<row r="' + r + '">';
    cols.forEach((c, i) => {
      let v = Array.isArray(row) ? row[i] : row[c.key];
      if (typeof c.value === 'function') v = c.value(row);
      if (v == null || v === '') return;
      const ref = colName(i) + r;
      if (c.type === 'date' && /^\d{4}-\d{2}-\d{2}/.test(String(v))) xml += '<c r="' + ref + '" s="2"><v>' + excelSerial(String(v).slice(0, 10)) + '</v></c>';
      else if ((c.type === 'number' || typeof v === 'number') && isFinite(Number(v)) && String(v).trim() !== '') xml += '<c r="' + ref + '"><v>' + Number(v) + '</v></c>';
      else xml += '<c r="' + ref + '" t="inlineStr" s="' + (c.wrap ? 4 : 0) + '"><is><t xml:space="preserve">' + esc(Array.isArray(v) ? v.join('; ') : v) + '</t></is></c>';
    });
    xml += '</row>';
  }
  xml += '</sheetData>';
  if (rows.length) xml += '<autoFilter ref="A' + (top + 1) + ':' + colName(cols.length - 1) + (top + 1 + rows.length) + '"/>';
  return xml + '</worksheet>';
}

function writeXlsx(sheets) {
  const used = new Set(); sheets = sheets.map(s => Object.assign({}, s, { name: sheetName(s.name, used) }));
  const files = [];
  const add = (name, s) => files.push({ name, data: Buffer.from(s, 'utf8') });
  add('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    sheets.map((s, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('') + '</Types>');
  add('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  add('xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
    sheets.map((s, i) => '<sheet name="' + esc(s.name) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('') + '</sheets>' +
    '<definedNames>' + sheets.map((s, i) => s.rows && s.rows.length ? '<definedName name="_xlnm._FilterDatabase" localSheetId="' + i + '" hidden="1">\'' + esc(s.name).replace(/'/g, "''") + '\'!$A$' + (s.title ? 3 : 1) + ':$' + colName(s.columns.length - 1) + '$' + ((s.title ? 3 : 1) + s.rows.length) + '</definedName>' : '').join('') + '</definedNames></workbook>');
  add('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    sheets.map((s, i) => '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join('') +
    '<Relationship Id="rId' + (sheets.length + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>');
  add('xl/styles.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/></numFmts>' +
    '<fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font><font><b/><sz val="14"/><color rgb="FF1E4E9C"/><name val="Calibri"/></font></fonts>' +
    '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1E5AA8"/></patternFill></fill></fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>' +
    '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf></cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>');
  sheets.forEach((s, i) => add('xl/worksheets/sheet' + (i + 1) + '.xml', sheetXml(s)));
  return zip(files);
}

module.exports = { writeXlsx, crc32 };

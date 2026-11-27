// Turns Markdown-style text (# headings, lists, **bold**, tables, code) into a Word or PDF file.
// Runs entirely on the user's machine: no server call and nothing counts against a limit.
const { Document, Packer, Paragraph, TextRun, HeadingLevel, Table, TableRow, TableCell, WidthType, BorderStyle, ShadingType, AlignmentType, Footer, PageNumber } = require('docx');

const MAX_CHARS = 200000;

// Text -> blocks: h1|h2|h3|p|li|ol|quote|code|table|hr
function parse(raw) {
  const blocks = [];
  let para = [];
  let code = null;
  let rows = [];
  const flush = () => { if (para.length) { blocks.push({ type: 'p', text: para.join('\n') }); para = []; } };
  const flushTable = () => {
    if (!rows.length) return;
    const isSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
    const cells = rows.filter((l) => !isSep(l)).map((l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim()));
    if (rows.length >= 2 && isSep(rows[1]) && cells.length) blocks.push({ type: 'table', rows: cells });
    else rows.forEach((l) => blocks.push({ type: 'p', text: l.trim() }));
    rows = [];
  };
  for (const line of String(raw).slice(0, MAX_CHARS).replace(/\r\n?/g, '\n').split('\n')) {
    let m;
    if (/^\s*```/.test(line)) {
      flush(); flushTable();
      if (code) { blocks.push({ type: 'code', text: code.join('\n') }); code = null; } else code = [];
      continue;
    }
    if (code) { code.push(line); continue; }
    if (/^\s*\|.*\|\s*$/.test(line)) { flush(); rows.push(line); continue; }
    flushTable();
    if (!line.trim()) flush();
    else if (/^\s*---+\s*$/.test(line)) { flush(); blocks.push({ type: 'hr', text: '' }); }
    else if ((m = line.match(/^\s{0,3}(#{1,3})\s+(.*)$/))) { flush(); blocks.push({ type: 'h' + m[1].length, text: m[2].trim() }); }
    else if ((m = line.match(/^\s*(?:[-*+\u2022])\s+(.*)$/))) { flush(); blocks.push({ type: 'li', text: m[1].trim() }); }
    else if ((m = line.match(/^\s*(\d+)[.)]\s+(.*)$/))) { flush(); blocks.push({ type: 'ol', num: m[1], text: m[2].trim() }); }
    else if ((m = line.match(/^\s*>\s?(.*)$/))) { flush(); blocks.push({ type: 'quote', text: m[1].trim() }); }
    else para.push(line.replace(/\s+$/, ''));
  }
  flush(); flushTable();
  if (code && code.length) blocks.push({ type: 'code', text: code.join('\n') });
  return blocks;
}

const stripInline = (s) => String(s).replace(/`([^`]+)`/g, '$1').replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '$1 ($2)');
const plain = (s) => stripInline(s).replace(/\*\*|__/g, '').replace(/(^|\s)\*(\S[^*]*)\*(?=\s|$)/g, '$1$2');

// A meaningful file name from the content: the title (first heading), else the first sentence.
// Characters Windows does not allow are removed; very long titles are cut at a word.
function fileName(blocks) {
  const heading = blocks.find((b) => /^h[1-3]$/.test(b.type) && b.text);
  const first = heading || blocks.find((b) => (b.type === 'p' || b.type === 'li' || b.type === 'ol') && b.text);
  let base = first ? plain(first.text).split('\n')[0] : '';
  if (!heading) base = base.split(/(?<=[.!?])\s/)[0];
  base = base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
  if (base.length > 60) base = base.slice(0, 60).replace(/\s+\S*$/, '').trim();
  const stamp = new Date().toISOString().slice(0, 10);
  return base || `Lysten document ${stamp}`;
}

// **bold** -> bold runs; everything else plain. Line breaks inside a paragraph are kept.
function runs(text, extra = {}) {
  const out = [];
  stripInline(text).split('\n').forEach((line, i) => {
    line.split(/(\*\*[^*\n]+\*\*)/g).forEach((part, j) => {
      if (!part) return;
      const bold = /^\*\*[^*]+\*\*$/.test(part);
      out.push(new TextRun({ text: bold ? part.slice(2, -2) : part, bold: bold || extra.bold, color: extra.color, break: i > 0 && j === 0 ? 1 : undefined }));
    });
  });
  return out;
}

const THIN = { style: BorderStyle.SINGLE, size: 4, color: 'BFBFBF' };
const BORDERS = { top: THIN, bottom: THIN, left: THIN, right: THIN };

function tableOf(rows) {
  const cols = Math.max(...rows.map((r) => r.length));
  const width = Math.floor(9000 / cols); // A4 with margins is about 9000 twips wide
  return new Table({
    width: { size: 9000, type: WidthType.DXA },
    columnWidths: Array(cols).fill(width),
    rows: rows.map((r, i) => new TableRow({
      tableHeader: i === 0,
      children: Array.from({ length: cols }, (_, c) => new TableCell({
        width: { size: width, type: WidthType.DXA },
        borders: BORDERS,
        shading: i === 0 ? { type: ShadingType.CLEAR, fill: 'E8EAF0', color: 'auto' } : undefined,
        margins: { top: 60, bottom: 60, left: 100, right: 100 },
        children: [new Paragraph({ children: runs(r[c] || '', { bold: i === 0 }) })],
      })),
    })),
  });
}

async function toDocx(blocks) {
  const H = { h1: HeadingLevel.HEADING_1, h2: HeadingLevel.HEADING_2, h3: HeadingLevel.HEADING_3 };
  const children = [];
  blocks.forEach((b) => {
    if (H[b.type]) children.push(new Paragraph({ heading: H[b.type], spacing: { before: b.type === 'h1' ? 0 : 240, after: 120 }, children: runs(b.text) }));
    else if (b.type === 'li') children.push(new Paragraph({ bullet: { level: 0 }, spacing: { after: 60 }, children: runs(b.text) }));
    else if (b.type === 'ol') children.push(new Paragraph({ indent: { left: 360, hanging: 360 }, spacing: { after: 60 }, children: [new TextRun(`${b.num}.\t`), ...runs(b.text)], tabStops: [{ type: 'left', position: 360 }] }));
    else if (b.type === 'quote') children.push(new Paragraph({ indent: { left: 360 }, border: { left: { style: BorderStyle.SINGLE, size: 12, color: '9AA0AE', space: 8 } }, spacing: { after: 120 }, children: runs(b.text, { color: '555555' }) }));
    else if (b.type === 'code') children.push(...b.text.split('\n').map((l) => new Paragraph({ shading: { type: ShadingType.CLEAR, fill: 'F3F4F6', color: 'auto' }, spacing: { after: 0 }, children: [new TextRun({ text: l || ' ', font: 'Consolas', size: 20 })] })), new Paragraph({ spacing: { after: 120 }, children: [] }));
    else if (b.type === 'table') children.push(tableOf(b.rows), new Paragraph({ spacing: { after: 160 }, children: [] }));
    else if (b.type === 'hr') children.push(new Paragraph({ border: { bottom: THIN }, spacing: { after: 160 }, children: [] }));
    else children.push(new Paragraph({ spacing: { after: 160, line: 300 }, children: runs(b.text) }));
  });
  const doc = new Document({
    styles: {
      default: { document: { run: { font: 'Calibri', size: 22 } } },
      paragraphStyles: [
        { id: 'Heading1', name: 'Heading 1', basedOn: 'Normal', next: 'Normal', quickFormat: true, run: { size: 40, bold: true, font: 'Calibri' } },
        { id: 'Heading2', name: 'Heading 2', basedOn: 'Normal', next: 'Normal', quickFormat: true, run: { size: 30, bold: true, font: 'Calibri', color: '1F3A5F' } },
        { id: 'Heading3', name: 'Heading 3', basedOn: 'Normal', next: 'Normal', quickFormat: true, run: { size: 25, bold: true, font: 'Calibri', color: '1F3A5F' } },
      ],
    },
    sections: [{
      properties: { page: { margin: { top: 1300, bottom: 1300, left: 1300, right: 1300 } } },
      footers: { default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ children: [PageNumber.CURRENT], color: '888888', size: 18 })] })] }) },
      children,
    }],
  });
  return Packer.toBuffer(doc);
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const inlineHtml = (t) => esc(stripInline(t)).replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>').replace(/\n/g, '<br>');

// The PDF is printed by Electron from this page, so any language the system fonts cover works.
function toHtml(blocks) {
  let body = '';
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.type === 'li') {
      body += '<ul>';
      for (; i < blocks.length && blocks[i].type === 'li'; i++) body += `<li>${inlineHtml(blocks[i].text)}</li>`;
      body += '</ul>'; i--;
    } else if (b.type === 'ol') {
      body += '<ol>';
      for (; i < blocks.length && blocks[i].type === 'ol'; i++) body += `<li>${inlineHtml(blocks[i].text)}</li>`;
      body += '</ol>'; i--;
    } else if (b.type === 'table') {
      const [head, ...rest] = b.rows;
      body += `<table><thead><tr>${head.map((c) => `<th>${inlineHtml(c)}</th>`).join('')}</tr></thead><tbody>${rest.map((r) => `<tr>${head.map((_, j) => `<td>${inlineHtml(r[j] || '')}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    } else if (b.type === 'code') body += `<pre>${esc(b.text)}</pre>`;
    else if (b.type === 'quote') body += `<blockquote>${inlineHtml(b.text)}</blockquote>`;
    else if (b.type === 'hr') body += '<hr>';
    else if (b.type === 'p') body += `<p>${inlineHtml(b.text)}</p>`;
    else body += `<${b.type}>${inlineHtml(b.text)}</${b.type}>`;
  }
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    body{font:11pt/1.55 "Segoe UI",Calibri,Arial,"Noto Sans",sans-serif;color:#111}
    h1{font-size:20pt;margin:0 0 10pt}h2{font-size:15pt;margin:16pt 0 6pt;color:#1f3a5f}h3{font-size:12.5pt;margin:12pt 0 4pt;color:#1f3a5f}
    p{margin:0 0 9pt;overflow-wrap:anywhere}ul,ol{margin:0 0 9pt;padding-left:18pt}li{margin:0 0 3pt}
    table{border-collapse:collapse;width:100%;margin:0 0 10pt;page-break-inside:auto}tr{page-break-inside:avoid}
    th,td{border:1px solid #bfbfbf;padding:4pt 7pt;text-align:left;vertical-align:top}th{background:#e8eaf0}
    pre{background:#f3f4f6;padding:8pt;font:9.5pt/1.45 Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere;border-radius:3pt}
    blockquote{margin:0 0 9pt;padding:2pt 10pt;border-left:3pt solid #9aa0ae;color:#555}hr{border:0;border-top:1px solid #bfbfbf;margin:10pt 0}
  </style></head><body>${body}</body></html>`;
}

module.exports = { parse, fileName, toDocx, toHtml };

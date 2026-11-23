// Turns plain or lightly formatted text (# headings, - bullets, **bold**) into a Word or PDF file.
// Runs entirely on the user's machine: no server call and nothing counts against a limit.
const { Document, Packer, Paragraph, TextRun, HeadingLevel } = require('docx');

const MAX_CHARS = 200000;

// Text -> blocks: { type: 'h1'|'h2'|'h3'|'p'|'li', text }
function parse(raw) {
  const blocks = [];
  let para = [];
  const flush = () => { if (para.length) { blocks.push({ type: 'p', text: para.join('\n') }); para = []; } };
  for (const line of String(raw).slice(0, MAX_CHARS).replace(/\r\n?/g, '\n').split('\n')) {
    let m;
    if (!line.trim()) flush();
    else if ((m = line.match(/^\s{0,3}(#{1,3})\s+(.*)$/))) { flush(); blocks.push({ type: 'h' + m[1].length, text: m[2].trim() }); }
    else if ((m = line.match(/^\s*(?:[-*+\u2022])\s+(.*)$/))) { flush(); blocks.push({ type: 'li', text: m[1].trim() }); }
    else para.push(line.replace(/\s+$/, ''));
  }
  flush();
  return blocks;
}

const stripInline = (s) => s.replace(/`([^`]+)`/g, '$1').replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '$1 ($2)');

function fileName(blocks) {
  const first = blocks.find((b) => b.text);
  const base = first ? stripInline(first.text).replace(/\*\*|__/g, '').split('\n')[0] : '';
  const slug = base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 50).trim();
  return slug || 'Lysten document';
}

// **bold** -> bold runs; everything else plain. Line breaks inside a paragraph are kept.
function runs(text) {
  const out = [];
  stripInline(text).split('\n').forEach((line, i) => {
    line.split(/(\*\*[^*\n]+\*\*)/g).forEach((part, j) => {
      if (!part) return;
      const bold = /^\*\*[^*]+\*\*$/.test(part);
      out.push(new TextRun({ text: bold ? part.slice(2, -2) : part, bold, break: i > 0 && j === 0 ? 1 : undefined }));
    });
  });
  return out;
}

async function toDocx(blocks) {
  const H = { h1: HeadingLevel.HEADING_1, h2: HeadingLevel.HEADING_2, h3: HeadingLevel.HEADING_3 };
  const children = blocks.map((b) => {
    if (H[b.type]) return new Paragraph({ heading: H[b.type], children: runs(b.text) });
    if (b.type === 'li') return new Paragraph({ bullet: { level: 0 }, children: runs(b.text) });
    return new Paragraph({ spacing: { after: 160 }, children: runs(b.text) });
  });
  const doc = new Document({
    styles: { default: { document: { run: { font: 'Calibri', size: 22 } } } },
    sections: [{ children }],
  });
  return Packer.toBuffer(doc);
}

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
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
    } else if (b.type === 'p') body += `<p>${inlineHtml(b.text)}</p>`;
    else body += `<${b.type}>${inlineHtml(b.text)}</${b.type}>`;
  }
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    body{font:11pt/1.55 "Segoe UI",Calibri,Arial,"Noto Sans",sans-serif;color:#111}
    h1{font-size:20pt;margin:0 0 10pt}h2{font-size:15pt;margin:16pt 0 6pt}h3{font-size:12.5pt;margin:12pt 0 4pt}
    p{margin:0 0 9pt;overflow-wrap:anywhere}ul{margin:0 0 9pt;padding-left:18pt}li{margin:0 0 3pt}
  </style></head><body>${body}</body></html>`;
}

module.exports = { parse, fileName, toDocx, toHtml };

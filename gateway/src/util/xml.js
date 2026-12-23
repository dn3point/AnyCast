'use strict';
// Tiny, tolerant XML helpers. UPnP descriptions and SOAP replies from TVs are
// small and frequently not quite well-formed, so regex extraction is more
// forgiving here than a strict parser.

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

function escapeXml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
}

function unescapeXml(value) {
  return String(value ?? '').replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-f]+);/gi, (m, e) => {
    switch (e.toLowerCase()) {
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      case 'amp': return '&';
      default:
        return e[1] === 'x' || e[1] === 'X'
          ? String.fromCodePoint(parseInt(e.slice(2), 16))
          : String.fromCodePoint(parseInt(e.slice(1), 10));
    }
  });
}

/**
 * Contents of every <name>...</name>, with or without a namespace prefix.
 * Scans forward once: the documents come from strangers, and a lazy
 * "open...close" regex takes minutes on a megabyte of unclosed tags.
 */
function findAll(xml, name, max = Infinity) {
  const text = String(xml);
  const open = new RegExp(`<(?:[\\w.-]+:)?${name}(?:\\s[^<>]*)?>`, 'gi');
  const close = new RegExp(`</(?:[\\w.-]+:)?${name}\\s*>`, 'gi');
  const out = [];
  while (out.length < max) {
    const start = open.exec(text);
    if (!start) break;
    close.lastIndex = open.lastIndex;
    const end = close.exec(text);
    if (!end) break;
    out.push(text.slice(open.lastIndex, end.index));
    open.lastIndex = close.lastIndex;
  }
  return out;
}

function findFirst(xml, name) {
  return findAll(xml, name, 1)[0] ?? null;
}

function textOf(xml, name) {
  const raw = findFirst(xml, name);
  return raw == null ? null : unescapeXml(raw.trim());
}

module.exports = { escapeXml, unescapeXml, findAll, findFirst, textOf };

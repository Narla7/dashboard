/* Minimal RFC 4180-style CSV reader/writer used by server.js. No dependencies. */
'use strict';

function stringify(rows) {
  return (rows || []).map(function (row) {
    return (row || []).map(function (cell) {
      const s = cell === null || cell === undefined ? '' : String(cell);
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    }).join(',');
  }).join('\n') + '\n';
}

/** Returns an array of arrays. Handles CRLF/LF, quoted commas/newlines, "" escapes and a BOM. */
function parse(text) {
  const input = String(text === null || text === undefined ? '' : text).replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === '' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
      fieldStarted = false;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && input[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      fieldStarted = false;
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else {
      field += ch;
      fieldStarted = true;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  return rows;
}

/** Header-keyed objects; blank rows and short rows are tolerated (missing cells become ''). */
function parseObjects(text) {
  const rows = parse(text);
  if (!rows.length) return [];
  const header = rows[0].map(function (h) { return h.trim(); });
  const out = [];
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    if (!row.some(function (c) { return c !== ''; })) continue;
    const obj = {};
    for (let c = 0; c < header.length; c++) {
      if (!header[c]) continue;
      obj[header[c]] = row[c] === undefined ? '' : row[c];
    }
    out.push(obj);
  }
  return out;
}

module.exports = { stringify, parse, parseObjects };

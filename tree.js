// Shows a decoded message as indented lines, similar to YAML.
import { hex } from './dbc.js';

// decoded comes from decodeTree in dbc.js. A string is shown as it is.
export function showDecoded(box, decoded) {
  if (typeof decoded === 'string') return box.replaceChildren(decoded);
  const lines = [];
  // The spaces are part of the text, so copied lines keep their structure. Wrapped lines continue below their start.
  const line = (depth, key, { text = '', note, warn } = {}) => {
    const row = document.createElement('div');
    row.className = 'tree-line' + (warn ? ' warn' : '');
    row.style.setProperty('--indent', depth * 2 + 2 + 'ch');
    row.append('  '.repeat(depth) + (key ? key + ':' + (text && ' ') : ''));
    const part = (name, content) => {
      const span = document.createElement('span');
      span.className = name;
      span.textContent = content;
      row.append(span);
    };
    if (text) part('value', text);
    if (note) part('note', '  # ' + note);
    lines.push(row);
  };
  const add = (rows, depth) => {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row.byte !== undefined) {
        // Neighboring bytes without a definition share a line, in hex like the frame above.
        const first = i;
        while (rows[i + 1]?.byte !== undefined) i++;
        const bytes = rows.slice(first, i + 1).map(r => hex(r.byte).padStart(2, '0')).join(' ');
        line(depth, i > first ? `Bytes ${row.number}–${rows[i].number}` : 'Byte ' + row.number, { text: bytes });
        continue;
      }
      line(depth, row.key ?? row.label, row);
      if (row.children) add(row.children, depth + 1);
    }
  };
  line(0, decoded.name, { note: decoded.note });
  add(decoded.rows, 1);
  box.replaceChildren(...lines);
}

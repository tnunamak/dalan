// Puts changed values into a JSON text and leaves every other character as it was: line breaks, indentation, order. A worker
// that reads a file sees the same lines with the same numbers. `from` is JSON.parse(text), `to` the same value with parts
// replaced by strings. Returns null when a place cannot be told for certain (a name that stands twice in one object), and for a
// text over the limits: the rules that read the laid-out text after this take longer the more blanks stand in a row.
const MOST_CHARACTERS = 262144, longBlank = /\s{200}/;
export function replaceInJson(text, from, to) {
  if (text.length > MOST_CHARACTERS || longBlank.test(text)) return null;
  const out = [];
  let at = 0, copied = 0;
  const space = () => { while (/[ \t\r\n]/.test(text[at] ?? '')) at++; };
  const skipString = () => { for (at++; text[at] !== '"'; at++) if (text[at] === '\\') at++; at++; };
  const skipValue = () => {
    space();
    if (text[at] === '"') return skipString();
    if (text[at] !== '{' && text[at] !== '[') { while (at < text.length && !/[,\]}\s]/.test(text[at])) at++; return; }
    let depth = 0;
    do {
      if (text[at] === '"') { skipString(); continue; }
      if (text[at] === '{' || text[at] === '[') depth++; else if (text[at] === '}' || text[at] === ']') depth--;
      at++;
    } while (depth);
  };
  const put = (start, value) => {
    const lost = text.slice(start, at).replace(/[^\n]/g, '');
    out.push(text.slice(copied, start), JSON.stringify(value), lost); copied = at;
  };
  // Every string is written again when it has an escape, so that the text rules after this read it decoded.
  const visit = (before, after) => {
    space();
    const start = at;
    if (typeof before === 'string') { skipString(); if (before !== after || text.slice(start, at).includes('\\')) put(start, after); return true; }
    if (!before || typeof before !== 'object') { skipValue(); if (before !== after) put(start, after); return true; }
    if (!after || typeof after !== 'object') { skipValue(); put(start, after); return true; }
    const list = Array.isArray(before), names = Object.keys(before), renamed = Object.keys(after), seen = new Set(), places = new Map(names.map((name, place) => [name, place]));
    if (names.length !== renamed.length || list !== Array.isArray(after)) return false;
    at++;
    for (space(); text[at] !== (list ? ']' : '}'); space()) {
      if (text[at] === ',') { at++; continue; }
      let name = seen.size;
      if (!list) {
        const nameAt = at; skipString();
        name = JSON.parse(text.slice(nameAt, at));
        const place = places.get(name);
        if (place === undefined || seen.has(name)) return false;
        if (renamed[place] !== name) { put(nameAt, renamed[place]); }
        space(); at++;
        if (!visit(before[name], after[renamed[place]])) return false;
      } else if (!visit(before[name], after[name])) return false;
      seen.add(name);
    }
    at++;
    return seen.size === names.length;
  };
  if (!visit(from, to)) return null;
  const result = out.join('') + text.slice(copied);
  return JSON.stringify(JSON.parse(result)) === JSON.stringify(to) ? result : null;
}

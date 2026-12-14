// Deliberate subset for admission of repository-controlled YAML. Unsupported
// notation is refused, never interpreted as an empty or partially parsed value.
const MAX_BYTES = 1024 * 1024;
const MAX_DEPTH = 48;
const FEATURE = 'YAML anchors, aliases, tags, explicit keys and block scalars are unsupported';
const collectionStyles = new WeakMap();
const entryStyles = new WeakMap();

export const yamlCollectionStyle = value => collectionStyles.get(value);
export const yamlEntryStyle = (value, key) => entryStyles.get(value)?.get(key);

function collection(value, style) {
  collectionStyles.set(value, style);
  entryStyles.set(value, new Map());
  return value;
}
const fail = reason => { throw new Error(reason); };
const separated = ch => ch === undefined || ch === ' ' || ch === '\t';
function trimEnd(text) {
  let end = text.length;
  while (end && separated(text[end - 1])) end--;
  return text.slice(0, end);
}
const trimStart = text => text.replace(/^[ \t]+/, '');
const flowPunctuation = ch => ch !== undefined && '[]{},'.includes(ch);
const forbiddenNode = (ch, next) => ch !== undefined &&
  ('&*!|>'.includes(ch) || ch === '?' && (separated(next) || flowPunctuation(next)));
const node = (value, style) => ({ value, style });
const absent = () => node(null, 'empty');

function put(container, key, entry) {
  if (container instanceof Map) {
    if (typeof key !== 'string') fail('non-scalar mapping keys are unsupported');
    if (key === '<<') fail('YAML merge keys are unsupported');
    if (container.has(key)) fail('duplicate key ' + key);
    container.set(key, entry.value);
  } else {
    container.push(entry.value);
  }
  entryStyles.get(container).set(key, entry.style);
}

function depthLimit(depth) {
  if (depth > MAX_DEPTH) fail('YAML nesting exceeds the supported depth');
}

function quoteEnd(text, first) {
  const delimiter = text[first];
  for (let i = first + 1; i < text.length; i++) {
    if (text[i] !== delimiter) continue;
    if (delimiter === "'" && text[i + 1] === "'") { i++; continue; }
    return i;
  }
  fail('multiline or unterminated quoted scalars are unsupported');
}

// A comment begins at separation, not in a quoted scalar or foo#bar.
function withoutComment(text) {
  let nodeStart = true;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '#' && (i === 0 || separated(text[i - 1]))) return text.slice(0, i);
    if (separated(ch)) continue;
    if (nodeStart && (ch === '"' || ch === "'")) i = quoteEnd(text, i);
    const next = text[i + 1];
    nodeStart = '[{,'.includes(ch) || ch === ':' && (separated(next) || next === "'" || next === '"') ||
      ch === '-' && separated(next);
  }
  return text;
}

function scalar(text, { key = false } = {}) {
  if (!text) fail(key ? 'empty scalar mapping keys are unsupported' : 'expected a scalar');
  const first = text[0];
  if (forbiddenNode(first, text[1])) fail(FEATURE);
  if (first === '"' || first === "'") {
    const end = quoteEnd(text, 0);
    if (end !== text.length - 1) fail('unexpected content following a quoted scalar');
    const body = text.slice(1, end);
    return node(first === "'" ? body.replaceAll("''", "'") : body, 'quoted');
  }
  if (/^[-?](?:[ \t]|$)|^[:%@\x60#,\[\]{}]|:(?=[ \t]|$)|[\t\[\]{}]/.test(text))
    fail(key ? 'non-scalar or unsupported mapping key' : 'unsupported plain scalar');
  // The subset does not infer booleans or numbers. Keep their exact spelling;
  // callers needing a YAML boolean can also require plain (unquoted) style.
  if (/^(?:~|null|Null|NULL)$/.test(text)) return node(null, 'plain');
  return node(text, 'plain');
}

function inline(text, depth) {
  if (!text) return absent();
  if (!'[{'.includes(text[0])) return scalar(text);
  let pos = 0;
  const skip = () => { while (pos < text.length && separated(text[pos])) pos++; };
  const boundary = ch => ch === undefined || ch === ',' || ch === ']' || ch === '}';
  const colon = i => text[i] === ':' && (separated(text[i + 1]) || flowPunctuation(text[i + 1]));
  function readScalar(key) {
    skip();
    const start = pos;
    const ch = text[pos];
    if (forbiddenNode(ch, text[pos + 1])) fail(FEATURE);
    if (key && flowPunctuation(ch)) fail('non-scalar mapping keys are unsupported');
    if (ch === '"' || ch === "'") {
      pos = quoteEnd(text, pos) + 1;
    } else {
      while (!boundary(text[pos]) && !(key && colon(pos))) {
        if (text[pos] === '[' || text[pos] === '{') fail('unsupported plain scalar in a flow collection');
        pos++;
      }
    }
    return scalar(trimEnd(text.slice(start, pos)), { key });
  }
  function read(level) {
    depthLimit(level);
    skip();
    const opening = text[pos];
    if (opening !== '[' && opening !== '{') return readScalar(false);
    const mapping = opening === '{', end = mapping ? '}' : ']';
    const result = collection(mapping ? new Map() : [], 'flow');
    pos++;
    skip();
    while (text[pos] !== end) {
      if (pos >= text.length) fail('multiline or unterminated flow collections are unsupported');
      if (mapping) {
        const key = readScalar(true).value;
        skip();
        if (text[pos++] !== ':') fail('expected a colon after a flow mapping key');
        skip();
        put(result, key, boundary(text[pos]) ? absent() : read(level + 1));
      } else {
        put(result, result.length, read(level + 1));
      }
      skip();
      if (text[pos] === end) break;
      if (text[pos++] !== ',') fail('expected a comma or closing delimiter in a flow collection');
      skip();
    }
    pos++;
    return node(result, 'flow');
  }
  const result = read(depth);
  skip();
  if (pos !== text.length) fail('unexpected content following a flow collection');
  return result;
}

function blockPair(text) {
  if (text.startsWith('[') || text.startsWith('{')) return null;
  const quoted = text[0] === '"' || text[0] === "'";
  const from = quoted ? quoteEnd(text, 0) + 1 : 0;
  for (let i = from; i < text.length; i++) {
    if (text[i] !== ':' || !separated(text[i + 1])) continue;
    return [scalar(trimEnd(text.slice(0, i)), { key: true }).value, trimStart(text.slice(i + 1))];
  }
  return null;
}
const isSequence = text => text[0] === '-' && separated(text[1]);

function document(lines) {
  if (!lines.length) return absent();
  if (lines[0].indent !== 0) fail('a YAML document must start without indentation');
  let pos = 0;
  function read(indent, depth, indentless = false) {
    depthLimit(depth);
    const first = lines[pos].body;
    if (forbiddenNode(first[0], first[1])) fail(FEATURE);
    const seq = isSequence(first);
    if (!seq && !blockPair(first)) {
      pos++;
      return inline(first, depth);
    }
    const result = collection(seq ? [] : new Map(), 'block');
    while (pos < lines.length && lines[pos].indent === indent) {
      const { body } = lines[pos];
      if (indentless && !isSequence(body)) break;
      pos++;
      let key, rest;
      if (seq) {
        if (!isSequence(body)) fail('expected a sequence item');
        key = result.length;
        rest = trimStart(body.slice(1));
        if (blockPair(rest)) fail('compact block mappings in sequences are unsupported');
      } else {
        const pair = blockPair(body);
        if (!pair) fail('expected a scalar mapping key');
        [key, rest] = pair;
      }
      const next = lines[pos];
      if (rest) {
        put(result, key, inline(rest, depth + 1));
      } else if (next && next.indent > indent) {
        put(result, key, read(next.indent, depth + 1));
      } else if (!seq && next?.indent === indent && isSequence(next.body)) {
        // An indentless sequence belongs to its preceding mapping key.
        put(result, key, read(indent, depth + 1, true));
      } else {
        put(result, key, absent());
      }
      if (lines[pos]?.indent > indent) fail('unexpected indentation or multiline scalar');
    }
    return node(result, 'block');
  }
  const result = read(0, 0);
  if (pos !== lines.length) fail('unexpected content at the end of a YAML document');
  return result;
}

export function parseYamlStrict(text) {
  try {
    if (typeof text !== 'string') fail('YAML input must be text');
    if (Buffer.byteLength(text) > MAX_BYTES) fail('YAML exceeds the supported size');
    if (text.includes('\\')) fail('YAML escape sequences are unsupported');
    if (/\r(?!\n)|[\u0085\u2028\u2029]/.test(text)) fail('YAML line breaks other than LF or CRLF are unsupported');
    text = text.replace(/^\uFEFF/, '');
    if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x84\x86-\x9F\uFEFF\uFFFE\uFFFF\uD800-\uDFFF]/u.test(text))
      fail('YAML contains an unsupported control character');

    const docs = collection([], 'documents');
    let lines = [], explicit = false, ended = false;
    for (const raw of text.split(/\r?\n/)) {
      if (/^ *\t/.test(raw)) fail('tab indentation is unsupported');
      const indent = raw.match(/^ */)[0].length;
      const body = trimEnd(withoutComment(raw.slice(indent)));
      if (!body) continue;
      if (body[0] === '%') fail('YAML directives are unsupported');
      if (indent === 0 && (body === '---' || body === '...')) {
        if (body === '...' && (!explicit && !lines.length || ended)) fail('unexpected YAML document end');
        if (explicit || lines.length) put(docs, docs.length, document(lines));
        lines = [];
        explicit = body === '---';
        ended = !explicit;
        continue;
      }
      if (ended) fail('expected a YAML document start after the previous end');
      if (indent === 0 && /^(?:---|\.\.\.)(?:[ \t]|$)/.test(body))
        fail('YAML document markers must be on their own line');
      lines.push({ indent, body });
    }
    if (explicit || lines.length) put(docs, docs.length, document(lines));
    return { docs };
  } catch (error) {
    return { error: error.message };
  }
}

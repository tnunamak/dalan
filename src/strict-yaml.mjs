import { isAlias, isMap, isScalar, isSeq, parseAllDocuments } from 'yaml';

// One reader for YAML that somebody else wrote and that a different program reads after us. pnpm reads these files with js-yaml up to
// version 11 and with two native parsers from version 12, so a form is accepted only when all of them read the same values from it.
// Everything else is refused with a reason, never guessed.
const MAX_BYTES = 1024 * 1024;
const MAX_DEPTH = 48;
const FEATURE = 'YAML anchors, aliases, tags, explicit keys and block scalars are unsupported';
const fail = reason => { throw new Error(reason); };

/** A plain word that readers of YAML 1.1 and 1.2 do not all take for the same text: a number, a date, yes, no, on, off, True. */
export class PlainWord { constructor(text) { this.text = text; } }
const NULL = /^(?:|~|null|Null|NULL)$/;
const NOT_TEXT = new RegExp('^(?:' + [
  'y|n|yes|no|on|off|true|false|null|=',
  '[-+]?0x[0-9a-f_]+|[-+]?0b[01_]+|[-+]?0o[0-7_]+',
  '[-+]?[0-9][0-9_]*(?::[0-9_]+)*(?:\\.[0-9_]*)?(?:e[-+]?[0-9_]+)?', // integers, octals, floats and 12:30:45
  '[-+]?\\.[0-9_]+(?:e[-+]?[0-9_]+)?|[-+]?\\.inf|\\.nan',
  '[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:[t \\t].*)?',
].join('|') + ')$', 'i');
const plain = text => NULL.test(text) ? null : text === 'true' ? true : text === 'false' ? false : NOT_TEXT.test(text) ? new PlainWord(text) : text;

function checkText(text, maxBytes) {
  if (typeof text !== 'string') fail('YAML input must be text');
  if (Buffer.byteLength(text) > maxBytes) fail('YAML exceeds the supported size');
  // Some parsers end a line at each of these, others do not: a key after one would be seen by one reader only.
  if (/\r(?!\n)|[\u0085\u2028\u2029]/.test(text)) fail('YAML line breaks other than LF or CRLF are unsupported');
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\uFEFF\uFFFE\uFFFF\uD800-\uDFFF]/u.test(text)) fail('YAML contains an unsupported control character');
  if (/^ *\t/m.test(text)) fail('tab indentation is unsupported');
  if (/^%/m.test(text)) fail('YAML directives are unsupported');
  // js-yaml takes the first three signs of `---version: x` for a border between documents; the others read a key.
  if (/^(?:---|\.\.\.)[^ \t\r\n]/m.test(text)) fail('a line that begins like a YAML document marker is unsupported');
}

function read(node, text, depth, inFlow = false) {
  if (depth > MAX_DEPTH) fail('YAML nesting exceeds the supported depth');
  if (node === null) return null;
  if (isAlias(node) || node.anchor || node.tag) fail(FEATURE);
  if (isScalar(node)) {
    if (node.type === 'BLOCK_LITERAL' || node.type === 'BLOCK_FOLDED') fail(FEATURE);
    const raw = text.slice(node.range[0], node.range[1]);
    if (raw.includes('\n')) fail('multiline scalars are unsupported');
    if (node.type === 'QUOTE_DOUBLE' && raw.includes('\\')) fail('YAML escape sequences are unsupported');
    return node.type === 'PLAIN' ? plain(raw) : node.value;
  }
  if (isSeq(node)) return node.items.map(item => read(item, text, depth + 1, node.flow));
  if (!isMap(node)) fail('unsupported YAML node');
  const result = new Map();
  if (inFlow && text[node.range[0]] !== '{') fail('a mapping without braces in a flow collection is unsupported');
  for (const pair of node.items) {
    if (pair.srcToken?.start.some(token => token.type === 'explicit-key-ind')) fail(FEATURE);
    if (pair.key !== null && !isScalar(pair.key) && !isAlias(pair.key)) fail('non-scalar mapping keys are unsupported');
    const key = read(pair.key, text, depth + 1);
    if (typeof key !== 'string') fail('mapping keys that are not plain text are unsupported');
    if (key === '<<') fail('YAML merge keys are unsupported');
    if (!pair.srcToken?.sep?.some(token => token.type === 'map-value-ind')) fail('expected a colon after the mapping key ' + key);
    if (result.has(key)) fail('duplicate key ' + key);
    result.set(key, read(pair.value, text, depth + 1, node.flow));
  }
  return result;
}

/**
 * The documents of a YAML text as Maps, arrays, strings, true, false, null and PlainWord, or `{error}`. `text` in the answer is the input
 * without a byte order mark.
 */
export function readYaml(input, { maxBytes = MAX_BYTES } = {}) {
  try {
    const text = typeof input === 'string' ? input.replace(/^\uFEFF/, '') : input;
    checkText(text, maxBytes);
    // The failsafe schema keeps every scalar as it is written. Duplicate keys are found above in one pass; the library compares each pair.
    const documents = parseAllDocuments(text, { schema: 'failsafe', merge: false, uniqueKeys: false, keepSourceTokens: true, prettyErrors: false, logLevel: 'silent' });
    const docs = [];
    for (const document of documents.empty ? [] : documents) {
      const problem = document.errors[0] ?? document.warnings[0];
      if (problem) fail(problem.message);
      const start = document.contents?.range[0] ?? 0;
      if (text[start - 1] === ' ' && !text.slice(text.lastIndexOf('\n', start - 1) + 1, start).trim()) fail('a YAML document must start without indentation');
      docs.push(read(document.contents, text, 0));
    }
    return { docs, text };
  } catch (error) {
    return { error: /call stack/.test(error.message) ? 'YAML nesting exceeds the supported depth' : error.message };
  }
}

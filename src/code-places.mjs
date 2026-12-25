// Which places in a JavaScript or TypeScript file can hold no secret, by the grammar of the language and not by a guess about
// the text. In `token: grant.value` the value is a name, whatever it is called; a password stands in quotes. The filter in
// redaction.mjs asks here about a whole file whose path is known. Everything in quotes, templates and comments stays with
// the ordinary rules. Whenever the reading is in doubt (an open quote, brackets that do not pair), the answer is null and the
// ordinary rules decide about the whole file.

// Stands before a place that holds no secret. A private-use character, so no regular expression of the filter takes it for a value.
export const CODE = '\uE000';
const codePath = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
export const isCodePath = path => typeof path === 'string' && codePath.test(path);

const regexAfterWord = new Set(['return', 'typeof', 'case', 'in', 'of', 'do', 'else', 'void', 'delete', 'throw', 'new', 'await', 'yield', 'instanceof', 'default', 'extends']);
const pairs = { ')': '(', ']': '[', '}': '{' };
const wordStart = /[A-Za-z_$\u0080-\uffff]/, wordRun = /[\w$\u0080-\uffff]+/y;

// Quoted texts as [start, end], templates as [start, end, the text around the variables], and the starts of names, numbers and brackets outside them. One pass; null when in doubt.
function readCode(text) {
  const quotes = [], names = [], templates = [], open = [];
  const started = [];
  let last = '', at = 0; // `last`: the last word or sign, which says whether "/" divides or begins a regular expression.
  // The text of a template up to its end or the next `${`. Returns the position after it, or -1.
  const template = from => {
    for (let i = from; i < text.length; i++) {
      if (text[i] === '\\') i++;
      else if (text[i] === '`') { last = ')'; const own = started.pop(); own.words += text.slice(from, i); templates.push([own.at, i + 1, own.words]); return i + 1; }
      else if (text[i] === '$' && text[i + 1] === '{') { started.at(-1).words += text.slice(from, i) + ' '; open.push('${'); last = '{'; return i + 2; }
    }
    return -1;
  };
  if (text.startsWith('#!')) at = text.indexOf('\n') < 0 ? text.length : text.indexOf('\n');
  while (at < text.length) {
    const char = text[at];
    if (/\s/.test(char)) { at++; continue; }
    if (char === '/' && text[at + 1] === '/') { const end = text.indexOf('\n', at); at = end < 0 ? text.length : end; continue; }
    if (char === '/' && text[at + 1] === '*') { const end = text.indexOf('*/', at + 2); if (end < 0) return null; at = end + 2; continue; }
    if (char === '"' || char === "'") {
      let end = at + 1;
      while (end < text.length && text[end] !== char && text[end] !== '\n') end += text[end] === '\\' ? 2 : 1;
      if (text[end] !== char) return null;
      quotes.push([at, end + 1]); at = end + 1; last = ')'; continue;
    }
    if (char === '`') { started.push({ at, words: '' }); at = template(at + 1); if (at < 0) return null; continue; }
    if (char === '/' && (!last || /^[(,=:[!&|?{};+\-*%~^<>]$/.test(last) || regexAfterWord.has(last))) {
      let end = at + 1, inClass = false;
      for (; end < text.length && text[end] !== '\n' && (inClass || text[end] !== '/'); end++) {
        if (text[end] === '\\') end++; else if (text[end] === '[') inClass = true; else if (text[end] === ']') inClass = false;
      }
      if (text[end] !== '/') return null;
      names.push(at); wordRun.lastIndex = end + 1; at = wordRun.exec(text) ? wordRun.lastIndex : end + 1; last = ')'; continue;
    }
    if (/[\w$\u0080-\uffff]/.test(char)) {
      wordRun.lastIndex = at;
      const [word] = wordRun.exec(text);
      if (wordStart.test(char)) names.push(at);
      at += word.length; last = word; continue;
    }
    if (char === '(' || char === '[' || char === '{') { open.push(char); names.push(at); }
    else if (char in pairs) {
      const opened = open.pop();
      if (char === '}' && opened === '${') { at = template(at + 1); if (at < 0) return null; continue; }
      if (opened !== pairs[char]) return null;
    } else if (char === '!') names.push(at);
    last = char; at++;
  }
  return open.length ? null : { quotes, names, templates };
}

// A text in quotes that says itself that it is made up, as in "not-a-real-token" or "owner-token". Every word has to be in these
// lists, so the text can hold nothing else: "test-" before eight random letters is hidden, and so is a passphrase.
const words = text => new Set(text.split(' '));
const madeUp = words('test tests testing fake dummy example sample mock mocked stub fixture synthetic placeholder invalid wrong bogus fictional disposable unused redacted');
const roles = words('secret secrets token tokens tok owner session cookie cookies access refresh client user id key api bearer oauth auth authorization credential ' +
  'credentials value grant device csrf jwt nonce new old first second third other another initial current next prior previous expired stale fresh valid missing ' +
  'revoked issued minted stored saved opaque a an the my your not real no for of');
// These count only beside a word that says "made up": alone they can be a weak password in use.
const beside = words('password passphrase pass pw admin operator root app server service local remote public private shared scoped reference provider connection ' +
  'page only never should must be is that this same member person account login username bundle revoke reset encryption signing webhook database db native value one two');
const plainText = /^[A-Za-z]+(?:[-_ .:][A-Za-z]+)*(?:[-_ ]?\d{1,2})?$/;
// The request modes of fetch: `credentials: "include"`.
const fetchMode = /^(?:include|omit|same-origin)$/;
export function saysMadeUp(value) {
  if (fetchMode.test(value)) return true;
  if (value.length > 80 || !plainText.test(value)) return false;
  const parts = value.replace(/[-_ ]?\d+$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[-_ .:]+/);
  return parts.every(part => madeUp.has(part) || roles.has(part)) || parts.some(part => madeUp.has(part)) && parts.every(part => madeUp.has(part) || roles.has(part) || beside.has(part));
}

// Letters and digits mixed, a very long word, letters in no order: in valid code a name too, but should the reading ever be
// wrong, this is what a value looks like. It stays with the ordinary rules.
const likeAValue = run => /\d/.test(run) && /[A-Za-z]/.test(run) || /[a-z]{16,}/.test(run) || /[A-Za-z]-[A-Za-z]/.test(run) ||
  (run.match(/[a-z][A-Z]|[A-Z](?=[A-Z][a-z])/g) ?? []).length * 4 > run.length;
const valueRun = /[^\s,;"'`&]+/y, restOfValue = /[^,;\n]*/y, afterQuote = /\s*(?:[,;)}\]]|\n|$)/y;

// The text with CODE before each value that is a name or says that it is made up; null when the reading is in doubt.
export function markCode(text) {
  if (text.includes(CODE)) return null;
  const read = readCode(text);
  if (!read) return null;
  const marks = [];
  const isValue = at => { let i = at - 1; while (i >= 0 && /\s/.test(text[i]) && at - i < 200) i--; return text[i] === ':' || text[i] === '=' && !/[=!<>]/.test(text[i - 1] ?? ''); };
  for (const at of read.names) {
    if (!isValue(at)) continue;
    valueRun.lastIndex = restOfValue.lastIndex = at;
    // A quote further on in the same value can hold the secret, as in `token = read() ?? "..."`: the ordinary rules look at it.
    if (!likeAValue(valueRun.exec(text)?.[0] ?? '') && !/["'`]/.test(restOfValue.exec(text)[0].replace(/""|''|``/g, ''))) marks.push(at);
  }
  // `Bearer ${token}`: nothing but variables after the word that says how they are sent.
  for (const [start, end, words] of read.templates) {
    afterQuote.lastIndex = end;
    if (isValue(start) && text.slice(start, end).includes('${') && !/["']|`[^]*`[^]*`/.test(text.slice(start, end)) && /^\s*(?:Bearer|Basic|Token)?[\s.:;=]*$/i.test(words) && afterQuote.test(text)) marks.push(start);
  }
  for (const [start, end] of read.quotes) {
    afterQuote.lastIndex = end;
    if (isValue(start) && saysMadeUp(text.slice(start + 1, end - 1)) && afterQuote.test(text)) marks.push(start);
  }
  marks.sort((a, b) => a - b);
  const out = [];
  let from = 0;
  for (const at of marks) { out.push(text.slice(from, at), CODE); from = at; }
  return out.join('') + text.slice(from);
}

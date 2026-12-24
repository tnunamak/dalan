// Does the text of a job ask the worker to use a file, or does it only mention the name? The answer decides between a
// refusal and a note to the requester; it never grants a read. In doubt the answer is "use", which keeps the refusal.
const doubled = new Set(['run', 'debug', 'refer', 'put', 'get', 'commit', 'scan', 'split']);
const forms = verb => {
  const [head, ...rest] = verb.split(' ');
  const ing = doubled.has(head) ? `${head}${head.at(-1)}ing` : head.endsWith('e') && head !== 'see' ? `${head.slice(0, -1)}ing` : `${head}ing`;
  const tail = rest.length ? `\\s+${rest.join('\\s+')}` : '';
  return `${head}${tail}|${ing}${tail}`;
};
const list = verbs => verbs.map(forms).join('|');
// Words that are only verbs, and words that are also nouns ("the login test"): those count where a verb can stand.
const verbs = list(['read', 'open', 'see', 'look at', 'look in', 'look into', 'inspect', 'consult', 'refer to', 'follow', 'apply', 'load', 'parse',
  'import', 'execute', 'edit', 'modify', 'touch', 'adjust', 'add', 'write', 'create', 'generate', 'save', 'put', 'append', 'implement', 'refactor',
  'rename', 'move', 'delete', 'remove', 'extend', 'rewrite', 'replace', 'correct', 'repair', 'convert', 'migrate', 'format', 'clean up', 'simplify',
  'compare', 'explain', 'describe', 'summarize', 'summarise', 'analyze', 'analyse', 'investigate', 'verify', 'examine', 'study', 'translate',
  'finish', 'complete', 'improve', 'get', 'take', 'find', 'start with', 'work on', 'include', 'leave', 'keep', 'make', 'commit']);
const nounVerbs = list(['test', 'check', 'review', 'copy', 'fix', 'update', 'change', 'use', 'run', 'document', 'audit', 'debug', 'port', 'patch',
  'list', 'search', 'scan', 'lint', 'build', 'merge', 'split', 'print', 'report', 'cover', 'cite', 'quote']);
const verbPlace = String.raw`(?<=^|[,:(]\s*|[-*]\s+|\b(?:to|and|or|nor|then|please|also|must|should|shall|can|could|will|would|may|not|n['’]t|never|without|avoid|you|we|i|just|only|now|first|by|for|when|after|before)\s+)`;
const use = new RegExp(String.raw`\b(?:${verbs})\b|${verbPlace}(?:${nounVerbs})\b`, 'gi');
const anyVerb = `(?:${verbs}|${nounVerbs})`;
const negation = String.raw`(?:\b(?:not|never|cannot|without|avoid|rather\s+than|instead\s+of|no\s+need\s+to)|n['’]t)`;
const negatedUse = new RegExp(String.raw`${negation}\s+(?:(?:to|ever|even)\s+)?(?:${anyVerb}\s*(?:,\s*(?:or|and|nor)?|/|or|and|nor)\s*)*$`, 'i');
const otherNegation = new RegExp(String.raw`${negation}|\bno\b|\bnothing\b|\bonly\b`, 'i');
// What may stand between a word such as "except" and the name it is about: other names, "the file", commas, quotes.
const nameGap = String.raw`(?:\s|[,"'${'`'}(]|\b(?:the|a|an|file|files|path|or|and|nor)\b|[^\s,]*[./][^\s,]*)*$`;
const except = new RegExp(String.raw`\b(?:except|excluding|besides|other\s+than|apart\s+from|but\s+for|(?:any(?:thing)?|nothing|no\s+files?)\s+but)\b(?:\s+for)?${nameGap}`, 'i');
const example = new RegExp(String.raw`(?:\be\.g\.|\bfor\s+(?:example|instance)\b|\bsuch\s+as\b|\blike\b)[,:]?${nameGap}`, 'i');
const setAside = new RegExp(String.raw`\b(?:not|ignore|ignoring|skip|skipping|exclude)\b${nameGap}`, 'i');
const unchanged = /\b(?:alone|unchanged|untouched|intact|as[- ]is|as\s+it\s+is|as\s+they\s+are)\b/i;
const place = /\b(?:in|inside|from|into)\s+(?:the\s+)?(?:file\s+)?["'`(]*$/i;
const demand = /^["'`)]*\s+(?:needs?|must|should|has\s+to|have\s+to)\b/i;
// The end of a sentence, a blank line, or the start of a list item or heading. A plain line break only wraps the text.
const sentenceEnd = /(?<!\b(?:e\.g|i\.e|etc|vs))[.!?;]["'`)]*\s+|\n[ \t]*\n|\n(?=[ \t]*(?:[-*+]|\d+[.)]|#)[ \t]+)/gi;
const item = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/;

// The line above a list says what its items are for: "Do not touch:".
function heading({ text, headings }, from) {
  let found = '';
  for (let end = from; end > 0;) {
    if (headings.has(end)) { found = headings.get(end); break; }
    const start = text.lastIndexOf('\n', end - 2) + 1, line = text.slice(start, end);
    if (line.trim() && !item.test(line)) { found = line; break; }
    end = start;
  }
  headings.set(from, found);
  return found;
}
const longestSentence = 2000;
function usedHere(part, { from, to, at }, name, exists) {
  const { text } = part;
  if (at - from > longestSentence) return true;
  let before = text.slice(from, at);
  const after = text.slice(at + name.length, to);
  const listed = item.test(before);
  before = before.replace(item, '');
  if (listed) before = `${heading(part, from)} ${before}`;
  before = before.replace(/\s+/g, ' ');
  if (before.length > 2 * longestSentence) return true;
  if (demand.test(after)) return true;
  const excepted = except.exec(before);
  if (excepted) return otherNegation.test(before.slice(0, excepted.index)) || /\b(?:any(?:thing)?|nothing|no files?) but\b/i.test(excepted[0]);
  if (setAside.test(before)) return false;
  const last = [...before.matchAll(use)].at(-1);
  if (example.test(before)) return exists && !!last;
  if (!last) return exists || listed || place.test(before);
  const lead = before.slice(0, last.index), gap = before.slice(last.index + last[0].length), negated = negatedUse.exec(lead);
  if (/^(?:leav|keep)/i.test(last[0])) return !unchanged.test(after);
  if (!negated) return true;
  // "Do not finish without reading X" asks for X. "Do not edit the tests, only X" and "do not stop, X is broken" may.
  if (/^without/i.test(negated[0]) && otherNegation.test(lead.slice(0, negated.index))) return true;
  return /\b(?:but|only|just|instead|until|unless)\b/i.test(gap) || /(?<![./][^\s,]*),|,(?!\s*(?:$|["'`(]*$|(?:or|and|nor)\b|[^\s,]*[./]))/i.test(gap)
    || /\band\b(?!\s*["'`(]*$|\s+[^\s,]*[./])/i.test(gap);
}
// texts: the prose of the job. data: its inputs, where a name is always meant as one. The answer is a function of a name
// and whether the repository has such a file.
export function filesUsedIn(texts, data = '') {
  const parts = texts.filter(Boolean).map(text => ({ text, headings: new Map(), stops: [...text.matchAll(sentenceEnd)].map(m => [m.index, m.index + m[0].length]) }));
  return (name, exists) => {
    if (data.includes(name)) return true;
    const spelled = new RegExp(String.raw`(?<![\w@-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\w@-])`, 'g');
    let found = false;
    for (const part of parts) {
      const { text, stops } = part;
      let next = 0;
      for (const { index: at } of text.matchAll(spelled)) {
        found = true;
        while (next < stops.length && stops[next][1] <= at) next++;
        const span = { from: stops[next - 1]?.[1] ?? 0, to: stops[next]?.[0] ?? text.length, at };
        if (usedHere(part, span, name, exists)) return true;
      }
    }
    return !found;
  };
}

// Names of settings files that a repository commonly has. They say nothing beyond "this project has settings"; any other
// ending (.env.<customer>) is not in this list.
const envName = /^\.env(?:\.(?:example|sample|template|dist|defaults?|local|dev|development|test|testing|ci|stage|staging|prod|production)(?:\.local)?)?$/i;
export const isEnvFileName = file => envName.test(file.split('/').at(-1));
// A name inside the repository: no home folder, no variable, no drive, no absolute path and no way up.
export const isPlainRepositoryName = file => /^[A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*$/.test(file) && !file.split('/').includes('..');
// Places that hold a person's own sign-ins. A job may not name them, even where a repository has a file of that name.
const personal = /(?:^|\/)(?:\.ssh|\.gnupg|\.aws|\.docker|\.kube|\.npmrc|\.netrc|\.git-credentials|\.pgpass|\.pypirc|kubeconfig[^/]*|id_(?:rsa|dsa|ed25519|ecdsa)[^/]*)(?:\/|$)/i;
export const isPersonalSecretPlace = file => personal.test(file);
export const withheldNamesLine = names => names.length === 1
  ? `Dalan withholds ${names[0]}; do not open it or look for it elsewhere.`
  : `Dalan withholds ${names.join(', ')}; do not open them or look for them elsewhere.`;

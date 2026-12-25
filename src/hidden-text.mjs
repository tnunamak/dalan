import { isCredentialField, maskText, redactOutput } from './redaction.mjs';
import { requesterLocalContextMarker } from './requester-local-context.mjs';

// What a worker will not see of a job, decided when the job is sent. The filter that hides text from a worker (redactOutput)
// is a pure function, so it gives the same answer here as when the worker reads the job. The sender hears where text was
// hidden and after which word, never the hidden text.
const MASK = '[redacted secret]';
// Fewer readable words than this are no task. Measured on 12,700 ordinary texts (commit messages, docs, briefs of tests):
// where the filter hid a part, either 0 to 3 words were left, and the task was gone, or 9 and more.
const MIN_TASK_WORDS = 4;
export const priorResultStart = '\n\n--- prior-result.md: result of job ';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
// The name before a mask ("token=[redacted secret]") says why something was hidden; it is no word of the task.
const nameAndMask = /[^\s]*\[redacted secret\]/g;
function hasTaskWords(masked) {
  let count = 0;
  for (const part of segmenter.segment(masked.replace(nameAndMask, ' '))) if (part.isWordLike && ++count >= MIN_TASK_WORDS) return true;
  return false;
}

// Only a word that the filter knows as the name of a secret is repeated, and none with a digit: that could be a part of a value.
export const safeHiddenLabel = word => typeof word === 'string' && word.length <= 40 && /^\p{L}[\p{L}_.-]*(?: \p{L}+)?$/u.test(word) &&
  isCredentialField(word.replace(' ', '_')) ? word : null;
const labelInText = masked => safeHiddenLabel(/([\p{L}\p{N}_.-]+)["']?[ \t]*[=:]?[ \t]*["']?\[redacted secret\]/u.exec(masked)?.[1]);
// The words at the end of a field that make the filter take the next field for a value: "... the password", "... the api key".
const labelAtEnd = text => {
  const words = /([\p{L}\p{N}_.-]+ )?([\p{L}\p{N}_-]+)\P{L}*$/u.exec(text);
  return words && (safeHiddenLabel(words[2]) ?? safeHiddenLabel((words[1] ?? '') + words[2]));
};
// Fields of one record can be hidden together, although each is harmless alone. The first pair that does it holds the cause.
function pairCause(record, view) {
  const hidden = Object.keys(record).filter(key => typeof record[key] === 'string' && view[key] === MASK);
  for (const [i, key] of hidden.entries()) {
    const label = labelAtEnd(record[key]);
    if (label && hidden.slice(i + 1).some(next => redactOutput({ [key]: record[key], [next]: record[next] })[key] === MASK)) return { field: key, label };
  }
  return null;
}
function hiddenIn(record, view, at = '') {
  if (!view || typeof view !== 'object') return [];
  const cause = pairCause(record, view);
  return Object.keys(record).flatMap(key => {
    const field = Array.isArray(record) ? `${at}[${key}]` : at ? `${at}.${key}` : key;
    if (record[key] && typeof record[key] === 'object') return hiddenIn(record[key], view[key], field);
    if (typeof record[key] !== 'string' || record[key] === view[key]) return [];
    return [{ field, label: view[key] === MASK ? cause?.field === key ? cause.label : null : labelInText(String(view[key])) }];
  });
}

// `task` holds the sender's own words ({objective, brief}), `job` the assignment as the worker gets it.
// Returns {gone: {field,label}|null, hidden: [{field,label}]}.
export function hiddenFromWorker(task, job) {
  const view = redactOutput(job);
  let hidden = hiddenIn(job, view);
  if (!hidden.length) return { gone: null, hidden };
  const cut = [priorResultStart, requesterLocalContextMarker].map(mark => task.brief?.indexOf?.(mark) ?? -1).filter(at => at >= 0);
  const own = Object.entries({ objective: task.objective, brief: cut.length ? task.brief.slice(0, Math.min(...cut)) : task.brief })
    .filter(([, text]) => typeof text === 'string').map(([field, text]) => ({ field, text, masked: maskText(text) }));
  const changed = own.find(part => part.masked !== part.text);
  if (view.brief === MASK) return { gone: pairCause(job, view) ?? { field: changed?.field ?? 'brief', label: changed ? labelInText(changed.masked) : null }, hidden };
  if (changed && !hasTaskWords(own.map(part => part.masked).join('\n'))) return { gone: { field: changed.field, label: labelInText(changed.masked) }, hidden };
  // The brief of a structured job repeats its other fields; it is named only for what the sender wrote in it.
  if (job.objective !== undefined && hidden.length > 1 && !own.some(part => part.field === 'brief' && part.masked !== part.text)) hidden = hidden.filter(item => item.field !== 'brief');
  return { gone: null, hidden };
}

const after = label => label ? ` after "${label}"` : '';
export const taskHiddenMessage = ({ field, label }) => `the worker could not read this task: text in ${field}${after(label)} looks like a secret, and Dalan hides it from workers`;
export const taskHiddenPattern = /^the worker could not read this task: text in (\S+)(?: after "([^"]+)")? looks like a secret, and Dalan hides it from workers$/;
export const taskHiddenFix = ({ field, label }) => label
  ? `Reword ${field} so that nothing after "${label}" looks like its value: use no colon or equals sign after it, and if the text ends with it, add a few words. If it is a real secret, take it out and refer to it by name.`
  : `Reword ${field} so that nothing in it looks like a password or a key, and do not end the text with such a word. If it is a real secret, take it out and refer to it by name.`;
export const hiddenWarning = hidden => `the worker does not see some text that looks like a secret, in ${[...new Set(hidden.map(({ field, label }) => field + (label ? ` (after "${label}")` : '')))].slice(0, 6).join(', ')}. ` +
  'If the worker needs it, reword it without a colon or equals sign; a real secret does not belong in a job';

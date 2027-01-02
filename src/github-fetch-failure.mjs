// Closed facts from the existing Git download. Ordinary git stderr has no HTTP response headers;
// a bare 403/429 cannot distinguish a primary limit from other access failures.
const facts = new Set(['rate_limit','auth','network','unknown']);
export const safeGithubFailure = value => facts.has(value) ? value : null;
export function githubFetchFailure(value) {
  const words=String(value ?? '');
  if(/API rate limit exceeded/i.test(words)) return 'rate_limit';
  if(/could not read (?:username|password)|authentication failed|terminal prompts disabled|repository not found|gh:\s*(?:not found|not installed)|not logged in|no oauth token|not authenticated|returned error: 401/i.test(words)) return 'auth';
  if(/could not resolve host|failed to connect|could(?:n't| not) connect|connection (?:reset|refused|timed out)|network is unreachable|no route to host/i.test(words)) return 'network';
  return 'unknown';
}

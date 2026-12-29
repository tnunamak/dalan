// Where `dalan apply` writes, in words: the branch that is checked out there, and a note when the folder is another repository than the job's.
// Only a note: forks and renamed repositories are normal. Reads the git configuration of the folder; nothing is contacted, no address is shown.
import { spawnSync } from 'node:child_process';
import { gitEnv } from './git-env.mjs';
import { githubName } from './unread-in-repository.mjs';

export function applyPlace(dir, job, { run = spawnSync } = {}) {
  const git = (...args) => { const read = run('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 5000, env: gitEnv(), stdio: ['ignore', 'pipe', 'ignore'] }); return read.status === 0 ? read.stdout.trim() : read.status === 1 ? '' : null; };
  const branch = git('symbolic-ref', '--quiet', '--short', 'HEAD');
  const wanted = job?.assignment?.inputs?.find(input => input.github_repo)?.github_repo;
  const here = [...new Set((git('config', '--get-regexp', '^remote\\..*\\.url$') ?? '').split('\n').map(line => githubName(line.slice(line.indexOf(' ') + 1))).filter(Boolean).map(name => name.toLowerCase()))];
  const other = wanted && here.length && !here.some(name => name === wanted.toLowerCase());
  return { where: branch ? ` (branch ${branch})` : branch === null ? '' : ' (no branch checked out)', note: other ? `\nNote: this job was for ${wanted}, but the folder belongs to ${here.join(' and ')}.` : '' };
}

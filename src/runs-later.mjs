// Files of a repository that a program on your computer runs or obeys without anyone choosing them.

// What a coding agent reads from the folder it starts in: hooks, plugins, tool servers and permissions. A name can also
// be a link, and a Mac does not tell upper case from lower case. `npx` starts a program of the folder itself.
const AGENT_SETTINGS = /(?:^|\/)(?:\.(?:claude|opencode|codex|gemini|cursor|agents)(?:\/|$)|\.mcp\.json$|opencode\.jsonc?$|node_modules\/\.bin\/)/iu;
export const isAgentSettings = file => AGENT_SETTINGS.test(file);

// The next commit, install, build or opened editor runs these.
const OTHERS = /(?:^|\/)(?:\.(?:husky|githooks|vscode|cargo|devcontainer|circleci|github\/(?:workflows|actions))\/|node_modules\/|(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.pnpmfile\.cjs|yarn\.lock|\.yarnrc(?:\.yml)?|\.npmrc|\.pre-commit-config\.yaml|\.?lefthook\.ya?ml|\.gitlab-ci\.yml|\.gitattributes|\.gitmodules|\.envrc|\.?mise\.toml|\.tool-versions|(?:claude|claude\.local|agents|gemini|context)\.md|(?:gnu)?makefile|justfile|pyproject\.toml|vite\.config\.[cm]?[jt]s|setup\.py|conftest\.py|build\.rs)$)/iu;
export const runsLater = files => files.filter(file => isAgentSettings(file) || OTHERS.test(file));

// Adds those files to the result of an apply, and gives the line for a person, or nothing.
export function warnLater(result) {
  const later = runsLater(result.files ?? []);
  if (!later.length) return '';
  result.runs_later = later;
  return `\nThese, and perhaps others, can run code on your computer later: ${later.join(', ')}. Read them before you commit, install or test.`;
}

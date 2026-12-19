// Tests opt in explicitly for a child of an isolated fixture; a shipped command never loads this file.
import { fileURLToPath } from 'node:url';
const preload = fileURLToPath(new URL('./fixture-human-preload.mjs', import.meta.url));
export const fixtureHumanArgs = Object.freeze(['--import', preload]);

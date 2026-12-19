#!/usr/bin/env node
// Freeze a comparison manifest: validate it, refuse unbalanced or incomplete designs, print its canonical SHA-256.
// `--check FILE --digest SHA` refuses a manifest that changed after freezing.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

const root = new URL('..', import.meta.url);
const ajv = new Ajv({allErrors: true});
addFormats(ajv);
const validateSchema = ajv.compile(JSON.parse(fs.readFileSync(new URL('qualification/comparison/manifest.schema.json', root), 'utf8')));
export const ARMS = ['candidate', 'current', 'simple_local'];
export const SHAPES = ['background', 'urgent_dependency', 'continuing_clarification', 'intermittent_worker', 'restarted_requester'];

const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`
  : JSON.stringify(value);
export const canonicalDigest = manifest => createHash('sha256').update(canonical(manifest)).digest('hex');

// Returns a list of refusal reasons; empty means the manifest may be frozen.
export function manifestProblems(manifest) {
  if (!validateSchema(manifest)) return validateSchema.errors.map(e => `schema ${e.instancePath || '/'} ${e.message}`);
  const problems = [];
  const {blocks} = manifest;
  if (blocks.length !== manifest.sample_size) problems.push(`sample_size ${manifest.sample_size} differs from ${blocks.length} blocks`);
  for (const key of ['block_id', 'task_id']) {
    const ids = blocks.map(b => b[key]);
    if (new Set(ids).size !== ids.length) problems.push(`${key} values must be unique`);
  }
  for (const b of blocks) {
    if (Date.parse(b.use_by) <= Date.parse(manifest.frozen_at)) problems.push(`block ${b.block_id}: use_by must follow the freeze`);
    if (ARMS.some(arm => !b.arm_order.includes(arm))) problems.push(`block ${b.block_id}: arm_order must be a permutation of the three arms`);
  }
  const missingShapes = SHAPES.filter(s => !blocks.some(b => b.workload_shape === s));
  if (missingShapes.length) problems.push(`workload shapes not covered: ${missingShapes.join(', ')}`);
  const first = ARMS.map(arm => blocks.filter(b => b.arm_order[0] === arm).length);
  if (first.some(n => n !== 4)) {
    problems.push(`arm order is unbalanced: first-position counts ${ARMS.map((arm, i) => `${arm}=${first[i]}`).join(' ')} must be exactly 4 for each arm`);
  }
  return problems;
}

export function loadManifest(file) {
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  const problems = manifestProblems(manifest);
  if (problems.length) throw new Error(`manifest refused:\n- ${problems.join('\n- ')}`);
  return manifest;
}

function main(argv) {
  const check = argv[0] === '--check';
  const args = check ? argv.slice(1) : argv;
  const digestAt = args.indexOf('--digest');
  const expected = check ? args[digestAt + 1] : null;
  const files = check ? args.filter((_, i) => i !== digestAt && i !== digestAt + 1) : args;
  if (files.length !== 1 || (check && (digestAt < 0 || !/^[a-f0-9]{64}$/.test(expected ?? '')))) {
    console.error('usage: comparison-freeze.mjs FILE | comparison-freeze.mjs --check FILE --digest SHA256');
    return 2;
  }
  try {
    const digest = canonicalDigest(loadManifest(files[0]));
    if (check && digest !== expected) {
      console.error(`manifest changed after freezing: digest ${digest} is not ${expected}`);
      return 1;
    }
    console.log(digest);
    return 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));

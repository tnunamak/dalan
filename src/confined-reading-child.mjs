// Runs inside the protection, started by confined-reading.mjs: does the one call that it reads from its input, and prints the answer.
import { text } from 'node:stream/consumers';
import { folderCalls } from './worker-folder.mjs';

const { call, args } = JSON.parse(await text(process.stdin));
const reply = await folderCalls[call](...args, process.env)
  .then((value = null) => ({ value }), ({ message, stderr, blocked }) => ({ error: { message, stderr, blocked } }));
process.stdout.write(JSON.stringify(reply));

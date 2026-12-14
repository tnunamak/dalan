import {readFileSync} from 'node:fs';
const shared = name => new URL(`../shared/${name}`, import.meta.url);
const contract = JSON.parse(readFileSync(shared('contract.json'), 'utf8'));
const skill = readFileSync(shared('SKILL.md'), 'utf8').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
const tools = new Set(contract.tools);
const target = name => 'mcp__dalan__' + name;

export default function dalan(pi) {
  pi.registerTool({
    name: contract.type,
    label: 'Dalan',
    description: 'Use the owner-configured Dalan MCP to offer, recover, continue or read a bounded job. Pi provides a callable extension tool, not a background subagent notification.',
    promptGuidelines: [skill, 'In Pi this registered tool is the native entry point. Keep the Pi session and Dalan handles together; use recovery after reload.'],
    parameters: {
      type:'object', additionalProperties:false, required:['action','input'],
      properties:{action:{type:'string',enum:[...tools]}, input:{type:'object',additionalProperties:true}},
    },
    reachesTools({action}) { return tools.has(action) ? [target(action)] : []; },
    async execute(_id, {action, input}, signal, _update, ctx) {
      if (!tools.has(action) || !ctx.tools.some(tool => tool.name === target(action))) {
        return {isError:true, content:[{type:'text',text:'The configured Dalan operation is unavailable. Restore the one approved Dalan MCP connection and recover the original handles; do not offer a replacement.'}]};
      }
      // executeTool resolves to an outcome {toolCall, result, isError}; the model must receive the MCP result itself.
      const outcome = await ctx.executeTool(target(action), input, {signal});
      return outcome.isError && !outcome.result?.isError ? {...outcome.result, isError:true} : outcome.result;
    },
  });
}

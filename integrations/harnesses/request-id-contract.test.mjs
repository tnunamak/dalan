import assert from 'node:assert/strict';
import {test} from 'node:test';
import Ajv from 'ajv';
import {claudeFiles} from './generate-claude.mjs';
import {codexFiles} from './codex/generate.mjs';
import {handleFrame} from '../../src/mcp-stdio.mjs';

test('generated Claude and Codex offer/follow examples match the real MCP schemas',async()=>{
  const {result}=await handleFrame({jsonrpc:'2.0',id:1,method:'tools/list'});
  const tools=new Map(result.tools.map(({name,inputSchema})=>[name,inputSchema]));
  const ajv=new Ajv({strict:false});
  const offerSchema=ajv.compile(tools.get('dalan_work_offer'));
  const followSchema=ajv.compile(tools.get('dalan_work_follow'));
  for(const [files,agent] of [
    [claudeFiles(),'agents/dalan.md'],
    [codexFiles(),'.codex/agents/dalan.toml'],
  ]) {
    assert.match(files[agent],/assignment\.request_id/);
    assert.match(files[agent],/do not (?:send|place) (?:a )?top-level request_id/i);
    const examples=Array.from(files['skills/dalan/SKILL.md'].matchAll(/\x60\x60\x60json\n([\s\S]+?)\n\x60\x60\x60/g),m=>JSON.parse(m[1]));
    assert.equal(examples.length,2);
    const [offer,follow]=examples;
    assert.ok(offerSchema(offer),JSON.stringify(offerSchema.errors));
    assert.ok(followSchema(follow),JSON.stringify(followSchema.errors));
    assert.equal(Object.hasOwn(offer,'request_id'),false);
    assert.equal(Object.hasOwn(follow,'request_id'),false);
    assert.equal(follow.prior_request_id,offer.assignment.request_id);
    assert.notEqual(follow.assignment.request_id,offer.assignment.request_id);
    assert.equal(offerSchema({...offer,request_id:offer.assignment.request_id}),false);
    assert.equal(followSchema({...follow,request_id:follow.assignment.request_id}),false);
  }
});

test('a plain first task with no IDs tells the agent to pick the work ID itself and validates',async()=>{
  const sentence=/On a first task with no IDs, pick a work ID unique to this task yourself \(8-128 letters, digits, _ or -, not starting with a dash; add a random suffix\), reuse it on any retry of the same task, and never decline because IDs are missing\./;
  assert.match(claudeFiles()['agents/dalan.md'],sentence);
  assert.match(codexFiles()['.codex/agents/dalan.toml'],sentence);
  const {result}=await handleFrame({jsonrpc:'2.0',id:2,method:'tools/list'});
  const tools=new Map(result.tools.map(({name,inputSchema})=>[name,inputSchema]));
  const offerSchema=new Ajv({strict:false}).compile(tools.get('dalan_work_offer'));
  const offer={assignment:{schema_version:1,request_id:'review-retry-logic-7f3k9q2m',brief:'Return the text sample receipt.',inputs:[],expected_output:'The exact text sample receipt.',execution_scope:'read-only'}};
  assert.ok(offerSchema(offer),JSON.stringify(offerSchema.errors));
});

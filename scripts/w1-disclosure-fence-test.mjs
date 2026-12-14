import assert from 'node:assert/strict';
import test from 'node:test';
import {createW1DisclosureFixture} from '../src/w1-disclosure-fence.mjs';

const identity = (n=1, profile='fixture-fast') => ({
  id: 'fixture-work-'+n, epoch: 1, lineage:'fixture-lineage-'+n,
  seat:'fixture-seat-'+n, tenant:'fixture-tenant', pool:'fixture-pool', profile,
});
const exact = item => ({id:item.id, epoch:item.epoch, lineage:item.lineage});
const proof = (item, extra={}) => ({...exact(item), issuer:'fixture-observer', kind:'qualified-no-start', effects:'none', ...extra});
const fixture = () => createW1DisclosureFixture({enabled:true, capacity:3});
const expect = (answer, state) => assert.equal(answer.status, state);

test('ExposureMarkerPrecedesEveryEffectCapableEdge', () => {
  assert.equal(createW1DisclosureFixture().status, 'disabled');
  const store=fixture();
  let ctl=store.open();
  const a=identity(1), b=identity(2), c=identity(3,'fixture-slow');
  expect(ctl.register(a,0),'held');
  expect(ctl.view(exact(a),0),'withheld');
  expect(ctl.mark(exact(a),1,{beforeCommit:true}),'fixture-crash');
  ctl=store.open();
  expect(ctl.view(exact(a),2),'withheld');
  expect(ctl.release(exact(a),{kind:'unpublished'}),'released');
  expect(ctl.register(b,0),'held');
  expect(ctl.register(c,0),'held');
  expect(ctl.mark(exact(b),1),'exposure-committed');
  ctl=store.open(); // durable fixture journal survived caller process abstraction
  expect(ctl.view(exact(b),2),'fixture-disclosure');
  expect(ctl.view(exact(c),2),'withheld'); // partial batch can expose only marked members
  for (const evidence of [{kind:'unpublished'}, {kind:'ack'}, {kind:'expired'}, {kind:'blank-trace'}]) {
    expect(ctl.release(exact(b),evidence),'retained');
  }
  expect(ctl.mark({...exact(b),lineage:'fixture-other-alias'},2),'stale');
  expect(ctl.release(exact(b),proof(b,{effects:'unknown'})),'retained');
  expect(ctl.release(exact(b),proof(b)),'released');
  expect(ctl.mark(exact(c),25_000),'exposure-committed');
  expect(ctl.view(exact(c),30_001),'fixture-disclosure');
  expect(ctl.view(exact(c),120_000),'withheld');
  expect(ctl.release(exact(c),{kind:'expired'}),'retained');
  expect(ctl.release(exact(c),proof(c,{kind:'qualified-stopped',effects:'reconciled'})),'released');
  assert.equal(ctl.observe().charges.filter(x=>x.accounting==='charged').length,0);
});

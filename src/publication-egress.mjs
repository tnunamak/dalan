import { advanceFixturePublication } from './publication-ledger.mjs';

// Returns an inert descriptor and the next modeled state. No callback or transport is accepted.
export function fixtureEgressOrder(ledger,observation){
  return advanceFixturePublication(ledger,{...observation,type:'egress'});
}

// Model only: W2 owns durable return, delivery and consumption. A view cannot send or re-open work.
export function projectFixturePublication(ledger,reader){
  if(ledger?.kind!=='offline-publication-ledger/v1'||reader?.id!==ledger.intent.audience||
     reader.generation!==ledger.intent.audience_generation)return null;
  return Object.freeze({terminal:ledger.terminal,observations:ledger.observations,
    revision:ledger.terminal===null?0:1+ledger.observations.length,
    delivery:'not-observed',use:'not-observed'});
}

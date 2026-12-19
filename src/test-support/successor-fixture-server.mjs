// Test launch only. Packaging excludes src/test-support; installed services use the normal entry.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { main } from '../server.mjs';
import { createSuccessorGate } from '../successor-gate.mjs';

const dir=process.env.DALAN_ROUTE_RECORDS_DIR;
const route=process.env.DALAN_TEST_REQUESTER_ROUTE;
await main({successorFixture:{
  createGate:({log})=>createSuccessorGate({log,dir:dir?pathToFileURL(path.resolve(dir)+path.sep):undefined}),
  requesterRouteOf:(requestId,stored)=>route||stored(requestId),
}});

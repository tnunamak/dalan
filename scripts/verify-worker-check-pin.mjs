// Verify only an already authorized checkout, without cloning or fetching.
import {workerCheckPin} from '../src/worker-check-pin.mjs';
const [, ,directory,repository,commit,request_id,claim_id,selector]=process.argv;
const result=workerCheckPin(directory,commit,{request_id,claim_id,repository,selector});
console.log(JSON.stringify(result));
process.exitCode=result.state==='exact_source_resolved'?0:2;

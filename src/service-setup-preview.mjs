// The onboarding preview is local planning only. It opens no bridge, reads no
// journals, invokes no adapters, and cannot turn a requested route into consent.
import path from 'node:path';
import {parseArgs} from 'node:util';
export function firstJobSetupArgs(argv) {
  const {values}=parseArgs({
    args:argv,strict:true,allowPositionals:false,
    options:{worker:{type:'string'},home:{type:'string'},'first-job':{type:'boolean'},plan:{type:'boolean'},json:{type:'boolean'}},
  });
  if (!values['first-job'] || typeof values.worker!=='string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(values.worker))
    throw new Error('use dalan service setup --worker NAME --first-job --plan [--home DIR] [--json]');
  return values;
}
export function firstJobPreviewMain(argv,{out=console.log}={}) {
  const values=firstJobSetupArgs(argv);
  if (!values.plan) throw new Error('use dalan service setup --worker NAME --first-job --plan [--home DIR] [--json]');
  const preview={setup_version:1,state:'plan',worker:values.worker,
    ...(values.home===undefined?{}:{requested_home:path.resolve(values.home)}),
    route:'not_checked',worker_connection:'not_checked',first_job:'not_submitted'};
  if(values.json)out(JSON.stringify(preview));
  else out('First-worker setup preview for '+values.worker+'. Nothing was installed, connected, or submitted.');
  return preview;
}

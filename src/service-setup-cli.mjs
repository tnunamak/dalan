import path from 'node:path';
import {setupPairingReadback} from './service-setup-pairing.mjs';
import {firstJobSetupArgs,firstJobPreviewMain} from './service-setup-preview.mjs';

function showResult(values, report, out) {
  if (values.json) out(JSON.stringify(report));
  else if (report.state==='verified') out('First job completed on '+report.worker+'.');
  else out('First-worker setup stopped: '+report.blocker+'. Nothing is reported verified.');
  return report;
}

// The production CLI and fixture call the same dispatcher. A workflow adapter
// must prove a stable instance and exact readbacks; the default grants none.
export async function firstJobSetupMain(argv,{out=console.log,env=process.env,openAdapters,options}={}) {
  const values=firstJobSetupArgs(argv);
  if (values.plan) return firstJobPreviewMain(argv,{out});
  const summary={setup_version:1,worker:values.worker};
  if (typeof openAdapters!=='function') {
    return showResult(values,{...summary,state:'partial',blocker:'setup_adapter_unavailable'},out);
  }
  const selected=values.home??env.DALAN_HOME;
  if (!selected) return showResult(values,{...summary,state:'partial',blocker:'setup_home_required'},out);
  const home=path.resolve(selected);
  try {
    const binding=await openAdapters({home,worker:values.worker});
    if (binding?.worker!==values.worker || binding.home!==home || !binding.api || typeof binding.bridge!=='string')
      return showResult(values,{...summary,state:'partial',blocker:'wrong_bridge_or_worker'},out);
    const {openFirstWorkerSetup}=await import('./service-setup-journal.mjs');
    const {runFirstWorkerSetup}=await import('./service-setup-runner.mjs');
    const api=typeof binding.pairingRequest==='function'
      ? {...binding.api,...setupPairingReadback(binding.pairingRequest,{bridge:binding.bridge,worker:binding.worker})}
      : binding.api;
    const journal=openFirstWorkerSetup(home,{bridge:binding.bridge,worker:values.worker});
    let row;
    try { row=await runFirstWorkerSetup(journal,api,options); } finally { journal.close(); }
    return showResult(values,{...summary,state:row.state,...(row.blocker?{blocker:row.blocker}:{}),
      ...(row.state==='verified'?{request_id:row.smoke_request_id}:{})},out);
  } catch {
    // A transport or browser-facing adapter error can contain a capability.
    return showResult(values,{...summary,state:'partial',blocker:'outcome_unknown'},out);
  }
}

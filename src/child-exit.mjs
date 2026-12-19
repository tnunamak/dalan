// A ChildProcess can emit `error` while its PID is still alive (for example, a failed signal).
// An observed exit plus drained output also proves collection when a caller attaches after close.
export function waitForChildExit(child,{onError=()=>{},onClose=()=>{},onDiagnosticError=()=>{}}={}) {
  return new Promise(resolve=>{
    let settled=false,diagnostic_error;
    const output=[child.stdout,child.stderr].filter(Boolean);
    const report=(fn,...args)=>{
      try {fn(...args);}
      catch(cause) {
        if(diagnostic_error)return;
        diagnostic_error=Object.assign(new Error('Child diagnostics could not be saved.',{cause}),{code:'child_diagnostic_failed'});
        try {onDiagnosticError(diagnostic_error);} catch {/* collection is independent of diagnostics */}
      }
    };
    const finish=(code=null,signal=null)=>{
      if(settled)return;
      settled=true;
      child.removeListener?.('exit',finishIfDrained);
      child.removeListener?.('close',finish);
      child.removeListener?.('error',childError);
      for(const stream of output)stream.removeListener?.('close',finishIfDrained);
      report(onClose,code,signal);
      resolve({code,signal,...(diagnostic_error?{diagnostic_error}:{})});
    };
    const finishIfDrained=()=>{
      const knownExit=Number.isInteger(child.exitCode)||typeof child.signalCode==='string';
      if(knownExit&&output.every(stream=>stream.closed===true||stream.readableEnded===true))
        finish(child.exitCode??null,child.signalCode??null);
    };
    const childError=error=>{
      report(onError,error);
      if(!Number.isInteger(child.pid)||child.pid<=0)finish();
    };
    child.once('close',finish);
    child.once('exit',finishIfDrained);
    for(const stream of output)stream.once?.('close',finishIfDrained);
    child.on('error',childError);
    finishIfDrained();
  });
}

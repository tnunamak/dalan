// A deadline is a bound on how long shutdown waits, not proof that work stopped.
export function boundedShutdown(run,{timeoutMs=4000,setTimer=setTimeout,clearTimer=clearTimeout}={}) {
  let timer;
  const timeout=new Promise((_,reject)=>{
    timer=setTimer(()=>reject(Object.assign(new Error('shutdown could not be confirmed before deadline'),{code:'shutdown_unconfirmed'})),timeoutMs);
  });
  return Promise.race([Promise.resolve().then(run),timeout]).finally(()=>clearTimer(timer));
}
export function closeShutdownListener(server) {
  if(!server)return Promise.resolve();
  return new Promise((resolve,reject)=>{
    server.close(error=>error&&error.code!=='ERR_SERVER_NOT_RUNNING'?reject(error):resolve());
    server.closeIdleConnections?.();
  });
}

// Report once, then preserve the received exit signal. A deadline never claims a clean stop.
export function logShutdownSignals(log,{shutdown,proc=process,write=line=>console.error(line),...deadline}={}) {
  const signals=['SIGTERM','SIGINT'];
  let stopping=false;
  const emit=entry=>{try{log(entry);}catch{}try{write(JSON.stringify(entry));}catch{}};
  const handlers=Object.fromEntries(signals.map(signal=>[signal,()=>{
    if(stopping)return;
    stopping=true;
    emit({kind:'shutdown_signal',signal});
    void boundedShutdown(shutdown??(()=>{}),deadline)
      .catch(()=>emit({kind:'shutdown_unconfirmed',signal}))
      .finally(()=>{
        for(const name of signals)proc.removeListener(name,handlers[name]);
        proc.kill(proc.pid,signal);
      })
      .catch(()=>{proc.exitCode=1;});
  }]));
  for(const name of signals)proc.on(name,handlers[name]);
}

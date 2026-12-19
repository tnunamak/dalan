export const SHUTDOWN_INTAKE_STOPPED='shutdown_intake_stopped';

// Only track body intake, before admission. Do not destroy a shared HTTP socket.
export function createShutdownIntake() {
  let stopped=false;
  const pending=new Set();
  const refusal=()=>Object.assign(new Error('shutdown interrupted request body intake'),{code:SHUTDOWN_INTAKE_STOPPED});
  return {
    read(run) {
      if(stopped)return Promise.reject(refusal());
      let cancel;
      const cut=new Promise((_resolve,reject)=>{cancel=()=>reject(refusal());});
      pending.add(cancel);
      return Promise.race([cut,Promise.resolve().then(()=>{
        if(stopped)throw refusal();
        return run(()=>stopped);
      })]).finally(()=>pending.delete(cancel));
    },
    readBytes(req) {
      return this.read(async stopped=>{
        const chunks = []; let size = 0;
        // A stopped reader drops its next chunk without destroying a shared socket.
        for await (const chunk of req.iterator({destroyOnReturn:false})) {
          if(stopped())break;
          size += chunk.length;
          if (size > 1024 * 1024) { req.destroy();throw new Error('body too large'); }
          chunks.push(chunk);
        }
        return Buffer.concat(chunks);
      });
    },
    stop() {
      if(stopped)return;
      stopped=true;
      for(const cancel of pending)cancel();
    },
  };
}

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

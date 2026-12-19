// Prefer listen(0) and retain the listener, or retry the actual startup
// callback if a fixed issuer needs its port before binding. A port number
// alone is only a candidate, never a reservation against another process.
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';

// Read the actual port after a child server starts with PORT=0. Keep this at the test edge:
// callers that need a stable URL before startup must use a different setup.
export function portFromListeningBanner(output) {
  const match = /(?:^|\n)MCP listening on [^\r\n]+:(\d+)\r?\n/.exec(String(output));
  const port = match ? Number(match[1]) : null;
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

export const ephemeralRange = () => {
  try {
    const [low, high] = fs.readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8').trim().split(/\s+/).map(Number);
    if (Number.isInteger(low) && Number.isInteger(high)) return [low, high];
  } catch {}
  return [49152, 65535]; // IANA dynamic range, used by macOS
};

const bindable = port => new Promise(resolve => {
  const s = net.createServer();
  s.once('error', () => resolve(false));
  s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
});

// The no-callback form is for legacy/unbound test inputs. The callback form
// never opens a probe listener; only the actual bind can authorize a retry.
function retryStride(width) {
  if(width <= 3) return 1;
  let step = Math.max(2, Math.floor(width * (.25 + Math.random() * .5)));
  const gcd = (a,b) => { while(b) [a,b]=[b,a%b]; return a; };
  // Crossing the range instead of walking neighbors handles occupied blocks.
  // Coprime steps visit every candidate once even when the range is composite.
  while(gcd(step,width)!==1) step++;
  return step;
}

export async function reservedPort({ low = 20000, attempts = 200, start } = {}) {
  const high = Math.min(ephemeralRange()[0], 32768) - 1;
  const width = high - low + 1;
  if(width < 1) throw new Error(`no candidate port in ${low}-${high}`);
  const offset = Math.floor(Math.random() * width);
  const stride = retryStride(width);
  for (let i = 0; i < Math.min(attempts,width); i++) {
    const port = low + (offset+i*stride) % width;
    if (!start) {
      if(await bindable(port))return port;
      continue;
    }
    try { return { port, value: await start(port) }; }
    catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
  }
  throw new Error(`no free port in ${low}-${high}`);
}

export function listenErrorForFixture(stderr, port) {
  if(!Number.isInteger(port)||port<1||port>65535)return false;
  return new RegExp(`(?:^|\\n)(?:Error: )?listen EADDRINUSE: address already in use [^\\s]+:${port}(?:\\r?\\n|$)`).test(stderr);
}

// Resolve only from the child's actual listening banner. An exact bind
// diagnostic counts only on pre-readiness close, never on a timeout or from
// unrelated output. Keep draining child pipes on success.
export function fixtureListening(child, {port=0,timeout=15_000}={}) {
  return new Promise((resolve,reject) => {
    let output='',stderr='',settled=false;
    const stop = () => {
      if(child.exitCode!==null||child.signalCode!==null)return;
      try { child.kill('SIGKILL'); } catch { /* preserve the startup failure */ }
    };
    const finish=(error,actualPort)=>{
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      if(error){
        child.stdout.off('data',onOut);
        child.stderr.off('data',onErr);
        child.stdout.resume?.();
        child.stderr.resume?.();
        reject(error);
      }else resolve(actualPort);
    };
    const timer=setTimeout(()=>{
      stop();
      finish(new Error(`fixture startup timed out: ${stderr}`));
    },timeout);
    const onOut=chunk=>{
      if(settled)return;
      output+=String(chunk);
      const actual=portFromListeningBanner(output);
      if(actual===null)return;
      if(port&&actual!==port){
        stop();
        finish(new Error(`fixture bound ${actual}, expected ${port}`));
      }else finish(null,actual);
    };
    const onErr=chunk=>{if(!settled)stderr+=String(chunk);};
    const onError=error=>finish(error);
    child.stdout.on('data',onOut);
    child.stderr.on('data',onErr);
    child.once('error',onError);
    child.once('close',(code,signal)=>{
      child.off('error',onError);
      const error=new Error(`fixture exited ${code??signal} before listening: ${stderr}`);
      if(Number.isInteger(code)&&code>0&&listenErrorForFixture(stderr,port))error.code='EADDRINUSE';
      finish(error);
    });
  });
}

// In-process fixtures retain the kernel-assigned listener; no port handoff.
export async function listenFixtureLoopback(server) {
  const listening=once(server,'listening');
  server.listen(0,'127.0.0.1');
  await listening;
  return server.address().port;
}

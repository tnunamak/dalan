// Wait on a condition, not a clock: resolves as soon as check() holds, checked again on every event the sources emit,
// or after ms with check()'s last value. sources is a list of [emitter, event] pairs, for example a child's stdout 'data'
// and the child's 'exit'.
export function until(check, sources, ms) {
  return new Promise(resolve => {
    let timer = null;
    const finish = () => { clearTimeout(timer); for (const [source, event] of sources) source.off(event, poke); resolve(check()); };
    const poke = () => { if (check()) finish(); };
    for (const [source, event] of sources) source.on(event, poke);
    timer = setTimeout(finish, ms);
    poke();
  });
}

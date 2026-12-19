// Node treats out-of-range timers as near-immediate. Validate before scheduling.
const NODE_TIMER_MAX_MS=2147483647;
const decimal=value=>typeof value==='string' && value.length>0 && !/[^0-9]/.test(value) ? Number(value) : NaN;

export function parseSubmitTimeout(value) {
  const seconds=decimal(value);
  if(!Number.isSafeInteger(seconds)||seconds<1||seconds>3600)
    throw Object.assign(new Error('submit --timeout requires an integer from 1 to 3600 seconds'),{local_code:'invalid_submit_timeout'});
  return seconds;
}

export function intervalSetting(name,value,fallback,{min=1,zero='invalid'}={}) {
  if(value===undefined)return fallback;
  const ms=decimal(value);
  if(ms===0&&zero!=='invalid') return zero==='off'?0:fallback;
  if(!Number.isSafeInteger(ms)||ms<min||ms>NODE_TIMER_MAX_MS)
    throw Object.assign(new Error(`${name} must be ${zero==='off'?'0 (off) or ':zero==='default'?'0 (default) or ':''}an integer from ${min} to ${NODE_TIMER_MAX_MS} milliseconds`),
      {code:'invalid_interval_setting'});
  return ms;
}

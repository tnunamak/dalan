// Requester controls only narrow hand-over. They never enable the feature or
// select the initial worker; the existing bridge policy still owns admission.
const workerName = /^[a-z][a-z0-9_-]{0,31}$/;
export const assignmentAttemptsSchema = {
  type: 'object', additionalProperties: false,
  description: 'Optional requester restrictions on same-job hand-over. These do not enable the feature or select the initial worker.',
  properties: {
    pin: {type: 'string', pattern: workerName.source, description: 'Named worker pin; prevents hand-over. Select the initial worker separately.'},
    opt_out: {type: 'boolean', description: 'True prevents hand-over for this assignment.'},
    allow: {type: 'array', minItems: 1, maxItems: 100, uniqueItems: true, items: {type: 'string', pattern: workerName.source},
      description: 'The other workers that may get this job. With a named worker it is what lets the job move at all.'},
  },
};

export const INVALID_ATTEMPT_CONTROLS = 'invalid_attempt_controls';
const fix = 'omit assignment.attempts or provide only pin (a worker name), opt_out (a boolean) and allow (a list of worker names)';
function refusal(field, message) {
  return Object.assign(new Error(message), {code:INVALID_ATTEMPT_CONTROLS,local_code:INVALID_ATTEMPT_CONTROLS,
    verdict:'reject',reasons:[{code:INVALID_ATTEMPT_CONTROLS,field,message,fix}]});
}

export function validateAssignmentAttempts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype,null].includes(Object.getPrototypeOf(value)) ||
      Object.keys(value).some(key=>!Object.hasOwn(assignmentAttemptsSchema.properties,key)))
    throw refusal('assignment.attempts','assignment.attempts must be an object containing only pin, opt_out and allow');
  if (Object.hasOwn(value,'pin') && (typeof value.pin !== 'string' || !workerName.test(value.pin)))
    throw refusal('assignment.attempts.pin','assignment.attempts.pin must be a valid worker name');
  if (Object.hasOwn(value,'opt_out') && typeof value.opt_out !== 'boolean')
    throw refusal('assignment.attempts.opt_out','assignment.attempts.opt_out must be a boolean');
  if (Object.hasOwn(value,'allow')) {
    const names=value.allow;
    if (!Array.isArray(names) || !names.length || names.length>100 || names.some(name=>typeof name !== 'string' || !workerName.test(name)) || new Set(names).size!==names.length)
      throw refusal('assignment.attempts.allow','assignment.attempts.allow must be a list of different worker names');
    if (value.pin !== undefined || value.opt_out === true)
      throw refusal('assignment.attempts.allow','assignment.attempts.allow cannot be combined with pin or opt_out, which keep the job where it is');
  }
}

export function validateAssignmentAttemptControls(assignment) {
  if (assignment && Object.hasOwn(assignment,'attempts')) validateAssignmentAttempts(assignment.attempts);
}

// Consume only tokens recognized as options by the CLI parser. An option's
// value is not an option even when the string happens to have the same spelling.
export function applySubmitAttemptFlags(assignment, options) {
  const pins=options.filter(([arg])=>arg==='--attempt-pin');
  const optOut=options.filter(([arg])=>arg==='--attempt-opt-out');
  const also=options.filter(([arg])=>arg==='--also-worker');
  if (!pins.length && !optOut.length && !also.length) {
    validateAssignmentAttemptControls(assignment);
    return assignment;
  }
  if (Object.hasOwn(assignment,'attempts'))
    throw refusal('assignment.attempts','--attempt-pin, --attempt-opt-out and --also-worker cannot be combined with assignment.attempts');
  if (pins.length>1 || optOut.length>1)
    throw refusal('assignment.attempts','use --attempt-pin and --attempt-opt-out at most once each');
  const attempts={...(pins.length?{pin:pins[0][1]}:{}),...(optOut.length?{opt_out:true}:{}),
    ...(also.length?{allow:also.flatMap(([,names])=>names.split(','))}:{})};
  validateAssignmentAttempts(attempts);
  return {...assignment,attempts};
}

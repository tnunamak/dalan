// Requester controls only narrow hand-over. They never enable the feature or
// select the initial worker; the existing bridge policy still owns admission.
const workerName = /^[a-z][a-z0-9_-]{0,31}$/;
export const assignmentAttemptsSchema = {
  type: 'object', additionalProperties: false,
  description: 'Optional requester restrictions on same-job hand-over. These do not enable the feature or select the initial worker.',
  properties: {
    pin: {type: 'string', pattern: workerName.source, description: 'Named worker pin; prevents hand-over. Select the initial worker separately.'},
    opt_out: {type: 'boolean', description: 'True prevents hand-over for this assignment.'},
  },
};

export const INVALID_ATTEMPT_CONTROLS = 'invalid_attempt_controls';
const fix = 'omit assignment.attempts or provide only pin (a worker name) and opt_out (a boolean)';
function refusal(field, message) {
  return Object.assign(new Error(message), {code:INVALID_ATTEMPT_CONTROLS,local_code:INVALID_ATTEMPT_CONTROLS,
    verdict:'reject',reasons:[{code:INVALID_ATTEMPT_CONTROLS,field,message,fix}]});
}

export function validateAssignmentAttempts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype,null].includes(Object.getPrototypeOf(value)) ||
      Object.keys(value).some(key=>!Object.hasOwn(assignmentAttemptsSchema.properties,key)))
    throw refusal('assignment.attempts','assignment.attempts must be an object containing only pin and opt_out');
  if (Object.hasOwn(value,'pin') && (typeof value.pin !== 'string' || !workerName.test(value.pin)))
    throw refusal('assignment.attempts.pin','assignment.attempts.pin must be a valid worker name');
  if (Object.hasOwn(value,'opt_out') && typeof value.opt_out !== 'boolean')
    throw refusal('assignment.attempts.opt_out','assignment.attempts.opt_out must be a boolean');
}

export function validateAssignmentAttemptControls(assignment) {
  if (assignment && Object.hasOwn(assignment,'attempts')) validateAssignmentAttempts(assignment.attempts);
}

// Consume only tokens recognized as options by the CLI parser. An option's
// value is not an option even when the string happens to have the same spelling.
export function applySubmitAttemptFlags(assignment, options) {
  const pins=options.filter(([arg])=>arg==='--attempt-pin');
  const optOut=options.filter(([arg])=>arg==='--attempt-opt-out');
  if (!pins.length && !optOut.length) {
    validateAssignmentAttemptControls(assignment);
    return assignment;
  }
  if (Object.hasOwn(assignment,'attempts'))
    throw refusal('assignment.attempts','--attempt-pin and --attempt-opt-out cannot be combined with assignment.attempts');
  if (pins.length>1 || optOut.length>1)
    throw refusal('assignment.attempts','use --attempt-pin and --attempt-opt-out at most once each');
  const attempts={...(pins.length?{pin:pins[0][1]}:{}),...(optOut.length?{opt_out:true}:{})};
  validateAssignmentAttempts(attempts);
  return {...assignment,attempts};
}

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

export function validateAssignmentAttempts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key=>!Object.hasOwn(assignmentAttemptsSchema.properties,key)))
    throw new Error('assignment.attempts must be an object containing only pin and opt_out');
  if (Object.hasOwn(value,'pin') && (typeof value.pin !== 'string' || !workerName.test(value.pin)))
    throw new Error('assignment.attempts.pin must be a valid worker name');
  if (Object.hasOwn(value,'opt_out') && typeof value.opt_out !== 'boolean')
    throw new Error('assignment.attempts.opt_out must be a boolean');
}

export function applySubmitAttemptFlags(assignment,args) {
  const pinFlag='--attempt-pin', optFlag='--attempt-opt-out';
  const pinCount=args.filter(arg=>arg===pinFlag).length, optCount=args.filter(arg=>arg===optFlag).length;
  if (!pinCount && !optCount) {
    if (Object.hasOwn(assignment,'attempts')) validateAssignmentAttempts(assignment.attempts);
    return assignment;
  }
  if (Object.hasOwn(assignment,'attempts'))
    throw new Error('--attempt-pin and --attempt-opt-out cannot be combined with assignment.attempts');
  if (pinCount>1 || optCount>1) throw new Error('use --attempt-pin and --attempt-opt-out at most once each');
  const pin=pinCount ? args[args.indexOf(pinFlag)+1] : undefined;
  if (pinCount && (typeof pin !== 'string' || !workerName.test(pin))) throw new Error('--attempt-pin requires a valid worker name');
  return {...assignment,attempts:{...(pinCount?{pin}:{}),...(optCount?{opt_out:true}:{})}};
}

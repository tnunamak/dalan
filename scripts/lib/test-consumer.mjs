// Every job a bridge admits names who takes its result. Tests that are not about a specific reader name the owner.
// withConsumer(route, body) adds that name to a submit, submit-preview or submit-policy request body that has none.
export const TEST_CONSUMER = 'owner-digest';
const admission = /^\/submit(?:-preview|-policy)?(?:[?#]|$)/;
export function withConsumer(route, body) {
  if (!admission.test(String(route)) || !body || typeof body !== 'object' || Array.isArray(body) || body.consumer !== undefined) return body;
  return { ...body, consumer: TEST_CONSUMER };
}

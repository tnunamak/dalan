// The destination registry owns adapter-specific admission and routing; retain the existing API.
export { maxT3ThreadIdLength, parseDelivery, validT3ThreadId } from './destinations/index.mjs';

// Dry-run inspection must not quiet, reserve, or settle a durable T3 outbox row.
export function prepareOutboxAttempt({store,destination,item,row,shouldPause,notify}) {
  if(destination?.isDryRun?.()) return {state:'dry_run'};
  if(row) {
    const reason=destination.quietReason(row);
    if(reason) {
      store.quietDelivery(item.id,reason);
      notify(item.request_id);
      return {state:'quiet'};
    }
  }
  const argv=row?destination.argv(item,row):null;
  // Destination selection can await across the admin toggle.
  if(shouldPause()) return {state:'paused'};
  const started=store.startAttempt(item.id,argv);
  return started?{state:'started',started,argv}:{state:'unavailable'};
}

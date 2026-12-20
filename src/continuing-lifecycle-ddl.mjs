// The same code-owned statements are used for initial setup and lifecycle table rebuild.
export const CONTINUING_LIFECYCLE_DDL=Object.freeze([
  ['continuing_events_follow_lifecycle',Object.freeze({
    type:'trigger', continuing:true, drop:'DROP TRIGGER continuing_events_follow_lifecycle',
    create:`CREATE TRIGGER IF NOT EXISTS continuing_events_follow_lifecycle AFTER INSERT ON lifecycle_events BEGIN
      INSERT OR IGNORE INTO continuing_events(request_id,claim_id,epoch,kind,at,source,reason,lifecycle_id)
        VALUES(NEW.request_id,NEW.claim_id,NEW.epoch,NEW.type,NEW.at,NEW.source,
          CASE WHEN NEW.reason GLOB 'question:*:*' THEN substr(NEW.reason,1,160) END,NEW.id);
    END`,
  })],
  ['continuing_events_prune_lifecycle',Object.freeze({
    type:'trigger', continuing:true, drop:'DROP TRIGGER continuing_events_prune_lifecycle',
    create:`CREATE TRIGGER IF NOT EXISTS continuing_events_prune_lifecycle AFTER DELETE ON lifecycle_events BEGIN
      DELETE FROM continuing_events WHERE lifecycle_id=OLD.id;
    END`,
  })],
]);

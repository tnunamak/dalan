// These are bounded telemetry labels, never routing or authority inputs.
// Legacy destination labels come from the destination registration; the
// registry is read without loading any adapter.
import { legacyDestinationNotices } from './destinations/index.mjs';
const legacyNotices=legacyDestinationNotices();
const requesterRoutes=[...legacyNotices.map(notice=>notice.requesterRoute),'mcp','cli','unknown'];
const wakePaths=['subscription_event','poll_no_wake','unknown'];
const deliveryPaths=[...legacyNotices.map(notice=>notice.deliveryPath),'wait_or_inbox','durable_waiter'];
const noticeKinds=[...new Set(legacyNotices.flatMap(notice=>notice.kinds))];
const noticeDeliveryPath=new Map(legacyNotices.map(notice=>[notice.name,notice.deliveryPath]));
export const normalizeRequesterRoute=x=>requesterRoutes.slice(0,-1).includes(x)?x:null;
const route=x=>normalizeRequesterRoute(x)??'unknown';
const counts=labels=>Object.fromEntries(labels.map(label=>[label,0]));
function cohort(paths) {
  return {total:0,by_requester_route:counts(requesterRoutes),
    by_path:counts(paths),by_route_and_path:Object.fromEntries(requesterRoutes.map(r=>[r,counts(paths)]))};
}
function count(bucket,r,path) {
  bucket.total++;
  bucket.by_requester_route[r]++;
  bucket.by_path[path]++;
  bucket.by_route_and_path[r][path]++;
}

// Use one stable request ID for a submitted work item, including a routed
// order before acquisition. Its child never changes that cohort's timestamp.
export function routeShare(db,since,until) {
  const work=cohort(wakePaths), deliveries=cohort(deliveryPaths);
  const rows=db.prepare(`SELECT a.request_id, a.requester_route AS route, 0 AS pull
    FROM assignments a WHERE a.created_at>=? AND a.created_at<?
      AND NOT EXISTS (SELECT 1 FROM policy_work_orders p WHERE p.child_request_id=a.request_id)
    UNION ALL
    SELECT request_id, json_extract(options,'$.requesterRoute'), 1
      FROM policy_work_orders WHERE created_at>=? AND created_at<?`).all(since,until,since,until);
  // A named queue-head wake can be attached to a different submission, so use
  // the persisted event's named work, not the triggering notification row.
  // Only transport-accepted availability events are evidence of this path.
  const named=new Set(db.prepare(`SELECT DISTINCT json_extract(
      CASE WHEN json_valid(body) THEN body ELSE NULL END,'$.data.request_id') AS request_id
    FROM notifications
    WHERE kind='event' AND wake_kind IN ('submit','rewake') AND state='delivered'
      AND created_at>=? AND created_at<?`).all(since,until).map(x=>x.request_id));
  for (const item of rows) count(work,route(item.route),
    item.pull?'poll_no_wake':named.has(item.request_id)?'subscription_event':'unknown');
  let missing=0;
  // Reports form their own time cohort. The terminal outbox row was inserted
  // alongside the report; blocker rows carry bodies and aren't result traffic.
  // Retry counters/attempt IDs do not create deliveries. The first terminal
  // row per report is authoritative, matching Store.get's projection.
  const reports=db.prepare(`SELECT a.request_id,a.requester_route,r.receipt_id,
      p.request_id AS protocol,
      (SELECT n.kind FROM notifications n
        WHERE n.request_id=r.request_id AND n.kind IN (${noticeKinds.length?noticeKinds.map(()=>'?').join(','):'NULL'}) AND n.body IS NULL
        ORDER BY n.rowid LIMIT 1) AS notice_kind
    FROM reports r JOIN assignments a ON a.request_id=r.request_id
    LEFT JOIN protocol_jobs p ON p.request_id=r.request_id
    WHERE r.late=0 AND r.created_at>=? AND r.created_at<?`).all(...noticeKinds,since,until);
  const native=db.prepare(`SELECT DISTINCT d.delivery_id
    FROM durable_waiter_deliveries d
    JOIN protocol_events e ON e.request_id=d.job AND e.seq=d.event_seq
    WHERE d.job=? AND e.event_type='finished'
      AND json_extract(e.details,'$.receipt_id')=?`);
  for (const report of reports) {
    const r=route(report.requester_route);
    if(report.protocol) {
      const facts=native.all(report.request_id,report.receipt_id);
      for (const _ of facts) count(deliveries,r,'durable_waiter');
      if(!facts.length) missing++;
    } else if(report.notice_kind) {
      count(deliveries,r,noticeDeliveryPath.get(report.notice_kind)??'wait_or_inbox');
    } else missing++;
  }
  const {by_path:by_wake_path,by_route_and_path:by_route_and_wake,...workTotals}=work;
  const {by_path:by_delivery_path,by_route_and_path:by_route_and_delivery,...deliveryTotals}=deliveries;
  return {
    work:{...workTotals,by_wake_path,by_route_and_wake},
    result_deliveries:{...deliveryTotals,by_delivery_path,by_route_and_delivery,reports_without_delivery_evidence:missing},
  };
}

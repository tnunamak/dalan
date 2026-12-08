// Operator projection of persisted terminal delivery identities. A report or
// transport response establishes no host receipt. Expose neither content nor
// destination addresses, and do not load adapters or attempt delivery. The
// destination registry supplies the route and bound-ACK classification.
import { boundAckDestinations, destinationRouteKind } from './destinations/index.mjs';
const categories=()=>({receipt_observed:0,uncertain:0,evidence_missing:0});
const detailLimit=100;
const routeKind=destinationRouteKind;
const inList=values=>values.length?values.map(()=>'?').join(','):'NULL';

export function resultDeliveryMetrics(db,since,until) {
  // A legacy report has one terminal result obligation on the original route.
  // Deduplicate any repeated notification for it, but only accept an ACK bound
  // to an actual terminal notification and that exact report and destination.
  const ackDestinations=boundAckDestinations();
  const notificationKinds=[...new Set(ackDestinations.flatMap(destination=>destination.terminalNotificationKinds))];
  const adapterNames=ackDestinations.map(destination=>destination.name);
  const legacy=db.prepare(`SELECT r.request_id,r.receipt_id,r.created_at,a.delivery,n.id,n.state,n.attempts,
      ack.acknowledged_at
    FROM reports r JOIN assignments a USING(request_id)
    LEFT JOIN notifications n ON n.request_id=r.request_id AND n.kind IN (${inList(notificationKinds)}) AND n.body IS NULL AND n.created_at<=?
    LEFT JOIN legacy_result_acks ack ON ack.request_id=r.request_id AND ack.event_id=n.id
      AND ack.report_receipt_id=r.receipt_id AND ack.thread_id=a.thread_id AND ack.environment_id=a.environment_id
      AND a.delivery_adapter IN (${inList(adapterNames)})
    WHERE r.late=0 AND r.created_at BETWEEN ? AND ? AND a.status='finished'
      AND NOT EXISTS (SELECT 1 FROM protocol_jobs p WHERE p.request_id=r.request_id)
    ORDER BY r.request_id,n.id`).iterate(...notificationKinds,until,...adapterNames,since,until);
  const legacyWorks=new Map();
  for(const row of legacy) {
    const item=legacyWorks.get(row.request_id)??{
      work_id:row.request_id,event_id:row.receipt_id,route:routeKind(row.delivery,'legacy_unknown'),at:row.created_at,
      delivery_ids:[],state:'evidence_missing',evidence:'no_terminal_delivery_record',transport:[],
    };
    if(row.id!==null) {
      item.delivery_ids.push(row.id);
      item.transport.push({delivery_id:row.id,state:row.state,attempts:row.attempts});
      if(row.acknowledged_at!==null&&row.acknowledged_at<=until) {
        item.state='receipt_observed';
        item.evidence='bound_legacy_host_ack';
        item.receipt_delivery_id=row.id;
      } else if(item.state!=='receipt_observed') {
        item.state='uncertain';
        item.evidence='no_bound_legacy_host_ack';
      }
    }
    legacyWorks.set(row.request_id,item);
  }
  // Protocol waiters may represent distinct receivers even on the same route.
  // Use their durable delivery IDs, not attempts or repeat event observations.
  // Only finished result events, not questions, progress or cancellation.
  const native=db.prepare(`SELECT d.job,d.delivery_id,d.event_id,d.acknowledged_at,e.at,
      json_extract(p.settings,'$.destination') destination,t.state transport_state
    FROM protocol_events e JOIN durable_waiter_deliveries d ON d.job=e.request_id AND d.event_seq=e.seq
      AND d.event_id=e.request_id||':'||e.seq
    JOIN protocol_jobs p ON p.request_id=d.job
    LEFT JOIN protocol_delivery_attempts t ON t.delivery_id=d.delivery_id
    WHERE e.event_type='finished' AND e.at BETWEEN ? AND ?`).all(since,until)
    .map(row=>{
      const observed=row.acknowledged_at!==null&&row.acknowledged_at<=Date.parse(until);
      return {
        work_id:row.job,event_id:row.event_id,route:routeKind(row.destination,'protocol'),at:row.at,
        delivery_ids:[row.delivery_id],state:observed?'receipt_observed':'uncertain',
        evidence:observed?'bound_durable_ack':'no_bound_durable_ack',
        ...(observed?{receipt_delivery_id:row.delivery_id}:{}),
        transport:[{delivery_id:row.delivery_id,state:row.transport_state??'pending'}],
      };
    });
  const rows=[...legacyWorks.values(),...native];
  const counts=categories(), by_route={};
  for(const item of rows) {
    counts[item.state]++;
    (by_route[item.route]??=categories())[item.state]++;
  }
  rows.sort((a,b)=>Number(a.state==='receipt_observed')-Number(b.state==='receipt_observed')||
    a.at.localeCompare(b.at)||a.work_id.localeCompare(b.work_id)||(a.delivery_ids[0]??'').localeCompare(b.delivery_ids[0]??''));
  return {n:rows.length,counts,by_route,detail_limit:detailLimit,rows_omitted:Math.max(0,rows.length-detailLimit),rows:rows.slice(0,detailLimit)};
}

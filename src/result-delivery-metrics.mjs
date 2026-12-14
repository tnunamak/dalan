// Operator projection of persisted terminal delivery identities. A report or
// transport response establishes no host receipt. Expose neither content nor
// destination addresses, and do not load adapters or attempt delivery. The
// destination registry supplies the route and bound-ACK classification.
import { boundAckDestinations, destinationRouteKind } from './destinations/index.mjs';
const categories=()=>({receipt_observed:0,uncertain:0,evidence_missing:0});
const detailLimit=100;
const routeKind=destinationRouteKind;
const inList=values=>values.length?values.map(()=>'?').join(','):'NULL';

// The built-in protocol owner inbox is an internal read surface, not a remote
// push destination. A job contributes once, not once per waiter or attempt.
// Bind the finished fact to the retained report; don't reconstruct old routes
// from the assignment's legacy delivery column, reads or an unrelated ACK.
function protocolPullOnlyReturns(db,since,until) {
  return db.prepare(`SELECT count(*) n
    FROM reports r JOIN assignments a USING(request_id) JOIN protocol_jobs p USING(request_id)
    WHERE r.late=0 AND a.status='finished' AND r.created_at BETWEEN ? AND ?
      AND r.receipt_id IS NOT NULL AND r.receipt_id<>''
      AND CASE WHEN json_valid(p.settings) THEN json_extract(p.settings,'$.destination') END='owner-inbox'
      AND EXISTS (
        SELECT 1 FROM protocol_events e WHERE e.request_id=r.request_id
          AND e.event_type='finished' AND e.state='finished' AND e.at BETWEEN r.created_at AND ?
          AND CASE WHEN json_valid(e.details) THEN json_extract(e.details,'$.receipt_id') END=r.receipt_id
      )`).get(since,until,until).n;
}

export function resultDeliveryMetrics(db,since,until) {
  // A legacy report has one terminal result obligation on the original route.
  // Deduplicate any repeated notification for it, but only accept an ACK bound
  // to an actual terminal notification and that exact report and destination.
  const ackDestinations=boundAckDestinations();
  const notificationKinds=[...new Set(ackDestinations.flatMap(destination=>destination.terminalNotificationKinds))];
  const adapterNames=ackDestinations.map(destination=>destination.name);
  const legacy=db.prepare(`SELECT r.request_id,r.receipt_id,r.created_at,a.delivery,n.id,n.state,n.attempts,
      n.attempt_started_at,n.last_reconciled_at,n.terminal_at,ack.acknowledged_at
    FROM reports r JOIN assignments a USING(request_id)
    LEFT JOIN notifications n ON n.request_id=r.request_id AND n.kind IN (${inList(notificationKinds)}) AND n.body IS NULL AND n.created_at<=?
    LEFT JOIN legacy_result_acks ack ON ack.request_id=r.request_id AND ack.event_id=n.id
      AND ack.report_receipt_id=r.receipt_id AND ack.thread_id=a.thread_id AND ack.environment_id=a.environment_id
      AND a.delivery_adapter IN (${inList(adapterNames)})
    WHERE r.late=0 AND r.created_at BETWEEN ? AND ? AND a.status='finished'
      AND NOT EXISTS (SELECT 1 FROM protocol_jobs p WHERE p.request_id=r.request_id)
    ORDER BY r.request_id,n.id`).iterate(...notificationKinds,until,...adapterNames,since,until);
  const legacyWorks=new Map();
  let legacyPullOnly=0;
  for(const row of legacy) {
    const prior=legacyWorks.get(row.request_id);
    if(!prior && row.delivery==='none') legacyPullOnly++;
    const item=prior??{
      work_id:row.request_id,event_id:row.receipt_id,route:routeKind(row.delivery,'legacy_unknown'),at:row.created_at,
      delivery_ids:[],state:'evidence_missing',evidence:'no_terminal_delivery_record',transport:[],
    };
    if(row.id!==null) {
      item.delivery_ids.push(row.id);
      // The notification row is overwritten. A future attempt or transition can
      // hide its prior state; only expose counts and states with cutoff evidence.
      const attemptKnown=row.attempts===0||row.attempt_started_at!==null&&row.attempt_started_at<=until;
      const savedStateAt=row.last_reconciled_at??row.terminal_at;
      const stateKnown=attemptKnown&&!(row.terminal_at>until)&&!(row.last_reconciled_at>until)&&
        (savedStateAt!==null&&(!row.attempt_started_at||savedStateAt>=row.attempt_started_at)||
          row.state==='sending'&&row.attempt_started_at!==null||
          row.state==='pending'&&row.attempts===0&&!row.attempt_started_at);
      item.transport.push({delivery_id:row.id,state:stateKnown?row.state:null,attempts:attemptKnown?row.attempts:null,
        ...(stateKnown?{}:{unknown_reason:'no transport state recorded at the report cutoff'})});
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
      json_extract(p.settings,'$.destination') destination
    FROM protocol_events e JOIN durable_waiter_deliveries d ON d.job=e.request_id AND d.event_seq=e.seq
      AND d.event_id=e.request_id||':'||e.seq
    JOIN protocol_jobs p ON p.request_id=d.job
    WHERE e.event_type='finished' AND e.at BETWEEN ? AND ?`).all(since,until)
    .map(row=>{
      const observed=row.acknowledged_at!==null&&row.acknowledged_at<=Date.parse(until);
      return {
        work_id:row.job,event_id:row.event_id,route:routeKind(row.destination,'protocol'),at:row.at,
        delivery_ids:[row.delivery_id],state:observed?'receipt_observed':'uncertain',
        evidence:observed?'bound_durable_ack':'no_bound_durable_ack',
        ...(observed?{receipt_delivery_id:row.delivery_id}:{}),
        transport:[{delivery_id:row.delivery_id,state:null,unknown_reason:'protocol attempt state has no as-of timestamp'}],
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
  const protocolPullOnly=protocolPullOnlyReturns(db,since,until);
  const pull_only_returns={n:legacyPullOnly+protocolPullOnly,legacy:legacyPullOnly,protocol:protocolPullOnly};
  return {n:rows.length,counts,by_route,detail_limit:detailLimit,rows_omitted:Math.max(0,rows.length-detailLimit),
    rows:rows.slice(0,detailLimit),pull_only_returns};
}

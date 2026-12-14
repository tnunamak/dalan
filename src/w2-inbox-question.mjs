import {createHash} from 'node:crypto';

const MAX_PAGE=64;
const NAT=value=>Number.isSafeInteger(value)&&value>=0;
const pageLimit=value=>Number.isSafeInteger(value)&&value>=1&&value<=MAX_PAGE;
const pageWitness=value=>typeof value==='string'&&/^[0-9a-f]{64}$/u.test(value);

// The page witness still binds the freshly recomputed page. The stored acknowledgement
// commits the echoed tuple as well, so historical replay needs no read of potentially pruned rows.
const acknowledgementWitness=({position,through,limit,witness})=>
  'w2-ack-v1:'+createHash('sha256').update(JSON.stringify([position,through,limit,witness])).digest('hex');
const key=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(value);

export function migrateW2InboxPositions(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS w2_inbox_positions(
    owner_ref TEXT NOT NULL, installation_ref TEXT NOT NULL, stream_ref TEXT NOT NULL, filter TEXT NOT NULL,
    after_seq INTEGER NOT NULL CHECK(after_seq>=0), last_witness TEXT,
    request_id TEXT REFERENCES w2_return_binding(request_id) ON DELETE CASCADE,
    PRIMARY KEY(owner_ref,installation_ref,stream_ref,filter));`);
  // No detached position can acquire an assignment binding on upgrade.
  if(!db.prepare("SELECT 1 FROM pragma_table_info('w2_inbox_positions') WHERE name='request_id'").get())
    db.exec('ALTER TABLE w2_inbox_positions ADD COLUMN request_id TEXT REFERENCES w2_return_binding(request_id) ON DELETE CASCADE');
}

/**
 * Detached Store component. The caller must provide exact current authentication and authoritative owner-filtered
 * monotonic events. No transport, parked execution, authority release, or setup side effects are performed here.
 */
export function createW2InboxPositions({db,authorize,readRows}) {
  const lookup=db.prepare('SELECT after_seq,last_witness FROM w2_inbox_positions WHERE owner_ref=? AND installation_ref=? AND stream_ref=? AND filter=? AND request_id IS ?');
  function binding(scope) {
    const fields=[scope?.owner,scope?.installation,scope?.stream,scope?.filter??'*',scope?.requestId??null];
    if(!fields.slice(0,3).every(key)||!(fields[3]==='*'||key(fields[3]))||(fields[4]!==null&&typeof fields[4]!=='string')||authorize(scope)!==true)
      throw new Error('w2_inbox_not_authorized');
    return fields;
  }
  function view(scope,fields,row,limit) {
    if(!pageLimit(limit))throw new Error('w2_inbox_invalid_limit');
    const start=row?.after_seq??0;
    const all=readRows(scope,{after:start,limit:limit+1});
    if(!Array.isArray(all)||all.length>limit+1)throw new Error('w2_inbox_bad_source');
    let seq=start;
    for(const item of all) {
      if(!NAT(item?.sequence)||item.sequence<=seq||!key(item.kind)||!key(item.eventId)||
        (item.visible!==undefined&&typeof item.visible!=='boolean')||(item.gap!==undefined&&(!key(item.gap)||item.visible!==false))||
        (item.requestId!==undefined&&typeof item.requestId!=='string')||
        (item.held!==undefined&&(!key(item.held)||item.visible!==false||item.gap!==undefined)))
        throw new Error('w2_inbox_bad_source');
      seq=item.sequence;
    }
    // A held event ends the page just before it: the position can never pass it, and its entry is part of the witness,
    // so an acknowledgement cannot skip it. Once its hold clears, the next read shows the event in order.
    const heldAt=all.slice(0,limit).findIndex(r=>r.held), held=heldAt<0?null:all[heldAt];
    const rows=all.slice(0,heldAt<0?limit:heldAt), through=rows.at(-1)?.sequence??start;
    const witness=createHash('sha256').update(JSON.stringify([fields,start,limit,
      rows.map(({sequence,kind,eventId,visible,gap})=>[sequence,kind,eventId,visible!==false,...(gap?[gap]:[])]),
      ...(held?[['held',held.sequence,held.eventId,held.held]]:[])])).digest('hex');
    // An event the owner feed cannot project is passed over, never delivered; the page says why.
    // The reason is recomputed from the retained source row, so it survives a restart with that row.
    // A typed gap is never skipped silently either: it is listed beside the events with its own reason.
    const gaps=rows.filter(r=>r.gap).map(({sequence,eventId,gap,requestId})=>({sequence,eventId,reason:gap,...(requestId?{requestId}:{})}));
    return {position:start,through,limit,witness,hasMore:all.length>limit||held!==null,
      skipped:rows.filter(r=>r.visible===false&&!r.gap).map(({sequence})=>({sequence,reason:'w2_inbox_unprojectable_event'})),
      events:rows.filter(r=>r.visible!==false&&(fields[3]==='*'||r.kind===fields[3])).map(({sequence,kind,eventId,requestId})=>({sequence,kind,eventId,...(requestId?{requestId}:{})})),
      ...(gaps.length?{gaps}:{}),
      ...(held?{held:[{request_id:held.requestId,reason:held.held}]}:{})};
  }
  return {
    read(scope,{limit=MAX_PAGE}={}) {
      const fields=binding(scope);
      return view(scope,fields,lookup.get(...fields),limit);
    },
    acknowledge(scope,receipt) {
      if(!db.isTransaction)throw new Error('w2_transaction_required');
      const fields=binding(scope), row=lookup.get(...fields);
      if(!receipt||!NAT(receipt.position)||!NAT(receipt.through)||receipt.through<receipt.position||
        !pageWitness(receipt.witness))throw new Error('w2_inbox_invalid_receipt');
      if(!pageLimit(receipt.limit))throw new Error('w2_inbox_invalid_limit');
      if(row?.after_seq===receipt.through) {
        if(row.last_witness===acknowledgementWitness(receipt))return {position:row.after_seq,replayed:true};
        // Never upgrade a bare predecessor witness by trusting the caller's echoed start or limit.
        // A fresh read starts at the preserved position and must earn its own acknowledgement.
        if(receipt.position<receipt.through&&row.last_witness===receipt.witness)
          throw new Error('w2_inbox_replay_requires_fresh_read');
      }
      if(receipt.position!==(row?.after_seq??0))throw new Error('w2_inbox_position_changed');
      const current=view(scope,fields,row,receipt.limit);
      if(current.through!==receipt.through||current.witness!==receipt.witness)throw new Error('w2_inbox_snapshot_changed');
      if(current.through!==current.position) {
        const changed=db.prepare(`
        INSERT INTO w2_inbox_positions(owner_ref,installation_ref,stream_ref,filter,request_id,after_seq,last_witness) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(owner_ref,installation_ref,stream_ref,filter) DO UPDATE
          SET after_seq=excluded.after_seq,last_witness=excluded.last_witness
        WHERE w2_inbox_positions.request_id IS excluded.request_id
        `).run(...fields,current.through,acknowledgementWitness(current));
        if(changed.changes!==1)throw new Error('w2_inbox_position_changed');
      }
      return {position:current.through,replayed:false};
    },
  };
}

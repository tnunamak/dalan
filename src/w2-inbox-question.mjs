import {createHash} from 'node:crypto';

const MAX_PAGE=64;
const NAT=value=>Number.isSafeInteger(value)&&value>=0;
const key=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(value);

export function migrateW2InboxPositions(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS w2_inbox_positions(
    owner_ref TEXT NOT NULL, installation_ref TEXT NOT NULL, stream_ref TEXT NOT NULL, filter TEXT NOT NULL,
    after_seq INTEGER NOT NULL CHECK(after_seq>=0), last_witness TEXT,
    PRIMARY KEY(owner_ref,installation_ref,stream_ref,filter));`);
}

/**
 * Detached Store component. The caller must provide exact current authentication and authoritative owner-filtered
 * monotonic events. No transport, parked execution, authority release, or setup side effects are performed here.
 */
export function createW2InboxPositions({db,authorize,readRows}) {
  const lookup=db.prepare('SELECT after_seq,last_witness FROM w2_inbox_positions WHERE owner_ref=? AND installation_ref=? AND stream_ref=? AND filter=?');
  function binding(scope) {
    const fields=[scope?.owner,scope?.installation,scope?.stream,scope?.filter??'*'];
    if(!fields.slice(0,3).every(key)||!(fields[3]==='*'||key(fields[3]))||authorize(scope)!==true)
      throw new Error('w2_inbox_not_authorized');
    return fields;
  }
  function view(scope,fields,row,limit) {
    if(!Number.isSafeInteger(limit)||limit<1||limit>MAX_PAGE)throw new Error('w2_inbox_invalid_limit');
    const start=row?.after_seq??0;
    const all=readRows(scope,{after:start,limit:limit+1});
    if(!Array.isArray(all)||all.length>limit+1)throw new Error('w2_inbox_bad_source');
    let seq=start;
    for(const item of all) {
      if(!NAT(item?.sequence)||item.sequence<=seq||!key(item.kind)||!key(item.eventId))
        throw new Error('w2_inbox_bad_source');
      seq=item.sequence;
    }
    const rows=all.slice(0,limit), through=rows.at(-1)?.sequence??start;
    const witness=createHash('sha256').update(JSON.stringify([fields,start,limit,
      rows.map(({sequence,kind,eventId})=>[sequence,kind,eventId])])).digest('hex');
    return {position:start,through,limit,witness,hasMore:all.length>limit,
      events:rows.filter(r=>fields[3]==='*'||r.kind===fields[3]).map(({sequence,kind,eventId})=>({sequence,kind,eventId}))};
  }
  return {
    read(scope,{limit=MAX_PAGE}={}) {
      const fields=binding(scope);
      return view(scope,fields,lookup.get(...fields),limit);
    },
    acknowledge(scope,receipt) {
      if(!db.isTransaction)throw new Error('w2_transaction_required');
      const fields=binding(scope), row=lookup.get(...fields);
      if(!receipt||!NAT(receipt.position)||!NAT(receipt.through)||
        !/^[0-9a-f]{64}$/.test(receipt.witness??''))throw new Error('w2_inbox_invalid_receipt');
      if(row?.after_seq===receipt.through&&row.last_witness===receipt.witness)
        return {position:row.after_seq,replayed:true};
      if(receipt.position!==(row?.after_seq??0))throw new Error('w2_inbox_position_changed');
      const current=view(scope,fields,row,receipt.limit);
      if(current.through!==receipt.through||current.witness!==receipt.witness)throw new Error('w2_inbox_snapshot_changed');
      if(current.through!==current.position)db.prepare(`
        INSERT INTO w2_inbox_positions VALUES(?,?,?,?,?,?)
        ON CONFLICT(owner_ref,installation_ref,stream_ref,filter) DO UPDATE
          SET after_seq=excluded.after_seq,last_witness=excluded.last_witness
      `).run(...fields,current.through,current.witness);
      return {position:current.through,replayed:false};
    },
  };
}

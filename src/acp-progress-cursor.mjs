import {createHash} from 'node:crypto';

const cap=32, maxNoteBytes=16384;
const rowId=value=>typeof value==='string'&&/^[1-9][0-9]{0,18}$/.test(value);
const compare=(a,b)=>a.length-b.length||(a<b?-1:a>b?1:0);
function boundedText(value) {
  if(value.length<=maxNoteBytes&&Buffer.byteLength(value)<=maxNoteBytes)return value;
  const bytes=Buffer.from(value.slice(0,maxNoteBytes));
  if(bytes.length<=maxNoteBytes)return bytes.toString('utf8');
  let end=maxNoteBytes;
  while(end>0&&(bytes[end]&0xc0)===0x80)end--;
  return bytes.subarray(0,end).toString('utf8');
}
function rowView(row, id) {
  const note=boundedText(row.note);
  const exact=[note,typeof row.created_at==='string'?row.created_at.slice(0,128):null,
    typeof row.kind==='string'?row.kind.slice(0,32):null,typeof row.message_id==='string'?row.message_id.slice(0,128):null];
  return {note,id,digest:createHash('sha256').update(JSON.stringify(exact)).digest('hex'),
    clipped:row.note_truncated===true||note!==row.note};
}
const remembered=pending=>Array.isArray(pending.progress_fallback)?pending.progress_fallback.slice(-cap)
  .filter(digest=>typeof digest==='string'&&/^[0-9a-f]{64}$/.test(digest)):[];

function ownerWindow(pending,row) {
  if(!pending||typeof pending.rid!=='string'||row?.request_id!==pending.rid||!Array.isArray(row.progress))return null;
  const notes=row.progress.slice(-cap),ids=row.progress_history?.row_ids;
  if(notes.some(note=>typeof note?.note!=='string'))return null;
  if(ids!==undefined&&(!Array.isArray(ids)||ids.length!==row.progress.length||ids.length>cap||
    !ids.every((id,i)=>rowId(id)&&(i===0||compare(ids[i-1],id)<0))))return null;
  return {notes,ids};
}

// A recent-only view cannot prove continuity when the last delivered note is
// older than its first row. Announce the limit rather than claiming full relay.
export function mayOmitAcpProgress(pending,row) {
  const window=ownerWindow(pending,row);
  if(!window||row.progress_history?.has_more!==true)return false;
  // A legacy window can say it is incomplete, but it cannot locate our
  // high-water. Keep the warning and identity tracking separate.
  if(window.ids===undefined)return true;
  return window.ids.length>0&&
    (!rowId(pending.progress_row_id)||compare(pending.progress_row_id,window.ids[0])<0);
}

export function formatAcpProgress(item) {
  return item.note+(item.clipped?'\n[Progress note clipped.]':'')+'\n\n';
}

// The owner response must belong to the pending job. Decimal row ids preserve
// SQLite's full integer precision. Older replies lack an id: the only safe
// bounded fallback is the overlap of notes this adapter actually displayed.
export function planAcpProgress(pending,row) {
  const window=ownerWindow(pending,row);
  if(!window)return [];
  const {notes,ids}=window;
  let items=notes.map((note,i)=>rowView(note,ids?.[i]));
  if(ids!==undefined&&rowId(pending.progress_row_id)) {
    items=items.filter(item=>compare(item.id,pending.progress_row_id)>0);
    if(!pending.progress_legacy_observed)return items;
  }
  const previous=remembered(pending);
  for(let n=Math.min(previous.length,items.length);n>0;n--) {
    if(previous.slice(-n).every((digest,i)=>items[i].digest===digest))return items.slice(n);
  }
  return items;
}

export function acknowledgeAcpProgress(pending,item) {
  if(rowId(item.id)&&(!rowId(pending.progress_row_id)||compare(item.id,pending.progress_row_id)>0))pending.progress_row_id=item.id;
  if(item.id===undefined)pending.progress_legacy_observed=true;
  else delete pending.progress_legacy_observed;
  pending.progress_fallback=[...remembered(pending),item.digest].slice(-cap);
  delete pending.progress_count;
}

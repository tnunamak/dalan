// The sends that the bridge is working on now, by request ID. A failed send may say "no job exists" only when no other send of
// the same ID is still at work, because that one can store the job afterwards. A send whose body is not read yet has no ID, so it
// counts for every ID.
export function createSendsInPreparation() {
  const open=new Set();
  return {begin() {
    const send={id:null,known:false};open.add(send);
    return {
      names(id) {send.known=true;send.id=typeof id==='string'?id:null;},
      only:()=>![...open].some(other=>other!==send&&(!other.known||other.id===send.id)),
      end() {open.delete(send);},
    };
  }};
}

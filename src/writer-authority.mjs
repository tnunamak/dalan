let guard=null;
export function bindWriterAuthority(assertWrite) { guard=assertWrite; }
export function assertManagedWriter() {
  if(guard) return guard();
  if(process.env.DALAN_WRITER_ROOT) throw new Error('managed writer authority was not bound');
}

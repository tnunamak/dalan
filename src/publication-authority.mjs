// D10: who may publish a worker's result. The owner's install file (materialize.json) can narrow publication, but the
// authority itself is the work's relationship: its current publish grant, read from the bridge at each effect. A missing,
// ended or non-covering grant means no push and no draft PR. The patch and its evidence are kept either way.
export const publishEntry = /^(?:org:[A-Za-z0-9][A-Za-z0-9_.-]*|repo:[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*)$/;

export function parsePublishGrant(value) {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > 64 || !value.every(entry => typeof entry === 'string' && publishEntry.test(entry))) {
    throw new Error('invalid grant: expected up to 64 org: or repo: entries, or null to withdraw');
  }
  return value.length ? [...new Set(value)] : null;
}

// authority is the bridge's current answer for the job: {relationship_id, ended, publish_grant} or null.
export function workGrantProblem(authority, repo) {
  if (['attachment_standing_publication_forbidden','attachment_lineage_unverified'].includes(authority?.publish_restriction)) return authority.publish_restriction;
  if (!authority?.relationship_id) return 'no_work_grant';
  if (authority.ended) return 'relationship_ended';
  const [org] = String(repo).toLowerCase().split('/');
  const covered = Array.isArray(authority.publish_grant) &&
    authority.publish_grant.some(entry => ['org:' + org, 'repo:' + String(repo).toLowerCase()].includes(entry.toLowerCase()));
  return covered ? null : 'no_work_grant';
}


// Additive W3 qualification model. Legacy publication is deliberately not wired here.
// Even a qualified fixture returns no authority, transport, credential or effect handle.
export function assessOfflinePublicationRoute(input){
  const q=input?.qualification,g=input?.current_grant,expected=input?.expected,now=input?.now_ms;
  const retained=input?.receipt;
  const prior_receipt=retained&&typeof retained.id==='string'&&typeof retained.state==='string'
    ?Object.freeze({id:retained.id,state:retained.state}):null;
  const result=(state,code)=>Object.freeze({state,code,authorized_to_publish:false,prior_receipt});
  if(input?.simulation_only!==true||input.enabled!==true)return result('patch-only','disabled_or_not_fixture');
  if(!expected||!Number.isSafeInteger(now)||now<0||!Number.isSafeInteger(expected.route_version)||expected.route_version<1||
     !Number.isSafeInteger(expected.credential_epoch)||expected.credential_epoch<1||
     ![expected.route,expected.namespace,expected.principal].every(v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(v))||
     ![expected.binding_sha256,expected.policy_sha256].every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v))||
     expected.transport_class!=='inert-fixture/v1'||!['branch','draft'].includes(expected.operation))
    return result('patch-only','fixture_binding_invalid');
  const binds=value=>['route','route_version','namespace','principal','credential_epoch','transport_class',
    'binding_sha256','policy_sha256','operation'].every(name=>value?.[name]===expected[name]);
  const live=value=>Number.isSafeInteger(value)&&value>now;
  if(!binds(q)||q.identity!=='independent-route-qualification'||q.served_version!==expected.route_version||
     !live(q.expires_ms)||q.old_credential_rejected!==true||q.fork_supported!==true||q.object_format!=='sha1'||
     q.rollback_proved!==true||q.readback_proved!==true)return result('patch-only','qualification_not_exact');
  if(!binds(g)||g.live!==true||g.owner_selected!==true||!live(g.expires_ms))
    return result('patch-only','current_work_grant_unverified');
  if(['w2','w4','w5'].some(seam=>input.seams?.[seam]!=='qualified-fixture'))
    return result('patch-only','sibling_facts_unqualified');
  if(expected.operation==='draft'&&(q.e6_policy_enabled!==true||g.e6_intent_selected!==true))
    return result('patch-only','draft_not_separately_enabled');
  return result('simulation-ready','exact_inert_fixture');
}

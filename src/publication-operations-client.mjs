// The caller's side of the publication ledger (v3 W3.3). `post(route, payload, {signal})` is the caller's own owner-authenticated
// request function; the ledger itself lives in the bridge's Store, so every call here is one request, never a shared database handle.
export function publicationLedgerOver(post,{sealedPatchBinding=false}={}) {
  return {
    sealedPatchBinding,
    reserve: ({ request_id, stage, repo, fields, binding, link, sealed_patch_sha256 }, options) => post('/publication/reserve', { id: request_id, stage, repo, fields, ...(binding ? { binding } : {}), ...(link ? { link } : {}), ...(sealedPatchBinding&&sealed_patch_sha256?{sealed_patch_sha256}:{}) }, options),
    peek: (payload, options) => post('/publication/peek', payload, options),
    check: (payload, options) => post('/publication/check', payload, options),
    settle: (payload, options) => post('/publication/settle', payload, options),
    observe: (payload, options) => post('/publication/observe', payload, options),
    complete: (payload, options) => post('/publication/complete', payload, options),
  };
}

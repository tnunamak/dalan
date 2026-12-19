// Free space below which the bridge refuses to prepare a workspace. Doctor reuses it as the point where disk is named a blocker.
export const MIN_FREE_BYTES_DEFAULT=30*2**30;

export function diskFloorBytes(raw) {
  if(raw===undefined)return MIN_FREE_BYTES_DEFAULT;
  const bytes=typeof raw==='string'&&raw.length>0&&!/[^0-9]/.test(raw)?Number(raw):NaN;
  if(!Number.isSafeInteger(bytes)||bytes<0)
    throw Object.assign(new Error('DALAN_MIN_FREE_BYTES must be a nonnegative integer number of bytes'),{code:'invalid_disk_floor'});
  return bytes;
}

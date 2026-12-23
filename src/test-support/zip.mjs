// A zip with one file, stored (method 0) or deflated (method 8).
import { crc32, deflateRawSync } from 'node:zlib';

export const zipOf=(name,data,method)=>{
  const body=method===8?deflateRawSync(data):data, nameBytes=Buffer.from(name), crc=crc32(data);
  const local=Buffer.alloc(30); local.writeUInt32LE(0x04034b50,0); local.writeUInt16LE(20,4); local.writeUInt16LE(method,8);
  local.writeUInt32LE(crc,14); local.writeUInt32LE(body.length,18); local.writeUInt32LE(data.length,22); local.writeUInt16LE(nameBytes.length,26);
  const central=Buffer.alloc(46); central.writeUInt32LE(0x02014b50,0); central.writeUInt16LE(20,4); central.writeUInt16LE(20,6); central.writeUInt16LE(method,10);
  central.writeUInt32LE(crc,16); central.writeUInt32LE(body.length,20); central.writeUInt32LE(data.length,24); central.writeUInt16LE(nameBytes.length,28);
  const localPart=Buffer.concat([local,nameBytes,body]), centralPart=Buffer.concat([central,nameBytes]);
  const end=Buffer.alloc(22); end.writeUInt32LE(0x06054b50,0); end.writeUInt16LE(1,8); end.writeUInt16LE(1,10);
  end.writeUInt32LE(centralPart.length,12); end.writeUInt32LE(localPart.length,16);
  return Buffer.concat([localPart,centralPart,end]);
};

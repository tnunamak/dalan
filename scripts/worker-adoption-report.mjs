import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {collectReleaseAdoption} from '../src/worker-adoption-report.mjs';
const [snapshot,day,observations]=process.argv.slice(2);
if(!snapshot||!day||process.argv.length>5)throw Error('usage: node scripts/worker-adoption-report.mjs OWNER_DB_SNAPSHOT YYYY-MM-DD [HANDOFF_OBSERVATIONS.json]');
const handoffs=observations?JSON.parse(readFileSync(observations,'utf8')):[];
if(!Array.isArray(handoffs))throw Error('handoff observations must be an array');
const db=new DatabaseSync(snapshot,{readOnly:true});
try{console.log(JSON.stringify(collectReleaseAdoption(db,{day,now:Date.now(),handoffs}),null,2));}
finally{db.close();}

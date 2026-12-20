import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {checkShippedT3Facade} from './check-release-route-claims.mjs';

test('both shipped T3 qualification records pin the shipped facade bytes', () => {
  assert.deepEqual(checkShippedT3Facade(), []);
});

test('package metadata permits publication and identifies its repository',()=>{
  const root=path.resolve(new URL('..',import.meta.url).pathname);
  const pkg=JSON.parse(fs.readFileSync(path.join(root,'package.json')));
  assert.notEqual(pkg.private,true);
  assert.equal(pkg.repository.url,'git+https://github.com/tnunamak/dalan.git');
});

const clients = [
  ['Claude Code', 'clients/claude-code.md', 'dalan-mcp-test.mjs'],
  ['Codex CLI', 'clients/codex-cli.md', 'requester-client-test.mjs'],
  ['Gemini CLI', 'clients/gemini-cli.md', 'requester-client-test.mjs'],
  ['Cursor', 'clients/cursor.md', 'requester-client-test.mjs'],
  ['VS Code Copilot', 'clients/vscode-copilot.md', 'requester-client-test.mjs'],
  ['Claude Desktop', 'clients/claude-desktop.md', 'requester-client-test.mjs'],
  ['Zed', 'clients/zed.md', 'requester-client-test.mjs'],
  ['Windsurf', 'clients/windsurf.md', 'requester-client-test.mjs'],
  ['OpenCode', 'clients/opencode.md', 'requester-client-test.mjs'],
  ['Generic MCP stdio', 'local-agent-mcp.md', 'dalan-mcp-test.mjs'],
];
const header='| Client | Documented configuration | Isolated Dalan fixture | Installed path |';
const divider='| --- | --- | --- | --- |';
const digest=/^[a-f0-9]{64}$/;
const opaqueRef=/^[A-Za-z0-9][A-Za-z0-9_.-]{2,119}$/;
const version=/^\d+\.\d+(?:\.\d+){0,2}(?:[-+][A-Za-z0-9.-]+)?$/;
const linkUrl = cell => /\]\(([^)]+)\)$/.exec(cell)?.[1];
const packageLine = value => 'Dalan package under review: '+String.fromCharCode(96)+value+String.fromCharCode(96)+'.';
const releaseLine = value => 'Independently observed serving release ID: '+String.fromCharCode(96)+value+String.fromCharCode(96)+'.';
const fence=String.fromCharCode(96).repeat(3);

function validateClientReleaseEvidence(markdown, expectedVersion) {
  const lines=markdown.split(/\r?\n/);
  assert.deepEqual(lines.filter(row=>row.startsWith('Dalan package under review:')), [packageLine(expectedVersion)], 'stale or missing package version');
  const serving=lines.filter(row=>row.startsWith('Independently observed serving release ID:'));
  assert.equal(serving.length,1,'name exactly one serving release scope');
  const servingId=serving[0].split(String.fromCharCode(96))[1];
  assert.equal(serving[0],releaseLine(servingId),'bad serving release marker');
  assert.ok(servingId==='unknown'||digest.test(servingId),'invalid serving release ID');

  const allTable=lines.filter(row=>row.startsWith('|'));
  assert.deepEqual(allTable.slice(0,2),[header,divider],'wrong evidence table');
  const rows=allTable.slice(2).map(row=>row.split('|').slice(1,-1).map(cell=>cell.trim()));
  assert.deepEqual(rows.map(row=>row[0]),clients.map(([name])=>name),'missing, duplicate or out-of-order client row');
  for(const [index,[name,doc,fixture]] of clients.entries()) {
    const row=rows[index];
    assert.equal(row.length,4,name+': invalid evidence columns');
    assert.equal(linkUrl(row[1]),doc,name+': missing documented setup');
    assert.equal(linkUrl(row[2]),'../scripts/'+fixture,name+': wrong isolated fixture');
    assert.ok(['unknown','observed-installed'].includes(row[3]),name+': only an installed observation may replace unknown');
  }

  const marker='## Installed observation records';
  const start=lines.indexOf(marker);
  const opening=lines.indexOf(fence+'json',start+1);
  const closing=lines.indexOf(fence,opening+1);
  assert.ok(start>=0&&opening>start&&closing>opening,'missing installed evidence record block');
  assert.ok(lines.lastIndexOf(marker)===start&&lines.lastIndexOf(fence+'json')===opening,'ambiguous installed evidence record block');
  const records=JSON.parse(lines.slice(opening+1,closing).join('\n'));
  assert.ok(Array.isArray(records),'installed evidence records must be a list');
  const observed=rows.filter(row=>row[3]==='observed-installed').map(row=>row[0]);
  assert.deepEqual(records.map(record=>record?.client),observed,'installed rows need exactly one separate record each');
  for(const record of records) {
    assert.equal(record.kind,'independent-installed-observation','fixture or narrative is not installed-client evidence');
    assert.ok(version.test(record.clientVersion??''),'actual client version is required');
    if(record.client==='Generic MCP stdio') {
      assert.match(record.clientName??'',/^[A-Za-z][A-Za-z0-9 ._+-]{1,79}$/,'generic stdio needs a concrete client');
      assert.notEqual(record.clientName,record.client,'generic stdio is a route, not an installed client');
    } else {
      assert.equal(record.clientName,record.client,'wrong installed client');
    }
    assert.equal(record.packageVersion,expectedVersion,'stale installed package');
    assert.ok(digest.test(servingId),'installed evidence needs a known serving release ID');
    assert.equal(record.servingReleaseId,servingId,'stale installed serving release');
    const report=record.firstOrdinaryJob;
    assert.equal(report?.source,'independent-owner-readback','fixture, client echo or mere admission is not independent report evidence');
    assert.equal(report.kind,'ordinary','first report is not an ordinary job');
    assert.equal(report.status,'finished','first ordinary job has no finished report');
    assert.equal(report.servingReleaseId,servingId,'stale first ordinary report');
    assert.ok([report.requestRef,report.reportRef,report.observerRef].every(ref=>typeof ref==='string'&&opaqueRef.test(ref))&&
      new Set([report.requestRef,report.reportRef,report.observerRef]).size===3&&digest.test(report.sha256??''),
    'first ordinary report needs separate redacted request, report, observer and digest references');
  }
}

test('release evidence documents all ten clients for the exact source package',()=>{
  const pkg=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8'));
  const page=fs.readFileSync(new URL('../docs/client-release-evidence.md',import.meta.url),'utf8');
  validateClientReleaseEvidence(page,pkg.version);
});

// In-memory parser controls only. None of these invented observations is
// written to the public matrix or used to qualify an actual client.
const syntheticRelease='a'.repeat(64), syntheticVersion='9.9.9';
function fixturePage({release='unknown',records=[]}={}) {
  const rows=clients.map(([name,doc,fixture])=>
    '| '+name+' | [guide]('+doc+') | [fixture](../scripts/'+fixture+') | '+
    (records.some(entry=>entry.client===name)?'observed-installed':'unknown')+' |');
  return [packageLine(syntheticVersion),releaseLine(release),header,divider,...rows,
    '## Installed observation records',fence+'json',JSON.stringify(records),fence].join('\n');
}

test('client evidence rejects missing, duplicated or out-of-order rows and stale package docs',()=>{
  const page=fixturePage(), rows=page.split('\n');
  validateClientReleaseEvidence(page,syntheticVersion);
  assert.throws(()=>validateClientReleaseEvidence(page,'9.9.8'),/stale.*package/);
  assert.throws(()=>validateClientReleaseEvidence(rows.filter(row=>!row.startsWith('| Cursor |')).join('\n'),syntheticVersion),/missing, duplicate/);
  assert.throws(()=>validateClientReleaseEvidence([...rows.slice(0,5),rows[4],...rows.slice(5)].join('\n'),syntheticVersion),/missing, duplicate/);
  const swapped=[...rows]; [swapped[4],swapped[5]]=[swapped[5],swapped[4]];
  assert.throws(()=>validateClientReleaseEvidence(swapped.join('\n'),syntheticVersion),/out-of-order/);
});

test('the installed column cannot use a fixture, stale release, or missing first ordinary owner report',()=>{
  const record={client:'Claude Code',clientName:'Claude Code',clientVersion:'9.8.7',
    kind:'independent-installed-observation',packageVersion:syntheticVersion,servingReleaseId:syntheticRelease,
    firstOrdinaryJob:{kind:'ordinary',status:'finished',source:'independent-owner-readback',servingReleaseId:syntheticRelease,
      requestRef:'fictional-request',reportRef:'fictional-report',observerRef:'fictional-observer',sha256:'b'.repeat(64)}};
  const capture=item=>fixturePage({release:syntheticRelease,records:[item]});
  validateClientReleaseEvidence(capture(record),syntheticVersion);
  assert.throws(()=>validateClientReleaseEvidence(fixturePage().replace('| unknown |','| observed-installed |'),syntheticVersion),/separate record/);
  assert.throws(()=>validateClientReleaseEvidence(capture({...record,kind:'isolated-fixture'}),syntheticVersion),/not installed-client evidence/);
  assert.throws(()=>validateClientReleaseEvidence(capture({...record,clientVersion:'unknown'}),syntheticVersion),/actual client version/);
  assert.throws(()=>validateClientReleaseEvidence(capture({...record,packageVersion:'9.9.8'}),syntheticVersion),/stale installed package/);
  assert.throws(()=>validateClientReleaseEvidence(capture({...record,servingReleaseId:'c'.repeat(64)}),syntheticVersion),/stale installed serving release/);
  assert.throws(()=>validateClientReleaseEvidence(capture({...record,firstOrdinaryJob:{...record.firstOrdinaryJob,source:'fixture-echo'}}),syntheticVersion),/not independent/);
  assert.throws(()=>validateClientReleaseEvidence(capture({...record,firstOrdinaryJob:{...record.firstOrdinaryJob,servingReleaseId:'c'.repeat(64)}}),syntheticVersion),/stale first ordinary report/);
  assert.throws(()=>validateClientReleaseEvidence(capture({...record,firstOrdinaryJob:{...record.firstOrdinaryJob,status:'queued'}}),syntheticVersion),/no finished report/);
});

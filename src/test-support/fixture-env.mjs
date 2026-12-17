import fs from 'node:fs';
import path from 'node:path';
import {writeRouteRecords} from './route-records-fixture.mjs';
import {loadRouteRecords} from '../../qualification/route-records.mjs';
import {markTestHuman} from '../human-confirmation.mjs';
export const FIXTURE_CALLER='claude-code-terminal';
export function fixtureEnv(home, extra={}) {
  for(const dir of ['tmp','.tmp','.cache','.config','.local/share','.local/state'])
    fs.mkdirSync(path.join(home,dir),{recursive:true});
  markTestHuman(home);
  return {
    PATH:path.dirname(process.execPath)+':/usr/bin:/bin',
    HOME:home,TMPDIR:path.join(home,'tmp'),LANG:'C.UTF-8',TZ:'UTC',
    XDG_CONFIG_HOME:path.join(home,'.config'),
    XDG_CACHE_HOME:path.join(home,'.cache'),
    XDG_DATA_HOME:path.join(home,'.local/share'),
    XDG_STATE_HOME:path.join(home,'.local/state'),
    GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
    DOT_BRIDGE_T3_DRY_RUN:'1',DALAN_LEGACY_PROFILE:'1',DALAN_CONSUMER:'owner-digest',
    // A fixture bridge's jobs come from one caller route, qualified for the hosted workers, unless a test says otherwise
    // (DALAN_ROUTE_RECORDS_DIR or DALAN_TEST_REQUESTER_ROUTE in extra).
    DALAN_TEST_REQUESTER_ROUTE:FIXTURE_CALLER,
    DALAN_ROUTE_RECORDS_DIR:writeRouteRecords(path.join(home,'route-records'),{callers:[FIXTURE_CALLER]}),
    // t3: consumers are admitted only while every T3 route is qualified for this checkout's facade (src/caller-route-status.mjs).
    DALAN_TEST_ROUTE_RECORDS_DIR:writeRouteRecords(path.join(home,'t3-route-records'),
      {requesters:loadRouteRecords().map(r=>r.route.route_id).filter(id=>id.startsWith('t3-'))}),...extra,
  };
}

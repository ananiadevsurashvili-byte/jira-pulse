// Integration checks use the shipping modules with a temporary store and offline Jira.
import assert from 'node:assert/strict';
import {makeUpstreamMock} from '../_tests/mocks.ts';
import {initRelay,relayFetch} from '../cors-relay-node/server.ts';
import {blob} from '../cors-relay-node/blob.ts';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const dir=mkdtempSync(join(tmpdir(),'jp-check-'));
process.on('exit',()=>rmSync(dir,{recursive:true,force:true}));
const mock=makeUpstreamMock();
globalThis.fetch=mock.fetch;
await initRelay({dataDir:dir});
const host='test.atlassian.net';
const route=(path,fn)=>mock.routes.set(host+path,fn);
const ok=json=>({status:200,json});
const simple=(p,j)=>route(p,()=>ok(j));
const board='/rest/agile/1.0/board/42', search='/rest/api/3/search/jql';
simple(board,{id:42,location:{projectKey:'ABC'}});simple(board+'/configuration',{filter:{id:7}});
simple(board+'/project',{values:[{key:'ABC'}]});simple('/rest/api/3/filter/7',{jql:'project = ABC AND labels = Blue'});
simple('/rest/api/3/field',[]);
await blob.setJSON('jirapulse_publish_v1',{boards:[{boardId:42,published:true}]});
await blob.setJSON('jirapulse_creds_v1',{domain:host,email:'example@example.invalid',token:'dummy'});
const {mintSession}=await import('../cors-relay-node/auth.ts');
const session=await mintSession('viewer@caucasusauto.com','email');
const get=q=>relayFetch(new Request('http://localhost/api/?cmd='+q,{headers:{'x-jp-session':session}}));
const row=(i,label='Blue')=>({key:'ABC-'+i,fields:{summary:'Row '+i,issuetype:{id:'10000'},labels:[label],status:{name:'Open'},security:null}});
const q='board&bid=42&mode=full';


const jqlCalls=()=>mock.calls.filter(c=>c.url.includes('/search/jql'));
route(search,async u=>{
  await new Promise(r=>setTimeout(r,50));
  return ok({issues:u.searchParams.get('jql').includes('Blue')?[row(1)]:[row(1),row(2,'Red')],isLast:true});
});
const burst=await Promise.all(Array.from({length:6},()=>get(q)));
assert.equal(jqlCalls().length,1,'shared cold board load');
for(const r of burst) assert.deepEqual((await r.json()).issues.map(x=>x.key),['ABC-1']);
route(search,()=>({status:503,json:{}}));
route(board+'/issue',u=>u.searchParams.get('startAt')==='0'?ok({issues:[row(1)],total:2,isLast:false}):{status:503,json:{}});
assert.equal((await get(q+'&fresh=1')).status,502,'a failed page cannot produce a successful board');
assert.equal((await (await get(q)).json()).cached,true,'last complete board survives a failed refresh');
mock.clearCalls();
simple(search,{issues:[row(3)],isLast:true});
for(let i=0;i<3;i++){
  const stamp='2026-12-01T00:00:0'+i+'.000+0400';
  const d=await (await get('desk&project=LOG&from='+encodeURIComponent(stamp))).json();
  assert.equal(d.period.from,stamp);
}
assert.equal(jqlCalls().length,1,'same Jira day reuses the same stored rows');
console.log('PASS real relay concurrency, board scope, failed page, date-key reuse');

// One full-size window, 8 independently consumed streams and a slow reader.
const desk='desk&project=LOG';
let pages=0;
route(search,async u=>{
  pages++;
  const start=Number(u.searchParams.get('nextPageToken') || 0);
  const end=Math.min(1750,start+Number(u.searchParams.get('maxResults')));
  const issues=Array.from({length:end-start},(_,k)=>{
    const issue=row(start+k);
    issue.fields.description='მოთხოვნა '.repeat(60);
    issue.fields.comment={comments:[{body:'update '.repeat(60)}]};
    return issue;
  });
  return ok({issues,isLast:end===1750,nextPageToken:end<1750?String(end):undefined});
});
const cold=await (await get(desk)).json();
assert.equal(cold.count,1750);
assert.equal(pages,7);
const warm=await Promise.all(Array.from({length:8},()=>get(desk)));
const slow=warm.shift().body.getReader();
assert.ok((await slow.read()).value.byteLength < 128*1024);
for(const response of warm){
  const data=await response.json();
  assert.equal(data.issues.length,1750);
  assert.equal(data.issues.at(-1).fields.description,cold.issues.at(-1).fields.description);
}
await slow.cancel();
assert.equal(pages,7);
console.log('PASS 1,750 tasks, 7 pages, 8 readers including one cancelled slow stream');

const goals=async project=>(await (await get('sla:get&project='+project)).json()).goals;
assert.equal((await goals('12097')).resHours,16);
assert.equal((await goals('LOG')).resHours,30);
await blob.setJSON('jirapulse_publish_admin_v1','local-only-admin-test');
const save=await relayFetch(new Request('http://localhost/api/?cmd=sla:set&project=FNS',{
  method:'POST',headers:{'x-jp-admin':'local-only-admin-test'},body:JSON.stringify({respHours:2,resHours:15})
}));
assert.equal(save.status,200);
assert.equal((await goals('12097')).resHours,15);
assert.equal((await goals('LOG')).resHours,30);
assert.equal((await goals('CX')).resHours,30);
simple(search,{isLast:true,issues:[{key:'FNS-1',fields:{labels:[],issuetype:{id:'10000'},customfield_10476:{
  completedCycles:[{goalDuration:{millis:57600000},elapsedTime:{millis:0},breached:false}]
}}}]});
const claims=await (await get('desk&project=12097&directionField=customfield_10101')).json();
assert.equal(claims.issues[0].fields.slaRes.goalMs,57600000);
simple(search,{isLast:true,issues:[{key:'FNS-2',fields:{labels:[],issuetype:{id:'10000'},customfield_10476:{
  completedCycles:[{elapsedTime:{millis:4000},breached:true}],
  ongoingCycle:{elapsedTime:{millis:0},breached:false}
}}}]});
const activeClaim=await (await get('desk&project=12097&fresh=1')).json();
assert.equal(activeClaim.issues[0].fields.slaRes.completed,false);
assert.equal(activeClaim.issues[0].fields.slaRes.elapsedMs,0);
console.log('PASS separate SLA settings by project and Claims Time to done');

// Exercise the real RESP client with fragmented replies, without an external server.
import {createServer} from 'node:net';
import {once} from 'node:events';
import {bindValkey,closeStore} from '../cors-relay-node/blob.ts';
import {Valkey} from '../cors-relay-node/valkey.ts';
const value='დავალება🌐'.repeat(70000);
const wire=Buffer.from(value);
let usedMemory=100;
const commands: string[]=[];
const listener=createServer(sock=>{
  let incoming='';
  sock.on('data',c=>{
    incoming+=c.toString();
    if(incoming.includes('GET\r\n')){
      incoming='';
      sock.write('$'+wire.length+'\r\n');
      let offset=0;
      const next=()=>{
        if(offset<wire.length){
          const end=Math.min(offset+15317,wire.length);
          sock.write(wire.subarray(offset,end));
          offset=end;
          setImmediate(next);
        } else sock.write('\r\n');
      };
      next();
    } else if(incoming.includes('INFO\r\n')){
      incoming='';
      const info='used_memory:'+usedMemory+'\r\nmaxmemory:1000000\r\n';
      sock.write('$'+info.length+'\r\n'+info+'\r\n');
    } else if(incoming.includes('QUIT\r\n')) sock.end('+OK\r\n');
    else if(incoming.includes('SET\r\n')){
      commands.push(incoming);incoming='';sock.write('+OK\r\n');
    }
  });
});
listener.listen(0,'127.0.0.1');
await once(listener,'listening');
const url='redis://127.0.0.1:'+listener.address().port;
const client=new Valkey(url);
try {
  assert.equal(await client.cmd('GET','fake'),value);
  await client.close();
  bindValkey(url);
  await blob.setJSON('desk-window',{ok:true},14400000);
  usedMemory=800000;
  await blob.setJSON('optional-cache',{ok:true},600000);
  assert.equal(commands.length,1,'under pressure skip optional cache writes');
  await blob.setJSON('durable-setting',{ok:true});
  assert.match(commands[0],/PX\r\n\$8\r\n14400000/);
  assert.doesNotMatch(commands[1],/PX\r\n/);
} finally {
  await client.close();
  await closeStore();
  listener.close();
}
console.log('PASS fragmented Valkey response and cache-only PX writes');

// Run the exact, pure dashboard and desk functions with controlled dates.
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
function source(path) { return readFileSync(new URL('../'+path,import.meta.url),'utf8').replaceAll('\r\n','\n'); }
function fn(src,name) {
  const i=src.indexOf('function '+name+'(');
  const j=src.indexOf('\n}',i);
  assert.ok(i>=0 && j>i,name);
  return src.slice(i,j+2);
}
const root=source('app.js');
const area=(start,end)=>root.slice(root.indexOf(start),root.indexOf(end,root.indexOf(start)));
const state={boardRange:{from:Date.parse('2026-11-01'),to:Date.parse('2026-11-30T23:59:59Z')}};
const ctx=vm.createContext({state,DAY:86400000});
vm.runInContext([
  area('function statusIsDone(', 'const AGE_BUCKETS'),
  area('const RE_STAKEHOLDER =', 'function bottleneckColor('),
  ...['boardWindowOf','issueInBoardWindow','filterIssuesByWindow','addTime','addStatusKey','computeMetrics'].map(n=>fn(root,n))
].join('\n'),ctx);
const sample=(name,resolutiondate)=>({key:'TEST-1',fields:{created:'2026-11-01',status:{name,statusCategory:{key:name==='Done'?'done':'new'}},resolutiondate,updated:resolutiondate||'2026-11-15'},changelog:{histories:[{created:'2026-11-08',items:[{field:'status',fromString:'To Do',toString:'In Progress'}]},{created:resolutiondate||'2026-11-15',items:[{field:'status',fromString:'In Progress',toString:name}]}]}});
const measure=issue=>ctx.computeMetrics(ctx.filterIssuesByWindow([issue],state.boardRange.from,state.boardRange.to));
const done=sample('Done','2026-11-11');
const keyStats=measure(done);
assert.equal(keyStats.cycleAvg/86400000,3);
assert.equal(keyStats.leadAvg/86400000,10);
const late=sample('Done','2026-12-02');
assert.equal(measure(late).doneIn,0);
assert.equal(measure(late).doneRateIn,0);
assert.equal(measure(late).cycleAvg,null);
assert.equal(late.fields.status.name,'Done','no mutations on the live memo');
assert.equal(measure(sample('Ready for Development',null)).doneIn,0);
assert.equal(measure(sample('Ready for Release',null)).resolved30,0);
const incomplete=sample('Done','2026-11-11');
incomplete.changelog.total=12;
assert.equal(measure(incomplete).cycleAvg,null);
assert.equal(measure(incomplete).leadAvg/86400000,10);
const reopened=sample('Done','2026-11-11');
reopened.fields.resolutiondate=null;
reopened.fields.status.name='In Progress';
reopened.changelog.histories.push({created:'2026-12-04',items:[{field:'status',fromString:'Done',toString:'In Progress'}]});
assert.equal(measure(reopened).doneIn,1);
assert.equal(ctx.issueCompletedAt(reopened.fields,reopened.changelog),null);
console.log('PASS historical snapshot, reopened work, separate cycle and lead samples');

for(const admin of [true,false]){
  const src=source(admin?'claims/admin/admin-app.js':'claims/app.js');
  const funcs=admin?['whSpanMs','admSlaRow','admSlaApplyNative']:['lgsWhSpanMs','lgSlaRow','lgSlaApplyNative'];
  const stub={slaGoals:{respHours:2,resHours:16}};
  const view=vm.createContext({adm:stub,lgState:stub});
  const begin=admin?'const SLA_TZ_OFF =':'const LG_SLA_TZ_OFF =';
  vm.runInContext([src.slice(src.indexOf(begin),src.indexOf('function '+funcs[0]+'(')),...funcs.map(n=>fn(src,n))].join('\n'),view);
  const created=Date.parse('2026-12-19T10:00:00+04:00');
  const r=view[funcs[1]]({created,createdMs:created,resolvedAt:created+3*3600000,resolved:true,comments:[]});
  assert.equal(r.respMs,0);
  assert.equal(r.respState,'in');
  assert.equal(view[funcs[0]](Date.parse('2026-12-21T08:30:00+04:00'),Date.parse('2026-12-21T19:00:00+04:00')),9*3600000);
  view[funcs[2]](r,{resp:{completed:true,elapsedMs:2000,breached:false},res:{completed:true,elapsedMs:7*3600000,breached:true}});
  assert.equal(r.respMs,2000);
  assert.equal(r.resState,'out');
  view[funcs[2]](r,{resp:null,res:{completed:false,elapsedMs:0,breached:false}});
  assert.equal(r.slaNative.resp.elapsedMs,2000);
  assert.equal(r.slaNative.res.elapsedMs,0);
  assert.equal(r.resState,'pending');
}
console.log('PASS Claims schedule, weekend pause and native verdicts on both pages');

// Simulate repeated renders and stalled network requests across all six pages.
for (const project of ['claims', 'logistics', 'cx']) {
  for (const admin of [true, false]) {
    const src = source(project + (admin ? '/admin/admin-app.js' : '/app.js'));
    const prefix = admin ? 'adm' : 'lg';
    const sla = '_' + prefix + 'Sla';
    const state = {rows: Array.from({length: 50}, (_, key) => ({key}))};
    const keys = state.rows.map(r => r.key);
    const queue = [], active = new Map();
    const view = vm.createContext({
      adm: state, lgState: state, setTimeout: () => 1,
      [prefix + 'RowIndex']: new WeakMap(),
      [sla + 'Queue']: queue, [sla + 'Timer']: null,
      [sla + 'Cache']: new Map(), [sla + 'Tried']: new Set(),
      [sla + 'Queued']: new Set(), [sla + 'InFlight']: active,
      [prefix + 'FetchSla']: key => {
        active.set(key, true);
        return new Promise(() => {});
      }
    });
    vm.runInContext(['FindTask', 'SlaQueueMissing', 'SlaPump']
      .map(name => fn(src, prefix + name)).join('\n'), view);
    for (let i = 0; i < 5; i++) view[prefix + 'SlaQueueMissing'](keys);
    assert.equal(queue.length, 50);
    for (let i = 0; i < 10; i++) view[prefix + 'SlaPump']();
    assert.equal(active.size, 4);
    assert.equal(queue.length, 46);
    active.delete(0);
    view[prefix + 'SlaPump']();
    assert.equal(queue.length, 45);
    state.rows = [{key: 123}];
    assert.equal(view[prefix + 'FindTask'](1), null);
    assert.equal(view[prefix + 'FindTask'](123), state.rows[0]);
  }
}
console.log('PASS six desk pages: deduplication, bounded requests, new row index');

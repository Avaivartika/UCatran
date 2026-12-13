const assert=require('node:assert/strict');
const {test}=require('node:test');
const {EventEmitter}=require('node:events');
const {PassThrough}=require('node:stream');
const {createConnectorWorker,moodleProxy}=require('../desktop/connector-worker.cjs');
const {createMoodleSync}=require('../desktop/moodle-sync.cjs');
const {createUpdates}=require('../desktop/updates.cjs');
const {createFileGuides}=require('../desktop/file-guides.cjs');

test('course groups distinguish site drawings, images, standards and assessment materials',()=>{
 const source=require('node:fs').readFileSync(require.resolve('../renderer/file-groups.js'),'utf8');
 const classify=require('node:vm').runInNewContext(source+'\nfileCategory');
 const kind=(activity,name,section='')=>classify({section,activity,files:[{name}]});
 assert.equal(kind('Site Plan','screenshot.png'),'图纸与地图');
 assert.equal(kind('Site Boundary Map','plan.pdf'),'图纸与地图');
 assert.equal(kind('Site Visit','IMG_1024.JPG'),'照片与图片');
 assert.equal(kind('Event Photos','file.zip'),'照片与图片');
 assert.equal(kind('Code of practice for lighting','standard.pdf'),'规范与标准');
 assert.equal(kind('Project','floor-plan.pdf','Final Assessment - report'),'作业与考核');
 assert.equal(kind('Task Brief','Lecture 1.pdf'),'作业与考核');
 assert.equal(kind('Lecture 1','Lecture 1.pdf'),'课件与讲义');
});

test('updater recovers network errors on its own session and stops on integrity errors',async()=>{
 const updater=new EventEmitter(),routes=[];
 updater.netSession={setProxy:async({mode})=>routes.push(mode),closeAllConnections:async()=>{}};
 let checks=0,downloads=0,installs=0;
 updater.checkForUpdates=async()=>{
  if(!checks++)throw Error('net::ERR_TUNNEL_CONNECTION_FAILED');
  return {isUpdateAvailable:true,updateInfo:{version:'0.10.8'}};
 };
 updater.downloadUpdate=async()=>{
  if(!downloads++)throw Error('net::ERR_CONNECTION_RESET');
  if(downloads===2)throw Error('sha512 checksum mismatch');
 };
 updater.quitAndInstall=()=>installs++;
 const updates=createUpdates({version:'0.10.7',updater,changed:()=>{},canRestart:()=>true});
 assert.equal((await updates.check()).phase,'available');
 assert.match((await updates.update()).error,/校验/);
 assert.deepEqual(routes,['direct','system']);
 assert.equal(installs,0);
 assert.equal(downloads,2);
});

test('group explanations use only the authorized metadata and cache each file revision',async()=>{
 const state={config:{baseUrl:'https://example.org',model:'fixture',shareData:false}};
 let calls=0;
 const service=createFileGuides({getState:()=>state,save:()=>{},getKey:()=>'',getFetch:()=>fetch,generate:async request=>{
  calls++;
  assert.equal(request.toolsEnabled,false);
  assert.doesNotMatch(JSON.stringify(request.messages),/credential|private chat|private path/);
  return {text:'{"1":"用于课前了解建筑模型的主要指标。"}'};
 }});
 const groups=[{course:'建筑',section:'第一讲',activity:'指标',description:'https://example.org/?token=credential',
  files:[{name:'demo.pdf',version:'v1',path:'private path'}],notes:'private chat'}];
 await assert.rejects(()=>service.request({groups}),/允许/);
 assert.equal(calls,0);
 state.config.shareData=true;
 const [first,second]=await Promise.all([service.request({groups}),service.request({groups})]);
 assert.equal(first[0].text,second[0].text);
 assert.equal(calls,1);
 groups[0].files[0].version='v2';
 await service.request({groups});
 assert.equal(calls,2);
});

test('connector times out the active call and runs the queued call in a fresh worker',async()=>{
 const workers=[];
 const worker=createConnectorWorker({
  start(){
   const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()});
   workers.push(child);
   child.stdin.on('data',line=>{
    const {id,method}=JSON.parse(line);
    if(method==='status')child.stdout.write(JSON.stringify({id,result:'ready'})+'\n');
   });
   return child;
  },
  terminate(child){child.stdout.end()},
  timeout:()=>15,
 });
 try{
  const request=worker.request('slow');
  const later=worker.request('status');
  await assert.rejects(request,/超时/);
  assert.equal(await later,'ready');
  assert.equal(workers.length,2);
 }finally{worker.stop()}
 assert.equal(moodleProxy('PROXY 127.0.0.1:7890; DIRECT'),'http://127.0.0.1:7890');
 assert.equal(moodleProxy('DIRECT'),'DIRECT');
 assert.equal(moodleProxy('SOCKS4 server:1080'),'UNSUPPORTED');
});

test('synces on reconnect, keeps cached data on failure and shares one active request',async()=>{
 let time=1_000_000,offline=true,connected=true;
 const cache={courses:{data:['old-course'],at:10},deadlines:{data:['old-task'],at:10}};
 const calls=[];
 const sync=createMoodleSync({
  cache:()=>cache,connected:()=>connected,now:()=>time,
  read:async key=>{
   calls.push(key);
   if(offline)throw Object.assign(Error('offline'),{code:'MOODLE_NETWORK'});
   return ['fresh'];
  },
  commit(key,data,at){cache[key]={data,at}},
  changed:()=>{},
 });
 const first=sync.refresh();
 assert.equal(sync.refresh({force:true}),first);
 assert.equal((await first).sync.phase,'stale');
 assert.deepEqual(cache.deadlines,{data:['old-task'],at:10});
 assert.deepEqual(calls,['courses']);
 assert.equal((await sync.refresh()).sync.phase,'stale');
 offline=false;time++;
 assert.equal((await sync.refresh({reconnected:true})).sync.phase,'ready');
 assert.deepEqual(cache.deadlines,{data:['fresh'],at:time});
 assert.deepEqual(calls,['courses','courses','deadlines']);
 connected=false;time+=600_000;
 await sync.refresh({force:true});
 assert.equal(calls.length,3);
});

test('old synchronization cannot commit after logout',async()=>{
 let finish;
 const sync=createMoodleSync({
  cache:()=>({}),connected:()=>true,
  read:()=>new Promise(resolve=>{finish=resolve}),
  commit:()=>assert.fail('a cancelled scan committed'),
  changed:()=>{},
 });
 const inFlight=sync.refresh();
 await Promise.resolve();
 sync.invalidate();
 finish([]);
 await inFlight;
 assert.equal(sync.result().sync.phase,'idle');
});

test('updates download once and wait until work is safe to restart',async()=>{
 const updater=new EventEmitter();
 const phases=[];let busy=true,installed=0,downloads=0;
 updater.checkForUpdates=async()=>({isUpdateAvailable:true,updateInfo:{version:'0.10.5'}});
 updater.downloadUpdate=async()=>{downloads++;updater.emit('download-progress',{percent:60})};
 updater.quitAndInstall=(silent,reopen)=>{assert.ok(silent&&reopen);installed++};
 const updates=createUpdates({version:'0.10.4',updater,changed:state=>phases.push(state.phase),canRestart:()=>!busy});
 assert.equal(updater.autoInstallOnAppQuit,false);
 assert.equal((await updates.check()).available,'0.10.5');
 assert.equal((await updates.update()).phase,'downloaded');
 assert.equal(installed,0);
 busy=false;
 assert.equal(updates.update().phase,'installing');
 assert.equal(downloads,1);
 assert.equal(installed,1);
 assert.ok(phases.includes('downloading'));
});

const assert=require('node:assert/strict');
const {test}=require('node:test');
const {EventEmitter}=require('node:events');
const {PassThrough}=require('node:stream');
const {createConnectorWorker,moodleProxy}=require('../desktop/connector-worker.cjs');
const {createMoodleSync}=require('../desktop/moodle-sync.cjs');
const {createUpdates}=require('../desktop/updates.cjs');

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

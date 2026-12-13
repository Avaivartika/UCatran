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

test('guides require live evidence, restrict lookup to cache and track coursework revisions',async()=>{
 const state={config:{baseUrl:'https://example.org',model:'fixture',shareData:false}};
 let calls=0,revision='v1',reads=0,empty=false;
 const service=createFileGuides({getState:()=>state,save:()=>{},getKey:()=>'',getFetch:()=>fetch,
  read:async(group,inspect)=>{
   if(inspect)return {revision};
   reads++;
   return {revision,parts:empty?[]:[{name:'demo.pdf',at:'第 2 页',text:'specific calibration method'}],
    notes:[],total:1,context:{requirements:[{name:'task',text:'submit a chart'}]},briefs:[{name:'brief.pdf',at:'第 3 页',text:'score for daylight modelling'}]};
  },generate:async request=>{
   calls++;
   assert.equal(request.toolsEnabled,false);
   const messages=JSON.stringify(request.messages);
   assert.doesNotMatch(messages,/credential|private chat|private path/);
   assert.match(messages,/specific calibration method/);
   assert.match(messages,/submit a chart/);
   assert.match(messages,/score for daylight modelling/);
   return {text:JSON.stringify({summary:'校准方法',use:'完成图表',priority:'先读',reason:'评分要求',refs:['F1','A1','F456']})};
  }});
 const groups=[{course:'建筑',section:'第一讲',activity:'指标',description:'https://example.org/?token=credential',
  files:[{id:'id',name:'demo.pdf',version:'v1',relativePath:'private path'}],notes:'private chat'}];
 await assert.rejects(()=>service.request({groups}),/允许/);
 state.config.shareData=true;
 assert.deepEqual(await service.request({groups,lookup:true}),[null]);
 assert.equal(reads,0);
 const [first,second]=await Promise.all([service.request({groups}),service.request({groups})]);
 assert.equal(first[0].summary,second[0].summary);
 assert.deepEqual(first[0].refs.map(ref=>ref.id),['F1','A1']);
 assert.equal(calls,1);
 assert.equal(reads,1);
 revision='assignment-v2';
 assert.deepEqual(await service.request({groups,lookup:true}),[null]);
 assert.equal(reads,1);
 await service.request({groups});
 assert.equal(calls,2);
 revision='assignment-v3';empty=true;
 assert((await service.request({groups}))[0].unread);
 assert.equal(calls,2);
 assert.throws(()=>service.request({groups:groups.concat(groups)}),/按组/);
});

test('do not save hallucinated evidence or use assignment text alone to describe a file',async()=>{
 const state={config:{baseUrl:'https://example.org',model:'fixture',shareData:true}};
 const service=createFileGuides({getState:()=>state,save:()=>assert.fail('unexpected cache write'),getKey:()=>'',getFetch:()=>fetch,
  read:async()=>({revision:'r1',context:{requirements:[]},parts:[{name:'a.png',at:'图片',image:'a'.repeat(4000)}],briefs:[],notes:[]}),
  generate:async({messages})=>{
   assert.equal(messages[0].content.at(-1).type,'image');
   return {text:JSON.stringify({summary:'内容',use:'练习',priority:'先读',reason:'重要',refs:['F9','A5']})};
  }});
 await assert.rejects(()=>service.request({groups:[{files:[{id:'a'}]}]}),/有效的文件依据/);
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

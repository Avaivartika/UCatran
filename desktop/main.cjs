const {app,BrowserWindow,ipcMain,safeStorage,dialog,shell,Notification,screen,Menu,powerMonitor,net}=require('electron');
const fs=require('node:fs');const path=require('node:path');const {spawn}=require('node:child_process');
const {inside,safeLink,modelEndpoint,runAgent}=require('./core.cjs');
const {importCodex,accessToken,CODEX_URL}=require('./codex.cjs');
const {normalizeAppearance,updateAppearance,clampPetPosition}=require('./appearance.cjs');
const {pythonExecutable,windowChrome}=require('./platform.cjs');
const {createModelFetch}=require('./network.cjs');
const {agentOptions,codexModels}=require('./agent-config.cjs');
const {installLifecycle}=require('./lifecycle.cjs');let lifecycle;
const {photoData,photoPosition}=require('./home-photo.cjs');
const {createTaskService}=require('./task-service.cjs');
const {taskPage,taskDetailPage}=require('./task-index.cjs');
const {createConnectorWorker,moodleProxy}=require('./connector-worker.cjs');
const {createMoodleSync}=require('./moodle-sync.cjs');
const {createUpdates}=require('./updates.cjs');
const {createFileGuides}=require('./file-guides.cjs');
const windowsAppId='local.uclstudy.desktop';
const brandIcon=path.join(__dirname,'../renderer/assets/brand/ucatran.png');
const root=path.resolve(__dirname,'..');let petWin,petStatus='陪你读书',positionTimer,petDrag=null;let win,controller,chatBusy=false,accountBusy=false,libraryBusy=false,updates;
const isDemo=process.env.UCL_STUDY_DEMO==='1',moodleSite='https://moodle.ucl.ac.uk';
// Preserve prior workspace and OS encryption identity after the display-name change.
app.setName('UCL Study');
app.setPath('userData',process.env.UCL_STUDY_TEST_HOME||path.join(app.getPath('appData'),'UCL Study'));
const primary=app.requestSingleInstanceLock();if(!primary)app.quit();
const home=app.getPath('userData'), library=path.join(home,'Library'), connectorHome=path.join(home,'Moodle');
for(const p of [home,library,connectorHome])fs.mkdirSync(p,{recursive:true,mode:0o700});
const statePath=path.join(home,'workspace.json');
let state={config:{baseUrl:'',model:'',shareData:false},todos:[],conversations:[],cache:{},notified:[]};
try{state={...state,...JSON.parse(fs.readFileSync(statePath,'utf8'))}}catch{}
state.appearance=normalizeAppearance(state.appearance);
state.chatId ||= crypto.randomUUID();state.savedChats ||= [];
function snapshotChat(){return {id:state.chatId,title:state.conversations.find(m=>m.role==='user')?.content.slice(0,40)||'新对话',conversations:state.conversations,agentSession:state.agentSession,model:state.config.model,protocol:state.config.protocol,baseUrl:state.config.baseUrl,updatedAt:Date.now()}}
function retainChat(){const chat=snapshotChat();state.savedChats=state.savedChats.filter(c=>c.id!==chat.id);if(chat.conversations.length)state.savedChats.push(chat)}
function save(){const temp=statePath+'.tmp';fs.writeFileSync(temp,JSON.stringify(state),{mode:0o600});fs.renameSync(temp,statePath)}
function key(){try{return safeStorage.decryptString(fs.readFileSync(path.join(home,'model-key')))}catch{return ''}}
function visibleState(){return {chatId:state.chatId,appearance:state.appearance,homePhoto:state.homePhoto||null,taskBriefs:state.taskBriefs||{},config:{...state.config,hasKey:fs.existsSync(path.join(home,'model-key'))},todos:state.todos,conversations:state.conversations,cache:state.cache,library:files(),demo:isDemo,moodle:moodleStatus(),version:app.getVersion()}}
function files(dir=library,records){
 if(!records){
  try{records=JSON.parse(fs.readFileSync(path.join(connectorHome,'download-records.json'),'utf8'))}catch{records={}}
 }
 let entries;
 try{entries=fs.readdirSync(dir,{withFileTypes:true})}catch{return []}
 return entries.flatMap(entry=>{
  const file=path.join(dir,entry.name);
  if(entry.isSymbolicLink()||entry.name.endsWith('.partial'))return [];
  if(entry.isDirectory())return files(file,records);
  let stat;
  try{stat=fs.lstatSync(file)}catch{return []}
  if(!stat.isFile())return [];
  const relativePath=path.relative(library,file),parts=relativePath.split(path.sep);
  const moodle=parts[0]==='Moodle',personal=parts[0]==='Personal';
  const course=moodle&&parts.length>=3?parts[1]:personal?'个人资料':'待归档';
  const record=records?.[relativePath]||{};
  const courseName=moodle?(state.cache.courses?.data||[]).find(c=>parts[1]?.startsWith(String(c.id)+' · '))?.name:null;
  const labels=moodle?parts.slice(2,-1).map(p=>p.replace(/^\d+ · /,'')):[];
  const sectionName=record.section??labels[0]??'',activity=record.activity??labels[1]??'';
  const sourceFolder=(record.sourceFolder??labels.slice(2).join('/')).split(/[\\/]/).filter(Boolean).join(' / ');
  return [{name:record.name||entry.name,path:file,size:stat.size,modified:stat.mtimeMs,relativePath,
   course:record.course||courseName||course,scope:course==='待归档'?'':personal?'Personal':parts.slice(0,2).join('/'),
   section:[sectionName,activity,sourceFolder].filter(Boolean).join(' / '),sectionName,activity,sourceFolder,
   sectionId:record.sectionId,moduleId:record.moduleId,
   sectionNumber:record.sectionNumber??(Number(/^([0-9]+) · /.exec(parts[2]||'')?.[1])||undefined),
   sourceModified:record.sourceModified,downloadedAt:record.downloadedAt,source:record.source,
   resourceId:record.resourceId,version:record.version,recordedSize:record.size}];
 });
}
function petState(){return {...state.appearance,status:petStatus,busy:chatBusy}}
function sendPet(){if(petWin&&!petWin.isDestroyed())petWin.webContents.send('pet:state',petState())}
function emit(data){if(win&&!win.isDestroyed())win.webContents.send('agent:event',data);if(data.type==='tool'){petStatus=data.status==='running'?'正在查阅资料…':'资料已找到';sendPet()}}
function syncPet(){
 if(!state.appearance.petEnabled){if(petWin&&!petWin.isDestroyed())petWin.close();return}
 if(petWin&&!petWin.isDestroyed()){sendPet();return}
 const saved=state.petPosition;const display=saved&&Number.isFinite(saved.x)&&Number.isFinite(saved.y)?screen.getDisplayNearestPoint({x:Math.round(saved.x),y:Math.round(saved.y)}):screen.getPrimaryDisplay();
 const position=clampPetPosition(saved,display.workArea);
 const pet=new BrowserWindow({width:210,height:250,...position,...(process.platform==='win32'?{parent:win,focusable:false}:{}),frame:false,transparent:true,resizable:false,maximizable:false,minimizable:false,alwaysOnTop:true,skipTaskbar:true,show:false,hasShadow:false,icon:brandIcon,title:'UCatran 桌宠',webPreferences:{preload:path.join(__dirname,'pet-preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true}});
 petWin=pet;pet.webContents.setWindowOpenHandler(()=>({action:'deny'}));pet.webContents.on('will-navigate',e=>e.preventDefault());
 pet.once('ready-to-show',()=>{if(!pet.isDestroyed()){pet.showInactive();if(process.platform==='win32')pet.setSkipTaskbar(true)}});
 pet.on('move',()=>{clearTimeout(positionTimer);positionTimer=setTimeout(()=>{if(!pet.isDestroyed()){const [x,y]=pet.getPosition();state.petPosition={x,y};save()}},250)});
 pet.on('closed',()=>{petDrag=null;clearTimeout(positionTimer);if(petWin===pet)petWin=null});
 pet.loadFile(path.join(root,'renderer/pet.html'));
}
function syncWindowTheme(){if(process.platform==='win32'&&win&&!win.isDestroyed()){const colors={green:['#f1f1e7','#293b29'],yellow:['#ebdfc4','#454238'],pink:['#efdee5','#493d45']}[state.appearance.theme];win.setTitleBarOverlay({color:colors[0],symbolColor:colors[1]})}}
function setAppearance(patch){state.appearance=updateAppearance(state.appearance,patch);save();syncWindowTheme();syncPet();emit({type:'appearance',appearance:state.appearance});return state.appearance}

function pythonPath(){const base=app.isPackaged?process.resourcesPath:root;return {base,python:pythonExecutable(base)}}
function startWorker(){
 const {base,python}=pythonPath();
 return spawn(python,[path.join(base,'scripts/bridge.py')],{env:{...process.env,PYTHONPATH:[path.join(base,app.isPackaged?'moodle-mcp':'vendor/moodle-mcp'),path.join(base,'runtime/site')].join(path.delimiter),MOODLE_BASE_URL:moodleSite,MOODLE_MCP_HOME:connectorHome,MOODLE_DOWNLOAD_DIR:library,PYTHONUNBUFFERED:'1',PYTHONIOENCODING:'utf-8',PYTHONUTF8:'1',PYTHONDONTWRITEBYTECODE:'1'},windowsHide:true,stdio:['pipe','pipe','pipe']});
}
function terminateWorker(child){
 if(!child.pid||child.exitCode!==null||child.signalCode!==null)return;
 if(process.platform==='win32')spawn('taskkill',['/pid',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'}).on('error',()=>child.kill());
 else child.kill();
}
const workerOptions={start:startWorker,terminate:terminateWorker,timeout:method=>method==='login'?330_000:['tasks','task_export','task_context'].includes(method)?900_000:120_000};
const foreground=createConnectorWorker({...workerOptions,onProgress:progress=>emit({type:'taskProgress',...progress})});
const background=createConnectorWorker(workerOptions);
const artwork=createConnectorWorker(workerOptions);
const guideReader=createConnectorWorker(workerOptions);
const downloads=createConnectorWorker({...workerOptions,
 timeout:method=>method==='download_resources'?900_000:workerOptions.timeout(method),
 onProgress:progress=>emit({type:'downloadProgress',...progress})});
function stopWorker(){foreground.stop()}
const localMethods=new Set(['read_document','search_library','index_library','logout']);
function savedMoodle(){
 try{
  const token=JSON.parse(fs.readFileSync(path.join(connectorHome,'token.json'),'utf8'));
  if(token.base_url===moodleSite&&typeof token.token==='string'&&token.token)return {connected:true,account:token.site?.userid??token.site?.username};
 }catch{}
 return {connected:false};
}
function moodleStatus(){return {connected:isDemo||savedMoodle().connected,...moodleSync.result().sync}}
function publishMoodle(reset=false){emit({type:'moodleSync',cache:state.cache,status:moodleStatus(),reset:reset===true})}
const moodleSync=createMoodleSync({
 cache:()=>state.cache,connected:()=>!accountBusy&&(isDemo||savedMoodle().connected),
 read:key=>rpc(key==='courses'?'courses':'tasks',{},background),
 commit(key,data,at){
  state.cache[key]={data:key==='courses'?data:data.tasks,at};
  if(key==='deadlines')state.cache.taskCoverage={data:data.coverage,warnings:data.warnings,at};
  save();
 },
 changed:publishMoodle,
});
function autoSync(reconnected=false){
 if(!isDemo&&net.isOnline())moodleSync.refresh({reconnected}).catch(()=>{});
}
function clearMoodleCache(){
 const base=fs.realpathSync(connectorHome);
 for(const name of ['task-inventory.json','task-materials','course-images','course-pages']){
  const target=path.join(base,name);
  if(fs.existsSync(target)&&inside(base,fs.realpathSync(target)))fs.rmSync(target,{recursive:name!=='task-inventory.json',force:true});
 }
 state.cache={};state.taskBriefs={};state.fileGuides={};save();
}
function demo(method,args){const due=Math.floor(Date.now()/1000)+3*86400;const course={id:101,name:'示例 · Machine Learning',shortname:'DEMO001',image:'assets/sunlit-lawn.png',lastAccess:1,summary:'示例课程：按章节浏览课程说明、学习活动和资料。',url:'https://moodle.ucl.ac.uk'};if(method==='local_status'||method==='status')return {connected:true,name:'演示同学',site:'示例数据'};if(method==='courses')return [course];if(method==='deadlines')return [{id:'demo-task',courseId:101,type:'assign',category:'deadline',dateLabel:'提交截止',name:'示例 · Coursework 1',course:course.name,image:course.image,description:'提交一份研究报告，说明方法与结论。',completionKnown:false,timestamp:due,url:course.url}];if(method==='tasks')return {tasks:demo('deadlines',args),coverage:[{courseId:101,course:course.name,ok:true,tasks:1,warnings:[]}],warnings:[]};if(method==='task_details')return {...demo('deadlines',args)[0],content:[{tag:'h3',children:[{text:'报告要求'}]},{tag:'ul',children:[{tag:'li',children:[{text:'解释研究方法'}]},{tag:'li',children:[{text:'总结主要结论'}]}]}],materials:[],links:[],revision:'demo-r1'};if(method==='task_context')return {task:{...demo('deadlines',args)[0],revision:'demo-r1'},requirements:'报告要求：解释研究方法，总结主要结论。',sources:[],warnings:[],selectedIds:[]};if(method==='browse')return {id:course.id,course:course.name,shortname:course.shortname,image:course.image,url:course.url,sections:[{id:1,number:0,name:'Week 1 · 示例',content:[{tag:'p',children:[{text:'本周学习目标'},{tag:'strong',children:[{text:'：理解基础概念'}]}]},{tag:'ul',children:[{tag:'li',children:[{text:'阅读导学内容'}]},{tag:'li',children:[{text:'完成练习'}]}]}],items:[{id:10,name:'Introduction to learning',type:'page',description:'示例课程资料，不是真实 UCL 内容。',url:course.url,files:[]}]},{id:2,number:1,name:'Week 2 · 课程资料',items:[{id:20,name:'Lecture materials',type:'folder',description:'第二周讲义与练习',url:course.url,files:[{name:'Lecture 2.pdf',size:321000,url:'https://moodle.ucl.ac.uk/pluginfile.php/demo/lecture.pdf'},{name:'Exercises.txt',size:300,url:'https://moodle.ucl.ac.uk/pluginfile.php/demo/exercises.txt'}]}]}]};throw Error('演示模式不执行登录或下载');}
async function resolveMoodleProxy(){
 let timer;
 try{
  const route=await Promise.race([win.webContents.session.resolveProxy(moodleSite),new Promise(resolve=>{timer=setTimeout(resolve,5000)})]);
  return moodleProxy(route);
 }catch{return undefined}finally{clearTimeout(timer)}
}
async function rpc(method,args={},lane=foreground){
 if(isDemo&&!localMethods.has(method))return demo(method,args);
 return lane.request(method,args,localMethods.has(method)?undefined:resolveMoodleProxy);
}
const services=[{name:'UCL Moodle',description:'课程、作业、课程资料',url:'https://moodle.ucl.ac.uk'},{name:'UCL Library',description:'图书馆、文献、学习空间',url:'https://www.ucl.ac.uk/library/'},{name:'UCL Students',description:'学生支持、学业与校园事务',url:'https://www.ucl.ac.uk/students/'},{name:'UCL API',description:'学生开发者平台与校园数据接口',url:'https://uclapi.com/'}];
async function callTool(name,args={}){
 if(name==='deadlines'){
  if(!state.cache.deadlines){
   const sync=await moodleSync.refresh();
   if(!state.cache.deadlines)throw Error(sync.errors[0]||'请先连接 Moodle 并同步截止日期');
  }else autoSync();
  const sync=moodleSync.result().sync;
  return {...taskPage(state.cache.deadlines.data,state.cache.taskCoverage,args),syncedAt:state.cache.deadlines.at,syncErrors:sync.errors};
 }
 if(name==='task_details')return taskDetailPage(await rpc('task_details',{id:String(args.id)}),args);
 if(name==='library')return files();
 if(name==='todos')return state.todos;
 if(name==='services'){const q=String(args.query||'').toLowerCase();return services.filter(s=>!q||(s.name+s.description).toLowerCase().includes(q))}
 if(name==='add_todo'){const title=String(args.title||'').trim();if(!title||title.length>300)throw Error('待办标题需要 1–300 字');const due=String(args.due||'');if(due&&!/^\d{4}-\d{2}-\d{2}$/.test(due))throw Error('日期格式应为 YYYY-MM-DD');const task={id:crypto.randomUUID(),title,due,done:false};state.todos.push(task);save();emit({type:'workspace'});return task}
 if(!['courses','deadlines','browse','read_document','search_library'].includes(name))throw Error('工具未授权');
 return rpc(name,args);
}
const modelServices={getState:()=>state,save,getKey:()=>state.config.authMode==='codex-local'?accessToken():key(),getFetch:()=>createModelFetch(win.webContents.session)};
const taskService=createTaskService({...modelServices,rpc,stopWorker,getWindow:()=>win,dialog,emit,isChatBusy:()=>chatBusy,connectorHome});
const fileGuides=createFileGuides({...modelServices,
 read:(group,inspect)=>rpc('guide_sources',{group,inspect},guideReader),
 stop:()=>guideReader.stop(),
});
async function action(method,args={}){
 if(method==='updateStatus')return updates.status();
 if(method==='checkUpdates')return updates.check();
 if(method==='installUpdate')return updates.update();
 if(method==='moodleOnline'){autoSync(true);return true}
 if(accountBusy&&['taskDetails','summarizeTask','exportTask','courseImage','browse','download','downloadResources','organizeLibrary','chat','fileGuides'].includes(method))throw Error('请等 Moodle 登录操作结束后再读取课程');
 if(method==='fileGuides')return fileGuides.request(args);
 if(method==='cancelFileGuide'){fileGuides.reset();return true}
 if(taskService.handles(method))return taskService.handle(method,args);
 if(taskService.busy&&['browse','download','searchLibrary','organizeLibrary','chat','testConnection'].includes(method))throw Error('正在处理任务资料，请完成或停止后重试');
 if(method==='chats')return [...state.savedChats.filter(c=>c.id!==state.chatId),snapshotChat()].map(({id,title,updatedAt})=>({id,title,updatedAt,current:id===state.chatId})).sort((a,b)=>b.updatedAt-a.updatedAt);
 if(method==='newChat'||method==='switchChat'){
  if(chatBusy)throw Error('请先停止当前任务，再切换对话');
  const selected=method==='switchChat'?state.savedChats.find(c=>c.id===args.id):null;
  if(method==='switchChat'&&args.id===state.chatId)return true;
  if(method==='switchChat'&&!selected)throw Error('对话不存在');
  retainChat();state.chatId=selected?.id||crypto.randomUUID();state.conversations=selected?.conversations||[];state.agentSession=selected&&['model','protocol','baseUrl'].every(k=>selected[k]===state.config[k])?selected.agentSession:undefined;save();return true;
 }
 if(method==='models')return {models:state.config.authMode==='codex-local'?codexModels():state.modelCatalog?.baseUrl===state.config.baseUrl?state.modelCatalog.models:[],source:state.config.authMode==='codex-local'?'本机 Codex 模型目录':'服务模型目录'};
 if(method==='refreshModels'){
  if(state.config.authMode==='codex-local')return action('models');
  if(!state.config.shareData)throw Error('请先在设置中保存数据发送许可');
  if(!state.config.baseUrl)throw Error('请先配置模型服务');
  modelEndpoint(state.config.baseUrl);
  const apiKey=key();const response=await createModelFetch(win.webContents.session)(state.config.baseUrl.replace(/\/$/,'')+'/models',{headers:apiKey?{Authorization:`Bearer ${apiKey}`}:{},signal:AbortSignal.timeout(15000)});
  const body=await response.json();if(!Array.isArray(body.data))throw Error('服务未返回有效模型列表，可手动填写模型 ID');
  const models=body.data.filter(m=>typeof m.id==='string'&&m.id.length<=200).slice(0,300).map(m=>({id:m.id,name:m.id}));
  state.modelCatalog={baseUrl:state.config.baseUrl,models};save();return action('models');
 }
 if(method==='configureAgent'){
  if(chatBusy)throw Error('请先停止当前任务，再调整助手');
  const model=String(args.model||'').trim();if(!model||model.length>200)throw Error('模型名称需要 1–200 字');
  const options=agentOptions(args);
  const metadata=state.config.authMode==='codex-local'?codexModels().find(m=>m.id===model):undefined;
  if(options.reasoning!=='auto'&&metadata?.reasoningLevels.length&&!metadata.reasoningLevels.includes(options.reasoning))throw Error('该模型不支持所选推理强度');
  if(state.config.model!==model){fileGuides.reset();delete state.agentSession}
  state.config={...state.config,model,...options,modelContextWindow:metadata?.contextWindow||options.modelContextWindow};save();return visibleState().config;
 }
 if(method==='state')return visibleState();
 if(method==='homePhoto'){if(!state.homePhoto)return null;try{return {data:photoData(path.join(home,'home-photo')).data,...state.homePhoto}}catch{return null}}
 if(method==='selectHomePhoto'){
  const selected=await dialog.showOpenDialog(win,{title:'选择主页照片',properties:['openFile'],filters:[{name:'照片',extensions:['png','jpg','jpeg','webp']}]});if(selected.canceled)return null;
  const file=selected.filePaths[0],photo=photoData(file),temp=path.join(home,'home-photo.tmp');fs.writeFileSync(temp,photo.bytes,{mode:0o600});fs.renameSync(temp,path.join(home,'home-photo'));state.homePhoto={name:path.basename(file),position:50};save();return {...state.homePhoto,data:photo.data};
 }
 if(method==='positionHomePhoto'){if(!state.homePhoto)throw Error('请先选择主页照片');state.homePhoto.position=photoPosition(args.position);save();return state.homePhoto}
 if(method==='resetHomePhoto'){delete state.homePhoto;save();fs.rmSync(path.join(home,'home-photo'),{force:true});return true}
 if(method==='setAppearance')return setAppearance(args);
 if(method==='status')return moodleStatus();
 if(method==='login'||method==='logout'){
  if(accountBusy||chatBusy||taskService.busy||libraryBusy)throw Error('请先完成正在运行的任务，再切换 Moodle 登录');
  accountBusy=true;
  fileGuides.reset();
  const previous=savedMoodle();
  moodleSync.invalidate();background.stop();artwork.stop();stopWorker();
  let reset=false;
  try{
   const result=await rpc(method);
   if(!result.ok)throw Error('未完成登录。学校可能未开启移动服务，或登录已超时。');
   const current=savedMoodle();
   reset=method==='logout'||!previous.connected||!previous.account||previous.account!==current.account;
   if(reset)clearMoodleCache();
   return result;
  }finally{accountBusy=false;publishMoodle(reset)}
 }
 if(method==='refresh'){
  if(accountBusy)throw Error('请等 Moodle 登录操作结束后再同步');
  if(!isDemo&&!savedMoodle().connected)throw Error('请先连接 UCL Moodle');
  return {...await moodleSync.refresh({force:true}),status:moodleStatus()};
 }
 if(method==='browse')return rpc('browse',{course:String(args.course),rich:true,refresh:args.refresh===true});
 if(method==='courseImage')return rpc('course_image',{url:String(args.url)},artwork);
 if(['organizeLibrary','classifyFile','download','downloadResources'].includes(method)&&libraryBusy)throw Error('资料库正在下载或整理，请等当前操作完成。');
 if(method==='organizeLibrary'){
  libraryBusy=true;
  try{return await rpc('organize_downloads')}finally{libraryBusy=false}
 }
 if(method==='classifyFile'){
  const source=fs.realpathSync(String(args.path));if(!inside(library,source)||!fs.statSync(source).isFile())throw Error('仅能归档资料库中的文件');
  const course=args.courseId?(state.cache.courses?.data||[]).find(c=>String(c.id)===String(args.courseId)):null;if(args.courseId&&!course)throw Error('课程不存在，请重新同步');
  const folder=course?path.join(library,'Moodle',(course.id+' · '+course.name).replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').trim().slice(0,64).replace(/[ .]+$/,''),'手动归档'):path.join(library,'Personal');
  fs.mkdirSync(folder,{recursive:true});const resolvedFolder=fs.realpathSync(folder);if(!inside(library,resolvedFolder))throw Error('目标目录超出资料库');
  let dest=path.join(resolvedFolder,path.basename(source));if(source===dest)return true;if(fs.existsSync(dest))dest=path.join(resolvedFolder,crypto.randomUUID().slice(0,8)+'-'+path.basename(source));if(!inside(library,path.resolve(dest)))throw Error('目标目录超出资料库');
  // Both resolved paths are inside the intended library before this Windows move.
  fs.renameSync(source,dest);
  const manifest=path.join(connectorHome,'download-records.json');let records={};try{records=JSON.parse(fs.readFileSync(manifest,'utf8'))}catch{}
  const previous=records[path.relative(library,source)]||{};delete records[path.relative(library,source)];records[path.relative(library,dest)]={...previous,name:previous.name||path.basename(source),course:course?.name||'个人资料',section:course?'手动归档':'',activity:'',sectionNumber:null,sourceFolder:''};const temp=manifest+'.tmp';fs.writeFileSync(temp,JSON.stringify(records),{mode:0o600});fs.renameSync(temp,manifest);return true;
 }
 if(method==='download'||method==='downloadResources'){
  libraryBusy=true;
  try{
   if(method==='download')return await rpc('download',{url:String(args.url),courseId:args.courseId,moduleId:args.moduleId},downloads);
   return await rpc('download_resources',{courseId:args.courseId,ids:args.ids},downloads);
  }finally{libraryBusy=false}
 }
 if(method==='import'){const r=await dialog.showOpenDialog(win,{properties:['openFile','multiSelections'],filters:[{name:'学习资料',extensions:['pdf','txt','md','csv']}]});if(r.canceled)return [];for(const f of r.filePaths){const group=args.courseId?(state.cache.courses?.data||[]).find(c=>String(c.id)===String(args.courseId)):null;if(args.courseId&&!group)throw Error('课程不存在，请重新同步');const folder=group?path.join(library,'Moodle',(group.id+' · '+group.name).replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').trim().slice(0,64).replace(/[ .]+$/,''),'导入资料'):path.join(library,'Personal');if(!inside(library,folder))throw Error('资料目录无效');fs.mkdirSync(folder,{recursive:true});let name=path.basename(f),dest=path.join(folder,name);if(fs.existsSync(dest))dest=path.join(folder,Date.now()+'-'+name);fs.copyFileSync(f,dest,fs.constants.COPYFILE_EXCL)}return files()}
 if(method==='openFile'){const p=fs.realpathSync(String(args.path));if(!inside(library,p))throw Error('仅能打开资料库文件');shell.showItemInFolder(p);return true}
 if(method==='openLink'){await shell.openExternal(safeLink(String(args.url)));return true}
 if(method==='searchLibrary')return rpc('search_library',{query:String(args.query||''),rebuild:args.rebuild===true,scope:String(args.scope||'')});
 if(method==='services')return services;
 if(method==='addTodo')return callTool('add_todo',args);
 if(method==='toggleTodo'){const t=state.todos.find(x=>x.id===args.id);if(t)t.done=!t.done;save();return state.todos}
 if(method==='deleteTodo'){state.todos=state.todos.filter(x=>x.id!==args.id);save();return state.todos}
 if(method==='importCodex'){
  if(chatBusy)throw Error('请先停止当前对话');
  const imported=importCodex();
  fileGuides.reset();
  if(imported.apiKey){if(!safeStorage.isEncryptionAvailable())throw Error('系统密钥加密不可用，未导入');fs.writeFileSync(path.join(home,'model-key'),safeStorage.encryptString(imported.apiKey),{mode:0o600})}
  else fs.rmSync(path.join(home,'model-key'),{force:true});
  const sameService=['baseUrl','protocol','authMode'].every(k=>state.config[k]===imported.config[k]);
  state.config={...agentOptions(),...imported.config,shareData:sameService&&state.config.shareData===true};delete state.agentSession;save();return visibleState().config;
 }
 if(method==='saveConfig'){
  if(chatBusy)throw Error('请先停止当前对话');
  const baseUrl=String(args.baseUrl||'').trim(),model=String(args.model||'').trim();if(baseUrl)modelEndpoint(baseUrl);if(model.length>200)throw Error('模型名称过长');
  const protocol=args.protocol||'openai-completions';
  if(!['openai-completions','openai-responses','openai-codex-responses'].includes(protocol))throw Error('不支持的请求协议');
  const authMode=protocol==='openai-codex-responses'?'codex-local':'api-key';
  if(authMode==='codex-local'&&(state.config.authMode!=='codex-local'||baseUrl!==CODEX_URL||args.apiKey))throw Error('请使用一键接入 Codex 导入登录信息');
  if(args.apiKey){if(!safeStorage.isEncryptionAvailable())throw Error('系统密钥加密不可用，未保存 API key');fs.writeFileSync(path.join(home,'model-key'),safeStorage.encryptString(String(args.apiKey)),{mode:0o600})}
  if(args.clearKey)fs.rmSync(path.join(home,'model-key'),{force:true});
  fileGuides.reset();
  state.config={...agentOptions(state.config),baseUrl,model,protocol,authMode,shareData:args.shareData===true};delete state.agentSession;save();return visibleState().config;
 }
 if(method==='cancel'){controller?.abort();stopWorker();return true}
 if(method==='clearChat'){if(chatBusy)throw Error('请先停止当前对话');state.conversations=[];delete state.agentSession;save();return true}
 if(method==='testConnection'){
  if(chatBusy)throw Error('请先停止当前对话或连接测试');
  if(!state.config.baseUrl||!state.config.model)throw Error('请先保存模型地址和模型名称');
  // The test sends only a fixed sentence, never history, courses, or documents.
  if(!state.config.shareData)throw Error('请先勾选数据发送许可并保存，再测试连接');
  chatBusy=true;controller=new AbortController();let timedOut=false;
  const timer=setTimeout(()=>{timedOut=true;controller?.abort()},45000);
  const stages=['配置已读取'];
  try{
   const apiKey=state.config.authMode==='codex-local'?accessToken():key();
   stages.push(apiKey?'认证信息可用':'未配置密钥（尝试本地或免密服务）');
   await runAgent({messages:[{role:'user',content:'这是连接测试，请只回答：连接成功'}],config:state.config,apiKey,toolsEnabled:false,signal:controller.signal,fetchImpl:createModelFetch(win.webContents.session)});
   stages.push('服务可达','模型已回复');return {ok:true,stages};
  }catch(e){return {ok:false,stages,error:timedOut?'连接测试超时，请检查系统代理和服务地址':controller.signal.aborted?'连接测试已停止':e.message}}
  finally{clearTimeout(timer);controller=null;chatBusy=false;sendPet()}
 }
 if(method==='chat'){
  if(chatBusy)throw Error('请等待当前回答完成');
  if(!state.config.baseUrl||!state.config.model)throw Error('请先在设置中填写模型 API 地址和模型名称');
  if(!state.config.shareData)throw Error('请先在设置中允许将问题及相关课程资料发送到你配置的模型服务');
  const prompt=String(args.message||'').trim();if(!prompt||prompt.length>12000)throw Error('问题需要 1–12000 字');
  chatBusy=true;petStatus='正在思考…';sendPet();controller=new AbortController();let partialText='',timedOut=false;const timer=setTimeout(()=>{timedOut=true;controller?.abort()},agentOptions(state.config).timeoutSeconds*1000);
  state.conversations.push({role:'user',content:prompt});save();
  try{const result=await runAgent({session:state.agentSession,messages:state.conversations.filter(m=>!m.error).map(m=>({role:m.role,content:m.content})),config:state.config,apiKey:state.config.authMode==='codex-local'?accessToken():key(),callTool,onCheckpoint:session=>{state.agentSession=session;save()},onEvent:event=>{if(event.type==='delta')partialText+=event.text;emit(event)},signal:controller.signal,fetchImpl:createModelFetch(win.webContents.session)});state.agentSession=result.session;state.conversations.push({role:'assistant',content:result.text,meta:result.meta});save();return result.text}
  catch(e){if(e.session)state.agentSession=e.session;const message=controller.signal.aborted?(timedOut?'任务已超时，请调整任务超时设置或缩小范围':'任务已停止'):e.message;state.conversations.push({role:'assistant',content:partialText?partialText+'\n\n—— '+message:message,error:true});save();throw Error(message)}
  finally{clearTimeout(timer);controller=null;chatBusy=false;petStatus='陪你读书';sendPet();lifecycle?.notify()}
 }
 throw Error('未知操作');
}
app.whenReady().then(()=>{
 if(!primary)return;
 if(process.platform==='darwin')app.dock.setIcon(path.join(__dirname,'../renderer/assets/brand/ucatran.png'));
 if(process.platform==='win32')app.setAppUserModelId(app.isPackaged?windowsAppId:`${windowsAppId}.development`);
 app.setAboutPanelOptions({applicationName:'UCatran · 猫然',applicationVersion:app.getVersion(),copyright:'Catwarrior · Futuoran'});
 Menu.setApplicationMenu(Menu.buildFromTemplate([{label:'UCatran',submenu:[{role:'about',label:'关于 UCatran'},{type:'separator'},...(process.platform==='darwin'?[{role:'hide',label:'隐藏 UCatran'},{role:'hideOthers'},{role:'unhide'}]:[]),{type:'separator'},{role:'quit',label:'退出 UCatran'}]},{role:'editMenu'},{role:'viewMenu'},{role:'windowMenu'}]));
 win=new BrowserWindow({width:1280,height:850,minWidth:800,minHeight:600,title:'UCatran',backgroundColor:'#f4f6f8',...windowChrome(),icon:brandIcon,webPreferences:{preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true}});
 const installed=app.isPackaged&&process.platform==='win32'&&fs.existsSync(path.join(path.dirname(process.execPath),'Uninstall UCatran.exe'));
 updates=createUpdates({
  version:app.getVersion(),
  updater:installed?require('electron-updater').autoUpdater:null,
  changed:status=>emit({type:'updates',status}),
  canRestart:()=>!chatBusy&&!taskService.busy&&!accountBusy&&!libraryBusy&&!fileGuides.busy&&!moodleSync.isRunning()&&!foreground.isRunning(),
 });
 syncWindowTheme();
 if(process.platform==='win32'&&app.isPackaged){
  win.setAppDetails({appId:windowsAppId,appIconPath:process.execPath,relaunchCommand:`"${process.execPath}"`,relaunchDisplayName:'UCatran · 猫然'});
 }
 win.webContents.setWindowOpenHandler(()=>({action:'deny'}));win.webContents.on('will-navigate',e=>e.preventDefault());win.webContents.session.setPermissionRequestHandler((_w,_p,cb)=>cb(false));
 ipcMain.handle('app:action',async(event,method,args)=>{if(event.sender!==win.webContents||event.senderFrame!==win.webContents.mainFrame)throw Error('请求来源无效');try{return {ok:true,data:await action(method,args)}}catch(e){return {ok:false,error:e.message}}});
 ipcMain.handle('pet:action',async(event,method,args)=>{
  if(!petWin||event.sender!==petWin.webContents||event.senderFrame!==petWin.webContents.mainFrame)throw Error('请求来源无效');
  if(method==='state')return petState();
  if(method==='dragStart'){
   if(!Number.isFinite(args?.x)||!Number.isFinite(args?.y))throw Error('拖动坐标无效');
   const [x,y]=petWin.getPosition();petDrag={x,y,pointerX:args.x,pointerY:args.y};return true;
  }
  if(method==='dragMove'){
   if(!petDrag||!Number.isFinite(args?.x)||!Number.isFinite(args?.y))return false;
   const point={x:Math.round(args.x),y:Math.round(args.y)};
   const pos=clampPetPosition({x:petDrag.x+args.x-petDrag.pointerX,y:petDrag.y+args.y-petDrag.pointerY},screen.getDisplayNearestPoint(point).workArea);
   petWin.setPosition(pos.x,pos.y);return true;
  }
  if(method==='dragEnd'){petDrag=null;return true}
  if(method==='nudge'){
   if(!Number.isFinite(args?.dx)||!Number.isFinite(args?.dy))return false;
   const [x,y]=petWin.getPosition();const pos=clampPetPosition({x:x+Math.max(-24,Math.min(24,args.dx)),y:y+Math.max(-24,Math.min(24,args.dy))},screen.getDisplayNearestPoint({x,y}).workArea);petWin.setPosition(pos.x,pos.y);return true;
  }
  if(method==='hide')return setAppearance({petEnabled:false});
  if(method==='choose')return setAppearance({pet:args?.pet});
  if(method==='openChat'){if(win&&!win.isDestroyed()){win.show();if(win.isMinimized())win.restore();win.focus();emit({type:'navigate',view:'chat'})}return true}
  throw Error('未知桌宠操作');
 });
 win.loadFile(path.join(root,'renderer/index.html'));
 lifecycle=installLifecycle({app,window:win,icon:path.join(root,'renderer/assets/brand/ucatran.png'),onQuit:save,onStop:()=>{controller?.abort();stopWorker()},isBusy:()=>chatBusy});
 win.webContents.on('did-finish-load',()=>autoSync());
 win.on('show',()=>autoSync());
 powerMonitor.on('resume',()=>autoSync(true));
 setInterval(autoSync,60_000).unref();
 if(process.platform==='win32'){
  // Windows hides owned windows along with their owner. Keep the pet visible
  // while retaining native ownership, which excludes it from the taskbar.
  const keepPetVisible=()=>{if(petWin&&!petWin.isDestroyed()&&state.appearance.petEnabled)petWin.showInactive()};
  win.on('hide',keepPetVisible);
  win.on('minimize',keepPetVisible);
 }
 win.on('closed',()=>{win=null;if(petWin&&!petWin.isDestroyed())petWin.close()});
 syncPet();
 // Reminders apply only to explicit local tasks, while this app is running.
 setInterval(()=>{const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/London'}).format(new Date());for(const t of state.todos){const marker=t.id+':'+today;if(!t.done&&t.due&&t.due<=today&&!state.notified.includes(marker)){if(Notification.isSupported())new Notification({title:'学习待办提醒',body:t.title}).show();state.notified.push(marker)}}state.notified=state.notified.slice(-500);save()},60000).unref();
});
app.on('window-all-closed',()=>app.quit());app.on('before-quit',()=>{controller?.abort();fileGuides.reset();moodleSync.invalidate();background.stop();artwork.stop();downloads.stop();stopWorker()});

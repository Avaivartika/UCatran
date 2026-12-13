const $=s=>document.querySelector(s);const page=$('#page');let state,view='home',busy=false,trace=[],streamText='',currentCourse=null;let drafts={};
// Keep the latest response in view without pulling readers away from older messages.
function followConversation(messages){
 if(messages.querySelector('.chat-intro'))return;
 let pinned=true;
 messages.addEventListener('scroll',()=>{pinned=messages.scrollHeight-messages.scrollTop-messages.clientHeight<40});
 const observer=new ResizeObserver(()=>{
  if(!messages.isConnected){observer.disconnect();return}
  if(pinned)messages.scrollTop=messages.scrollHeight;
 });
 observer.observe(messages);
}
const compactChat=matchMedia('(max-width: 530px), (max-height: 385px)');
function sizePrompt(input){
 if(input)input.placeholder=compactChat.matches?'向助手提问…':input.title;
}
compactChat.addEventListener('change',()=>sizePrompt($('#prompt')));
const names={home:'工作台',chat:'学习助手',courses:'我的课程',deadlines:'截止日期',library:'资料库',todos:'学习待办',services:'校园服务',settings:'设置'};
const icons={home:'◫',chat:'✧',courses:'▤',deadlines:'◷',library:'▱',todos:'☑',services:'◇',settings:'⚙'};
const toolNames={courses:'查询课程',deadlines:'查询截止日期',browse:'读取课程内容',library:'查看资料库',search_library:'全文检索资料',read_document:'读取资料',todos:'查看待办',add_todo:'添加待办',services:'查找服务'};
function el(tag,cls,text){const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n}
function btn(text,fn,cls=''){const b=el('button',cls,text);b.onclick=async()=>{b.disabled=true;try{await fn()}catch(e){notice(e.message)}finally{b.disabled=false}};return b}
function notice(text=''){$('#notice').textContent=text}
async function api(method,args){const r=await window.study.call(method,args);if(!r.ok)throw Error(r.error);return r.data}
function date(ts){return ts?new Intl.DateTimeFormat('zh-CN',{timeZone:'Europe/London',year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(new Date(ts*1000)):'日期未提供'}
function empty(title,description){const n=el('div','empty');n.append(el('strong','',title),el('span','',description));return n}
function panel(title){const n=el('section','panel');if(title)n.append(el('h2','',title));return n}
function source(k){const c=state.cache[k];return el('div','source-note',c?'上次读取 · '+new Date(c.at).toLocaleString('zh-CN')+' · 来自 Moodle'+(state.demo?' · 示例数据':''):'尚未同步 Moodle 数据')}
function applyAppearance(){const a=state.appearance||{theme:'green',pet:'kitty',petEnabled:false};document.documentElement.dataset.theme=a.theme;const toggle=$('#theme-toggle');const next={green:'米黄',yellow:'淡粉',pink:'草绿'}[a.theme];toggle.textContent=next;toggle.setAttribute('aria-label',`切换到${next}主题`);document.querySelectorAll('[data-theme-choice]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.themeChoice===a.theme)));document.querySelectorAll('[data-pet-choice]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.petChoice===a.pet)));if($('#pet-enabled'))$('#pet-enabled').checked=a.petEnabled}
async function changeAppearance(patch){state.appearance=await api('setAppearance',patch);applyAppearance()}
$('#theme-toggle').onclick=async()=>{try{await changeAppearance({theme:{green:'yellow',yellow:'pink',pink:'green'}[state.appearance.theme]})}catch(e){notice(e.message)}};
function showMoodleStatus(){
 const {connected,phase,errors}=state.moodle;
 const status=$('#connection');
 status.textContent=!connected?'未连接 Moodle':state.demo?'演示模式':
  !navigator.onLine?'离线 · 使用缓存':phase==='login'?'登录失效 · 使用缓存':
  phase==='stale'?'同步失败 · 使用缓存':phase==='syncing'?'Moodle 正在同步…':
  phase==='ready'?'已连接 Moodle':'已保存 Moodle 登录';
 status.title=errors?.join('；')||'';
 $('#refresh').setAttribute('aria-busy',String(phase==='syncing'));
 const detail=$('#moodle-status-detail');
 if(detail)detail.textContent=[status.textContent,status.title].filter(Boolean).join(' · ');
}
const applyMoodleButton=btn('显示已同步的数据',()=>render(),'small');
applyMoodleButton.hidden=true;
$('#notice').after(applyMoodleButton);
function acceptMoodle(cache,status,reset=false){
 if(!state)return;
 const updated=['courses','deadlines'].some(key=>cache[key]?.at!==state.cache[key]?.at);
 state.cache=cache;
 state.moodle=status;
 if(reset){state.taskBriefs={};coverRequests.clear()}
 showMoodleStatus();
 if(!updated&&!reset)return;
 taskDetailsCache.clear();
 if(view==='courses'&&currentCourse&&!reset)return;
 if(!['home','courses','deadlines'].includes(view))return;
 if(!reset&&(activeTaskWork||$('.task-note details[open]')||document.activeElement?.matches('input, select, textarea'))){
  applyMoodleButton.hidden=false;
  return;
 }
 if(reset){currentCourse=null;++courseRequest}
 render();
}
async function load(){state=await api('state');applyAppearance();showMoodleStatus();$('#demo').textContent=state.demo?'演示数据':'';return state}
async function refresh(){
 notice('正在同步课程和截止日期…');
 const r=await api('refresh');
 acceptMoodle(r.cache,r.status);
 const coverage=r.cache.taskCoverage;
 const issues=(coverage?.warnings?.length||0)+(coverage?.data||[]).reduce((n,c)=>n+(c.ok?0:1)+(c.warnings?.length||0),0);
 notice(r.errors.length?'同步未完成，已保留上次读取的数据。'+r.errors.join('；'):issues?'任务列表已更新。有 '+issues+' 项读取情况需核对，请查看截止日期页。':'同步完成。截止日期不代表作业尚未提交。');
}
async function go(v){const request=++courseRequest;view=v;currentCourse=null;notice();await load();if(request===courseRequest){render();window.scrollTo(0,0)}}
function render(){applyMoodleButton.hidden=true;document.querySelectorAll('nav button').forEach(b=>b.classList.toggle('active',b.dataset.view===view));$('#title').textContent=names[view];page.replaceChildren();({home,chat,courses,deadlines,library,todos,services,settings}[view])();showMoodleStatus()}
for(const [v,title] of Object.entries(names)){
 const b=btn('',()=>go(v)),icon=el('span','',icons[v]);
 b.dataset.view=v;b.title=title;b.setAttribute('aria-label',title);icon.setAttribute('aria-hidden','true');
 b.append(icon,el('span','label',title));$('#nav').append(b);
}
$('#refresh').onclick=async()=>{const b=$('#refresh');b.disabled=true;try{await refresh()}catch(e){notice(e.message)}finally{b.disabled=false}};
function updateHomeVerse(){
 const verse=$('#home-verse');
 if(!verse)return;
 const lyric=homeLyricAt(Date.now());
 verse.lang=lyric.language;
 verse.textContent=lyric.line;
 const source=$('#home-verse-source');
 source.lang=lyric.language;
 source.textContent=lyric.title+' · '+lyric.writer+' ↗';
 source.title=lyric.collection;
 source.dataset.url=lyric.url;
}
let verseTimer;
function scheduleHomeVerse(){
 clearTimeout(verseTimer);
 updateHomeVerse();
 verseTimer=setTimeout(scheduleHomeVerse,HOME_LYRIC_INTERVAL-Date.now()%HOME_LYRIC_INTERVAL);
}
scheduleHomeVerse();
document.addEventListener('visibilitychange',()=>{if(!document.hidden)scheduleHomeVerse()});
function home(){
 const hero=el('section','hero'),copy=el('div','hero-copy');
 const verse=el('h2');verse.id='home-verse';
 const attribution=btn('',()=>api('openLink',{url:attribution.dataset.url}),'home-verse-source');
 attribution.id='home-verse-source';
 copy.append(verse,attribution);
 const r=el('div','row');
 const connected=state.moodle.connected&&state.moodle.phase!=='login';
 r.append(btn('制定学习计划',()=>{go('chat').then(()=>{$('#prompt').value='根据我的课程、截止日期和待办，帮我规划未来一周的学习。'})},'primary'),
  connected?btn('查看我的课程',()=>go('courses')):btn('连接 UCL Moodle',login));
 copy.append(r);
 hero.append(copy);page.append(hero);applyHomePhoto(hero);updateHomeVerse();
 const stats=el('div','grid');for(const [label,num,sub] of [['我的课程',state.cache.courses?.data.length??'—','YOUR COURSES'],['未来截止事项',state.cache.deadlines?.data.filter(t=>isUpcomingDeadline(t)).length??'—','UPCOMING'],['学习待办',state.todos.filter(x=>!x.done).length,'TO DO']]){const n=el('div','stats');n.append(el('span','muted',label),el('strong','',typeof num==='number'?String(num).padStart(2,'0'):num),el('small','',sub));stats.append(n)}page.append(stats);
 const chapter=el('div','chapter');chapter.append(el('span','','/ 近期安排'),el('span','',''));page.append(chapter);
 const cols=el('div','columns'),due=panel('截止事项'),tasks=panel('待办事项');const ds=(state.cache.deadlines?.data||[]).filter(t=>isUpcomingDeadline(t)).sort((a,b)=>a.timestamp-b.timestamp);if(!ds.length)due.append(empty('暂无截止事项','连接 Moodle 后，在这里查看截止日期。'));else ds.slice(0,4).forEach(d=>due.append(deadlineRow(d)));if(!state.todos.length)tasks.append(empty('暂无待办','添加任务后，可在这里查看进度。'));else state.todos.slice(0,4).forEach(t=>tasks.append(taskRow(t)));tasks.append(btn('管理学习待办 →',()=>go('todos'),'ghost'));cols.append(due,tasks);page.append(cols);const footer=el('div','home-footer');footer.append(el('span','','UCATRAN / PERSONAL WORKSPACE'),el('span','',''));page.append(footer);
}
async function login(){notice('请在打开的浏览器中完成 UCL 登录和 MFA。等待登录期间可使用本地功能。');await api('login');await refresh()}
function deadlineRow(d){const row=el('div','list-row');const text=el('div','grow');text.append(el('div','',d.name),el('small','',d.course||'Moodle 日历'));row.append(text,el('span','date',date(d.timestamp)));if(d.url)row.append(btn('↗',()=>api('openLink',{url:d.url}),'small'));return row}
function taskRow(t){const row=el('div','list-row');const check=el('input','check');check.type='checkbox';check.checked=t.done;check.setAttribute('aria-label','完成 '+t.title);check.onchange=async()=>{state.todos=await api('toggleTodo',{id:t.id});render()};const text=el('div','grow'+(t.done?' done':''));text.append(el('div','',t.title),el('small','',t.due||'未设置日期'));row.append(check,text,btn('删除',async()=>{state.todos=await api('deleteTodo',{id:t.id});render()},'ghost small'));return row}
function todos(){const p=panel('添加待办');const form=el('form','task-form'),title=el('input'),due=el('input');title.placeholder='例如：阅读第一周讲义';title.required=true;title.maxLength=300;title.setAttribute('aria-label','待办标题');due.type='date';due.setAttribute('aria-label','待办日期');const add=el('button','primary','添加');form.append(title,due,add);form.onsubmit=async e=>{e.preventDefault();try{await api('addTodo',{title:title.value,due:due.value});await load();render()}catch(e){notice(e.message)}};p.append(form,el('p','hint','待办只保存到本机，不会修改 Moodle。应用运行时，每天提醒当天及已逾期的未完成待办（以伦敦日期为准）。'));page.append(p);const board=el('div','board');for(const done of [false,true]){const lane=el('section','board-lane'),items=state.todos.filter(t=>t.done===done),heading=el('h3');heading.append(el('span','',done?'● 已完成':'● 待完成'),el('span','',String(items.length).padStart(2,'0')));lane.append(heading);if(!items.length)lane.append(empty(done?'暂无已完成事项':'暂无待办',done?'已完成的任务显示在这里。':'在上方添加任务。'));items.forEach(t=>lane.append(taskRow(t)));board.append(lane)}page.append(board)}
async function services(){page.append(el('p','hint','常用 UCL 官方入口。当前支持查找并打开网站；不代表已连接账户或能自动办理事务。'));const data=await api('services');if(view!=='services')return;const search=el('input','search');search.placeholder='搜索图书馆、学生支持、Moodle…';const grid=el('div','grid');function draw(){grid.replaceChildren();for(const s of data.filter(x=>(x.name+x.description).toLowerCase().includes(search.value.toLowerCase()))){const card=el('div','course');card.append(el('div','service-icon','◇'),el('h3','',s.name),el('small','',s.description),btn('打开入口 ↗',()=>api('openLink',{url:s.url})));grid.append(card)}}search.oninput=draw;page.append(search,grid);draw()}
function appearanceSettings(){
 const p=panel('外观与桌宠');p.append(el('p','hint','选择页面色调，保留光影效果和背景花纹。'));
 const themes=el('div','theme-options');for(const [id,name,description] of [['green','草木绿','草木与日光'],['yellow','米黄色','柔和的米色与日光'],['pink','淡粉色','轻柔的樱粉与日光']]){const b=btn('',()=>changeAppearance({theme:id}),'theme-choice');b.dataset.themeChoice=id;b.setAttribute('aria-pressed',String(state.appearance.theme===id));b.append(el('span','theme-swatch '+id),el('strong','',name),el('small','',description));themes.append(b)}p.append(themes,homePhotoSettings());
 const label=el('label','pet-switch'),enabled=el('input');enabled.type='checkbox';enabled.id='pet-enabled';enabled.checked=state.appearance.petEnabled;enabled.onchange=async()=>{try{await changeAppearance({petEnabled:enabled.checked})}catch(e){notice(e.message);applyAppearance()}};label.append(enabled,el('span','','显示桌宠'));p.append(label,el('p','hint','直接拖住角色即可移动；点击互动，双击打开助手，右键切换或隐藏。桌宠随应用退出。'));
 const pets=el('div','pet-options');for(const [id,name] of Object.entries({kitty:'Kitty',cinnamoroll:'玉桂狗',usagi:'乌撒奇',chiikawa:'吉伊',hachiware:'小八',momonga:'莫莫咖',mymelody:'美乐蒂（淡粉）',pompompurin:'布丁狗',goblin:'哥布林'})){const b=btn('',()=>changeAppearance({pet:id,petEnabled:true}),'pet-choice');b.dataset.petChoice=id;b.setAttribute('aria-label',`选择${name}`);b.setAttribute('aria-pressed',String(state.appearance.pet===id));const img=el('img');img.src=`assets/pets/${id}.svg`;img.alt='';b.append(img,el('span','',name));pets.append(b)}p.append(pets);return p;
}
let updateStatus;
function showUpdateStatus(status){
 if(status)updateStatus=status;
 const feedback=$('#update-feedback');
 if(!feedback)return;
 const {phase,available,percent,error}=status||{phase:'loading'};
 const labels={
  loading:'',
  idle:'通过 GitHub 检查正式版。',
  checking:'正在检查更新…',
  current:'已经是最新版本。',
  available:'发现新版 '+available+'。',
  downloading:'正在下载 '+available+' · '+percent+'%',
  downloaded:status?.waiting?'新版已通过校验，当前任务完成后将自动重启安装。':'新版 '+available+' 已下载并通过校验。',
  installing:'正在重启并安装 '+available+'…',
  error:'检查更新失败。',
  unsupported:'应用内更新适用于 Windows 安装版。',
 };
 feedback.textContent=status?.recovering?'连接中断，正在切换网络路径并自动重试…':labels[phase]+(error?' '+error:'');
 const check=$('#check-updates'),install=$('#install-update'),progress=$('#update-progress');
 check.hidden=['unsupported','downloaded','installing'].includes(phase);
 check.disabled=['loading','checking','downloading'].includes(phase);
 install.hidden=!!status?.waiting||!['available','downloading','downloaded','installing'].includes(phase);
 install.disabled=['downloading','installing'].includes(phase);
 install.textContent=phase==='downloaded'?'重启安装':phase==='installing'?'正在安装…':'一键更新';
 progress.hidden=phase!=='downloading';
 progress.value=percent||0;
}
function updateSettings(){
 const p=panel('软件更新');
 p.append(el('p','hint','当前版本 '+state.version));
 const feedback=el('p','hint');feedback.id='update-feedback';feedback.setAttribute('role','status');p.append(feedback);
 const progress=el('progress');progress.id='update-progress';progress.max=100;progress.setAttribute('aria-label','更新下载进度');p.append(progress);
 const actions=el('div','row');
 const check=el('button','','检查更新'),install=el('button','primary','一键更新');
 check.id='check-updates';install.id='install-update';
 check.onclick=async()=>{try{showUpdateStatus(await api('checkUpdates'))}catch(e){feedback.textContent=e.message}};
 install.onclick=async()=>{try{showUpdateStatus(await api('installUpdate'))}catch(e){feedback.textContent=e.message}};
 actions.append(check,install);p.append(actions);
 const container=el('div');
 container.append(p);
 queueMicrotask(()=>{
  if(!container.isConnected)return;
  showUpdateStatus(updateStatus);
  if(!updateStatus)api('updateStatus').then(status=>{if(!updateStatus)showUpdateStatus(status)}).catch(error=>{feedback.textContent=error.message});
 });
 return container;
}
function settings(){const wrap=el('div','settings'),connect=panel('Moodle 连接');wrap.append(appearanceSettings());const health=el('p','hint');health.id='moodle-status-detail';connect.append(health,el('p','hint','使用 UCL 登录和 MFA。应用保留授权，并在后台同步课程与任务。'));const row=el('div','row');row.append(btn('连接 / 重新登录',login,'primary'),btn('退出 Moodle',async()=>{await api('logout');notice('已退出 Moodle。已下载资料仍保留。')}),btn('停止等待登录',()=>api('cancel')));connect.append(row);wrap.append(connect,updateSettings());
const p=panel('模型服务'),form=el('form');
const quick=el('div','codex-connect');quick.append(btn('一键接入 Codex',async()=>{state.config=await api('importCodex');await load();render();notice('已导入 Codex 配置。请确认数据发送许可并保存，再测试连接。')},'primary'),el('p','hint',state.config.authMode==='codex-local'?'已读取本机 Codex · ChatGPT 登录，尚不代表网络连接成功。每次对话读取最新登录信息；过期时请先在 Codex 刷新登录。':'导入本机 Codex 的模型、服务地址及认证。支持 ChatGPT 文件登录和 API Key 配置。'));p.append(quick);
const protocolLabel=el('label','','接入方式'),protocol=el('select');protocol.id='setting-protocol';protocolLabel.htmlFor=protocol.id;
for(const [value,label] of [['openai-completions','自定义 API · Chat Completions'],['openai-responses','自定义 API · Responses'],...(state.config.authMode==='codex-local'?[['openai-codex-responses','Codex · 本机 ChatGPT 登录']]:[])]){const o=el('option','',label);o.value=value;protocol.append(o)}protocol.value=state.config.protocol||'openai-completions';form.append(protocolLabel,protocol);const values={};for(const [key,label,placeholder,type] of [['baseUrl','API Base URL','https://your-provider.example/v1','text'],['model','模型名称','服务商提供的模型 ID','text'],['apiKey','API Key',state.config.hasKey?'已加密保存；留空保持原值':'仅保存在本机系统加密存储','password']]){const id='setting-'+key;const l=el('label','',label);l.htmlFor=id;const inp=el('input');inp.id=id;inp.type=type;inp.placeholder=placeholder;inp.autocomplete='off';inp.value=key==='apiKey'?'':state.config[key]||'';values[key]=inp;form.append(l,inp)}const updateMode=()=>{const local=protocol.value==='openai-codex-responses';values.baseUrl.disabled=local;values.apiKey.disabled=local;values.apiKey.placeholder=local?'使用 Codex 本机登录，无需 API Key':state.config.hasKey?'已加密保存；留空保持原值':'仅保存在本机系统加密存储';if(local)values.baseUrl.value='https://chatgpt.com/backend-api/codex';else if(values.baseUrl.value==='https://chatgpt.com/backend-api/codex')values.baseUrl.value='https://api.openai.com/v1'};protocol.onchange=updateMode;updateMode();form.append(el('p','hint','自定义 API 支持 Chat Completions 和 Responses，填写服务根地址（通常以 /v1 结尾）。Codex 登录由本机配置提供，无需复制令牌。'));
const consent=el('label','consent'),box=el('input');box.type='checkbox';box.checked=state.config.shareData;consent.append(box,el('span','','允许助手将我的问题、对话历史及任务相关的课程 / 资料工具结果发送到上述模型服务。Moodle 登录 token 不发送给模型。'));form.append(consent);const save=el('button','primary','保存模型设置');form.append(save);form.onsubmit=async e=>{e.preventDefault();save.disabled=true;try{state.config=await api('saveConfig',{baseUrl:values.baseUrl.value,model:values.model.value,apiKey:values.apiKey.value,protocol:protocol.value,shareData:box.checked});values.apiKey.value='';notice('模型设置已保存，请测试连接')}catch(e){notice(e.message)}finally{save.disabled=false}};p.append(form,btn('测试已保存的连接',async()=>{notice('正在测试：读取配置 → 检查认证 → 请求模型（仅发送固定测试句）…');const r=await api('testConnection');notice(r.stages.join(' → ')+(r.ok?' · 连接可用':' → '+r.error))},'small'),btn('停止连接测试',()=>api('cancel'),'ghost small'),btn('删除已保存的 API Key',async()=>{await api('saveConfig',{...state.config,clearKey:true});await load();render();notice('API Key 已删除')},'ghost small'));wrap.append(p);const about=panel('关于 UCatran');about.append(el('p','hint','Pi 引擎驱动的桌面学习助手\n基于 Mattlo0546/moodle-mcp（MIT）构建，保留上游许可。此版本没有校园办事写入、教务课表同步、云盘或第三方插件市场。'),btn('查看连接器源项目 ↗',()=>api('openLink',{url:'https://github.com/Mattlo0546/moodle-mcp'}),'small'));wrap.append(about);page.append(wrap)}
function chat(){const layout=el('div','chat-layout'),messages=el('div','messages');layout.append(chatSessions());if(!state.conversations.length){const intro=el('div','chat-intro');intro.append(el('span','logo','✧'),el('h2','','问学'),el('p','muted','查询课程、检索资料、整理笔记。'));const prompts=el('div','prompts');for(const q of ['本周有什么截止事项？','列出我的课程','总结资料库中的文件'])prompts.append(btn(q,()=>{$('#prompt').value=q}));intro.append(prompts);messages.append(intro)}for(const m of state.conversations){const bubble=el('div','bubble '+m.role+(m.error?' error':''));bubble.append(el('div','speaker',m.role==='user'?'你':m.meta?`UCatran · ${m.meta.model} · ${effortNames[m.meta.reasoning]||m.meta.reasoning} · ${m.meta.turns} 轮${m.meta.compactions?' · 已压缩 '+m.meta.compactions+' 次':''}`:'UCatran'));const text=el('div');richText(text,m.content);bubble.append(text);if(m.error)bubble.append(btn('继续此任务',()=>{const input=$('#prompt');input.value='请根据已完成的工具结果继续上一项任务，先检查现状，避免重复新增待办。';input.focus()},'small'));messages.append(bubble)}if(busy){const live=el('div','bubble');live.id='stream-answer';live.textContent=streamText||'正在连接模型…';messages.append(live)}layout.append(messages);const traces=el('div','trace');traces.id='trace';traces.textContent=trace.join('\n');const activity=el('details','task-activity');const activityLabel=el('summary','','执行记录');activityLabel.id='activity-status';activity.append(activityLabel,traces);layout.append(activity);
const form=el('form','composer'),input=el('textarea');input.id='prompt';input.value=drafts[state.chatId]||'';input.oninput=()=>{drafts[state.chatId]=input.value;input.style.height='auto';input.style.height=Math.min(180,Math.max(64,input.scrollHeight))+'px'};input.title=state.config.model?'输入问题，或让助手帮你安排学习…':'先在设置中连接模型，即可开始工具调用对话';sizePrompt(input);input.setAttribute('aria-label','向助手提问');input.maxLength=12000;const foot=el('div','composer-footer');foot.append(el('small','',busy?'助手正在处理，可随时停止':'Enter 发送 · Shift + Enter 换行 · 课程结果可溯源'));const send=el('button','primary',busy?'处理中…':'发送 ↑');send.disabled=busy;foot.append(send);if(busy)foot.append(btn('停止',()=>api('cancel'),'small'));form.append(input,foot);form.onsubmit=async e=>{e.preventDefault();if(busy||!input.value.trim())return;const message=input.value.trim();drafts[state.chatId]='';notice();busy=true;trace=[];streamText='';state.conversations.push({role:'user',content:message});render();try{await api('chat',{message})}catch(e){notice(e.message)}finally{busy=false;await load();if(view==='chat')render()}};input.onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();form.requestSubmit()}};layout.append(form);page.append(layout);followConversation(messages)}
window.study.onEvent(async e=>{if(e.type==='appearance'){state.appearance=e.appearance;applyAppearance()}if(e.type==='navigate'){await go(e.view)}if(e.type==='compaction'){trace.push(`上下文已压缩：约 ${e.before} → ${e.after} tokens`);if($('#trace'))$('#trace').textContent=trace.join('\n')}if(e.type==='phase'&&$('#stream-answer')&&!streamText)$('#stream-answer').textContent=e.text;if(e.type==='delta'){const messages=$('.messages'),follow=messages&&messages.scrollHeight-messages.scrollTop-messages.clientHeight<100;streamText+=e.text;if($('#stream-answer'))$('#stream-answer').textContent=streamText;if(follow)messages.scrollTop=messages.scrollHeight}if(e.type==='tool'){const label=toolNames[e.name]||e.name;const phase=e.status==='running'?label+'…':e.status==='error'?label+'未完成，正在处理…':'正在整理结果…';if($('#stream-answer')&&!streamText)$('#stream-answer').textContent=phase;if($('#activity-status'))$('#activity-status').textContent='执行记录 · '+phase;trace.push(`${e.status==='running'?'◌':e.status==='done'?'✓':'!'} ${toolNames[e.name]||e.name}`);if($('#trace'))$('#trace').textContent=trace.join('\n')}if(e.type==='workspace')await load()});
window.study.onEvent(e=>{
 if(e.type==='moodleSync')acceptMoodle(e.cache,e.status,e.reset);
 if(e.type==='updates')showUpdateStatus(e.status);
});
window.addEventListener('online',()=>{if(state)showMoodleStatus();api('moodleOnline').catch(()=>{})});
window.addEventListener('offline',()=>{if(state)showMoodleStatus()});
(async()=>{try{await load();render()}catch(e){notice(e.message)}})();

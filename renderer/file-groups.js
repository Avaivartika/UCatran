/* Shared presentation and model-backed descriptions for the course and the library. */
const openFileGroups=new Map();

function fileCategory({section,activity,folder,files}){
 const title=[activity,folder,...files.map(f=>f.name)].join(' ').replace(/[_-]/g,' ');
 if(/^(?:(?:final|formative|summative|midterm)\s+)?(?:assessments?|coursework|assignments?|考核|作业)(\s|$|[-:：])/i.test(String(section).trim()))return '作业与考核';
 const kinds=[
  ['作业与考核',/coursework|assessment|assignment|rubric|marking criteria|submission|exam\b|task brief|作业|考试|评分|任务说明/i],
  ['规范与标准',/\b(?:code of practice|design standards?|british standard|iso \d+|bs (?:en )?\d+)\b|设计规范|技术标准/i],
  ['图纸与地图',/\b(?:site plans?|floor plans?|boundary map|location map|elevations?|drawings?)\b|\.(?:dwg|dxf|rvt)\b|平面图|地图|图纸/i],
  ['工具与安装',/\b(?:install(?:ation|er)?|activate|setup|toolkit|tools?)\b|安装|激活/i],
  ['照片与图片',/\b(?:photos?|photographs?|images?|screenshots?)\b|照片|图片/i],
  ['音视频',/\b(?:recordings?|videos?|podcasts?)\b|\.(?:mp[34]|m4[av]|webm|wav|mov|avi|mkv)\b|录像|录音|视频/i],
  ['阅读与参考',/\b(?:brochures?|reports?|articles?|references?|textbooks?)\b|阅读|参考/i],
  ['课件与讲义',/slide|presentation|handout|lecture.*\.pdf|\.pptx?\b|课件|讲义/i],
  ['练习与模型',/exercise|demo|practice|tutorial|workshop|simulation|modelling|\.3dm\b|\.ghx?\b|练习|模型/i],
  ['数据与表格',/spreadsheet|dataset|\.csv\b|\.xlsx?\b|\.epw\b|数据|表格/i],
  ['阅读与参考',/reading|reference|textbook|paper|article|guide|\.pdf\b|阅读|参考/i],
 ];
 const match=kinds.find(([,pattern])=>pattern.test(title));
 if(match)return match[0];
 if(files.length&&files.every(f=>/\.(?:jpe?g|png|gif|webp|tiff?|heic|avif|bmp|svg)$/i.test(f.name)))return '照片与图片';
 return '其他资料';
}

function fileGroupStats(files,course){
 const dates=files.map(f=>course?f.modified:f.sourceModified).filter(Boolean);
 const parts=[files.length+' 份'];
 const bytes=files.reduce((sum,f)=>sum+(f.size||0),0);
 if(bytes)parts.push((files.some(f=>f.size==null)?'至少 ':'')+readableBytes(bytes));
 if(course){
  const states=files.map(f=>courseFileState(f).id);
  const current=states.filter(id=>id==='current').length;
  const updates=states.filter(id=>id==='updated').length;
  const failed=states.filter(id=>id==='failed').length;
  parts.push(current===files.length?'全部已下载':current?'已下载 '+current+' 份':'尚未下载');
  if(updates)parts.push(updates+' 份需更新');
  if(failed)parts.push(failed+' 份未完成');
 }
 if(dates.length)parts.push('最近更新 '+fileDate(Math.max(...dates)).split(' ')[0]);
 return parts.join(' · ');
}

function fileDisclosure({key,title,subtitle,kind,initial,filtered=false}){
 const details=el('details',kind);
 if(filtered)key='filter:'+key;
 details.dataset.foldKey=key;
 const summary=el('summary','file-disclosure-header');
 const heading=el('div','file-disclosure-heading');
 heading.append(el('strong','',title),el('small','course-file-metadata',subtitle));
 summary.append(heading);
 details.append(summary);
 details.open=openFileGroups.get(key)??initial;
 summary.addEventListener('click',event=>{
  if(!event.defaultPrevented)openFileGroups.set(key,!details.open);
 });
 return {details,summary,heading};
}

function fileFoldControls(root){
 const row=el('div','file-fold-controls');
 for(const [label,mode] of [['全部展开','all'],['只看分组','groups'],['全部收起','none']]){
  row.append(btn(label,()=>{
   for(const item of root.querySelectorAll('details[data-fold-key]')){
    item.open=mode==='all'||(mode==='groups'&&!item.parentElement.closest('details[data-fold-key]'));
    openFileGroups.set(item.dataset.foldKey,item.open);
   }
  },'ghost small'));
 }
 return row;
}

function groupGuideController(root,onBatch){
 const registered=new Map(),toolbar=el('div','file-guide-toolbar');
 const enabled=()=>state.config.shareData&&state.config.model&&state.config.baseUrl&&!state.demo;
 const status=el('span','course-file-metadata'),panel=el('div','guide-reading-list');
 status.setAttribute('role','status');
 let running=false,stopped=false,restored=false,progress='';
 const list=btn('阅读顺序',()=>{panel.hidden=!panel.hidden;report()},'small ghost');
 const stop=btn('停止',async()=>{stopped=true;await api('cancelFileGuide')},'small ghost');
 panel.hidden=true;
 toolbar.append(status,list,stop,panel);

 function score(item){
  if(item.result?.priority)return ['先读','随后读','按需查'].indexOf(item.result.priority);
  if(!item.automatic)return 20;
  const title=item.title;
  if(/coursework[\s_-]*brief|assignment[\s_-]*brief|assessment[\s_-]*brief|rubric|marking criteria|评分|作业要求/i.test(title))return 3;
  if(/brief|task instructions?|project requirements?|任务说明/i.test(title))return 4;
  if(/handout|takeaways?|introduction|overview|instructions?|lecture|讲义|概述/i.test(title))return 5;
  if(/\.pdf$|\.docx$|\.pptx$/i.test(item.facts.files[0].name))return 6;
  return 10;
 }
 function jump(item){
  const block=item.line.closest('details');
  const chapter=block?.parentElement.closest('details');
  if(chapter){chapter.open=true;openFileGroups.set(chapter.dataset.foldKey,true)}
  block?.scrollIntoView({block:'center'});
  block?.querySelector('summary')?.focus({preventScroll:true});
 }
 function report(){
  const entries=[...registered.values()],visible=entries.filter(item=>item.line.isConnected);
  const complete=entries.filter(item=>item.result?.summary).length;
  toolbar.hidden=!entries.length||state.demo;
  stop.hidden=!running;
  list.hidden=!entries.length;
  list.textContent=panel.hidden?'阅读顺序':'收起顺序';
  list.setAttribute('aria-expanded',String(!panel.hidden));
  status.textContent=running?progress:'AI 导读 · 已分析 '+complete+' / '+entries.length+' 组 · 按需取样，不自动读取文件';
  if(!enabled()&&!state.demo)status.textContent='连接模型并允许发送课程资料后，可按组分析正文。';
  panel.replaceChildren();
  if(panel.hidden)return;
  const ranked=visible.sort((a,b)=>score(a)-score(b));
  const analyzed=ranked.filter(item=>item.result?.priority);
  const candidates=ranked.filter(item=>!item.result&&score(item)<10).slice(0,3);
  if(analyzed.length){
   panel.append(el('strong','','已分析的资料'));
   for(const item of analyzed){
    const b=btn('',()=>jump(item),'guide-rank-row ghost');
    b.append(priorityBadge(item.result.priority),el('span','',item.title),el('small','',item.result.reason));
    panel.append(b);
   }
  }
  if(candidates.length){
   panel.append(el('strong','','建议取样 · 按目录初选，尚未读正文'));
   for(const item of candidates)panel.append(btn(item.title,()=>jump(item),'guide-jump ghost small'));
   const read=btn('分析这 '+candidates.length+' 组',()=>analyze(candidates),'primary small');
   read.disabled=running;
   panel.append(read);
  }
  panel.append(el('small','course-file-metadata','每组最多取 2 份资料的重点页或缩略图，对照同课作业要求和最多 1 份简章。仅在点击分析后发送给当前模型。未下载的文件需临时获取。'));
 }
 function priorityBadge(value){
  const badge=el('span','guide-priority',value);
  badge.dataset.level=value;
  return badge;
 }
 function action(label,fn){
  const button=btn(label,fn,'small ghost guide-action');
  button.addEventListener('click',event=>{event.preventDefault();event.stopPropagation()});
  return button;
 }
 function render(item){
  const {line,result}=item;
  line.replaceChildren();
  line.hidden=!!state.demo;
  if(state.demo)return;
  if(item.pending){
   line.append(el('span','guide-wait','正在读取重点内容并对照作业…'));
   return;
  }
  if(result?.summary){
   const title=el('span','guide-summary');
   title.append(priorityBadge(result.priority),el('strong','',result.summary));
   line.append(title,el('span','guide-use',result.use),el('span','guide-reason',result.reason));
   const sources=el('span','guide-sources');
   sources.hidden=!item.expanded;
   const first=result.coverage.find(source=>!source.assignment);
   const pages=result.read===1&&first?.pages?' · '+new Set(first.places.map(p=>p.replace(/图像$/,''))).size+'/'+first.pages+' 页':'';
   const expand=action((item.expanded?'收起依据':'查看依据')+' · 取样 '+result.read+'/'+result.total+' 份'+pages,()=>{
    item.expanded=!item.expanded;render(item);
   });
   expand.setAttribute('aria-expanded',String(!!item.expanded));
   for(const ref of result.refs){
    const entry=el('span','guide-source');
    entry.append(el('strong','',(ref.id[0]==='A'?'作业 · ':'资料 · ')+ref.name+' · '+ref.at));
    if(ref.text)entry.append(el('span','',ref.text));
    sources.append(entry);
   }
   for(const part of result.coverage)sources.append(el('span','guide-range',(part.assignment?'对照 · ':'取样 · ')+part.name+(part.pages?'（共 '+part.pages+' 页）':'')+' · '+part.places.join('、')));
   for(const note of result.notes)sources.append(el('span','guide-range',note));
   sources.append(el('span','guide-range',result.model+' · '+fileDate(result.at/1000)+' · 优先级为学习建议'));
   const rerun=action('重新分析',()=>analyze([item],true));
   rerun.disabled=running;
   sources.append(rerun);
   line.append(expand,sources);
  }else{
   if(result?.unread)line.append(el('span','guide-range','未读取到内容 · '+(result.notes[0]||'文件没有可用正文')));
   const read=action(enabled()?(result?.unread||item.error?'重新分析':'分析本组'):'连接模型',()=>analyze([item],!!result));
   read.title='取样本组最多两份资料，结合课程与作业要求分析。只发送选取的正文或缩略图。';
   read.disabled=running;
   line.append(read);
  }
  if(item.error)line.append(el('span','guide-error',item.error));
 }
 function attach(group,heading){
  let item=registered.get(group.key);
  if(!item){
   const facts={courseId:group.courseId,course:group.course,section:group.section,activity:group.activity,
    files:group.files.map(f=>({id:f.id||f.resourceId,relativePath:f.relativePath,version:f.version||String(f.modified||''),name:f.name}))};
   item={facts,line:el('span','file-guide-text'),title:[group.activity,group.folder].filter(Boolean).join(' / ')||group.files[0].name,automatic:group.automatic!==false};
   registered.set(group.key,item);
  }
  render(item);
  heading.append(item.line);
 }
 async function analyze(items,force=false){
  if(running)return;
  if(!enabled()){await go('settings');return}
  running=true;stopped=false;
  try{
   for(const [i,item] of items.entries()){
    if(stopped||!root.isConnected||!toolbar.isConnected||root.hidden)break;
    progress='按需分析 '+(i+1)+' / '+items.length+' · '+item.title;
    item.pending=true;item.error='';
    registered.forEach(render);report();
    try{
     const [result]=await api('fileGuides',{groups:[item.facts],force});
     if(!stopped)item.result=result;
    }catch(error){if(!stopped)item.error=error.message}
    finally{item.pending=false;render(item)}
   }
  }finally{
   running=false;registered.forEach(render);report();onBatch?.();
  }
 }
 async function start(){
  report();
  if(restored||!enabled())return;
  restored=true;
  const entries=[...registered.values()];
  for(let from=0;from<entries.length;from+=100){
   if(!root.isConnected||!toolbar.isConnected)break;
   const batch=entries.slice(from,from+100);
   try{
    const cached=await api('fileGuides',{groups:batch.map(item=>item.facts),lookup:true});
    batch.forEach((item,i)=>{if(!item.pending&&!item.result&&cached[i]){item.result=cached[i];render(item)}});
   }catch{return}
  }
  report();onBatch?.();
 }
 return {toolbar,attach,start,report,text(key){
  const r=registered.get(key)?.result;
  return r?.summary?[r.summary,r.use,r.reason,r.priority].join(' '):'';
 }};
}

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
 const registered=new Map();
 const toolbar=el('div','file-guide-toolbar');
 const status=el('span','course-file-metadata');
 const enabled=()=>state.config.shareData&&state.config.model&&state.config.baseUrl&&!state.demo;
 const generate=btn('生成中文说明',()=>start(true),'ghost small');
 toolbar.append(status,generate);
 let running=false,stopped=false;
 let error='';
 function report(){
  const complete=[...registered.values()].filter(item=>item.result).length;
  const count=registered.size;
  toolbar.hidden=!count;
  generate.hidden=running||complete===count||state.demo;
  generate.textContent=enabled()?(error?'补全说明':'生成中文说明'):'连接模型';
  if(error)status.textContent=error;
  else if(!enabled())status.textContent=state.demo?'演示课程':'连接模型并允许发送课程资料后，可自动生成中文用途说明。';
  else if(running)status.textContent='正在生成中文用途说明 · '+complete+' / '+count+' 组';
  else if(complete)status.textContent='AI 用途说明 · '+complete+' / '+count+' 组 · 依据课程介绍与文件名';
  else status.textContent='可按标题、活动说明与文件名生成中文用途说明。';
 }
 function render(item){
  const {line,result}=item;
  line.replaceChildren();
  if(result){
   line.append(el('span','file-guide-mark','AI'),document.createTextNode(result.text));
   line.title=result.model+' · 根据章节、活动介绍和文件名生成 · '+fileDate(result.at/1000);
  }else if(item.pending){
   line.textContent='正在整理用途…';
  }
  line.hidden=!line.hasChildNodes();
 }
 function attach(group,heading){
  let item=registered.get(group.key);
  if(!item){
   const line=el('span','file-guide-text');
   const facts={course:group.course,section:group.section,activity:group.activity,folder:group.folder,description:group.description,
    files:group.files.map(f=>({name:f.name,version:f.version||String(f.modified||'')}))};
   item={facts,line,automatic:group.automatic!==false};
   registered.set(group.key,item);
  }
  render(item);
  heading.append(item.line);
 }
 async function start(manual=false){
  if(!enabled()){
   report();
   if(manual)await go('settings');
   return;
  }
  if(running||stopped&&!manual)return;
  const queue=[...registered.values()].filter(item=>!item.result&&(manual||item.automatic));
  if(!queue.length){report();return}
  running=true;error='';stopped=false;report();
  try{
   while(queue.length&&root.isConnected&&toolbar.isConnected&&!root.hidden){
    const batch=queue.splice(0,12);
    for(const item of batch){item.pending=true;render(item)}
    try{
     const results=await api('fileGuides',{groups:batch.map(item=>item.facts)});
     batch.forEach((item,i)=>item.result=results[i]);
     onBatch?.();
     if(results.some(item=>!item))error='部分用途说明未生成，可补全缺失的分组。';
    }finally{
     for(const item of batch){item.pending=false;render(item)}
     report();
    }
   }
  }catch(e){
   stopped=true;
   error='用途说明暂时不可用。'+e.message;
  }finally{
   running=false;report();
  }
 }
 return {toolbar,attach,start,report,text:key=>registered.get(key)?.result?.text||''};
}

/* The file browser and course activity cards share the same download state. */
let courseDownloadJob = null;
const courseDownloadFailures = new Map();
const courseFileDate = new Intl.DateTimeFormat('zh-CN', {dateStyle:'medium', timeStyle:'short'});
let librarySnapshot, downloadedById;

function fileDate(seconds) {
 const date = new Date(seconds * 1000);
 return seconds && Number.isFinite(date.getTime()) ? courseFileDate.format(date) : '';
}

function fileFolder(filepath) {
 return String(filepath || '').split(/[\\/]/).filter(Boolean).join(' / ');
}

function courseFileState(file) {
 if(librarySnapshot!==state.library){
  librarySnapshot=state.library;
  downloadedById=new Map();
  for(const local of librarySnapshot){
   if(!local.resourceId)continue;
   if(!downloadedById.has(local.resourceId))downloadedById.set(local.resourceId,[]);
   downloadedById.get(local.resourceId).push(local);
  }
 }
 const copies = downloadedById.get(file.id)||[];
 const same = copies.find(local => local.version === file.version);
 if (same && (file.size ?? same.recordedSize ?? same.size) === same.size) return {id:'current', label:'已下载', local:same};
 const failure = courseDownloadFailures.get(file.id);
 if (failure) return {id:'failed', label:failure.status === 'pending' ? '等待重试' : '下载失败', error:failure.error};
 if (courseDownloadJob?.pending.has(file.id)) return {id:'running', label:'下载队列中'};
 if (copies.length) return {id:'updated', label:same ? '本地文件不完整' : '有新版'};
 return {id:'new', label:'未下载'};
}

async function runCourseDownload(data, files) {
 if (!files.length) return;
 if (courseDownloadJob) throw Error('请等待当前下载结束。');
 const job = {courseId:data.id, done:0, total:files.length, pending:new Set(files.map(f=>f.id)), files:new Map(), message:''};
 courseDownloadJob = job;
 for (const file of files) courseDownloadFailures.delete(file.id);
 document.dispatchEvent(new Event('course-download-change'));
 try {
  const result = await api('downloadResources', {courseId:data.id, ids:files.map(f=>f.id)});
  for (const file of result.results) job.files.set(file.id,file);
  const saved = result.results.filter(f=>f.status==='downloaded').length;
  const existing = result.results.filter(f=>f.status==='existing').length;
  const failed = result.results.length - saved - existing;
  job.message = '下载完成 · 新增 '+saved+' 份 · 已有 '+existing+' 份'+(failed?' · '+failed+' 份未完成':'');
 } catch (error) {
  for (const id of job.pending) job.files.set(id,{id,status:'pending',error:error.message});
  job.message = '下载已暂停 · '+error.message;
 } finally {
  for (const result of job.files.values()) {
   if (['failed','pending'].includes(result.status)) courseDownloadFailures.set(result.id,result);
  }
  for(const file of files)Object.assign(file,job.files.get(file.id)?.metadata);
  courseDownloadJob = null;
  try {
   await load();
   if (view==='library') render();
  } finally {
   document.dispatchEvent(new CustomEvent('course-download-change',{detail:job}));
  }
 }
}

window.study.onEvent(event=>{
 if(event.type!=='downloadProgress'||String(courseDownloadJob?.courseId)!==String(event.courseId))return;
 const job=courseDownloadJob;
 job.done=event.done;
 job.files.set(event.file.id,event.file);
 job.pending.delete(event.file.id);
 document.dispatchEvent(new Event('course-download-progress'));
});

function courseFileRow(file, data, module, selection, selectionChanged) {
 const row=el('div','course-file'), label=el('div','grow'), actions=el('div','course-file-actions');
 const status=courseFileState(file);
 const ext=file.name?.match(/\.([\p{L}\p{N}]{1,8})$/u)?.[1]?.toUpperCase();
 const details=[file.source,ext,file.size==null?'大小未知':readableBytes(file.size),fileDate(file.modified)?'Moodle 更新于 '+fileDate(file.modified):'Moodle 未提供更新时间'];
 if (selection) {
  const box=el('input');
  box.type='checkbox';
  box.checked=selection.has(file.id);
  box.disabled=['current','running'].includes(status.id)||!!courseDownloadJob;
  box.setAttribute('aria-label','选择 '+file.name);
  box.onchange=()=>{
   if(box.checked && selection.size>=500){box.checked=false;notice('一次最多选择 500 份资料。');return}
   if(box.checked)selection.add(file.id);else selection.delete(file.id);
   selectionChanged();
  };
  row.append(box);
 }
 row.append(label,actions);
 label.append(el('strong','',file.name),el('small','course-file-metadata',details.filter(Boolean).join(' · ')));
 const folder=fileFolder(file.filepath);
 if(folder)label.append(el('small','course-file-metadata','原文件夹 '+folder));
 if(status.error)label.append(el('small','course-file-error',status.error));
 if(status.local?.downloadedAt)label.append(el('small','course-file-metadata','下载于 '+fileDate(status.local.downloadedAt)));
 const badge=el('span','course-file-status',status.label);
 badge.dataset.status=status.id;
 actions.append(badge);
 if(status.local){
  actions.append(btn('定位文件',()=>api('openFile',{path:status.local.path}),'ghost small'));
 } else if(file.id && !state.demo) {
  const download=btn(status.id==='failed'?'重试':status.id==='updated'?'下载新版':'下载',()=>runCourseDownload(data,[file]),'small');
  download.disabled=!!courseDownloadJob;
  actions.append(download);
 } else if(module && !state.demo) {
  actions.append(btn('下载',async()=>{await api('download',{url:file.url,courseId:data.id,moduleId:module.id});await load();notice('资料已归档')},'small'));
 }
 if(file.url && !status.local && !state.demo) {
  const browser=new URL(file.url);
  browser.pathname=browser.pathname.replace(/^\/webservice\/pluginfile\.php\//,'/pluginfile.php/');
  browser.searchParams.set('forcedownload','1');
  actions.append(btn('Moodle 下载 ↗',()=>api('openLink',{url:browser.href}),'ghost small'));
 }
 return row;
}

function fileSelect(label, options) {
 const control=el('select');
 control.setAttribute('aria-label',label);
 for(const [value,text] of options){
  const option=el('option','',text);
  option.value=value;
  control.append(option);
 }
 return control;
}

function courseDownloads(data,sections){
 const panel=el('section','course-downloads');
 const guides=groupGuideController(panel,()=>{
  if(search.value.trim()&&panel.isConnected&&!panel.hidden)draw();
 });
 const allGroups=new Map();
 for(const section of sections){
  for(const module of [null,...section.items]){
   const resources=module?module.files:section.files;
   for(const file of resources||[]){
    const folder=fileFolder(file.filepath);
    const key=JSON.stringify(['course',data.id,section.id,module?.id,folder]);
    if(!allGroups.has(key))allGroups.set(key,{
     key,courseId:data.id,course:data.course,section:section.name,chapter:section,module,folder,
     activity:module?.name||'章节正文',description:module?.description||(!module?section.summary:''),files:[]
    });
    allGroups.get(key).files.push(file);
   }
  }
 }
 const groups=[...allGroups.values()];
 for(const group of groups)group.category=fileCategory(group);
 const files=groups.flatMap(group=>group.files);
 const heading=el('div','library-heading'),title=el('h2','','课程文件');
 const openLibrary=btn('打开资料库',async()=>{
  await load();
  libraryScope=state.library.find(local=>local.scope?.startsWith('Moodle/'+data.id+' · '))?.scope||'';
  await go('library');
 },'ghost small');
 heading.append(title,openLibrary);
 const overview=el('div','file-overview');
 const search=el('input','search');
 search.placeholder='搜索文件、章节、活动或中文用途';
 search.setAttribute('aria-label','搜索课程文件');
 const sectionFilter=fileSelect('文件所属章节',[['','全部章节'],...sections.filter(s=>groups.some(g=>g.chapter===s)).map(s=>[s.id,s.name||'课程概览'])]);
 const sourceFilter=fileSelect('文件来源',[['','全部来源'],...[...new Set(files.map(f=>f.source).filter(Boolean))].map(source=>[source,source])]);
 const statusFilter=fileSelect('文件下载状态',[['','全部状态'],['new','未下载'],['updated','有新版或需重新下载'],['current','已下载'],['failed','未完成']]);
 const order=fileSelect('文件排序',[['course','课程顺序'],['updated','各组内按更新时间'],['name','各组内按名称']]);
 const filters=el('div','course-content-toolbar');
 filters.append(search,sectionFilter,sourceFilter,statusFilter,order);
 const toolbar=el('div','course-download-toolbar'),summary=el('strong'),count=el('span','course-download-count'),results=el('div','course-download-results');
 const selected=new Set();
 let visible=[],feedback='',category='',batchControls=[];
 function selectable(items){return items.filter(file=>file.id&&courseFileState(file).id!=='current')}
 function selectFiles(items){
  const candidates=selectable(items);
  if(candidates.length&&candidates.every(file=>selected.has(file.id))){
   for(const file of candidates)selected.delete(file.id);
  }else{
   for(const file of candidates)if(selected.size<500)selected.add(file.id);
   if(candidates.some(file=>!selected.has(file.id)))notice('每批最多下载 500 份文件，已选满本批。');
  }
  draw();
 }
 const select=btn('选择匹配项',()=>selectFiles(visible),'ghost small');
 const clear=btn('取消选择',()=>{selected.clear();draw()},'ghost small');
 const download=btn('下载所选',()=>runCourseDownload(data,files.filter(f=>selected.has(f.id)&&courseFileState(f).id!=='current')),'primary small');
 const progress=el('p','course-download-feedback');
 progress.setAttribute('role','status');
 toolbar.append(summary,select,clear,download);
 const resultBar=el('div','file-result-bar');
 resultBar.append(count,fileFoldControls(results));
 panel.append(heading,overview);
 if(data.cachedAt)panel.append(el('small','course-file-metadata','清单更新于 '+fileDate(data.cachedAt)));
 for(const warning of data.fileWarnings||[])panel.append(el('p','course-file-error',warning));
 const categories=el('div','file-categories');
 const counts=new Map([['',files.length]]);
 for(const group of groups)counts.set(group.category,(counts.get(group.category)||0)+group.files.length);
 for(const [name,total] of counts){
  const filter=btn((name||'全部用途')+' '+total,()=>{category=name;draw()},'small ghost');
  filter.dataset.category=name;
  categories.append(filter);
 }
 panel.append(categories,filters,toolbar,progress,guides.toolbar,resultBar,results);
 function addSelection(summary,items,label){
  if(state.demo||!selectable(items).length)return;
  const button=btn('',()=>selectFiles(items),'small ghost file-select-group');
  button.addEventListener('click',event=>{event.preventDefault();event.stopPropagation()});
  batchControls.push({button,items,label});
  summary.append(button);
 }
 function selectionChanged(){
  const picked=files.filter(f=>selected.has(f.id));
  const hidden=picked.filter(f=>!visible.includes(f)).length;
  const size=picked.reduce((bytes,f)=>bytes+(f.size||0),0);
  summary.textContent='已选 '+picked.length+' 份'+(size?' · '+readableBytes(size):'')+(hidden?' · 含其他筛选下的 '+hidden+' 份':'');
  for(const {button,items,label} of batchControls){
   const candidates=selectable(items);
   const chosen=candidates.filter(f=>selected.has(f.id)).length;
   button.textContent=(chosen&&chosen===candidates.length?'取消选择':'选择')+label;
   button.disabled=!candidates.length||!!courseDownloadJob||state.demo;
  }
  clear.disabled=!picked.length||!!courseDownloadJob;
  download.disabled=!picked.length||!!courseDownloadJob||state.demo;
 }
 function updateProgress(){
  const job=courseDownloadJob;
  progress.textContent=job?'正在处理 '+job.done+' / '+job.total+' 份资料…':feedback;
  progress.hidden=!progress.textContent;
 }
 function draw(){
  const q=search.value.trim().toLowerCase();
  const filtered=!!(q||sectionFilter.value||statusFilter.value||sourceFilter.value||category);
  const chapters=new Map();
  visible=[];
  for(const group of groups){
   if(category&&group.category!==category)continue;
   if(sectionFilter.value&&String(group.chapter.id)!==sectionFilter.value)continue;
   const matchesGroup=!q||[group.folder,group.activity,group.section,group.category,guides.text(group.key)].join(' ').toLowerCase().includes(q);
   const items=group.files.filter(file=>
    (!sourceFilter.value||sourceFilter.value===file.source)&&
    (!statusFilter.value||statusFilter.value===courseFileState(file).id)&&
    (matchesGroup||file.name.toLowerCase().includes(q)));
   if(!items.length)continue;
   if(!chapters.has(group.chapter))chapters.set(group.chapter,[]);
   chapters.get(group.chapter).push({group,items});
   visible.push(...items);
  }
  for(const file of files)if(courseFileState(file).id==='current')selected.delete(file.id);
  for(const filter of categories.children)filter.setAttribute('aria-pressed',String(filter.dataset.category===category));
  overview.textContent=groups.length+' 组 · '+fileGroupStats(files,true);
  count.textContent=chapters.size+' 个章节 · 匹配 '+visible.length+' / '+files.length+' 份文件';
  batchControls=[{button:select,items:visible,label:'匹配项'}];
  updateProgress();
  results.replaceChildren();
  if(!visible.length){
   results.append(empty(files.length?'没有匹配文件':'课程暂未列出可直接下载的文件',files.length?'可清除筛选条件或换一个关键词。':'可在 Moodle 查看课程活动中的资源。'));
  }
  let chapterIndex=0;
  for(const [section,entries] of chapters){
   const chapterFiles=entries.flatMap(entry=>entry.items);
   const chapter=fileDisclosure({key:JSON.stringify(['chapter',data.id,section.id]),title:section.name||'课程概览',
    kind:'course-download-chapter',subtitle:entries.length+' 组 · '+fileGroupStats(chapterFiles,true),initial:filtered||chapterIndex++===0,filtered});
   addSelection(chapter.summary,chapterFiles,'本章');
   for(const {group,items} of entries){
    const block=fileDisclosure({key:group.key,title:[group.activity,group.folder].filter(Boolean).join(' / '),
     kind:'course-download-group',subtitle:group.category+' · '+fileGroupStats(items,true),initial:items.length<=(filtered?8:3),filtered});
    addSelection(block.summary,items,'本组');
    guides.attach(group,block.heading);
    if(order.value==='updated')items.sort((a,b)=>(b.modified||0)-(a.modified||0));
    if(order.value==='name')items.sort((a,b)=>a.name.localeCompare(b.name,'zh-CN',{numeric:true}));
    for(const file of items)block.details.append(courseFileRow(file,data,group.module,file.id?selected:null,selectionChanged));
    chapter.details.append(block.details);
   }
   results.append(chapter.details);
  }
  selectionChanged();
  guides.report();
  if(panel.isConnected&&!panel.hidden)guides.start();
 }
 function changed(event){
  if(event?.detail?.courseId===data.id)feedback=event.detail.message;
  if(panel.isConnected&&!panel.hidden)draw();
 }
 search.oninput=draw;
 for(const filter of [sectionFilter,sourceFilter,statusFilter,order])filter.onchange=draw;
 return {panel,changed,updateProgress,draw};
}

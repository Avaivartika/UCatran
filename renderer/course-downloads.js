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

function courseDownloads(data, sections) {
 const panel=el('section','course-downloads'), heading=el('div','library-heading');
 const title=el('h2','','课程文件');
 const openLibrary=btn('打开资料库',async()=>{
  await load();
  libraryScope=state.library.find(local=>local.scope?.startsWith('Moodle/'+data.id+' · '))?.scope||'';
  await go('library');
 },'ghost small');
 heading.append(title,openLibrary);
 const files=sections.flatMap(section=>[
  ...(section.files||[]).map(file=>({file,section})),
  ...section.items.flatMap(module=>(module.files||[]).map(file=>({file,section,module})))
 ]);
 const search=el('input','search');
 search.placeholder='搜索文件、章节、活动或文件夹';
 search.setAttribute('aria-label','搜索课程文件');
 const sectionFilter=fileSelect('文件所属章节',[['','全部章节'],...sections.filter(s=>files.some(f=>f.section===s)).map(s=>[s.id,s.name||'课程概览'])]);
 const sourceFilter=fileSelect('文件来源',[['','全部来源'],...[...new Set(files.map(({file})=>file.source).filter(Boolean))].map(source=>[source,source])]);
 const statusFilter=fileSelect('文件下载状态',[['','全部状态'],['new','未下载'],['updated','有新版或需重新下载'],['current','已下载'],['failed','未完成']]);
 const order=fileSelect('文件排序',[['course','课程顺序'],['updated','各组内按更新时间'],['name','各组内按名称']]);
 const filters=el('div','course-content-toolbar');
 filters.append(search,sectionFilter,sourceFilter,statusFilter,order);
 const toolbar=el('div','course-download-toolbar'),summary=el('strong'),count=el('span','course-download-count'),results=el('div','course-download-results');
 const selected=new Set();
 let visible=[],shown=100,feedback='';
 const select=btn('',()=>{
  const candidates=selectable();
  if(candidates.every(({file})=>selected.has(file.id)))for(const {file} of candidates)selected.delete(file.id);
  else for(const {file} of candidates)if(selected.size<500)selected.add(file.id);
  draw();
 },'ghost small');
 const clear=btn('取消选择',()=>{selected.clear();draw()},'ghost small');
 const download=btn('下载所选',async()=>runCourseDownload(data,files.filter(({file})=>selected.has(file.id)&&courseFileState(file).id!=='current').map(({file})=>file)),'primary small');
 const progress=el('p','course-download-feedback');
 progress.setAttribute('role','status');
 toolbar.append(summary,select,clear,download);
 panel.append(heading);
 if(data.cachedAt)panel.append(el('p','course-file-metadata','清单更新于 '+fileDate(data.cachedAt)));
 for(const warning of data.fileWarnings||[])panel.append(el('p','course-file-error',warning));
 panel.append(filters,toolbar,progress,count,results);

 function selectable(){return visible.filter(({file})=>file.id&&courseFileState(file).id!=='current')}
 function selectionChanged(){
  const candidates=selectable();
  const picked=selected.size;
  summary.textContent='已选 '+picked+' 份';
  const selectedMatches=candidates.filter(({file})=>selected.has(file.id)).length;
  const limit=500-picked+selectedMatches;
  select.textContent=candidates.length&&selectedMatches===candidates.length?'取消选择匹配项':candidates.length>limit?'选择匹配项（最多 500 份）':'选择匹配项';
  select.disabled=!candidates.length||!!courseDownloadJob||state.demo;
  clear.disabled=!picked||!!courseDownloadJob;
  download.disabled=!picked||!!courseDownloadJob||state.demo;
 }
 function updateProgress(){
  const job=courseDownloadJob;
  progress.textContent=job?'正在处理 '+job.done+' / '+job.total+' 份资料…':feedback;
  progress.hidden=!progress.textContent;
 }
 function draw(){
  const q=search.value.trim().toLowerCase();
  visible=files.filter(({file,section,module})=>
   (!sectionFilter.value||sectionFilter.value===String(section.id))&&
   (!sourceFilter.value||sourceFilter.value===file.source)&&
   (!statusFilter.value||statusFilter.value===courseFileState(file).id)&&
   (!q||[file.name,file.filepath,module?.name,section.name].join(' ').toLowerCase().includes(q)));
  for(const {file} of files)if(courseFileState(file).id==='current')selected.delete(file.id);
  count.textContent='匹配 '+visible.length+' / '+files.length+' 份文件';
  selectionChanged();updateProgress();results.replaceChildren();
  if(!visible.length){
   results.append(empty(files.length?'没有匹配文件':'课程暂未列出可直接下载的文件',files.length?'可清除筛选条件或换一个关键词。':'可在 Moodle 查看课程活动中的资源。'));
   return;
  }
  const chapters=new Map();
  for(const entry of visible){
   const {file,section,module}=entry;
   if(!chapters.has(section))chapters.set(section,new Map());
   const key=JSON.stringify([module?.id,fileFolder(file.filepath)]);
   const groups=chapters.get(section);
   if(!groups.has(key))groups.set(key,[]);
   groups.get(key).push(entry);
  }
  let remaining=shown;
  for(const [section,groups] of chapters){
   if(remaining<=0)break;
   const chapter=el('section','course-download-chapter');
   chapter.append(el('h3','',section.name||'课程概览'));
   for(const entries of groups.values()){
    if(remaining<=0)break;
    const {file,module}=entries[0];
    const group=el('div','course-download-group');
    group.append(el('h4','',[module?.name||'章节正文',fileFolder(file.filepath)].filter(Boolean).join(' / ')));
    if(order.value==='updated')entries.sort((a,b)=>(b.file.modified||0)-(a.file.modified||0));
    if(order.value==='name')entries.sort((a,b)=>a.file.name.localeCompare(b.file.name,'zh-CN',{numeric:true}));
    for(const entry of entries.slice(0,remaining))group.append(courseFileRow(entry.file,data,entry.module,entry.file.id?selected:null,selectionChanged));
    remaining-=entries.length;
    chapter.append(group);
   }
   results.append(chapter);
  }
  if(visible.length>shown)results.append(btn('显示更多文件（余 '+(visible.length-shown)+' 份）',()=>{shown+=100;draw()},'ghost'));
 }
 function changed(event){
  if(event?.detail?.courseId===data.id)feedback=event.detail.message;
  if(panel.isConnected&&!panel.hidden)draw();
 }
 search.oninput=()=>{shown=100;draw()};
 for(const filter of [sectionFilter,sourceFilter,statusFilter,order])filter.onchange=()=>{shown=100;draw()};
 draw();
 return {panel,changed,updateProgress,draw};
}

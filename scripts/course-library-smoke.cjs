delete process.env.ELECTRON_RUN_AS_NODE;
const {_electron:electron}=require('@playwright/test'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
(async()=>{
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'ucatran-course-library-'));let app;const errors=[];
 const source=path.resolve(__dirname,'../renderer/assets/sunlit-lawn.png'),document=path.join(temp,'lecture.txt');fs.writeFileSync(document,'spectral study material');
 const env={...process.env,UCL_STUDY_TEST_HOME:temp,UCL_STUDY_DEMO:'1'};
 async function launch(){app=await electron.launch({executablePath:process.env.UCL_STUDY_EXECUTABLE||undefined,args:process.env.UCL_STUDY_EXECUTABLE?[]:[path.resolve(__dirname,'..')],env});const p=await app.firstWindow();p.on('pageerror',e=>errors.push(e.message));await p.locator('.hero').waitFor();return p}
 async function selectFile(file){await app.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]})},file)}
 try{
  let p=await launch();await p.locator('#refresh').click();await p.locator('#notice').filter({hasText:'同步完成'}).waitFor();await p.locator('nav [data-view=courses]').click();await p.locator('.course-card-cover img').waitFor();await p.waitForFunction(()=>document.querySelector('.course-card-cover img').naturalWidth>0);await p.getByRole('button',{name:'浏览课程 →',exact:true}).click();await p.getByText('Introduction to learning',{exact:true}).waitFor();assert.equal(await p.locator('.course-rich ul li').count(),2);assert(await p.locator('.course-chapter span').first().evaluate(n=>n.getBoundingClientRect().width>100));await p.getByRole('button',{name:/Week 2 · 课程资料/}).click();await p.locator('.course-module').getByText('Lecture 2.pdf',{exact:true}).waitFor();assert.equal(await p.locator('.course-file:visible').count(),2);await p.getByLabel('搜索课程内容').fill('Introduction');await p.getByText('Introduction to learning',{exact:true}).waitFor();assert.equal(await p.locator('.course-module').count(),1);assert.equal(await p.locator('.course-file:visible').count(),0);
  // Many wrapped chapter labels must scroll inside the pane, with their counts
  // still inside their buttons. A short demo course alone cannot catch flex shrink.
  const outline=p.locator('.course-outline');
  await outline.evaluate(nav=>{
   for(let i=0;i<18;i++){
    const row=nav.firstElementChild.cloneNode(true);
    row.removeAttribute('aria-current');
    row.querySelector('span').textContent='Lecture '+i+' · Introduction to design performance simulation and modelling / '+'课程资料'.repeat(i%4);
    nav.append(row);
   }
  });
  for(const width of [1260,1024,800,640]){
   await p.setViewportSize({width,height:700});
   assert(await outline.evaluate(nav=>{
    if(nav.scrollHeight<=nav.clientHeight||nav.scrollWidth>nav.clientWidth+1)return false;
    return [...nav.children].every(row=>{
     const box=row.getBoundingClientRect(),title=row.firstElementChild.getBoundingClientRect(),meta=row.lastElementChild.getBoundingClientRect();
     return title.top>=box.top-1&&title.bottom<=meta.top+1&&meta.bottom<=box.bottom+1&&row.scrollHeight<=row.clientHeight+1;
    });
   }),'Overlapping course navigation at '+width+'px');
  }
  await outline.evaluate(nav=>[...nav.children].slice(2).forEach(row=>row.remove()));
  await p.setViewportSize({width:1280,height:850});
  await p.getByRole('button',{name:'课程文件 · 2'}).click();
  await p.getByRole('button',{name:'全部收起'}).click();
  assert.equal(await p.locator('.course-file:visible').count(),0);
  await p.getByRole('button',{name:'全部展开'}).click();
  assert.equal(await p.locator('.course-file:visible').count(),2);
  await p.getByRole('button',{name:'只看分组'}).click();
  assert.equal(await p.locator('.course-download-group summary:visible').count(),1);
  assert.equal(await p.locator('.course-file:visible').count(),0);
  await p.getByRole('button',{name:'全部展开'}).click();
  await p.locator('.course-download-group summary').click();
  assert.equal(await p.locator('.course-file:visible').count(),0);
  await p.getByLabel('搜索课程文件').fill('Exercises');
  assert.equal(await p.locator('.course-file:visible').count(),1);
  await p.getByLabel('搜索课程文件').fill('');
  assert.equal(await p.locator('.course-file:visible').count(),0);
  await p.locator('nav [data-view=settings]').click();
  await p.getByRole('button',{name:'上传主页照片',exact:true}).waitFor();
  await p.evaluate(()=>scrollTo(0,document.documentElement.scrollHeight));
  assert(await p.evaluate(()=>scrollY>0));
  await p.locator('nav [data-view=courses]').click();
  await p.locator('.course-card-cover').waitFor();
  assert.equal(await p.evaluate(()=>scrollY),0);
  await p.locator('nav [data-view=library]').click();await p.getByLabel('导入资料所属课程').selectOption('101');await selectFile(document);await p.getByRole('button',{name:'＋ 导入资料',exact:true}).click();await p.getByText('lecture.txt',{exact:true}).waitFor();const libraryFile=path.join(temp,'Library','Moodle','101 · 示例 · Machine Learning','导入资料','lecture.txt');assert(fs.existsSync(libraryFile));await p.getByRole('button',{name:'归类',exact:true}).click();await p.getByRole('button',{name:'归档资料',exact:true}).click();await p.getByText('资料已归档',{exact:true}).waitFor();assert(fs.existsSync(path.join(temp,'Library','Personal','lecture.txt')));await p.getByRole('button',{name:'归类',exact:true}).click();await p.getByLabel('归档到课程').selectOption('101');await p.getByRole('button',{name:'归档资料',exact:true}).click();await p.getByText('资料已归档',{exact:true}).waitFor();assert(fs.existsSync(path.join(temp,'Library','Moodle','101 · 示例 · Machine Learning','手动归档','lecture.txt')));await p.getByRole('button',{name:/示例 · Machine Learning/}).click();await p.getByLabel('搜索资料').fill('spectral');await p.getByRole('button',{name:'全文检索',exact:true}).click();await p.locator('.search-hit').waitFor();assert.equal(await p.locator('.search-hit').count(),1);
  await p.locator('nav [data-view=settings]').click();await selectFile(source);await p.getByRole('button',{name:'上传主页照片',exact:true}).click();await p.getByText('主页照片已保存到本机',{exact:true}).waitFor();assert(fs.existsSync(path.join(temp,'home-photo')));await p.getByLabel('主页照片显示位置').fill('75');await p.getByLabel('主页照片显示位置').dispatchEvent('change');await p.locator('nav [data-view=home]').click();await p.locator('.home-photo-image').waitFor();assert.equal(await p.locator('.home-photo-image').evaluate(i=>i.style.objectPosition),'50% 75%');await app.close();p=await launch();await p.locator('.home-photo-image').waitFor();assert.equal(await p.locator('.home-photo-image').evaluate(i=>i.style.objectPosition),'50% 75%');
  await p.locator('nav [data-view=settings]').click();await selectFile(document);await p.getByRole('button',{name:'上传主页照片',exact:true}).click();await p.locator('#notice').filter({hasText:'照片格式不受支持'}).waitFor();assert.equal(await p.locator('.home-photo-preview img').count(),1);await p.getByRole('button',{name:'恢复默认照片',exact:true}).click();await p.getByText('已恢复默认主页照片',{exact:true}).waitFor();await p.locator('nav [data-view=home]').click();assert.equal(await p.locator('.home-photo-image').count(),0);
  for(const size of [{width:1280,height:850},{width:800,height:600}]){await p.setViewportSize(size);for(const view of ['courses','library','settings']){await p.locator(`nav [data-view=${view}]`).click();assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false)}}
  assert.deepEqual(errors,[]);console.log('Course covers, chapter navigation, rich content, course search, categorized import/search and homepage photo selection/crop/restart/reset passed.');
 }finally{if(app)await app.close();fs.rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:200})}
})().catch(e=>{console.error(e);process.exit(1)});

// Exercise actual Electron layout and hit targets, including native window resizes.
delete process.env.ELECTRON_RUN_AS_NODE;
const { _electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const sizes = [
  [1280,850,1], [1440,960,1], [1024,720,1], [800,600,1],
  [1280,850,1.25], [1280,850,1.5], [1280,850,1.75], [1280,850,2],
  [800,600,1.25], [800,600,1.5], [800,600,1.75], [800,960,1.5],
  [1440,600,1.5], [1280,850,0.8], [800,600,2],
];
const output = process.env.UCATRAN_LAYOUT_OUTPUT;
const long = 'SimulationDesignPerformanceAssessment'.repeat(3);
const base = fs.realpathSync(os.tmpdir());
function fixtures(home) {
  const course = 'Engineering for Sustainable Buildings and Computational Design 26/27';
  const snapshot = process.env.UCATRAN_TEST_CATALOG
    ? JSON.parse(fs.readFileSync(process.env.UCATRAN_TEST_CATALOG,'utf8'))
    : { id: 71, course, shortname:'ENG071', sections:Array.from({length:17},(_,i)=>({
        id:200+i, name:'Lecture '+i+' · Introduction to building performance simulation and assessment',
        items:[{ id:400+i, type:'resource', name:'Reading · '+long, description:'准备工作与课程说明 '+long,
          files:[{ id:'f'+i, name:long+'.pdf', size:2048, version:'1', source:'resource',
            url:'https://moodle.ucl.ac.uk/pluginfile.php/1/mod_resource/content/1/read.pdf' }] }]
      })) };
  const directory = path.join(home,'Moodle','course-pages');
  fs.mkdirSync(directory,{recursive:true});
  fs.writeFileSync(path.join(directory,Number(snapshot.id)+'-rich.json'),
    JSON.stringify({...snapshot, image:'', cachedAt:Date.now()/1000, fileCatalog:2}));
  const folder = path.join(home,'Library','Moodle',snapshot.id+' · Engineering and Design','01 · Introduction','01 · Study guides');
  fs.mkdirSync(folder,{recursive:true});
  fs.writeFileSync(path.join(folder,long+'.txt'),'检索练习 Sustainable materials and performance.');
  const at = Date.now();
  const deadline = { id:'d1', courseId:snapshot.id, course:snapshot.course, category:'deadline',
    type:'assign', name:'提交期末报告 Final project '+long, description:'请按课程要求提交研究报告。'.repeat(8),
    sectionId:12, section:'Assessment', dateEvidence:'Report due Monday', sources:['课程章节说明'],
    url:'https://moodle.ucl.ac.uk/course/view.php?id=1#section-3', timestamp:Math.floor(at/1000)+86400 };
  fs.writeFileSync(path.join(home,'workspace.json'), JSON.stringify({
    config:{model:'sample-extended-model-name-for-layout-testing', shareData:false},
    cache:{ courses:{ at, data:[{ id:snapshot.id, name:snapshot.course, shortname:snapshot.shortname },
      { id:72, name:long, shortname:long, progress:65, summary:'Course description. '.repeat(18) }] },
      deadlines:{ at, data:[deadline] },
      taskCoverage:{at,data:[{course,ok:true}],warnings:Array(4).fill('assign 专用接口有未读取的记录。')} },
    taskBriefs:{d1:{text:'## 学习重点\n\n' + ('任务要求 '+long+'\n\n').repeat(12),model:'test',at}},
    todos:[{id:'t1',title:'学习计划 '+long,done:false}],
    conversations:[{role:'user',content:'阅读以下文件并分析课程要求 '+long},
      {role:'assistant',content:'## 学习计划\n\n'+long+'\n\n| 课程 | 任务 |\n|---|---|\n| 第一周 | '+long+' |\n\n```\n'+long+'\n```\n\n'+('复习内容与要求\n\n'.repeat(18))}],
    appearance:{petEnabled:false}
  }));
}

function measure() {
  const issues = new Set();
  const label = e => e.id || e.classList[0] || e.localName;
  const box = e => e.getBoundingClientRect();
  const visible = e => e.getClientRects().length && e.clientWidth && e.clientHeight;
  const dialog = document.querySelector('dialog[open]');
  const root = dialog || document.body;
  if (document.documentElement.scrollWidth > innerWidth+1) issues.add('page overflow');
  if (box(document.querySelector('aside')).right > box(document.querySelector('main')).left+1) issues.add('sidebar');
  if (document.querySelector('#nav').clientHeight < 40) issues.add('nav height');
  for (const e of root.querySelectorAll('select,input:not([type=checkbox],[type=radio],[type=range])')) {
    if (!visible(e)) continue;
    if (e.clientHeight>64 || e.clientHeight<22 || e.clientWidth<52) issues.add('field size '+label(e.parentElement));
  }
  for (const e of root.querySelectorAll('*')) {
    if (!visible(e) || e.matches('input,select,textarea,option,canvas,img,svg,pre,code') ||
        e.closest('pre,.table-scroll,.markdown table')) continue;
    const name = label(e);
    if (e.scrollWidth > e.clientWidth+2 && getComputedStyle(e).textOverflow !== 'ellipsis')
      issues.add('width '+name);
    if (e.matches('button,.stats,.list-row,.file-disclosure-header,.course-file,.agent-field,.task-note-body') &&
        e.scrollHeight > e.clientHeight+2) issues.add('height '+name);
    if (!e.matches('header,.row,.list-row,.composer-footer,.course-outline,.course-file,.file-disclosure-header,.library-file-row,.chat-layout,.task-form,.theme-options,.pet-options,.agent-controls-row,.task-note-meta,.course-download-toolbar,#nav,.grid')) continue;
    const children = [...e.children].filter(visible).map(box);
    children.forEach((a,i)=>{
      for (const b of children.slice(i+1)) {
        if (Math.min(a.right,b.right)-Math.max(a.left,b.left)>1 &&
            Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>1) issues.add('overlap '+name);
      }
    });
  }
  if (dialog && (box(dialog).top < 0 || box(dialog).bottom > innerHeight+1 ||
      dialog.scrollWidth > dialog.clientWidth+1)) issues.add('dialog');
  const send = document.querySelector('.composer-footer .primary');
  if (!dialog && send && box(send).bottom > innerHeight+1) issues.add('send below window');
  if (!dialog && send) {
    const b = box(send);
    if (!send.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2))) issues.add('send obscured');
    if (document.querySelector('.chat-intro') && document.querySelector('.messages').scrollTop>1)
      issues.add('intro clipped');
  }
  for (const e of root.querySelectorAll('.course-chapter,.library-group')) {
    if (!visible(e)) continue;
    if (box(e.firstElementChild).bottom > box(e).bottom+1 || box(e.lastElementChild).bottom > box(e).bottom+1)
      issues.add('clipped navigation row');
  }
  if (!dialog && send && document.querySelector('.messages').clientHeight < 65) issues.add('message height');
  return {width:innerWidth,height:innerHeight,issues:[...issues]};
}

async function run() {
  const home = fs.mkdtempSync(path.join(base,'ucatran-layout-'));
  let app;
  try {
    fixtures(home);
    const executablePath = process.env.UCL_STUDY_EXECUTABLE || process.env.UCL_STUDY_ELECTRON;
    const args = process.env.UCL_STUDY_EXECUTABLE?[]:[path.resolve(__dirname,'..')];
    if (process.env.UCATRAN_TEST_DPI) args.unshift('--force-device-scale-factor='+Number(process.env.UCATRAN_TEST_DPI));
    app = await _electron.launch({executablePath, args,
      env:{...process.env,UCL_STUDY_TEST_HOME:home,UCL_STUDY_DEMO:'0'}});
    const page = await app.firstWindow();
    page.setDefaultTimeout(7500);
    const errors = [], checks = [];
    page.on('pageerror',e=>errors.push(e.message));
    const win = await app.browserWindow(page);
    const find = selector => page.locator(selector).first();
    const click = selector => find(selector).click();
    const button = name => page.getByRole('button',{name,exact:true}).first().click();
    const resize = async ([width,height,zoom])=>{
      await win.evaluate((w,[x,y,z])=>{w.setContentSize(x,y);w.webContents.setZoomFactor(z)},[width,height,zoom]);
      await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    };
    const open = async (view,selector)=>{
      await click('#nav [data-view='+view+']');
      await find(selector).waitFor();
    };
    async function audit(view,focus) {
      const problems = new Set();
      for (const size of sizes) {
        await resize(size);
        if (focus) await find(focus).evaluate(e=>e.scrollIntoView({block:'center',behavior:'instant'}));
        const result = await page.evaluate(measure);
        checks.push({view,size,...result});
        result.issues.forEach(i=>problems.add(i));
        if (output && [sizes[0],sizes[7],sizes.at(-1)].includes(size)) {
          fs.mkdirSync(output,{recursive:true});
          // Allow the scrolled layer and the sticky controls to reach the compositor.
          await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
          const png = await win.evaluate(async w=>(await w.webContents.capturePage()).resize({width:840}).toPNG());
          fs.writeFileSync(path.join(output,view+'-'+result.width+'.png'),Buffer.from(png));
        }
      }
      console.log(view, [...problems].join(', ') || 'OK');
      if (output) fs.writeFileSync(path.join(output,'results.json'),JSON.stringify(checks,null,2));
    }
    await find('.hero').waitFor();
    await audit('home');
    await open('chat','.bubble');
    await find('#prompt').fill('多行问题\n'.repeat(12));
    await audit('chat');
    await find('.messages').evaluate(e=>e.scrollTop=0);
    await page.waitForFunction(()=>document.querySelector('.messages').scrollTop===0);
    await resize(sizes[6]);
    assert(await find('.messages').evaluate(e=>e.scrollTop<e.scrollHeight-e.clientHeight-20));
    await button('打开助手设置');
    await click('.agent-advanced summary');
    await audit('dialog');
    await find('#chat-tool-mode').selectOption('read-only');
    await button('应用设置');
    await find('#notice:not(:empty)').waitFor();
    await audit('chat-notice');
    await button('新对话');
    await find('.chat-intro').waitFor();
    await audit('intro');
    await open('courses','.course-card');
    await audit('courses');
    await button('浏览课程 →');
    await find('.course-chapter').waitFor();
    await audit('chapters','.course-outline');
    const chapters = page.locator('.course-chapter');
    const count = await chapters.count();
    for (const size of [sizes[0],sizes.at(-1)]) {
      await resize(size);
      for (let i=0;i<count;i++) {
        await chapters.nth(i).click();
        assert.equal(await chapters.nth(i).getAttribute('aria-current'),'true');
        assert.equal(await find('.course-section-title').textContent(),await chapters.nth(i).locator('span').textContent());
        const result = await page.evaluate(measure);
        assert.deepEqual(result.issues,[],'Chapter '+i+' @ '+size+' '+result.issues.join(', '));
      }
    }
    console.log(count+' chapters at desktop and maximum test zoom passed');
    await find('.course-chapter[aria-current=true]:last-child').waitFor();
    await button('← 上一章节');
    assert(await find('.course-section-title').evaluate(e=>e.getBoundingClientRect().top<innerHeight));
    await button('下一章节 →');
    await page.getByRole('button',{name:/^课程文件 ·/}).click();
    await find('.course-download-chapter').waitFor();
    await button('选择匹配项');
    await button('全部展开');
    await audit('files','.course-download-group .course-file');
    await button('阅读顺序');
    await audit('guide','.guide-reading-list');
    await button('取消选择');
    await button('全部收起');
    await open('deadlines','.task-note');
    assert.match(await find('.task-note .task-evidence-source').innerText(),/课程章节说明/);
    assert.equal(await page.getByRole('button',{name:'查看章节 ↗'}).count(),1);
    await click('.task-coverage summary');
    assert.equal(await page.locator('.task-coverage .task-error').count(),1);
    assert.match(await find('.task-coverage .task-error').innerText(),/共 4 条提示/);
    await audit('filters','.task-board-controls');
    await audit('deadlines','.task-note');
    await click('.task-ai summary');
    await audit('explanation','.task-ai');
    assert(await find('.task-ai').evaluate(e=>{
      e.scrollTop=e.scrollHeight;
      const top=e.getBoundingClientRect().top;
      return e.scrollTop>0 && e.clientHeight<=innerHeight*0.66 &&
        Math.abs(e.querySelector('summary').getBoundingClientRect().top-top)<3;
    }));
    await click('.task-ai summary');
    await find('.task-ai .markdown').waitFor({state:'hidden'});
    await open('library','.library-group');
    await page.locator('.library-group').last().click();
    await button('全部展开');
    await find('.library-file-row').waitFor();
    await audit('library','.library-file-row');
    await button('归类');
    await audit('classify');
    await button('取消');
    await find('.library-search input').fill('Sustainable');
    await button('全文检索');
    await find('.search-hit').waitFor();
    await audit('search','.search-hit');
    await open('todos','.task-form');
    await find('.task-form input').fill('验证待办');
    await button('添加');
    await page.getByText('验证待办',{exact:true}).waitFor();
    await click('.board-lane .check');
    await find('.board-lane .done').waitFor();
    await audit('todos');
    await open('services','.service-icon');
    await find('.search').fill('Moodle');
    await find('.service-icon').waitFor();
    await find('.search').clear();
    await audit('services');
    await open('settings','.theme-options');
    for (const theme of ['pink','yellow','green']) {
      await click('[data-theme-choice='+theme+']');
      await find('html[data-theme='+theme+']').waitFor();
      await audit('settings-'+theme);
    }
    assert.deepEqual(errors,[]);
    console.log(checks.length+' layout checks');
    assert.equal(checks.filter(c=>c.issues.length).length,0,'Layout problems detected');
  } finally {
    if (app) await app.close();
    const dir = fs.realpathSync(home);
    assert(path.dirname(dir)===base && path.basename(dir).startsWith('ucatran-layout-'));
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});
  }
}
run().catch(e=>{console.error(e.stack.slice(0,680));process.exitCode=1});

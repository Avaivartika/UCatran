const {test}=require('node:test'),assert=require('node:assert/strict');
const {taskPage,taskDetailPage}=require('../desktop/task-index.cjs');
test('chapter evidence survives pagination without an inferred midnight',()=>{
 const task={id:'section:1:2:test',category:'deadline',timestamp:null,dueDay:'2027-05-11',dateEvidence:'Essay submission 11 May 2027',materials:[]};
 for(const row of [taskPage([task],{}).tasks[0],taskDetailPage(task)]){
  assert.equal(row.timestamp,null);
  assert.equal(row.dueDay,task.dueDay);
  assert.equal(row.dateEvidence,task.dateEvidence);
 }
});
test('all task pages retain every undated and dated identity without calendar-only filtering',()=>{const tasks=Array.from({length:167},(_,i)=>({id:'task-'+i,name:'Task '+i,course:'Course',timestamp:i%2?null:2000000000})),seen=new Set();let offset=0;do{const page=taskPage(tasks,{data:[]},{offset,limit:50});assert.equal(page.total,167);JSON.parse(JSON.stringify(page));for(const task of page.tasks)seen.add(task.id);offset=page.nextOffset}while(offset!==null);assert.equal(seen.size,167);assert.throws(()=>taskPage(tasks,{}, {limit:0}));assert.throws(()=>taskPage(tasks,{}, {offset:-1}))});
test('requirements and material pagination provide explicit continuation markers',()=>{const details={id:'task',description:'A'.repeat(25000),materials:Array.from({length:126},(_,i)=>({id:'f'+i,name:'file '+i})),warnings:[]};const seen=[];let offset=0;do{const page=taskDetailPage(details,{materialOffset:offset});seen.push(...page.materials);offset=page.nextMaterialOffset}while(offset!==null);assert.equal(seen.length,126);assert.equal(taskDetailPage(details).nextTextOffset,10000);assert.equal(taskDetailPage(details,{textOffset:20000}).requirements.length,5000);assert.equal(taskDetailPage(details,{textOffset:20000}).nextTextOffset,null)});

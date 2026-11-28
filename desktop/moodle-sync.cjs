const interval=5*60_000;
const retryBase=30_000;

function createMoodleSync({cache,connected,read,commit,changed,now=Date.now}){
 let active,generation=0,failures=0,retryAt=0,rateLimitedUntil=0;
 let status={phase:'idle',errors:[]};
 function update(next){status=next;changed(status)}
 function result(){return {cache:cache(),sync:status,errors:status.errors}}

 function refresh({force=false,reconnected=false}={}){
  if(active)return active;
  if(!connected()||(!force&&status.phase==='login'))return Promise.resolve(result());
  const due=key=>force||now()-(cache()[key]?.at??-Infinity)>=interval;
  const pending=['courses','deadlines'].filter(due);
  if(now()<rateLimitedUntil)return Promise.resolve(result());
  if(!force&&!reconnected&&now()<retryAt)return Promise.resolve(result());
  for(const key of status.failed||[])if(!pending.includes(key))pending.push(key);
  if(!pending.length&&!status.errors.length)return Promise.resolve(result());
  const attempt=generation;
  active=Promise.resolve().then(async()=>{
   if(attempt!==generation)return result();
   const errors=[];
   let auth=false;
   update({phase:'syncing',errors:status.errors});
   const failed=[];
   for(const [index,key] of pending.entries()){
    if(attempt!==generation)return result();
    try{
     const data=await read(key);
     if(attempt!==generation)return result();
     commit(key,data,now());
    }catch(error){
     if(attempt!==generation)return result();
     failed.push(key);errors.push(error.message);
     auth=error.code==='LOGIN_REQUIRED';
     if(auth||error.code==='MOODLE_NETWORK'||error.code==='MOODLE_RATE_LIMIT'){
      failed.push(...pending.slice(index+1));
      if(error.retryAfter)rateLimitedUntil=now()+error.retryAfter;
      break;
     }
    }
   }
   failures=errors.length?failures+1:0;
   retryAt=failures?Math.max(retryAt,now()+Math.min(interval,retryBase*2**Math.min(failures-1,4))):0;
   update({phase:auth?'login':errors.length?'stale':'ready',errors:[...new Set(errors)],failed,retryAt});
   return result();
  }).finally(()=>{if(attempt===generation)active=null});
  return active;
 }

 function invalidate(){
  generation++;
  active=null;
  failures=0;
  retryAt=0;
  rateLimitedUntil=0;
  status={phase:'idle',errors:[]};
 }
 return {refresh,invalidate,result,isRunning:()=>Boolean(active)};
}

module.exports={createMoodleSync};

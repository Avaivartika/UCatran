const {createInterface}=require('node:readline');

function createConnectorWorker({start,terminate,onProgress,timeout}){
 let child,active,sequence=0;
 const queue=[];

 function settle(error,result){
  if(!active)return;
  const request=active;
  active=null;
  clearTimeout(request.timer);
  if(error)request.reject(error);else request.resolve(result);
 }

 function disconnect(process,error){
  if(child!==process)return;
  child=null;
  settle(error);
  terminate(process);
  pump();
 }

 function listen(process){
  const lines=createInterface({input:process.stdout});
  lines.on('line',line=>{
   let message;
   try{message=JSON.parse(line)}catch{return}
   if(child!==process||message?.id!==active?.id)return;
   if(message.progress){onProgress?.(message.progress);return}
   const error=message.error?Object.assign(Error(message.error),{code:message.code,retryAfter:message.retryAfter}):null;
   settle(error,message.result);
   pump();
  });
  process.stderr.resume();
  const unavailable=()=>disconnect(process,Error('Moodle 连接器已退出，请重试'));
  process.on('error',unavailable);
  process.stdin.on('error',unavailable);
  process.on('close',unavailable);
 }

 function pump(){
  if(active||!queue.length)return;
  active=queue.shift();
  try{
   if(!child){child=start();listen(child)}
   const process=child;
   const request=active;
   const {id,method,args,proxy}=request;
   active.timer=setTimeout(()=>disconnect(process,Error('Moodle 连接器请求超时，请重试')),timeout(method));
   Promise.resolve().then(()=>proxy?.()).then(route=>{
    if(child===process&&active===request)process.stdin.write(JSON.stringify({id,method,args,proxy:route})+'\n');
   }).catch(error=>{
    if(child===process&&active===request)disconnect(process,error);
   });
  }catch(error){
   if(child)disconnect(child,error);else{settle(error);pump()}
  }
 }

 return {
  isRunning:()=>Boolean(active||queue.length),
  request(method,args,proxy){
   return new Promise((resolve,reject)=>{queue.push({id:++sequence,method,args,proxy,resolve,reject});pump()});
  },
  stop(){
   const error=Error('连接器任务已停止');
   for(const request of queue.splice(0))request.reject(error);
   if(child)disconnect(child,error);else settle(error);
  },
 };
}

function moodleProxy(route){
 const first=route?.split(';')[0].trim();
 if(!first)return undefined;
 if(first==='DIRECT')return 'DIRECT';
 const match=/^(PROXY|HTTPS|SOCKS5) ((?:\[[\da-f:]+\]|[\w.-]+):\d+)$/i.exec(first);
 if(!match)return 'UNSUPPORTED';
 const protocol={PROXY:'http',HTTPS:'https',SOCKS5:'socks5'}[match[1].toUpperCase()];
 return protocol+'://'+match[2];
}

module.exports={createConnectorWorker,moodleProxy};

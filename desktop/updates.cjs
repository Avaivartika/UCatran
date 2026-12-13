function updateError(error){
 const detail=String(error?.code||'')+' '+String(error?.message||'');
 if(/sha512|checksum|signature|publisher/i.test(detail))return '更新包校验失败，已停止安装。请重新检查更新。';
 if(/proxy|ECONNREFUSED/i.test(detail))return '代理连接失败，请检查 Windows 系统代理。';
 if(/404|CHANNEL_FILE_NOT_FOUND/i.test(detail))return 'GitHub 暂未提供 Windows 更新包。';
 if(/CERT|SSL|TLS/i.test(detail))return '与 GitHub 建立安全连接失败，请检查系统时间与代理。';
 if(/ENOSPC/i.test(detail))return '磁盘空间不足，请清理后再试。';
 return '更新未完成。请检查 GitHub 网络连接后重试。';
}

function retryableNetworkError(error){
 const detail=[error?.name,error?.code,error?.message,error?.cause?.code].join(' ');
 if(/sha512|checksum|signature|publisher|ENOSPC|ERR_UPDATER_INVALID|EACCES/i.test(detail))return false;
 return [408,500,502,503,504].includes(error?.statusCode)||
  /net::ERR_|ECONN|ENET|ENOTFOUND|EAI_AGAIN|EHOST|EPIPE|ETIMEDOUT|timed? ?out|socket|network|proxy|aborted by the server|fetch failed|failed to fetch/i.test(detail);
}

const windowsFeed='https://github.com/Avaivartika/UCatran/releases/latest/download/latest.yml';

async function probeFeed(session){
 // Chromium can spend a minute connecting to an unavailable proxy. Bound the
 // initial handshake before asking electron-updater to validate the release.
 if(!session?.fetch)return;
 const response=await session.fetch(windowsFeed,{
  method:'GET',cache:'no-store',credentials:'omit',signal:AbortSignal.timeout(8500),
 });
 await response.body?.cancel().catch(()=>{});
 if(!response.ok)throw Object.assign(Error('GitHub HTTP '+response.status),{statusCode:response.status});
}

function createUpdates({version,updater,changed,canRestart}){
 let state={version,phase:updater?'idle':'unsupported'};
 let work,waitForIdle,route='system';
 function set(phase,details={}){
  state={version,phase,...details};
  changed(state);
  return state;
 }
 if(updater){
  updater.autoDownload=false;
  updater.autoInstallOnAppQuit=false;
  updater.allowDowngrade=false;
  updater.allowPrerelease=false;
  updater.disableWebInstaller=true;
  updater.on('download-progress',progress=>{
   if(state.phase==='downloading')set('downloading',{available:state.available,percent:Math.min(100,Math.floor(progress.percent))});
  });
  updater.on('error',error=>{
   if(state.phase==='installing')set('downloaded',{available:state.available,error:updateError(error)});
  });
 }
 function start(operation){
  if(work)return work;
  work=operation().finally(()=>{work=null});
  return work;
 }
 // electron-updater has a dedicated session. Keep route changes out of Moodle and chat.
 async function withRecovery(operation){
  for(let attempt=0; ; attempt++){
   try{
    if(state.phase==='checking'||attempt)await probeFeed(updater.netSession);
    return await operation();
   }catch(error){
    if(attempt>=2||!retryableNetworkError(error)||!updater.netSession)throw error;
    route=route==='system'?'direct':'system';
    set(state.phase,{available:state.available,percent:0,recovering:true});
    await updater.netSession.closeAllConnections();
    await updater.netSession.setProxy({mode:route});
    await updater.netSession.clearHostResolverCache?.();
   }
  }
 }
 function install(){
  clearInterval(waitForIdle);
  if(!canRestart()){
   waitForIdle=setInterval(()=>{if(canRestart())install()},2000);
   waitForIdle.unref?.();
   return set('downloaded',{available:state.available,waiting:true});
  }
  const ready=set('installing',{available:state.available});
  try{updater.quitAndInstall(true,true)}catch(error){return set('downloaded',{available:ready.available,error:updateError(error)})}
  return state;
 }
 return {
  status:()=>state,
  check(){
   if(!updater||['downloaded','installing'].includes(state.phase))return state;
   return start(async()=>{
    set('checking');
    try{
     const found=await withRecovery(()=>updater.checkForUpdates());
     return found?.isUpdateAvailable?set('available',{available:found.updateInfo.version}):set('current');
    }catch(error){return set('error',{error:updateError(error)})}
   });
  },
  update(){
   if(state.phase==='downloaded')return install();
   if(state.phase!=='available')return work||state;
   return start(async()=>{
    const {available}=state;
    set('downloading',{available,percent:0});
    try{await withRecovery(()=>updater.downloadUpdate())}catch(error){return set('available',{available,error:updateError(error)})}
    set('downloaded',{available});
    return install();
   });
  },
 };
}

module.exports={createUpdates};

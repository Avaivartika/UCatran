function updateError(error){
 const detail=String(error?.code||'')+' '+String(error?.message||'');
 if(/proxy|ECONNREFUSED/i.test(detail))return '代理连接失败，请检查 Windows 系统代理后重试。';
 if(/sha512|checksum|signature|publisher/i.test(detail))return '更新包校验失败，已停止安装。请重新检查更新。';
 if(/404|channel.file|latest\.yml/i.test(detail))return 'GitHub 暂未提供 Windows 更新包。';
 if(/ENOSPC/i.test(detail))return '磁盘空间不足，请清理后再试。';
 return '更新未完成。请检查 GitHub 网络连接后重试。';
}

function createUpdates({version,updater,changed,canRestart}){
 let state={version,phase:updater?'idle':'unsupported'};
 let work;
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
 function install(){
  if(!canRestart())return set('downloaded',{available:state.available,error:'请先完成正在运行的任务，再重启安装。'});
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
     const found=await updater.checkForUpdates();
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
    try{await updater.downloadUpdate()}catch(error){return set('available',{available,error:updateError(error)})}
    set('downloaded',{available});
    return install();
   });
  },
 };
}

module.exports={createUpdates};

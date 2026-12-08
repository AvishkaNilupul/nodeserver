const fs=require('fs'),path=require('path');
function capabilities(dataDir, account, backend='browser') {
  const file=path.join(dataDir,backend==='http'?'http-readiness.json':'readiness.json');
  const saved=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null;
  const report=saved?.account===account.id?saved:null;
  const tests=report?.tests||{};
  const feature=(route,name)=>({implemented:true,route,liveTest:tests?.[name]||null});
  return {username:account.username,backend,browserRequired:backend!=='http',status:report?.status||'not-verified',pending:report?.pending||report?.blockedBy?.pending||[],localTests:report?.localTests||null,checkedAt:report?.checkedAt||null,blocker:report?.blockedBy||null,profileRestored:report?.profileRestored||null,features:{
    session:feature('POST /v1/login','session'),
    photoPost:feature('POST /v1/upload','upload'),
    profilePhoto:feature('POST /v1/profile-photo','photo'),
    removeProfilePhoto:feature('DELETE /v1/profile-photo','removePhoto'),
    bio:feature('PATCH /v1/profile','bio'),
    displayName:{...feature('PATCH /v1/name','name'),limit:'Twice within 14 days'},
    follow:feature('POST /v1/follow','follow'),unfollow:feature('POST /v1/unfollow','unfollow'),
    like:feature('POST /v1/like','like'),unlike:feature('POST /v1/unlike','unlike'),
    comment:feature('POST /v1/comment','comment'),
    website:{implemented:false,reason:'Instagram desktop editor requires the mobile app for link changes'},
  }};
}
module.exports={capabilities};

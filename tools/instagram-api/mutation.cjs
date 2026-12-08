function matchesMutation(request, action) {
  if(request.method()!=='POST')return false;
  const path=new URL(request.url()).pathname;
  const name=new URLSearchParams(request.postData()||'').get('fb_api_req_friendly_name')||'';
  if(action==='like')return name==='usePolarisLikeMediaXIGLikeMutation'||/\/likes\/[^/]+\/like\/?$/.test(path);
  if(action==='unlike')return name==='usePolarisLikeMediaXIGUnlikeMutation'||/\/likes\/[^/]+\/unlike\/?$/.test(path);
  if(action==='follow'||action==='unfollow')return (/(?:Follow|Friendship).*Mutation$/i.test(name))||/\/friendships\/[^/]+\/(?:follow|unfollow|create|destroy)\/?$/.test(path);
  if(action==='comment')return /Comment.*Mutation$/i.test(name)||/\/comments\/[^/]+\/add\/?$/.test(path);
  return false;
}
function waitForMutation(page,action) {
  const waiting=page.waitForResponse(r=>matchesMutation(r.request(),action),{timeout:60000}).then(async response=>{
    const value=await response.json();
    if(!response.ok()||value.errors?.length||['fail','error'].includes(value.status))throw Error('Instagram did not confirm the '+action+' action');
    return true;
  });
  waiting.catch(()=>{});return waiting;
}
module.exports={matchesMutation,waitForMutation};

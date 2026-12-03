import {app} from '@azure/functions';
import {createHash,randomUUID} from 'node:crypto';
import {isAdmin,sameOrigin,member} from './validation.js';
import {metric,inquiry,contentRecord,publicContent,memberExtras} from './launch-validation.js';
import {mailReady,contactStatus} from './brevo.js';
const reply=(status,jsonBody)=>({status,jsonBody,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
async function json(req,max=6000){if(!(req.headers.get('content-type')||'').startsWith('application/json'))throw new Error();const raw=await req.text();if(Buffer.byteLength(raw)>max)throw new Error();return JSON.parse(raw);}
async function verified(token,action){if(typeof token!=='string'||token.length>2048)return false;const r=await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify',{method:'POST',body:new URLSearchParams({secret:process.env.TURNSTILE_SECRET_KEY,response:token}),signal:AbortSignal.timeout(8000)});const v=await r.json();return v.success&&v.action===action&&v.hostname===new URL(process.env.PUBLIC_ORIGIN).hostname;}
export function registerLaunch(records){
  app.http('public-content',{methods:['GET'],authLevel:'anonymous',handler:async()=>{try{const {resources}=await records().items.query({query:'SELECT * FROM c WHERE c.kind = "content" AND c.status = "published"'}).fetchAll();return {...reply(200,{items:resources.map(publicContent)}),headers:{'Cache-Control':'public,max-age=60'}};}catch{return reply(503,{error:'Updates temporarily unavailable'});}}});
  app.http('inquiries',{methods:['POST'],authLevel:'anonymous',handler:async req=>{
    if(process.env.INQUIRIES_ENABLED!=='true'||!process.env.TURNSTILE_SECRET_KEY||!process.env.TURNSTILE_SITE_KEY||!process.env.COSMOS_CONNECTION_STRING)return reply(503,{error:'Online inquiries are not open yet. Please use the contact link.'});
    if(!sameOrigin(req.headers.get('origin'),process.env.PUBLIC_ORIGIN))return reply(403,{error:'Request not allowed'});
    try{
      let body,record;try{body=await json(req);record=inquiry(body);}catch{return reply(400,{error:'Check your name, email, message, and contact consent.'});}
      if(!await verified(body.token,'inquiry'))return reply(400,{error:'Please complete verification again.'});
      const db=records();
      if(record.type==='event'){
        let event;try{event=(await db.item(record.eventId,'content').read()).resource;}catch{return reply(400,{error:'This event is not accepting requests.'});}
        if(!event||event.type!=='event'||event.status!=='published'||!event.registrationOpen||Date.parse(event.startsAt)<=Date.now())return reply(400,{error:'This event is not accepting requests.'});
      }
      // One request of each type per address/event/day; no IP addresses or browser IDs stored.
      record.id=createHash('sha256').update([record.email,record.type,record.eventId,record.createdAt.slice(0,10)].join('|')).digest('hex');
      try{await db.items.create(record);}catch(e){if(e.code!==409)throw e;}
      return reply(202,{message:record.type==='event'?'Your attendance request is recorded. The chapter will confirm details; this does not purchase a ticket.':'Your inquiry is recorded for the chapter. Thank you for offering your support.'});
    }catch{return reply(503,{error:'We could not save your inquiry. Please try again later.'});}
  }});
  app.http('analytics',{methods:['POST'],authLevel:'anonymous',handler:async req=>{
    if(process.env.ANALYTICS_ENABLED!=='true'||!sameOrigin(req.headers.get('origin'),process.env.PUBLIC_ORIGIN))return reply(403,{error:'Analytics disabled'});
    try{let record;try{const b=await json(req,1000);if(b.consent!==true)throw new Error();record=metric(b);}catch{return reply(400,{error:'Invalid event'});}
      const db=records();try{await db.item(record.id,'metric').patch([{op:'incr',path:'/count',value:1}]);}catch(e){if(e.code!==404)throw e;try{await db.items.create(record);}catch(e2){if(e2.code!==409)throw e2;await db.item(record.id,'metric').patch([{op:'incr',path:'/count',value:1}]);}}
      return {status:204};
    }catch{return reply(503,{error:'Analytics unavailable'});}
  }});
  app.http('launch-admin',{route:'launch-admin/{action}',methods:['GET','POST','PUT'],authLevel:'anonymous',handler:async(req,context)=>{
    if(!isAdmin(req.headers.get('x-ms-client-principal')))return reply(403,{error:'Chapter administrator access required'});
    if(req.method!=='GET'&&!sameOrigin(req.headers.get('origin'),process.env.PUBLIC_ORIGIN))return reply(403,{error:'Request not allowed'});
    const action=req.params.action;
    try{const db=records();
      if(req.method==='GET'&&['inquiries','content','newsletter'].includes(action)){
        const kind=action==='inquiries'?'inquiry':action;
        const {resources,continuationToken}=await db.items.query({query:'SELECT * FROM c WHERE c.kind = @kind',parameters:[{name:'@kind',value:kind}]},{maxItemCount:50,continuationToken:req.query.get('cursor')||undefined}).fetchNext();
        return reply(200,{items:resources,nextCursor:continuationToken||null});
      }
      if(req.method==='GET'&&action==='metrics'){
        const since=new Date(Date.now()-30*86400000).toISOString().slice(0,10);
        const {resources}=await db.items.query({query:'SELECT c.event,c.source,c.medium,c.campaign,SUM(c.count) AS count FROM c WHERE c.kind = "metric" AND c.day >= @since GROUP BY c.event,c.source,c.medium,c.campaign',parameters:[{name:'@since',value:since}]}).fetchAll();
        return reply(200,{since,groups:resources});
      }
      if(req.method==='GET'&&action==='setup')return reply(200,{analytics:process.env.ANALYTICS_ENABLED==='true',clarity:Boolean(process.env.CLARITY_PROJECT_ID),inquiries:process.env.INQUIRIES_ENABLED==='true',mail:mailReady()});
      if(['POST','PUT'].includes(req.method)&&action==='content'){
        let body,record;try{body=await json(req);record=contentRecord(body);}catch{return reply(400,{error:'Check content fields. Events need start and end times with timezone offsets.'});}
        if(req.method==='POST'){record.id=randomUUID();await db.items.create(record);return reply(201,{id:record.id});}
        if(typeof body.id!=='string'||!body.etag)return reply(400,{error:'Reload the editor before saving.'});
        record.id=body.id;await db.item(record.id,'content').replace(record,{accessCondition:{type:'IfMatch',condition:body.etag}});return reply(200,{id:record.id});
      }
      if(req.method==='PUT'&&action==='member'){
        let body,record;try{body=await json(req);record={...member(body),...memberExtras(body)};}catch{return reply(400,{error:'Check member fields.'});}
        if(typeof body.id!=='string'||!body.etag)return reply(400,{error:'Reload the member first.'});
        const {resource:old}=await db.item(body.id,'member').read();record.id=old.id;record.createdAt=old.createdAt;
        await db.item(body.id,'member').replace(record,{accessCondition:{type:'IfMatch',condition:body.etag}});return reply(200,{saved:true});
      }
      if(req.method==='POST'&&action==='sync-newsletter'){
        if(!mailReady())return reply(503,{error:'Configure the newsletter provider first.'});
        const {resources,continuationToken}=await db.items.query({query:'SELECT * FROM c WHERE c.kind="newsletter" AND c.provider="brevo"'},{maxItemCount:20,continuationToken:req.query.get('cursor')||undefined}).fetchNext();
        let updated=0,failed=0;
        for(const record of resources){try{const status=await contactStatus(record.email);await db.item(record.id,'newsletter').patch([{op:'set',path:'/status',value:status},{op:'set',path:'/providerCheckedAt',value:new Date().toISOString()}]);updated++;}catch{failed++;}}
        return reply(200,{updated,failed,nextCursor:continuationToken||null});
      }
      if(req.method==='PUT'&&action==='inquiry'){
        const body=await json(req);if(!['new','contacted','closed'].includes(body.status)||typeof body.id!=='string')return reply(400,{error:'Invalid inquiry status'});
        await db.item(body.id,'inquiry').patch([{op:'set',path:'/status',value:body.status}]);return reply(200,{saved:true});
      }
      return reply(404,{error:'Not found'});
    }catch(e){if(e.code===412)return reply(409,{error:'This record changed. Reload before saving.'});context.error('Chapter administration operation failed');return reply(503,{error:'Database operation unavailable. Please try again.'});}
  }});
}

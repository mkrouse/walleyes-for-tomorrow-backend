import { app } from '@azure/functions';
import { CosmosClient } from '@azure/cosmos';
import { randomUUID } from 'node:crypto';
import {registerLaunch} from './launch.js';
import {mailReady,requestConfirmation} from './brevo.js';
import {memberExtras,attribution} from './launch-validation.js';
import { subscriber, member, isAdmin, sameOrigin } from './validation.js';
let collection;
function records() {
  if (!process.env.COSMOS_CONNECTION_STRING) throw new Error('Storage unavailable');
  collection ??= new CosmosClient(process.env.COSMOS_CONNECTION_STRING)
    .database(process.env.COSMOS_DATABASE || 'chapter').container(process.env.COSMOS_CONTAINER || 'records');
  return collection;
}
const reply = (status, body) => ({ status, jsonBody: body, headers: { 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff' } });
function enabled() { return process.env.SIGNUPS_ENABLED === 'true' && Boolean(process.env.COSMOS_CONNECTION_STRING && process.env.PUBLIC_ORIGIN && process.env.TURNSTILE_SECRET_KEY && process.env.TURNSTILE_SITE_KEY); }
async function bodyOf(req) {
  if (!(req.headers.get('content-type') || '').startsWith('application/json')) throw new Error('Send JSON.');
  const raw = await req.text();
  if (Buffer.byteLength(raw) > 4096) throw new Error('Request too large.');
  return JSON.parse(raw);
}
app.http('public-config', {methods:['GET'], authLevel:'anonymous', handler:async()=>reply(200, {signupsEnabled:enabled(), siteKey:(enabled()||process.env.INQUIRIES_ENABLED==='true')?process.env.TURNSTILE_SITE_KEY:null,newsletterMode:mailReady()?'brevo':'interest',inquiriesEnabled:process.env.INQUIRIES_ENABLED==='true'&&Boolean(process.env.TURNSTILE_SECRET_KEY&&process.env.TURNSTILE_SITE_KEY&&process.env.COSMOS_CONNECTION_STRING),analyticsEnabled:process.env.ANALYTICS_ENABLED==='true',clarityProjectId:process.env.CLARITY_PROJECT_ID||''})});
export async function newsletterHandler(req) {
  if (!enabled()) return reply(503,{error:'Newsletter interest registration is not open yet. No information was saved.'});
  if (!sameOrigin(req.headers.get('origin'),process.env.PUBLIC_ORIGIN)) return reply(403,{error:'Request not allowed.'});
  let body,record;
  try { body=await bodyOf(req); record=subscriber(body); }
  catch { return reply(400,{error:'Enter a valid email, a name under 60 characters, and accept the interest notice.'}); }
  if (typeof body.token!=='string' || body.token.length>2048) return reply(400,{error:'Complete the verification.'});
  try {
    const check=await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify',{
      method:'POST',body:new URLSearchParams({secret:process.env.TURNSTILE_SECRET_KEY,response:body.token}),signal:AbortSignal.timeout(8000)
    });
    const verification=await check.json();
    if (!verification.success || verification.hostname!==new URL(process.env.PUBLIC_ORIGIN).hostname || verification.action!=='newsletter') return reply(400,{error:'Verification expired. Please try again.'});
    record.attribution=attribution(body.attribution);
    if(mailReady()){
      const db=records();let existing;
      try{existing=(await db.item(record.id,'newsletter').read()).resource;}catch(e){if(e.code!==404)throw e;}
      if(existing?.status==='subscribed'||existing?.status==='unsubscribed'||existing?.status==='pending_confirmation')return reply(202,{message:'If your address is eligible, check your inbox to confirm your subscription.'});
      // Record intent first; never report a confirmed subscription from an API acceptance alone.
      const next={...record,status:'confirmation_requested',provider:'brevo'};
      if(existing)await db.item(record.id,'newsletter').replace(next,{accessCondition:{type:'IfMatch',condition:existing._etag}});
      else {try{await db.items.create(next);}catch(e){if(e.code===409)return reply(202,{message:'Please check your inbox for a confirmation email.'});throw e;}}
      try{await requestConfirmation(record);}catch{await db.item(record.id,'newsletter').patch([{op:'set',path:'/status',value:'confirmation_failed'}]);return reply(503,{error:'The confirmation email could not be requested. Please try again later.'});}
      await db.item(record.id,'newsletter').patch([{op:'set',path:'/status',value:'pending_confirmation'}]);
      return reply(202,{message:'Check your inbox and confirm your subscription. You are not subscribed until you confirm.'});
    }
    try { await records().items.create(record); }
    catch(e) { if(e.code!==409) throw e; } // Preserve existing records and future unsubscribe states.
    return reply(202,{message:'Your interest has been recorded. Newsletter delivery is not active yet. Please contact the chapter through Walleyes for Tomorrow if you want your information removed.'});
  } catch { return reply(503,{error:'We could not process your request. Please try again later.'}); }
}
app.http('newsletter', {methods:['POST'], authLevel:'anonymous', handler:newsletterHandler});
// Only deploy behind Static Web Apps: Azure supplies and verifies this principal header.
export async function adminHandler(req) {
  if (!isAdmin(req.headers.get('x-ms-client-principal'))) return reply(403,{error:'Chapter administrator access is required.'});
  if (req.method!=='GET' && !sameOrigin(req.headers.get('origin'),process.env.PUBLIC_ORIGIN)) return reply(403,{error:'Request not allowed.'});
  const action=req.params.action;
  try {
    const db=records();
    if(req.method==='GET' && action==='summary') {
      const {resources}=await db.items.query({query:'SELECT c.kind, c.status, COUNT(1) AS count FROM c WHERE c.kind IN ("member", "newsletter", "inquiry") GROUP BY c.kind, c.status'}).fetchAll();
      return reply(200,{groups:resources});
    }
    if(req.method==='GET' && action==='members') {
      const {resources,continuationToken}=await db.items.query({query:'SELECT c.id,c.firstName,c.lastName,c.email,c.city,c.status,c.renewsOn,c.duesStatus,c._etag FROM c WHERE c.kind = @kind',parameters:[{name:'@kind',value:'member'}]}, {maxItemCount:50,continuationToken:req.query.get('cursor')||undefined}).fetchNext();
      return reply(200,{members:resources,nextCursor:continuationToken||null});
    }
    if(req.method==='POST' && action==='members') {
      let record;
      try { const body=await bodyOf(req);record={...member(body),...memberExtras(body)}; } catch {return reply(400,{error:'Check the name, email, city, and membership status.'});}
      record.id=randomUUID(); record.createdAt=record.updatedAt;
      await db.items.create(record);
      return reply(201,{id:record.id});
    }
    if(req.method==='DELETE' && action==='record') {
      const id=req.query.get('id'),kind=req.query.get('kind');
      if(!id || id.length>80 || !['member','newsletter','inquiry','content'].includes(kind)) return reply(400,{error:'A record id and kind are required.'});
      try {await db.item(id,kind).delete();} catch(e) {if(e.code!==404) throw e;}
      return reply(200,{deleted:true});
    }
    return reply(404,{error:'Not found.'});
  } catch {return reply(503,{error:'The chapter database is unavailable.'});}
}
app.http('admin-records',{route:'admin/{action}',methods:['GET','POST','DELETE'],authLevel:'anonymous',handler:adminHandler});

registerLaunch(records);

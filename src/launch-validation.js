import {createHash} from 'node:crypto';
import {emailAddress,text} from './validation.js';
export const eventNames=new Set(['page_view','project_view','video_click','newsletter_start','newsletter_registered','inquiry_start','inquiry_submitted','event_calendar','membership_click','sponsor_click','donation_click']);
export function attribution(value={}) {
  const allow=(v,list,fallback)=>list.includes(v)?v:fallback;
  return {source:allow(value.source,['facebook','email','qr','partner','search','direct','other'],'direct'),medium:allow(value.medium,['social','email','print','referral','organic','none','other'],'none'),campaign:allow(value.campaign,['launch-2026','banquet','habitat','membership','volunteer','general'],'general')};
}
export function metric(body,now=new Date()){
  if(!eventNames.has(body.event))throw new Error('Unknown event');
  const page=['home','project','events','membership','sponsors'].includes(body.page)?body.page:'home';
  const dimensions={event:body.event,page,...attribution(body)};
  const day=now.toISOString().slice(0,10);
  return {id:createHash('sha256').update(JSON.stringify({day,...dimensions})).digest('hex'),kind:'metric',day,...dimensions,count:1,ttl:90*86400};
}
export function inquiry(body){
  if(!['volunteer','membership','sponsor','event'].includes(body.type)||body.consent!==true||body.website)throw new Error('Invalid inquiry');
  const name=text(body.name,100);if(!name)throw new Error('Name required');
  const message=text(body.message,1000);
  const eventId=body.type==='event'?text(body.eventId,80):'';
  if(body.type==='event'&&!/^[a-z0-9-]{3,80}$/.test(eventId))throw new Error('Choose an event');
  return {kind:'inquiry',type:body.type,name,email:emailAddress(body.email),message,eventId,status:'new',consentVersion:'contact-v1',consentedAt:new Date().toISOString(),createdAt:new Date().toISOString(),attribution:attribution(body.attribution),ttl:-1};
}
export function contentRecord(body){
  const title=text(body.title,120),slug=text(body.slug,80),description=text(body.description,1500);
  if(!title||!description||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)||!['event','update'].includes(body.type)||!['draft','published'].includes(body.status))throw new Error('Invalid content');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(body.date)||Number.isNaN(Date.parse(body.date))||new Date(body.date).toISOString().slice(0,10)!==body.date)throw new Error('Date required');
  const result={kind:'content',type:body.type,title,slug,description,status:body.status,date:body.date,updatedAt:new Date().toISOString(),ttl:-1};
  if(body.type==='event'){
    const startsAt=text(body.startsAt,40),endsAt=text(body.endsAt,40);
    const zoned=v=>/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/.test(v)&&!Number.isNaN(Date.parse(v));
    if(!zoned(startsAt)||!zoned(endsAt)||Date.parse(endsAt)<=Date.parse(startsAt))throw new Error('Start/end require valid timezone offsets');
    result.startsAt=new Date(startsAt).toISOString();result.endsAt=new Date(endsAt).toISOString();
    result.location=text(body.location,180);if(!result.location)throw new Error('Location required');
    result.registrationOpen=body.registrationOpen===true;
  }
  return result;
}
export function publicContent(record){
  const {id,type,title,slug,description,date,startsAt,endsAt,location,registrationOpen}=record;
  return {id,type,title,slug,description,date,...(type==='event'?{startsAt,endsAt,location,registrationOpen}:{} )};
}
export function memberExtras(body){
  const renewsOn=body.renewsOn||'';
  if(renewsOn&&(!/^\d{4}-\d{2}-\d{2}$/.test(renewsOn)||Number.isNaN(Date.parse(renewsOn))||new Date(renewsOn).toISOString().slice(0,10)!==renewsOn))throw new Error('Invalid renewal date');
  const duesStatus=body.duesStatus||'unknown';
  if(!['unknown','due','recorded_paid','waived'].includes(duesStatus))throw new Error('Invalid dues status');
  return {renewsOn,duesStatus};
}

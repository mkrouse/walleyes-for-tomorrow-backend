import {test} from 'node:test';
import assert from 'node:assert/strict';
import {app} from '@azure/functions';
import {metric,attribution,inquiry,contentRecord,publicContent,memberExtras} from '../src/launch-validation.js';
import {mailReady,requestConfirmation,contactStatus} from '../src/brevo.js';
import {registerLaunch} from '../src/launch.js';
const event={type:'event',status:'published',title:'Test workday',slug:'test-workday',description:'Synthetic test event, never published.',date:'2026-11-01',startsAt:'2026-11-14T09:00-06:00',endsAt:'2026-11-14T12:00-06:00',location:'Test location',registrationOpen:true};
test('events require explicit timezone and ordered dates',()=>{
  assert.throws(()=>contentRecord({...event,startsAt:'2026-11-14T09:00'}));
  assert.throws(()=>contentRecord({...event,endsAt:'2026-11-14T08:00-06:00'}));
  assert.throws(()=>contentRecord({...event,date:'2026-02-31'}));
  assert.equal(contentRecord(event).startsAt,'2026-11-14T15:00:00.000Z');
});
test('public content strips private database fields',()=>{
  const result=publicContent({...contentRecord(event),id:'test',_etag:'private',editorEmail:'private@example.org'});
  assert.equal(result._etag,undefined);assert.equal(result.editorEmail,undefined);assert.equal(result.title,'Test workday');
});
test('analytics retain only bounded dimensions and expire after 90 days',()=>{
  const data=metric({event:'page_view',email:'private@example.org',source:'private@example.org',campaign:'private-name',page:'https://external.example?email=private'},new Date('2026-10-26T12:00:00Z'));
  assert.equal(data.source,'direct');assert.equal(data.campaign,'general');assert.equal(data.email,undefined);assert.equal(data.page,'home');assert.equal(data.ttl,7776000);
  assert.throws(()=>metric({event:'arbitrary-private-content'}));
});
test('inquiries require contact consent separate from newsletter consent',()=>{
  assert.throws(()=>inquiry({type:'volunteer',name:'Pat',email:'pat@example.org',consent:false}));
  const value=inquiry({type:'volunteer',name:'Pat',email:'pat@example.org',consent:true,attribution:{source:'qr',campaign:'launch-2026'}});
  assert.equal(value.kind,'inquiry');assert.equal(value.attribution.source,'qr');assert.equal(value.newsletter,undefined);
});
test('renewal fields reject impossible dates and unrecognized dues states',()=>{
  assert.throws(()=>memberExtras({renewsOn:'2026-02-31'}));assert.throws(()=>memberExtras({duesStatus:'charged'}));
  assert.deepEqual(memberExtras({renewsOn:'2027-01-01',duesStatus:'due'}),{renewsOn:'2027-01-01',duesStatus:'due'});
});
const env={NEWSLETTER_PROVIDER:'brevo',BREVO_API_KEY:'synthetic-test-value',BREVO_LIST_ID:'12',BREVO_DOI_TEMPLATE_ID:'3',PUBLIC_ORIGIN:'https://chapter.example'};
test('newsletter provider fails closed and only requests double opt-in',async()=>{
  assert.equal(mailReady({}),false);assert.equal(mailReady(env),true);let body;
  await requestConfirmation({email:'pat@example.org'},async(url,options)=>{assert.match(url,/doubleOptinConfirmation$/);body=JSON.parse(options.body);return {ok:true};},env);
  assert.deepEqual(body.includeListIds,[12]);assert.equal(body.contactPixelTrackingConsent,false);assert.equal(body.redirectionUrl,'https://chapter.example/newsletter-confirmed.html');
  await assert.rejects(()=>requestConfirmation({email:'pat@example.org'},async()=>({ok:false}),env));
});
test('provider suppression wins over confirmed list membership',async()=>{
  assert.equal(await contactStatus('pat@example.org',async()=>({ok:true,json:async()=>({emailBlacklisted:true,listIds:[12]})}),env),'unsubscribed');
  assert.equal(await contactStatus('pat@example.org',async()=>({ok:true,json:async()=>({emailBlacklisted:false,listIds:[12]})}),env),'subscribed');
  assert.equal(await contactStatus('pat@example.org',async()=>({status:404}),env),'pending_confirmation');
});
test('new administrator routes reject missing principals before accessing storage',async t=>{
  const handlers={};t.mock.method(app,'http',(name,options)=>{handlers[name]=options.handler;});
  let reads=0;registerLaunch(()=>{reads++;throw new Error('Should not run');});
  assert.equal((await handlers['launch-admin']({headers:new Headers()})).status,403);assert.equal(reads,0);
});
test('analytics endpoint rejects missing consent and unknown events before storage',async t=>{
  const handlers={};t.mock.method(app,'http',(name,options)=>{handlers[name]=options.handler;});let reads=0;registerLaunch(()=>{reads++;throw new Error('Should not run');});
  Object.assign(process.env,{ANALYTICS_ENABLED:'true',PUBLIC_ORIGIN:'https://chapter.example'});
  const request=body=>new Request('https://chapter.example/api/analytics',{method:'POST',headers:{Origin:'https://chapter.example','Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await handlers.analytics(request({event:'page_view',consent:false}))).status,400);
  assert.equal((await handlers.analytics(request({event:'private-content',consent:true}))).status,400);assert.equal(reads,0);
});

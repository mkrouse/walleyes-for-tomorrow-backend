import {test} from 'node:test';
import assert from 'node:assert/strict';
import {newsletterHandler,adminHandler} from '../src/index.js';
const request=(body={},origin='https://chapter.example')=>new Request('https://chapter.example/api/newsletter',{method:'POST',headers:{'Content-Type':'application/json',Origin:origin},body:JSON.stringify(body)});
test('registration fails closed until explicitly configured',async()=>{
  delete process.env.SIGNUPS_ENABLED;
  assert.equal((await newsletterHandler(request())).status,503);
});
test('member endpoint denies anonymous and ordinary authenticated requests',async()=>{
  assert.equal((await adminHandler({headers:new Headers()})).status,403);
  const principal=Buffer.from(JSON.stringify({userId:'1',userRoles:['authenticated']})).toString('base64');
  assert.equal((await adminHandler({headers:new Headers({'x-ms-client-principal':principal})})).status,403);
});
test('admin mutations reject a different Origin before touching storage',async()=>{
  process.env.PUBLIC_ORIGIN='https://chapter.example';
  const principal=Buffer.from(JSON.stringify({userId:'1',userRoles:['chapter-admin']})).toString('base64');
  const response=await adminHandler({method:'POST',headers:new Headers({'x-ms-client-principal':principal,origin:'https://evil.example'})});
  assert.equal(response.status,403);
});
test('enabled newsletter rejects wrong origins and malformed data',async()=>{
  Object.assign(process.env,{SIGNUPS_ENABLED:'true',PUBLIC_ORIGIN:'https://chapter.example',TURNSTILE_SITE_KEY:'test',TURNSTILE_SECRET_KEY:'test',COSMOS_CONNECTION_STRING:'test-not-a-credential'});
  assert.equal((await newsletterHandler(request({},'https://evil.example'))).status,403);
  assert.equal((await newsletterHandler(request({email:'invalid',consent:true}))).status,400);
});
test('captcha from another hostname cannot register interest',async(t)=>{
  t.mock.method(globalThis,'fetch',async()=>({json:async()=>({success:true,hostname:'evil.example',action:'newsletter'})}));
  const response=await newsletterHandler(request({email:'test@example.org',consent:true,token:'test-token'}));
  assert.equal(response.status,400);
});

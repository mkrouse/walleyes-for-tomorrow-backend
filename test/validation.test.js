import {test} from 'node:test';
import assert from 'node:assert/strict';
import {subscriber,member,isAdmin,sameOrigin} from '../src/validation.js';
test('newsletter requires explicit consent and validates email',()=>{
  assert.throws(()=>subscriber({email:'test@example.org',consent:false}));
  assert.throws(()=>subscriber({email:'not-an-email',consent:true}));
  assert.throws(()=>subscriber({email:'test@example.org',consent:true,website:'bot'}));
  const a=subscriber({email:' TEST@example.org ',consent:true}),b=subscriber({email:'test@example.org',consent:true});
  assert.equal(a.id,b.id);assert.equal(a.status,'pending_activation');assert.equal(a.email,'test@example.org');
});
test('member status is separate from newsletter consent',()=>{
  const m=member({email:'person@example.org',firstName:'Pat',lastName:'Lake',status:'interested'});
  assert.equal(m.kind,'member');assert.equal(m.consent,undefined);
  assert.throws(()=>member({email:'person@example.org',firstName:'Pat',lastName:'Lake',status:'admin'}));
});
test('missing and ordinary authenticated identities are not administrators',()=>{
  const encode=v=>Buffer.from(JSON.stringify(v)).toString('base64');
  assert.equal(isAdmin(),false);assert.equal(isAdmin('invalid'),false);
  assert.equal(isAdmin(encode({userId:'1',userRoles:['authenticated']})),false);
  assert.equal(isAdmin(encode({userId:'1',userRoles:['chapter-admin']})),true);
});
test('mutation origin requires configured exact origin',()=>{
  assert.equal(sameOrigin(null,'https://chapter.org'),false);
  assert.equal(sameOrigin('https://chapter.org.evil.com','https://chapter.org'),false);
  assert.equal(sameOrigin('https://chapter.org','https://chapter.org'),true);
});

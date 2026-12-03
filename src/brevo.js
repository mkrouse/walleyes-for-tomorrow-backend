export function mailReady(env=process.env){return env.NEWSLETTER_PROVIDER==='brevo'&&Boolean(env.BREVO_API_KEY)&&/^[1-9]\d*$/.test(env.BREVO_LIST_ID||'')&&/^[1-9]\d*$/.test(env.BREVO_DOI_TEMPLATE_ID||'')&&/^https:\/\//.test(env.PUBLIC_ORIGIN||'');}
export async function requestConfirmation(record,request=fetch,env=process.env){
  if(!mailReady(env))throw new Error('Mail service is not configured');
  const response=await request('https://api.brevo.com/v3/contacts/doubleOptinConfirmation',{method:'POST',headers:{'api-key':env.BREVO_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({email:record.email,includeListIds:[Number(env.BREVO_LIST_ID)],templateId:Number(env.BREVO_DOI_TEMPLATE_ID),redirectionUrl:new URL('/newsletter-confirmed.html',env.PUBLIC_ORIGIN).href,contactPixelTrackingConsent:false}),signal:AbortSignal.timeout(8000)});
  if(!response.ok)throw new Error('Confirmation could not be requested');
}
export async function contactStatus(email,request=fetch,env=process.env){
  const response=await request('https://api.brevo.com/v3/contacts/'+encodeURIComponent(email),{headers:{'api-key':env.BREVO_API_KEY},signal:AbortSignal.timeout(6000)});
  if(response.status===404)return 'pending_confirmation';
  if(!response.ok)throw new Error('Provider unavailable');
  const contact=await response.json();
  if(contact.emailBlacklisted===true)return 'unsubscribed';
  return contact.listIds?.includes(Number(env.BREVO_LIST_ID))?'subscribed':'pending_confirmation';
}

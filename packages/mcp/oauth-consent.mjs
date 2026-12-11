import { secret } from '../server/core/crypto.mjs';

const escape = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

function authenticatedConsent(data, actor, unavailableScopes, nonce, payload) {
  return `<p>Connect ChatGPT as <strong>${escape(actor.email)}</strong> to <strong>${escape(actor.workspace_name)}</strong>.</p>${unavailableScopes.length ? '<p id="permission-warning" role="alert">Your current workspace role does not allow the requested write access. Ask a workspace owner or cancel this connection.</p>' : ''}<p>Requested permissions: ${data.scope.includes('write') ? 'Read and update tasks' : 'Read workspace records'}. ChatGPT can ${data.scope.includes('write') ? 'read tasks, history, comments and the workspace directory (including member names and email addresses), and create or update tasks and comments' : 'read tasks, history, comments and the workspace directory (including member names and email addresses)'} using your existing permissions. It cannot manage members or delete issues.</p><button id="allow"${unavailableScopes.length ? ' disabled aria-describedby="permission-warning"' : ''}>Connect</button><button id="deny">Cancel</button><p id="result" role="status"></p><a id="reload" href="" hidden>Reload and review this connection</a><script nonce="${nonce}">const data=${payload},allow=document.getElementById('allow'),deny=document.getElementById('deny'),result=document.getElementById('result'),canAllow=${JSON.stringify(unavailableScopes.length === 0)};let pending=false;async function submit(approved){if(pending)return;pending=true;allow.disabled=true;deny.disabled=true;result.textContent=approved?'Connecting…':'Cancelling…';let reviewRequired=false;try{const r=await fetch('/api/oauth/authorize',{method:'POST',signal:AbortSignal.timeout(15000),headers:{'content-type':'application/json','x-tickets-csrf':'1','x-tickets-actor':${JSON.stringify(actor ? actor.id + ':' + actor.workspace_id : '')}},body:JSON.stringify({...data,response_type:'code',code_challenge_method:'S256',approved})});const v=await r.json();if(r.ok&&typeof v.redirect==='string'){reviewRequired=true;location.assign(v.redirect);return;}reviewRequired=[401,403,409].includes(r.status);result.textContent=reviewRequired?'Your account or permissions changed. Reload and review the current account, workspace and permissions.':v.error_description||'The decision was not confirmed. Try again.';if(reviewRequired)document.getElementById('reload').hidden=false;}catch{result.textContent='The connection decision was not confirmed. Check your connection and try again, or close this page to return to ChatGPT.';}finally{if(!reviewRequired){pending=false;allow.disabled=!canAllow;deny.disabled=false;}}}allow.onclick=()=>submit(true);deny.onclick=()=>submit(false);</script>`;
}

export function consentResponse(data, actor, authError) {
  const unavailableScopes = actor
    ? data.scope.split(' ').filter((scope) => !actor.scopes.includes(scope))
    : [];
  const nonce = secret();
  const payload = JSON.stringify(data).replace(/</g, '\\u003c');
  const content = authError
    ? `<p role="alert">${escape(authError.message)}</p><a href="">Retry</a><a href="/login" target="_blank" rel="noopener">Open Glide sign-in</a><p>You can close this page to return to ChatGPT.</p>`
    : actor
      ? authenticatedConsent(data, actor, unavailableScopes, nonce, payload)
      : '<p>Sign in to your Tasks workspace first, then return here and refresh this page.</p><a href="/login" target="_blank" rel="noopener">Sign in to Tasks</a><p>After signing in, refresh this page to continue.</p>';
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect Tasks to ChatGPT</title><style nonce="${nonce}">body{font:18px system-ui;max-width:38rem;margin:4rem auto;padding:1.5rem;line-height:1.6;color:#17252a;background:#fafafa}button,a{font:inherit;padding:.6rem 1rem;margin:.4rem;cursor:pointer}button{border:1px solid #527b79;border-radius:.4rem}button:first-of-type{background:#176e63;color:white}</style><h1>Connect Tasks to ChatGPT</h1>${content}</html>`,
    {
      status: authError?.status || 200,
      headers: {
        'content-type': 'text/html;charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-frame-options': 'DENY',
        'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
      },
    },
  );
}

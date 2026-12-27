import { providerNames, edgeHost } from './provider-connections.mjs';

const escape = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const css = `:root{color-scheme:light dark;font:16px system-ui,sans-serif;--canvas:#ececec;--surface:#fafafa;--line:#d0d0d0;
--panel:#f1f1f1;--text:#1a1a1a;--muted:#595959;--focus:#2563eb;--ok:#167448;--button:#fafafa;--dark:#303030}
*{box-sizing:border-box}body{margin:0;padding:clamp(20px,6vh,64px) 16px;background:var(--canvas);color:var(--text)}
.wrap{width:min(100%,740px);margin:auto}.brand{font-weight:700;font-size:1rem;margin:0 0 14px}
main{border:1px solid var(--line);background:var(--surface);border-radius:8px;box-shadow:0 2px 8px #0001;overflow:hidden}
header{padding:22px 26px;border-bottom:1px solid var(--line);background:var(--panel)}h1{font-size:1.625rem;line-height:1.2;margin:0}
section,fieldset{min-width:0;margin:0;padding:22px 26px;border:0}h2{font-size:1.125rem;line-height:1.35;margin:0 0 12px}.connections{border-bottom:1px solid var(--line)}
.provider{padding:14px 0;border-top:1px solid var(--line)}.provider:last-child{padding-bottom:0}.row,.actions,.device{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.row{justify-content:space-between}.identity{display:grid;gap:4px;min-width:0;overflow-wrap:anywhere}.identity b{font-size:1.0625rem;line-height:1.3}.status,.note,small{font-size:.9375rem;line-height:1.45;color:var(--muted)}
.ok{color:var(--ok);font-weight:650}.note{margin:.75rem 0 0}.error{margin:12px 26px 0;padding:.7rem .85rem;border:1px solid var(--line);border-radius:6px}
form{margin:0;max-width:100%}button,a.action,summary{font:650 .9375rem/1.25 system-ui;display:inline-flex;align-items:center;justify-content:center;max-width:100%;min-height:44px;text-align:center;text-decoration:none;
border:1px solid var(--line);border-radius:6px;padding:.55rem .8rem;color:inherit;background:var(--button);cursor:pointer;overflow-wrap:anywhere}
summary::-webkit-details-marker{display:none}summary::after{content:'+';margin-inline-start:6px}details[open] summary::after{content:'-'}details[open]{flex-basis:100%}
details[open] summary{margin-bottom:10px}details .manage{margin-top:10px}.fields{display:flex;align-items:end;flex-wrap:wrap;gap:10px}.fields label{display:grid;flex:1 1 12rem;min-width:0;gap:6px;font-size:.9375rem;overflow-wrap:anywhere}
.fields input{width:100%;min-height:44px;border:1px solid var(--line);border-radius:6px;padding:9px;font:inherit;color:inherit;background:var(--surface)}
button.primary,a.primary{background:linear-gradient(#535353,var(--dark));color:#fff;border-color:#222;box-shadow:0 1px 3px #0003}
.device{margin-top:12px}.device code{font-size:1.125rem;font-weight:700;background:var(--panel);padding:.55rem .7rem;border-radius:4px;overflow-wrap:anywhere}
.models{max-height:18rem;overflow:auto;border:1px solid var(--line);border-radius:6px}.model{display:grid;grid-template-columns:auto minmax(0,1fr) auto;
gap:10px;align-items:center;padding:10px 12px;min-height:44px;cursor:pointer;font-size:1rem;line-height:1.4}.model+.model{border-top:1px solid var(--line)}.model:has(:checked){background:var(--panel)}
.model span,.model small{overflow-wrap:anywhere}.model input{margin:0;accent-color:var(--focus)}.actions{margin-top:16px}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px}@media(max-width:460px){section,fieldset,header{padding-inline:16px}.error{margin-inline:16px}
.provider.row,.provider>.row{flex-direction:column;align-items:flex-start;gap:8px}.provider details[open]{align-self:stretch;flex-basis:auto}
.model{grid-template-columns:auto minmax(0,1fr)}.model small{grid-column:2}}
@media(prefers-color-scheme:dark){:root{--canvas:#111;--surface:#191919;--line:#383838;--panel:#242424;--text:#eee;
--muted:#bcbcbc;--focus:#80aaff;--ok:#77d6a6;--button:#252525}}`;

export function setupPage({ nonce, connect, finish, status, connections, choices, selected, note, preferences, verification }) {
  const pending = status.status === 'pending' && Boolean(status.userCode);
  const busy = ['busy', 'starting'].includes(status.status);
  const form = (action, label, klass = '') => `<form method="post" action="${connect}/${action}"><button class="${klass}">${label}</button></form>`;
  const prompt = note || (status.status === 'failed' ? 'OpenAI did not complete the connection.' : '');
  const active = new Map(connections.map(record => [record.id, record]));
  const names = { ...providerNames, chatgpt: 'ChatGPT', ollama: 'Stack Ollama' };
  const counts = id => choices.filter(item => item.id.startsWith(id + '/')).length;
  const count = id => `${counts(id)} ${counts(id) === 1 ? 'model' : 'models'}`;
  const apiFields = (id, port) => `<form class="fields" method="post" action="${connect}/provider/${id}">${id === 'edge' ?
    `<label>Port on ${edgeHost}<input name="port" type="number" min="1" max="65535" value="${port ?? 11434}" required></label>` :
    '<label>API key<input name="key" type="password" maxlength="1024" required autocomplete="off"></label>'}<button class="primary">Connect</button></form>`;
  const provider = (id, name) => {
    const current = active.get(id);
    if (id === 'edge' && (!current || current.offline)) return '';
    const connected = current && !current.availableOnly;
    return `<div class="provider row"><div class="identity"><b>${name}</b><span class="status${connected && !current.offline ? ' ok' : ''}">${connected ?
      current.offline ? 'Unavailable' : 'Connected &middot; ' + count(id) : current?.availableOnly ? 'Available' : 'Not connected'}</span></div>
<details><summary>${connected ? 'Manage' : 'Connect ' + (id === 'edge' ? 'local models' : name)}</summary>${apiFields(id, current?.port)}
${connected ? `<div class="manage">${form('provider/' + id + '/disconnect', 'Disconnect')}</div>` : ''}</details></div>`;
  };
  const openai = active.get('openai');
  const connected = counts('chatgpt') ? 'Connected &middot; ' + count('chatgpt') : 'Connected';
  const connectionState = pending ? 'Awaiting approval' : busy ? 'Connection in progress' : status.connected ? connected : 'Not connected';
  const hasChoices = preferences && choices.length > 0;
  const directConnection = !preferences && status.connected;
  const choose = hasChoices ? `<div class="models">${choices.map(item => `<label class="model"><input form="model-default" type="radio" name="model" value="${escape(item.id)}"${item.id === selected ? ' checked' : ''} required><span>${escape(item.name || item.id)}</span><small>${escape(names[item.id.split('/')[0]] ?? 'Model')}</small></label>`).join('')}</div>` :
    directConnection ? '' : '<p class="note">No models connected.</p>';
  const continueAction = hasChoices ? `<form id="model-default" method="post" action="${connect}/default"><button class="primary">Continue</button></form>` :
    directConnection ? `<a class="action primary" href="${finish}">Continue</a>` : form('skip', 'Continue without a model', 'primary');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Models | StackHub</title><style>${css}</style><body><div class="wrap"><div class="brand">StackHub</div><main><header><h1>Models</h1></header>
<section class="connections" aria-labelledby="connections"><h2 id="connections">Connections</h2>
<div class="provider"><div class="row"><div class="identity"><b>ChatGPT</b><span class="status${status.connected ? ' ok' : ''}">${connectionState}</span></div>
${status.connected ? form('disconnect', 'Disconnect ChatGPT') : pending || busy ? '' : form('start', 'Continue with ChatGPT', 'primary')}</div>
${pending ? `<div class="device"><code id="code">${escape(status.userCode)}</code><button type="button" id="copy">Copy code</button>
<a class="action primary" href="${verification}" target="_blank" rel="noopener noreferrer">Open ChatGPT</a>${form('cancel', 'Cancel')}</div>
<p class="note" role="status">Waiting for approval</p>` : ''}</div>
${openai ? `<div class="provider row"><div class="identity"><b>Existing OpenAI connection</b><span class="status${openai.offline ? '' : ' ok'}">${openai.offline ? 'Unavailable' : 'Connected &middot; ' + count('openai')}</span></div>
${form('provider/openai/disconnect', 'Disconnect')}</div>` : ''}
${preferences ? provider('anthropic', 'Anthropic') + provider('gemini', 'Google Gemini') + provider('edge', 'Local models') : ''}
${counts('ollama') ? `<div class="provider row"><div class="identity"><b>Stack Ollama</b><span class="status ok">Connected &middot; ${count('ollama')}</span></div></div>` : ''}</section>
${prompt ? `<p role="status" class="note error">${escape(prompt)}</p>` : ''}
<section aria-labelledby="default-model"><h2 id="default-model">Default model</h2>${choose}
<div class="actions">${continueAction}</div></section></main></div>
${pending ? `<script nonce="${nonce}">
const copy = document.querySelector('#copy');
copy.onclick = () => navigator.clipboard.writeText(document.querySelector('#code').textContent).then(() => { copy.textContent = 'Copied'; }).catch(() => {});
async function check() {
  try {
    const response = await fetch('${connect}/status', { cache: 'no-store' });
    if (response.ok) {
      const state = await response.json();
      if (state.connected) return location.replace('${preferences ? connect : finish}');
      if (state.status !== 'pending' && state.status !== 'starting') return location.reload();
    }
  } catch {}
  setTimeout(check, 1600);
}
setTimeout(check, 1600);
</script><noscript><p><a href="${connect}">Check connection</a></p></noscript>` : ''}</body></html>`;
}

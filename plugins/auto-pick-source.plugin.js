/*
 * @name Auto Pick Source
 * @description One-click movie and episode playback with manual source selection.
 * @version 2.3.1
 * @updateURL https://raw.githubusercontent.com/murdaware/BetterStremio-Addons/main/plugins/auto-pick-source.plugin.js
 * @autoUpdate true
 */
({settings:[],start(api){
const streamSel='[class*="stream-container"],[class*="stream-item"],[data-testid="stream"],[data-testid="stream-item"],a[href*="#/player/"]';
const visible=e=>e.getClientRects().length>0;
const text=e=>(e.innerText||e.textContent||'').trim();
const detail=()=>{const m=api.routes.current().match(/^#\/detail\/(movie|series)\/([^/?]+)(?:\/([^/?]+))?/);if(!m)return null;try{return {type:m[1],id:decodeURIComponent(m[2]),video:m[3]?decodeURIComponent(m[3]):null};}catch{return null;}};
const quality=t=>/\b1080[pi]?\b|\bfull[ -]?hd\b/i.test(t)?1080:/\b(?:2160p?|4k|uhd)\b/i.test(t)?2160:0;
function size(t){const m=t.match(/(\d+(?:[.,]\d+)?)\s*(TiB|TB|GiB|GB|MiB|MB|KiB|KB)\b/i);return m?Number(m[1].replace(',','.'))*({tb:1000,tib:1099.51,gb:1,gib:1.07374,mb:.001,mib:.00104858,kb:.000001,kib:.000001024}[m[2].toLowerCase()]):Infinity;}
function rows(){const all=[...document.querySelectorAll(streamSel)].filter(visible);return all.filter(e=>!all.some(x=>x!==e&&e.contains(x))).map(e=>{const t=text(e)||text(e.parentElement);return {e,t,q:quality(t),size:size(t)};}).filter(r=>r.t&&!/^(?:resume|continue watching|(?:watch )?trailer)(?:\s|$)/i.test(r.t)&&!r.e.closest('[data-bs-autopick]')&&!r.e.matches(':disabled,[aria-disabled="true"]')&&!/^(loading|no streams|no sources)/i.test(r.t));}
function choose(r){return r.find(x=>x.q===1080)||(r.every(x=>x.q===2160)?r.reduce((a,b)=>b.size<a.size?b:a):r[0]);}
let history=api.storage.get('watchHistory',{})||{},lastSave=0,pending=null,controls=null,manualRoute=null,panel=null;
function save(){const s=api.player.state();if(!s||!s.titleKey||!s.episodeKey||!Number.isFinite(s.duration)||s.duration<=0||!Number.isFinite(s.time)||s.time<5)return;const key=s.titleKey.replace(/^series:/,'');const ep=s.episodeKey.match(/(?:^|:)(\d+):(\d+)$/);if(!ep)return;const id=key.match(/tt\d+/)?.[0]||key;history[id]={season:+ep[1],episode:+ep[2],time:s.time,duration:s.duration,done:s.time/s.duration>=.95|| (Number.isFinite(s.outro)&&s.outro>0&&s.time>=s.outro)};api.storage.set('watchHistory',history);}
function episodes(d){return [...document.querySelectorAll('a[href*="#/detail/series/"]')].map(e=>{let h;try{h=decodeURIComponent(e.getAttribute('href'));}catch{return null;}const m=h.match(/#\/detail\/series\/([^/]+)\/([^/?]+):(\d+):(\d+)/);return m&&m[1]===d.id?{e,video:m[2]+':'+m[3]+':'+m[4],season:+m[3],episode:+m[4]}:null;}).filter(Boolean).sort((a,b)=>a.season-b.season||a.episode-b.episode);}
function plan(d){if(d.type==='movie')return {label:'Play Movie',video:d.video||d.id};const h=history[d.id];const eps=episodes(d);if(h){if(!h.done)return {label:'Resume',video:d.id+':'+h.season+':'+h.episode,time:h.time};const next=eps.find(e=>e.season>h.season||e.season===h.season&&e.episode>h.episode);return {label:'Play Next Episode',video:next?.video||d.id+':'+h.season+':'+(h.episode+1)};}return {label:'Play Episode',video:d.video||eps[0]?.video||d.id+':1:1'};}
function cancel(){pending=null;document.documentElement.removeAttribute('data-bs-auto-loading');}
const panelSel='[class*="streams-list"],[class*="streams-container"],[class*="stream-list"],[class*="streaming-options"],[class*="streams-panel"],[class*="streams-scroll"],[data-testid="streams"]';
let hiddenPanels=new Set(),lastRoute=null;
// Never translate a shared details/action container.
function protectedContent(e){
 if(e.contains(controls)||e.querySelector('[data-bs-autopick],a[href*="#/detail/series/"]'))return true;
 return [e,...e.querySelectorAll('button,a,[role="button"],[aria-label],[title]')].some(x=>{
 const label=[x.getAttribute('aria-label'),x.getAttribute('title'),text(x)].filter(Boolean).join(' ');
 return /\b(?:trailer|resume|continue watching|play movie|play next episode|choose source)\b/i.test(label);
 });
}
function updatePanel(){
 const route=api.routes.current(),d=detail();
 if(route!==lastRoute){lastRoute=route;if(manualRoute!==route)manualRoute=null;}
 const next=new Set();
 if(d){
 const r=rows().filter(row=>!protectedContent(row.e));
 // Prefer the innermost dedicated list, never an empty or shared wrapper.
 const candidates=[...document.querySelectorAll(panelSel)].filter(e=>!protectedContent(e)&&r.some(row=>e.contains(row.e)));
 for(const e of candidates)if(!candidates.some(x=>x!==e&&e.contains(x)))next.add(e);
 // If no safe list exists, animate only individual source rows.
 for(const row of r)if(![...next].some(e=>e.contains(row.e)))next.add(row.e);
 }
 for(const e of hiddenPanels)if(!next.has(e))e.removeAttribute('data-bs-source-panel');
 for(const e of next){const state=manualRoute===route?'open':'closed';if(e.getAttribute('data-bs-source-panel')!==state)e.setAttribute('data-bs-source-panel',state);}
 hiddenPanels=next;
}
function selectNow(){if(!pending||pending.clicked)return;const r=rows();if(!r.length)return;const pick=choose(r);if(!pick)return;pending.clicked=true;const target=pick.e.matches('a,button,[role="button"]')?pick.e:pick.e.querySelector('a,button,[role="button"]')||pick.e;target.click();}
function start(d,p){manualRoute=null;pending={id:d.id,video:p.video,started:Date.now(),time:p.time||0};updatePanel();if(d.video===p.video||(d.type==='movie'&&!d.video&&rows().length)){selectNow();return;}const ep=episodes(d).find(e=>e.video===p.video);if(ep)ep.e.click();else location.hash='#/detail/'+d.type+'/'+encodeURIComponent(d.id)+'/'+encodeURIComponent(p.video);}
function mount(d){const trailer=[...document.querySelectorAll('button,a,[role="button"]')].find(e=>visible(e)&&!e.closest('[data-bs-autopick]')&&/^(watch\s+)?trailer$/i.test(text(e)||e.getAttribute('aria-label')||''));if(!trailer)return;if(!controls||!controls.isConnected||controls.nextElementSibling!==trailer){controls?.remove();controls=api.dom.create('span',{attrs:{'data-bs-autopick':''}});const play=api.ui.button('Play Movie',()=>{const current=detail();if(current)start(current,plan(current));});const manual=api.ui.button('Choose Source',()=>{cancel();if(manualRoute===api.routes.current()){manualRoute=null;updatePanel();return;}manualRoute=api.routes.current();const current=detail();if(current&&current.type==='series'&&!current.video){const p=plan(current);location.hash='#/detail/'+current.type+'/'+encodeURIComponent(current.id)+'/'+encodeURIComponent(p.video);manualRoute=location.hash;}updatePanel();});for(const [button,primary] of [[play,true],[manual,false]]){const cs=getComputedStyle(trailer);for(const prop of ['height','minHeight','borderRadius','paddingInlineStart','paddingInlineEnd','fontFamily','fontSize','fontWeight','lineHeight','letterSpacing','borderWidth','borderStyle','borderColor','color','backgroundColor'])button.style.setProperty(prop.replace(/[A-Z]/g,m=>'-'+m.toLowerCase()),cs[prop],'important');button.style.setProperty('box-sizing','border-box','important');button.style.setProperty('display','inline-flex','important');button.style.setProperty('align-items','center','important');button.style.setProperty('justify-content','center','important');if(primary){button.style.setProperty('background-color','var(--primary-accent-color,#7954d1)','important');button.style.setProperty('color','white','important');}button.addEventListener('mouseenter',()=>button.style.filter='brightness(1.15)');button.addEventListener('mouseleave',()=>button.style.filter='');}controls.append(play,manual);trailer.before(controls);}controls.firstElementChild.textContent=pending?'Finding source...':plan(d).label;controls.firstElementChild.disabled=!!pending;}
api.addStyle('[data-bs-autopick]{display:inline-flex;gap:8px;align-items:center;margin-inline-end:8px}[data-bs-autopick] button{padding:0 24px;border:0;border-radius:999px;font:inherit;cursor:pointer;white-space:nowrap;transition:filter .15s ease}[data-bs-source-panel]{transition:transform 200ms ease,opacity 200ms ease!important}[data-bs-source-panel="closed"]{transform:translateX(110vw)!important;opacity:0!important;pointer-events:none!important}[data-bs-source-panel="open"]{transform:none!important;opacity:1!important}');
let resume=null;
function tick(){const route=api.routes.current(),now=Date.now();if(/^#\/player\//.test(route)){updatePanel();if(pending){resume=pending.time?{time:pending.time,until:now+20000}:null;cancel();}if(resume){const s=api.player.state();if(now>resume.until)resume=null;else if(s&&s.duration>resume.time){if(s.time>=resume.time-5||api.player.seek(resume.time))resume=null;}}if(now-lastSave>3000){lastSave=now;save();}return;}const d=detail();if(!d){cancel();controls?.remove();updatePanel();return;}mount(d);updatePanel();if(!pending)return;if(d.id!==pending.id||now-pending.started>30000){cancel();api.ui.toast('Automatic source selection stopped. Choose a source manually.');return;}if(d.video!==pending.video&&!(d.type==='movie'&&!d.video))return;selectNow();}
api.events.on(document,'click',e=>{if(e.isTrusted&&e.target instanceof Element&&e.target.closest(streamSel))cancel();},true);const observer=new MutationObserver(()=>{if(detail())updatePanel();});observer.observe(document.documentElement,{childList:true,subtree:true});api.timers.interval(tick,100);api.onDispose(()=>{cancel();controls?.remove();for(const e of hiddenPanels)e.removeAttribute('data-bs-source-panel');observer.disconnect();});tick();
}})

/*
 * @name Skip Intro
 * @description Automatically look up episode intros and recaps from IntroDB, TheIntroDB and IntroHater; native timestamps also supported.
 * @version 2.2.1
 * @updateURL https://raw.githubusercontent.com/murdaware/BetterStremio-Addons/main/plugins/skip-intro.plugin.js
 * @autoUpdate true
 * Requires BetterStremio 0.4.4+ (Plugin Toolkit 1.1).
 *
 * Providers: https://api.introdb.app/ (segments API)
 *            https://theintrodb.org/docs (v4/media)
 *            https://introhater.com/api.html (api/v1/segments)
 * Read-only requests send only the public media ID, season/episode, and
 * approximate video duration (TheIntroDB). No stream URL, account or token.
 */
({
 settings:[
  {key:'provider',label:'Timestamp API',type:'select',defaultValue:'introdb',options:[
   {label:'IntroDB (api.introdb.app)',value:'introdb'},
   {label:'Automatic (IntroDB → TheIntroDB → IntroHater)',value:'auto'},
   {label:'TheIntroDB',value:'theintrodb'},
   {label:'IntroHater',value:'introhater'},
   {label:'Stremio metadata only (no internet lookup)',value:'native'}
  ]},
  {key:'apiBase',label:'Custom API base URL (optional)',description:'Blank uses the selected provider’s public API. IntroDB: https://api.introdb.app; TheIntroDB: https://api.theintrodb.org/v4; IntroHater: https://introhater.com/api/v1. Automatic mode overrides IntroDB only. Custom APIs must use the same response format and allow CORS.',type:'text',defaultValue:'',maxLength:300},
  {key:'localProxy',label:'Use Stremio’s local proxy for IntroDB',description:'Recommended. The official IntroDB API does not permit browser requests from Stremio’s origin. Uses Stremio’s existing /proxy route only for the public IntroDB /segments endpoint; no server modifications.',type:'toggle',defaultValue:true},
  {key:'minConfidence',label:'IntroDB minimum confidence for auto-skip (%)',description:'Lower-confidence results offer a manual skip button instead.',type:'number',min:0,max:100,step:5,defaultValue:70},
  {key:'autoSkip',label:'Automatically skip detected intros',description:'Manual Skip Intro is available as soon as timestamps load; automatic skipping waits for the detected timestamp.',type:'toggle',defaultValue:false},
  {key:'skipRecaps',label:'Detect and skip recaps too',type:'toggle',defaultValue:false},
  {key:'preferNative',label:'Prefer Stremio’s own intro timestamps',description:'When off, try your chosen API first and use valid native timestamps if lookup fails or has no match.',type:'toggle',defaultValue:false},
  {key:'communityAuto',label:'Auto-skip unverified IntroHater results',description:'Off by default. Unverified results can still show a manual skip button if they have positive votes.',type:'toggle',defaultValue:false}
 ],
 start(api){
  if(!api.player?.state||!api.player?.seek)throw Error('Skip Intro requires BetterStremio v0.4.4 / Toolkit 1.1.');
  const el=(tag,text,attrs={})=>api.dom.create(tag,{text,attrs});
  const host=el('div','',{'data-bs-skip-intro':'',hidden:''});
  const skip=el('button','Skip Intro',{type:'button','aria-label':'Skip Intro'});
  host.append(skip);api.dom.mount(document.body,host);
  api.addStyle(`
   [data-bs-skip-intro]{position:fixed;right:24px;bottom:122px;z-index:2147482100;color:#f8f7ff;font:600 14px system-ui;pointer-events:none}
   [data-bs-skip-intro][hidden]{display:none!important}
   [data-bs-skip-intro] button{pointer-events:auto;appearance:none;border:1px solid #9c82e3;background:#593c99;color:#fff;border-radius:10px;padding:12px 20px;cursor:pointer;font:inherit;box-shadow:0 5px 18px #0007;transition:background .18s}
   [data-bs-skip-intro] button:hover{background:#7253b5}
   [data-bs-skip-intro] button:focus-visible{outline:2px solid #dbccff;outline-offset:2px}
   [data-bs-skip-intro][data-bs-state="shown"]{animation:bs-si-enter .22s cubic-bezier(.2,.7,.3,1) both}
   [data-bs-skip-intro][data-bs-state="leaving"]{animation:bs-si-exit .18s ease-in both;pointer-events:none}
   [data-bs-skip-intro][data-bs-state="leaving"] button{pointer-events:none}
   @keyframes bs-si-enter{from{opacity:0;transform:translateX(14px) scale(.97)}to{opacity:1;transform:translateX(0) scale(1)}}
   @keyframes bs-si-exit{from{opacity:1;transform:translateX(0) scale(1)}to{opacity:0;transform:translateX(18px) scale(.94)}}
   @media(prefers-reduced-motion:reduce){[data-bs-skip-intro]{animation:none!important}[data-bs-skip-intro] button{transition:none}}
  `);
  const defaults={introdb:'https://api.introdb.app',theintrodb:'https://api.theintrodb.org/v4',introhater:'https://introhater.com/api/v1'};
  const cache=new Map();
  let alive=true,route='',requestKey='',controller=null,remote=null,sequence=0;
  let used=new Set(),autoAttempts=new Set(),current=null,hideTimer=null;
  const pending=new Map();
  const get=k=>api.settings.get(k);
  const valid=(r,s)=>!!r&&Number.isFinite(r.from)&&Number.isFinite(r.to)&&r.from>=0&&r.to-r.from>=2&&r.to-r.from<=300&&r.from<1200&&r.to<s.duration-1;
  function episodeIdentity(s){
   if(!s?.titleKey)return null;
   const m=/^(series|anime|tv|movie):(tt\d{7,10}|(?:tmdb|tvdb):[1-9]\d{0,9})$/i.exec(s.titleKey);
   if(!m)return null;
   const type=m[1].toLowerCase(),id=m[2].toLowerCase(),isMovie=type==='movie';
   const ids=id.startsWith('tt')?{imdb_id:id}:id.startsWith('tmdb:')?{tmdb_id:id.slice(5)}:{tvdb_id:id.slice(5)};
   if(isMovie)return {ids,isMovie,videoId:id,key:s.titleKey};
   if(!s.episodeKey?.startsWith(s.titleKey+':'))return null;
   let ep=s.episodeKey.slice(s.titleKey.length+1);
   if(ep.startsWith(id+':'))ep=ep.slice(id.length+1);
   const match=/^(\d{1,4}):(\d{1,5})$/.exec(ep);
   if(!match)return null;
   const season=Number(match[1]),episode=Number(match[2]);
   if(episode<1||season<1)return null;
   return {ids,isMovie:false,season,episode,videoId:id+':'+season+':'+episode,key:id+':'+season+':'+episode};
  }
  function hide(immediate=false){
   skip.disabled=true;
   if(host.hidden||immediate){hideTimer?.();hideTimer=null;host.hidden=true;delete host.dataset.bsState;return;}
   if(host.dataset.bsState==='leaving')return;
   host.dataset.bsState='leaving';
   if(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches){host.hidden=true;delete host.dataset.bsState;return;}
   hideTimer=api.timers.timeout(()=>{hideTimer=null;host.hidden=true;delete host.dataset.bsState;},190);
  }
  function show(label){
   if(skip.textContent!==label){skip.textContent=label;skip.setAttribute('aria-label',label);}
   if(!host.hidden&&host.dataset.bsState==='shown')return;
   hideTimer?.();hideTimer=null;
   host.hidden=false;skip.disabled=false;host.dataset.bsState='shown';
  }
  function resetLookup(){
   sequence++;controller?.abort();controller=null;requestKey='';remote=null;
  }
  function resetRoute(){
   resetLookup();pending.clear();used=new Set();autoAttempts=new Set();current=null;hide(true);
  }
  function sourceUrl(provider,override){
   const base=new URL((override||defaults[provider]).trim());
   const local=base.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(base.hostname);
   if(base.protocol!=='https:'&&!local)throw Error('API base must use HTTPS or a local HTTP server');
   if(base.username||base.password||base.search||base.hash)throw Error('API base must not contain credentials, queries, or fragments');
   return base.href.replace(/\/+$/,'');
  }
  function normalizeUnique(list,kind,s){
   const entries=list.filter(r=>valid(r,s));
   const distinct=[];
   for(const r of entries){if(!distinct.some(d=>Math.abs(r.from-d.from)<1&&Math.abs(r.to-d.to)<1))distinct.push(r);}
   // Multiple conflicting timestamps for one marker are ambiguous. Never guess.
   if(distinct.length!==1)return null;
   return {...distinct[0],kind};
  }
  function parseIntroDB(data,id,s){
   if(!data||typeof data!=='object'||Array.isArray(data)||data.imdb_id!==id.ids.imdb_id)return [];
   if(id.isMovie){if(data.is_movie!==true)return [];}
   else if(data.media_type!=='tv'||data.is_movie!==false||data.season!==id.season||data.episode!==id.episode)return [];
   const result=[];
   for(const kind of ['intro','recap']){
    if(data['no_'+kind]===true)continue;
    const x=data[kind];if(!x||typeof x!=='object')continue;
    const from=Number.isFinite(x.start_sec)?x.start_sec:Number.isFinite(x.start_ms)?x.start_ms/1000:NaN;
    const to=Number.isFinite(x.end_sec)?x.end_sec:Number.isFinite(x.end_ms)?x.end_ms/1000:NaN;
    if(Number.isFinite(x.start_sec)&&Number.isFinite(x.start_ms)&&Math.abs(x.start_sec-x.start_ms/1000)>0.1)continue;
    if(Number.isFinite(x.end_sec)&&Number.isFinite(x.end_ms)&&Math.abs(x.end_sec-x.end_ms/1000)>0.1)continue;
    const confidence=Number.isFinite(x.confidence)&&x.confidence>=0&&x.confidence<=1?x.confidence:null;
    const r={from,to,kind,source:'IntroDB',confidence,auto:confidence!==null&&confidence*100>=get('minConfidence')};
    if(valid(r,s))result.push(r);
   }
   return result;
  }
  function parseTheIntroDB(data,id,s){
   if(!data||typeof data!=='object'||Array.isArray(data))return [];
   if(id.isMovie){if(data.type!=='movie')return [];}
   else if(data.type!=='tv'||data.season!==id.season||data.episode!==id.episode)return [];
   const result=[];
   for(const kind of ['intro','recap']){
    if(!Array.isArray(data[kind]))continue;
    const parsed=data[kind].filter(x=>Number.isFinite(x?.start_ms)&&Number.isFinite(x?.end_ms)).map(x=>({from:x.start_ms/1000,to:x.end_ms/1000,source:'TheIntroDB',auto:true}));
    const range=normalizeUnique(parsed,kind,s);if(range)result.push(range);
   }
   return result;
  }
  function parseIntroHater(data,id,s){
   if(!Array.isArray(data))return [];
   const result=[];
   for(const kind of ['intro','recap']){
    const matches=data.filter(x=>x&&typeof x.label==='string'&&x.label.trim().toLowerCase()===kind&&x.videoId===id.videoId&&Number.isFinite(x.start)&&Number.isFinite(x.end)&&valid({from:x.start,to:x.end},s)&&!(Number(x.reportCount)>0));
    const verified=matches.filter(x=>x.verified===true);
    const eligible=verified.length?verified:matches.filter(x=>Number.isFinite(x.votes)&&x.votes>0&&!x.seriesSkip);
    const range=normalizeUnique(eligible.map(x=>({from:x.start,to:x.end,source:'IntroHater',auto:x.verified===true,verified:x.verified===true})),kind,s);
    if(range)result.push(range);
   }
   return result;
  }
  async function fetchProvider(provider,id,s,override,signal){
   const base=sourceUrl(provider,override);
   const url=provider==='introdb'?new URL(base+'/segments'):provider==='theintrodb'?new URL(base+'/media'):new URL(base+'/segments/'+encodeURIComponent(id.videoId));
   if(provider==='introdb'){
    if(!id.ids.imdb_id)return [];
    url.searchParams.set('imdb_id',id.ids.imdb_id);
    if(id.isMovie)url.searchParams.set('is_movie','true');
    else{url.searchParams.set('season',String(id.season));url.searchParams.set('episode',String(id.episode));}
   }else if(provider==='theintrodb'){
    for(const [k,v] of Object.entries(id.ids))url.searchParams.set(k,v);
    if(!id.isMovie){url.searchParams.set('season',String(id.season));url.searchParams.set('episode',String(id.episode));}
    url.searchParams.set('duration_ms',String(Math.round(s.duration*1000)));
   }else if(!id.ids.imdb_id)return [];
   // Use the existing official Stremio server's proxy only for this fixed,
   // public API. Custom URLs always use normal browser CORS, not native proxy.
   const throughLocal=provider==='introdb'&&get('localProxy')&&url.origin==='https://api.introdb.app'&&url.pathname==='/segments'&&location.origin==='http://127.0.0.1:11470';
   const requestUrl=throughLocal?location.origin+'/proxy/d='+encodeURIComponent(url.origin)+url.pathname+url.search:url.href;
   const abort=new AbortController();
   const cancel=()=>abort.abort();signal.addEventListener('abort',cancel,{once:true});
   if(signal.aborted)abort.abort();
   const timeout=setTimeout(cancel,8000);
   try{
    const response=await fetch(requestUrl,{method:'GET',mode:'cors',credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',signal:abort.signal,headers:{Accept:'application/json'}});
    if(response.status===404)return [];
    if(!response.ok)throw Error('HTTP '+response.status);
    const length=Number(response.headers.get('content-length'));
    if(length>262144)throw Error('API response too large');
    const text=await response.text();if(text.length>262144)throw Error('API response too large');
    const data=JSON.parse(text);
    return provider==='introdb'?parseIntroDB(data,id,s):provider==='theintrodb'?parseTheIntroDB(data,id,s):parseIntroHater(data,id,s);
   }finally{clearTimeout(timeout);signal.removeEventListener('abort',cancel);}
  }
  async function lookup(id,s,key){
   const provider=get('provider'),custom=get('apiBase').trim();
   const stored=cache.get(key);
   if(stored&&stored.until>Date.now()){remote=stored.segments;return;}
   const token=++sequence,work=new AbortController();controller=work;
   const providers=provider==='auto'?(id.ids.imdb_id?['introdb','theintrodb','introhater']:['theintrodb']):[provider];
   let found=[],failures=[];
   try{
    for(const [index,name] of providers.entries()){
     if(work.signal.aborted)return;
     try{
      const results=await fetchProvider(name,id,s,index===0&&(provider!=='auto'||name==='introdb')?custom:'',work.signal);
      if(work.signal.aborted)return;
      for(const r of results)if(!found.some(x=>x.kind===r.kind))found.push(r);
      if(found.some(x=>x.kind==='intro')&&(!get('skipRecaps')||found.some(x=>x.kind==='recap')))break;
     }catch(e){
      if(work.signal.aborted)return;
      const safe=e.name==='AbortError'?'request timed out':e instanceof TypeError?'network/CORS blocked':String(e.message||e).slice(0,100);
      failures.push((name==='introdb'?'IntroDB':name==='theintrodb'?'TheIntroDB':'IntroHater')+': '+safe);
     }
    }
    if(!alive||token!==sequence||work.signal.aborted)return;
    remote=found;
    if(failures.length)api.log('Skip Intro lookup:',failures.join('; '));
    cache.set(key,{segments:found,until:Date.now()+(failures.length?60000:1800000)});
    if(cache.size>80)cache.delete(cache.keys().next().value);
   }finally{if(controller===work)controller=null;}
  }
  function available(s){
   let markers=(remote||[]).filter(r=>valid(r,s));
   const native=s.intro&&{...s.intro,kind:'intro',source:'Stremio',auto:true};
   if(valid(native,s)&&(get('preferNative')||(!controller&&!markers.some(r=>r.kind==='intro'))))markers=[native,...markers.filter(r=>r.kind!=='intro')];
   return markers.filter(r=>r.kind==='intro'||get('skipRecaps')).sort((a,b)=>a.from-b.from);
  }
  const markerKey=r=>r.kind;
  function manualMarker(s){
   const markers=available(s).filter(r=>s.time<r.to-0.5&&!used.has(markerKey(r)));
   return markers.find(r=>r.kind==='intro')||markers.find(r=>s.time>=r.from)||null;
  }
  function jump(s,r,automatic){
   if(!r||!valid(r,s)||((automatic||r.kind!=='intro')&&s.time<r.from)||s.time>=r.to-0.5)return false;
   const key=markerKey(r);
   if(used.has(key)||(automatic&&autoAttempts.has(key)))return false;
   if(automatic)autoAttempts.add(key);
   // The player may take time to acknowledge the seek. Remember the clicked
   // segment immediately so periodic state updates cannot reveal it again.
   if(!api.player.seek(r.to))return false;
   used.add(key);pending.set(key,{to:r.to,at:Date.now(),ack:false});
   autoAttempts.add(key);current=null;hide();return true;
  }
  function tick(){
   if(!alive)return;
   const newRoute=api.routes.current();
   if(newRoute!==route){route=newRoute;resetRoute();}
   if(!/^#\/player(?:\/|\?|$)/.test(route)){hide(true);return;}
   const s=api.player.state();
   if(!s){hide(true);return;}
   const nativeValid=valid(s.intro,s),provider=get('provider'),id=episodeIdentity(s);
   const wantsAPI=provider!=='native'&&(!nativeValid||!get('preferNative')||get('skipRecaps'));
   if(wantsAPI&&id){
    const key=[provider,get('apiBase').trim(),get('localProxy'),id.key,Math.round(s.duration/5),get('skipRecaps')].join('|');
    if(requestKey!==key){resetLookup();requestKey=key;void lookup(id,s,key);}
   }
   // Keep the button hidden while the seek is being acknowledged, then
   // re-arm manual skipping if playback returns before the marker end.
   for(const [key,p] of pending){
    if(s.time>=p.to-0.5){p.ack=true;continue;}
    if(p.ack||Date.now()-p.at>2500){used.delete(key);pending.delete(key);}
   }
   const active=available(s).find(r=>s.time>=r.from&&s.time<r.to-0.5&&!used.has(markerKey(r)));
   current=active||null;
   const permitted=current&&(current.source==='IntroDB'?current.confidence!==null&&current.confidence*100>=get('minConfidence'):current.auto||(current.source==='IntroHater'&&get('communityAuto')));
   if(get('autoSkip')&&permitted&&!s.buffering&&s.paused===false&&!autoAttempts.has(markerKey(current))){
    if(jump(s,current,true))return;
   }
   current=manualMarker(s);
   if(!current){hide();return;}
   show(current.kind==='intro'?'Skip Intro':'Skip Recap');
  }
  api.events.on(skip,'click',()=>{
   if(skip.disabled)return;
   const s=api.player.state();if(!s||api.routes.current()!==route)return;
   const r=manualMarker(s);
   if(r)jump(s,r,false);
  });
  for(const key of ['provider','apiBase','preferNative','skipRecaps','localProxy'])api.settings.onChange(key,()=>{resetLookup();tick();});
  for(const key of ['autoSkip','communityAuto','minConfidence'])api.settings.onChange(key,tick);
  api.routes.onChange(tick);api.timers.interval(tick,400);
  api.onDispose(()=>{alive=false;hideTimer?.();resetLookup();cache.clear();});
  tick();
 }
})

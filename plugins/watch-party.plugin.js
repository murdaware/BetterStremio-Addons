/*
 * @name Watch Party
 * @version 1.2.0
 * @description Private rooms, synchronized playback, chat and invitations using your own relay.
 */
(() => {
  'use strict';
  const COMPOSER_IDLE_MS = 5000;
  const ROOT = '[class^="player-container"],[class*=" player-container"]';
  const BAR = '[class^="control-bar-container"],[class*=" control-bar-container"]';
  // Use the native action row (next to casting/speed/PiP), not the seek timeline.
  function actionRow(bar) {
    if (!bar?.querySelectorAll) return null;
    const candidates=[...bar.querySelectorAll('button,[role="button"],[class*="button-container"],[class*="button-wrapper"]')];
    const signature=node=>[node.getAttribute('aria-label'),node.getAttribute('title'),node.getAttribute('class'),node.getAttribute('data-testid')].join(' ');
    const anchor=candidates.reverse().find(node=>node.id!=='bs-wp-launch'&&/cast|playback.?speed|picture.?in.?picture|fullscreen|full.?screen/i.test(signature(node)));
    if(anchor){
      for(let n=anchor.parentElement;n&&n!==bar;n=n.parentElement){
        if(n.children.length>=2 && [...n.children].filter(child=>child!==anchor&&child.id!=='bs-wp-launch').some(child=>
          child.tagName==='BUTTON'||child.getAttribute('role')==='button'||/button|control/i.test(signature(child))||child.querySelector?.('button,[role="button"],[class*="button-container"]')))return n;
      }
      if(anchor.parentElement===bar)return bar;
    }
    // CSS-module class prefixes vary across renderer versions.
    for(const selector of ['[class*="right-buttons"],[class*="buttons-right"],[class*="right-controls"],[class*="controls-right"],[class*="right-container"]','[class*="buttons-container"],[class*="controls-container"]']){
      const row=bar.querySelector(selector);
      if(row&&row.tagName!=='BUTTON'&&row.getAttribute('role')!=='button')return row;
    }
    // Generic renderer fallback: a horizontal group with multiple sibling buttons,
    // favoring the last group so the icon stays with the right-side actions.
    for(const control of candidates){
      const parent=control.parentElement;
      if(parent&&parent!==bar&&[...parent.children].filter(c=>c.tagName==='BUTTON'||c.getAttribute('role')==='button'||/button-container/.test(signature(c))).length>=2)return parent;
    }
    return null;
  }
  const validTitle = /^(movie|series|anime|tv):[A-Za-z0-9_:.-]{1,200}$/;
  const safeId = /^[A-Za-z0-9_:.-]{1,200}$/;
  const code = value => String(value || '').trim().toUpperCase().replace(/[\s-]/g, '');
  const validCode = value => /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{12}$/.test(value);
  const displayCode = value => value.match(/.{1,4}/g)?.join('-') || '';
  const clock = () => performance.now();
  const stateFromPlayer = p => {
    if (!p || !validTitle.test(p.titleKey || '') || typeof p.paused !== 'boolean' ||
        !Number.isFinite(p.duration) || p.duration <= 0 || p.duration > 86400 ||
        !Number.isFinite(p.time) || p.time < 0 || p.time > p.duration + .5) return null;
    const title = p.titleKey;
    const episode = title.startsWith('movie:') ? title : p.episodeKey;
    if (typeof episode !== 'string' || (episode !== title &&
        (!episode.startsWith(title + ':') || !safeId.test(episode.slice(title.length + 1)))) ||
        (!title.startsWith('movie:') && episode === title)) return null;
    const rate = Number.isFinite(p.rate) && p.rate >= .1 && p.rate <= 4 ? p.rate : 1;
    return {title, episode, position: Math.min(p.time,p.duration), duration:p.duration,
      paused:p.paused, buffering: p.buffering === true, rate};
  };
  const sameMedia = (a,b) => !!a && !!b && a.title === b.title && a.episode === b.episode;
  const sameCut = (a,b) => sameMedia(a,b) && Math.abs(a.duration-b.duration) <= Math.max(4, Math.min(a.duration,b.duration)*.005);
  const targetTime = (s, elapsed) => Math.max(0, Math.min(s.duration,
    s.position + (s.paused || s.buffering ? 0 : Math.max(0,elapsed)/1000*s.rate)));
  const detailLink = state => {
    if (!state || !validTitle.test(state.title)) return null;
    const i=state.title.indexOf(':'), type=state.title.slice(0,i), title=state.title.slice(i+1);
    if (!safeId.test(title)) return null;
    if (typeof state.episode !== 'string' || (type==='movie' ? state.episode!==state.title : !state.episode.startsWith(state.title+':'))) return null;
    const episode = state.episode === state.title ? title : state.episode.slice(state.title.length+1);
    if (!safeId.test(episode || '')) return null;
    return '#/detail/'+type+'/'+encodeURIComponent(title)+'/'+encodeURIComponent(episode);
  };
  function endpoint(value) {
    let u;
    try { u = new URL(value.trim()); } catch { throw Error('Enter a valid relay URL.'); }
    if (u.username || u.password || u.search || u.hash) throw Error('Use a relay URL without credentials or query parameters.');
    if (u.protocol === 'https:') u.protocol = 'wss:';
    if (u.protocol === 'http:') u.protocol = 'ws:';
    if (u.protocol !== 'wss:' && !(u.protocol==='ws:' && ['localhost','127.0.0.1','[::1]'].includes(u.hostname)))
      throw Error('Use a secure https:// or wss:// relay (ws:// is allowed on localhost).');
    if (u.pathname === '/' || u.pathname === '') u.pathname='/ws';
    return u.href;
  }
  // Toolkit 1.2 lacks resume. Resolve the current React controls or the real HTML video.
  // Never click an arbitrary element or toggle blindly. Return false on unsupported players.
  async function resumePlayer(api, stillCurrent) {
    if (!stillCurrent() || !/^#\/player(?:\/|\?|$)/.test(api.routes.current())) return false;
    if (typeof api.player.play === 'function') {
      try { return (await api.player.play()) !== false; } catch { return false; }
    }
    const root=api.dom.query(ROOT);
    if (!root) return false;
    const state=api.player.state();
    if (!state || state.paused !== true) return !!state && state.paused===false;
    if (state.backend === 'html') {
      const video=root.querySelector('video');
      if (video && stillCurrent()) try { await video.play(); return true; } catch { return false; }
    }
    const bar=root.querySelector(BAR);
    if (bar) {
      const key=Object.keys(bar).find(k=>k.startsWith('__reactFiber$'));
      let fiber=key?bar[key]:null;
      if (fiber) {
        let top=fiber;
        for (let n=0;top.return && n<100;n++) top=top.return;
        if (top.stateNode?.current && top.stateNode.current!==top) fiber=fiber.alternate||null;
        for (let n=0;fiber && n<25;n++,fiber=fiber.return) {
          const p=fiber.memoizedProps;
          if (!p || typeof p.onSeekRequested!=='function' || typeof p.onPauseRequested!=='function' ||
              !Number.isFinite(p.duration) || p.duration<=0 || p.paused!==true) continue;
          if (typeof p.onPlayRequested==='function' && stillCurrent()) {
            try { p.onPlayRequested(); return true; } catch { return false; }
          }
          break;
        }
      }
    }
    // Some Stremio builds expose an explicitly named Play control instead.
    const buttons = root.querySelectorAll('button[aria-label], [role="button"][aria-label],button[title],[role="button"][title]');
    for (const b of buttons) {
      const label=(b.getAttribute('aria-label') || b.getAttribute('title') || '').trim();
      if (/^(play|resume|play video)$/i.test(label) && !b.disabled &&
          b.getAttribute('aria-disabled')!=='true' && b.getClientRects().length && stillCurrent()) {
        try { b.click(); return true; } catch { return false; }
      }
    }
    return false;
  }

  const CSS = `
    #bs-wp{position:fixed;top:62px;right:14px;z-index:2147483000;font:500 13px/1.45 system-ui,sans-serif;color:#f4f1ff;pointer-events:none;text-align:left;color-scheme:dark;max-width:calc(100vw - 28px)}
    #bs-wp[data-player="yes"]{top:auto;bottom:90px;right:18px;display:flex;flex-direction:row-reverse;align-items:flex-end;gap:18px;max-width:calc(100vw - 36px)}
    #bs-wp-launch[hidden],#bs-wp[hidden]{display:none!important}
    #bs-wp,#bs-wp *{box-sizing:border-box}
    #bs-wp [hidden]{display:none!important}
    #bs-wp button,#bs-wp input{font:inherit;letter-spacing:normal;min-width:0}
    #bs-wp button{cursor:pointer;color:#f4f1ff;background:#302b40;border:1px solid #514966;border-radius:8px;padding:8px 12px;white-space:nowrap;transition:background .15s,border-color .15s,transform .15s}
    #bs-wp button:hover:not(:disabled){background:#403756;border-color:#8b73cb}
    #bs-wp button:active:not(:disabled){transform:scale(.97)}
    #bs-wp button:disabled{opacity:.45;cursor:not-allowed}
    #bs-wp button:focus-visible,#bs-wp input:focus-visible{outline:2px solid #b39bff;outline-offset:2px}
    #bs-wp-launch.wp-launch{pointer-events:auto;display:flex;gap:8px;align-items:center;margin-left:auto;border-radius:999px;background:#211d30;box-shadow:0 3px 15px #0005;padding:9px 14px}
    #bs-wp-launch{font:500 13px/1.45 system-ui,sans-serif;color:#f4f1ff;cursor:pointer;border:1px solid #514966;box-sizing:border-box}
    #bs-wp-launch.wp-native{position:relative;display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;align-self:center;width:52px;height:48px;padding:0;margin:0;background:transparent!important;border:0!important;border-radius:0;box-shadow:none!important;color:rgba(255,255,255,.9);pointer-events:auto;cursor:pointer;outline-offset:-4px;vertical-align:middle}
    #bs-wp-launch.wp-native:hover,#bs-wp-launch.wp-native[aria-expanded="true"]{color:white;background:#ffffff16!important;border-radius:7px}
    #bs-wp-launch.wp-native .wp-launch-label,#bs-wp-launch:not(.wp-native) svg{display:none}
    #bs-wp-launch.wp-native .wp-dot{display:none}
    #bs-wp-launch.wp-native .wp-dot[data-online="yes"]{display:block;position:absolute;right:7px;top:8px;width:6px;height:6px}
    #bs-wp[data-player="yes"] #bs-wp-launch:not(.wp-native){position:fixed;top:62px;right:14px}
    #bs-wp-launch .wp-dot{width:8px;height:8px;background:#9382ba;border-radius:50%;display:inline-block;flex:none}
    #bs-wp-launch .wp-dot[data-online="yes"]{background:#67d7ad;box-shadow:0 0 8px #67d7ad66}
    #bs-wp .wp-panel{pointer-events:auto;margin-top:8px;width:344px;max-width:calc(100vw - 28px);max-height:calc(100vh - 118px);overflow:auto;scrollbar-width:thin;background:#201c2b;border:1px solid #514765;border-radius:14px;box-shadow:0 15px 48px #0009;padding:15px;animation:bs-wp-in .14s ease-out}
    @keyframes bs-wp-in{from{opacity:0;transform:translateY(-5px)}to{opacity:1;transform:translateY(0)}}
    #bs-wp .wp-head,#bs-wp .wp-row{display:flex;align-items:center;gap:8px}
    #bs-wp .wp-head{justify-content:space-between;margin-bottom:12px}
    #bs-wp .wp-title{font-size:17px;font-weight:700;line-height:1.2;color:#fff}
    #bs-wp .wp-close{padding:3px 10px;font-size:18px;background:transparent;border-color:transparent;line-height:1.3}
    #bs-wp .wp-stack{display:flex;flex-direction:column;gap:10px}
    #bs-wp .wp-muted{font-size:12px;color:#bcb3d0;overflow-wrap:anywhere}
    #bs-wp .wp-label{display:flex;flex-direction:column;gap:4px;color:#cdc4e2;font-size:12px}
    #bs-wp input{width:100%;background:#15121f;color:#fff;padding:9px 10px;border:1px solid #504761;border-radius:8px;outline:none}
    #bs-wp input::placeholder{color:#968ba9}
    #bs-wp .wp-primary{background:#7958d4;border-color:#9678eb;color:#fff;font-weight:650}
    #bs-wp .wp-primary:hover:not(:disabled){background:#8969e2}
    #bs-wp .wp-wide{flex:1}
    #bs-wp .wp-error{color:#ffb2bb;background:#3c2230;border-radius:8px;padding:8px 10px;overflow-wrap:anywhere}
    #bs-wp .wp-code{font:700 15px/1.3 ui-monospace,Consolas,monospace;letter-spacing:1px;user-select:text;color:#fff;overflow-wrap:anywhere}
    #bs-wp .wp-status{background:#15121f;border:1px solid #40364f;border-radius:9px;padding:10px;color:#d8d0e9;overflow-wrap:anywhere}
    #bs-wp .wp-sub{font-size:12px;font-weight:700;color:#cec5df;margin-bottom:5px}
    #bs-wp .wp-members{display:flex;flex-wrap:wrap;gap:6px;max-height:72px;overflow:auto}
    #bs-wp .wp-member{border:1px solid #514761;background:#292337;border-radius:999px;padding:3px 8px;font-size:11px;color:#ddd6ea;max-width:100%;overflow-wrap:anywhere}
    #bs-wp .wp-member[data-offline="yes"]{opacity:.5}
    #bs-wp .wp-chat{height:152px;overflow:auto;display:flex;flex-direction:column;gap:6px;padding:3px 0;background:transparent;border-radius:0;border:0;scrollbar-width:thin}
    #bs-wp .wp-message{font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere;color:#e9e2f5}
    #bs-wp .wp-message b{color:#c0a7ff;font-weight:750}
    #bs-wp .wp-overlay{position:fixed;right:18px;bottom:90px;width:310px;max-width:calc(100vw - 36px);min-width:0;pointer-events:none;z-index:0;background:transparent!important;border:0!important;box-shadow:none!important;text-shadow:0 1px 3px #000,0 0 7px #000}
    #bs-wp .wp-overlay .wp-chat-title{display:none}
    #bs-wp .wp-overlay .wp-overlay-controls{display:flex;justify-content:flex-end;align-items:center;gap:2px;margin-bottom:4px;pointer-events:none}
    #bs-wp .wp-overlay .wp-overlay-controls button{display:inline-flex;align-items:center;justify-content:center;width:30px;height:28px;font-size:18px;line-height:1;padding:0;pointer-events:auto;opacity:.72;text-shadow:0 1px 3px #000,0 0 6px #000}
    #bs-wp .wp-overlay .wp-collapse{position:relative}
    #bs-wp .wp-overlay .wp-collapse[data-unread="yes"]::after{content:"";position:absolute;top:3px;right:3px;width:6px;height:6px;background:#b69aff;border-radius:50%;box-shadow:0 0 4px #000}
    #bs-wp .wp-overlay .wp-overlay-controls button:hover,#bs-wp .wp-overlay .wp-overlay-controls button:focus-visible{opacity:1}
    #bs-wp .wp-overlay .wp-drag{cursor:grab!important;touch-action:none;user-select:none}
    #bs-wp .wp-overlay[data-dragging="yes"] .wp-drag{cursor:grabbing!important}
    #bs-wp .wp-overlay:not([data-custom-position="yes"]){bottom:min(90px,12vh)}
    #bs-wp[data-room-open="yes"] .wp-overlay:not([data-custom-position="yes"]){right:min(380px,calc(100vw - 330px))}
    #bs-wp .wp-overlay[data-collapsed="yes"] .wp-overlay-controls{margin-bottom:0}
    #bs-wp .wp-panel{position:relative;z-index:2}
    @media(max-width:700px){#bs-wp[data-room-open="yes"] .wp-overlay:not([data-custom-position="yes"]){right:18px}}
    #bs-wp .wp-overlay .wp-chat{height:auto;max-height:min(34vh,330px);min-height:0;background:transparent!important;border:0!important;border-radius:0;padding:0 2px;gap:5px;scrollbar-width:thin;scrollbar-color:#ffffff55 transparent;pointer-events:auto}
    #bs-wp .wp-overlay .wp-message{font-size:14px;line-height:1.42;color:#fff;flex:none;text-shadow:0 1px 2px #000,0 0 5px #000,0 0 10px #000}
    #bs-wp .wp-overlay .wp-empty{display:none}
    #bs-wp .wp-overlay .wp-chat-row{pointer-events:auto;gap:6px;opacity:1;visibility:visible;transition:opacity .25s ease,visibility .25s ease}
    #bs-wp .wp-overlay .wp-chat-row[data-idle="yes"]{opacity:0;visibility:hidden;pointer-events:none}
    #bs-wp .wp-overlay input{background:transparent!important;border:0;border-bottom:1px solid #ffffff60;border-radius:0;padding:8px 4px;color:#fff;text-shadow:0 1px 3px #000,0 0 5px #000}
    #bs-wp .wp-overlay input::placeholder{color:#ffffffb3;text-shadow:0 1px 3px #000,0 0 5px #000}
    #bs-wp .wp-overlay button{background:transparent;border:0;padding:6px;color:#fff;text-shadow:0 1px 3px #000,0 0 5px #000}
    #bs-wp .wp-overlay button:hover:not(:disabled){background:#ffffff20;border:0}
    #bs-wp[data-player="yes"] .wp-panel{margin-top:0;flex:none;max-height:calc(100vh - 118px)}
    @media(max-width:700px){#bs-wp[data-player="yes"]{flex-direction:column;gap:10px;align-items:flex-end}#bs-wp[data-player="yes"] .wp-panel{max-height:48vh}#bs-wp .wp-overlay{flex:none}#bs-wp .wp-overlay .wp-chat{max-height:22vh}}
    #bs-wp .wp-danger{color:#ffb3c2;background:#362331}
    #bs-wp .wp-row input{flex:1}
    #bs-wp .wp-follow{display:flex;align-items:center;gap:7px;color:#dbd0ef;cursor:pointer}
    #bs-wp .wp-follow input{width:16px;height:16px;accent-color:#9573f7;margin:0}
    @media(prefers-reduced-motion:reduce){#bs-wp button,#bs-wp .wp-panel,#bs-wp .wp-chat-row{animation:none;transition:none}}
  `;
  return {
    settings: [
      {key:'server',type:'text',label:'Watch Party relay URL',description:'Your hosted HTTPS relay, or http://127.0.0.1:8765 for a local test.',defaultValue:'',maxLength:300},
      {key:'name',type:'text',label:'Display name',defaultValue:'Guest',maxLength:32}
    ],
    start(api) {
      if (!api.player?.state || !api.player.seek || !api.player.pause) throw Error('Watch Party requires BetterStremio 0.5.0 or newer.');
      let alive=true, socket=null, session=null, intent=null, retryAt=0, retryCount=0, lostAt=0, handshakeAt=0, lastPacketAt=0;
      let connected=false, opened=false, chatVisible=true, inPlayer=false, following=true, members=[], messages=[], remote=null, revision=-1, hostOnline=false;
      let chatCollapsed=false, composerActive=true, lastChatActivity=clock(), drag=null;
      let savedPosition=api.storage?.get('chatPosition',null);
      if(!savedPosition||!Number.isFinite(savedPosition.x)||!Number.isFinite(savedPosition.y))savedPosition=null;
      let lastHost=null, lastHostAt=-Infinity, lastPing=-Infinity, rtt=0, lastSeek=-Infinity, lastToggle=-Infinity;
      let playPending=false, playFailed=false, notice='', statusText='', lastMedia=null, mediaChangedAt=0;
      const el=(tag,cls,text,attrs)=>api.dom.create(tag,{className:cls||undefined,text,attrs});
      const btn=(text,cls,handler)=>{const b=el('button',cls,text,{type:'button'});api.events.on(b,'click',handler);return b;};
      const input=(placeholder,maxLength,value='')=>{const i=el('input','',undefined,{type:'text',placeholder,maxlength:maxLength});i.value=value;return i;};
      const label=(text,node)=>{const l=el('label','wp-label',text);l.append(node);return l;};
      const show=(node,visible)=>{node.hidden=!visible;};
      const root=el('div','',undefined,{id:'bs-wp'});
      const dot=el('span','wp-dot');
      const launchText=el('span','wp-launch-label','Watch Party');
      const launch=btn('','wp-launch',e=>{e.stopPropagation();setOpen(!opened);});
      launch.setAttribute('id','bs-wp-launch');
      launch.setAttribute('aria-label','Watch Party');launch.setAttribute('title','Watch Party');
      const ns='http://www.w3.org/2000/svg';
      const icon=document.createElementNS(ns,'svg');
      for(const [k,v] of Object.entries({width:28,height:28,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':'1.8','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true'}))icon.setAttribute(k,v);
      for(const d of ['M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2','M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z','M22 21v-2a4 4 0 0 0-3-3.87','M16 3.13a4 4 0 0 1 0 7.75']){
        const path=document.createElementNS(ns,'path');path.setAttribute('d',d);icon.append(path);
      }
      launch.append(icon,dot,launchText);
      launch.setAttribute('aria-expanded','false');launch.setAttribute('aria-controls','bs-wp-panel');
      const panel=el('section','wp-panel',undefined,{id:'bs-wp-panel','aria-label':'Watch Party'});
      const head=el('div','wp-head');
      head.append(el('div','wp-title','Watch Party'),btn('×','wp-close',()=>setOpen(false)));
      head.lastElementChild.setAttribute('aria-label','Close watch party panel');
      const errorBox=el('div','wp-error','',{role:'status'});
      const lobby=el('div','wp-stack');
      const server= input('https://your-relay.example',300,api.settings.get('server'));
      const name= input('Display name',32,api.settings.get('name'));
      const invite= input('XXXX-XXXX-XXXX',20);
      const createButton=btn('Create room','wp-primary',()=>begin('create'));
      const joinButton=btn('Join room','wp-primary',()=>begin('join'));
      const joinRow=el('div','wp-row');joinRow.append(invite,joinButton);
      invite.setAttribute('aria-label','Room invite code');
      lobby.append(label('Relay URL',server),label('Display name',name),createButton,el('div','wp-muted','Have an invite?'),joinRow,
        el('div','wp-muted','Everyone plays their own copy of the same video. Only playback timing and chat are shared.'));
      const active=el('div','wp-stack');
      const roomHeader=el('div','wp-row');
      const roomCode=el('div','wp-code wp-wide','');
      const copyButton=btn('Copy','',async()=>{
        if(!session)return;
        const sessionCode=displayCode(session.room);
        try{await navigator.clipboard.writeText(sessionCode);if(alive)api.ui.toast('Room code copied',{kind:'success'});}
        catch{if(alive){const range=document.createRange();range.selectNodeContents(roomCode);const sel=window.getSelection();sel.removeAllRanges();sel.addRange(range);setNotice('Select and copy the room code.');}}
      });
      roomHeader.append(roomCode,copyButton);
      const status=el('div','wp-status','',{role:'status'});
      const openTitle=btn('Open host’s title','wp-wide',()=>{const link=detailLink(remote?.state);if(link){location.hash=link;setOpen(false);}});
      const controls=el('div','wp-row');
      const follow=el('input','',undefined,{type:'checkbox'});follow.checked=true;
      const followLabel=el('label','wp-follow wp-wide');followLabel.append(follow,el('span','','Follow host'));
      const syncButton=btn('Resync','',()=>{following=true;follow.checked=true;playFailed=false;lastSeek=-Infinity;lastToggle=-Infinity;send({type:'sync'});syncGuest(true);});
      controls.append(followLabel,syncButton);
      const memberSection=el('div','');
      const memberTitle=el('div','wp-sub','Members');
      const memberList=el('div','wp-members');memberSection.append(memberTitle,memberList);
      const chatSection=el('div','wp-chat-section');
      const chatLog=el('div','wp-chat',undefined,{id:'bs-wp-chat-log',role:'log','aria-live':'polite','aria-label':'Watch party chat'});
      const chatInput=input('Message…',400);
      chatInput.setAttribute('aria-label','Chat message');
      const sendButton=btn('Send','wp-primary',sendChat);
      const chatRow=el('div','wp-row wp-chat-row',undefined,{id:'bs-wp-chat-composer'});chatRow.append(chatInput,sendButton);
      const overlayControls=el('div','wp-overlay-controls');
      const dragButton=btn('⠿','wp-drag',()=>{});
      dragButton.setAttribute('title','Drag to move chat (or use arrow keys)');dragButton.setAttribute('aria-label','Move chat');
      const composeButton=btn('✎','wp-compose',()=>{if(chatCollapsed)setCollapsed(false);wakeComposer();chatInput.focus();});
      composeButton.setAttribute('title','Write a message');composeButton.setAttribute('aria-label','Write a message');
      const collapseButton=btn('⌃','wp-collapse',()=>setCollapsed(!chatCollapsed));
      collapseButton.setAttribute('aria-controls','bs-wp-chat-log bs-wp-chat-composer');
      overlayControls.append(dragButton,composeButton,collapseButton);
      chatSection.append(el('div','wp-sub wp-chat-title','Chat'),overlayControls,chatLog,chatRow);
      chatRow.style.marginTop='7px';
      const leaveButton=btn('Leave room','wp-danger',()=>leave(true));
      const chatToggle=btn('Hide chat','wp-wide',()=>{chatVisible=!chatVisible;if(chatVisible)wakeComposer();repaint();});
      active.append(roomHeader,status,openTitle,controls,memberSection,chatSection,chatToggle,leaveButton);
      panel.append(head,errorBox,lobby,active);
      root.append(launch,panel);
      api.addStyle(CSS);
      api.dom.mount(document.body,root);
      api.events.on(follow,'change',()=>{following=follow.checked;playFailed=false;if(following){lastSeek=-Infinity;lastToggle=-Infinity;send({type:'sync'});}});
      for(const i of [server,name,invite,chatInput]) {
        api.events.on(i,'keydown',e=>{e.stopPropagation();if(i===chatInput)wakeComposer();if(e.key==='Enter'){e.preventDefault();if(i===chatInput)sendChat();else if(i===invite)begin('join');}});
        api.events.on(i,'keyup',e=>e.stopPropagation());
      }
      api.events.on(panel,'click',e=>e.stopPropagation());
      api.events.on(panel,'pointerdown',e=>e.stopPropagation());
      api.events.on(chatSection,'click',e=>e.stopPropagation());
      api.events.on(chatSection,'pointerdown',e=>e.stopPropagation());
      api.events.on(chatSection,'wheel',e=>e.stopPropagation());
      api.events.on(chatSection,'pointerenter',wakeComposer);
      api.events.on(chatSection,'pointermove',wakeComposer);
      api.events.on(chatInput,'focus',wakeComposer);
      api.events.on(chatInput,'input',wakeComposer);
      
      api.events.on(chatRow,'focusin',wakeComposer);
      api.events.on(dragButton,'pointerdown',startDrag);
      api.events.on(document,'pointermove',moveDrag);
      api.events.on(document,'pointerup',endDrag);
      api.events.on(document,'pointercancel',endDrag);
      api.events.on(dragButton,'lostpointercapture',endDrag);
      api.events.on(dragButton,'keydown',e=>{
        const delta={ArrowLeft:[-16,0],ArrowRight:[16,0],ArrowUp:[0,16],ArrowDown:[0,-16]}[e.key];
        if(!delta||!inPlayer)return;
        e.preventDefault();e.stopPropagation();
        const rect=chatSection.getBoundingClientRect();
        setChatPosition(rect.left+delta[0],window.innerHeight-rect.bottom+delta[1]);
        savePosition();
      });
      api.events.on(window,'resize',applyChatPosition);
      api.events.on(launch,'pointerdown',e=>e.stopPropagation());
      api.events.on(document,'fullscreenchange',mountForFullscreen);
      api.settings.onChange('server',v=>{if(!session&&!intent)server.value=v;});
      api.settings.onChange('name',v=>{if(!session&&!intent)name.value=v;});
      api.routes.onChange(()=>{lastMedia=null;mediaChangedAt=clock();lastHostAt=-Infinity;playFailed=false;lastSeek=-Infinity;lastToggle=-Infinity;mountForFullscreen();});
      api.onDispose(()=>{alive=false;if(socket){try{if(connected)socket.send(JSON.stringify({type:'leave'}));socket.close();}catch{}}socket=null;launch.remove();root.remove();});
      api.timers.interval(tick,350);
      mountForFullscreen();
      repaint();

      function mountForFullscreen(){
        const fs=document.fullscreenElement;
        const dest=fs && !['VIDEO','IFRAME','CANVAS','IMG'].includes(fs.tagName)?fs:document.body;
        if(root.parentNode!==dest)dest.append(root);
        const player=/^#\/player(?:\/|\?|$)/.test(api.routes.current());
        const bar=player?api.dom.query(ROOT)?.querySelector(BAR):null;
        const row=actionRow(bar);
        const target=row||root;
        if(launch.parentNode!==target){if(row)row.append(launch);else root.insertBefore(launch,panel);}
        launch.className=row?'wp-native':'wp-launch';
        if(player!==inPlayer){
          inPlayer=player;
          drag=null;chatSection.dataset.dragging='no';
          if(player)wakeComposer();
          root.dataset.player=player?'yes':'no';
          repaint();
          scrollChat();
        }
      }
      function setOpen(v){
        opened=v;root.dataset.roomOpen=v?'yes':'no';show(panel,v);launch.setAttribute('aria-expanded',v?'true':'false');
        if(v)scrollChat();
        applyChatPosition();
      }
      function setNotice(v){notice=v;errorBox.textContent=v;show(errorBox,!!v);}
      function setStatus(v){if(v!==statusText){statusText=v;status.textContent=v;}}
      function repaint(){
        show(panel,opened);show(errorBox,!!notice);show(lobby,!session);show(active,!!session);
        createButton.disabled=joinButton.disabled=server.disabled=name.disabled=invite.disabled=!!intent;
        createButton.textContent=intent?.type==='create'?'Connecting…':'Create room';
        joinButton.textContent=intent?.type==='join'?'Connecting…':'Join room';
        launchText.textContent=session?'Watch Party · '+members.filter(m=>m.online).length:'Watch Party';
        dot.dataset.online=connected?'yes':'no';
        launch.setAttribute('title',launchText.textContent);
        show(chatToggle,inPlayer);
        chatToggle.textContent=chatVisible?'Hide chat':'Show chat';
        const chatParent=inPlayer?root:active;
        if(chatSection.parentNode!==chatParent){
          if(inPlayer)root.append(chatSection);
          else active.insertBefore(chatSection,chatToggle);
        }
        chatSection.className=inPlayer?'wp-chat-section wp-overlay':'wp-chat-section';
        show(chatSection,!!session&&(!inPlayer||chatVisible));
        updateChatControls();
        applyChatPosition();
        if(!session)return;
        roomCode.textContent=displayCode(session.room);
        leaveButton.textContent=session.host?'End party':'Leave room';
        show(controls,!session.host);
        syncButton.disabled=!connected;
        chatInput.disabled=sendButton.disabled=!connected;
        show(openTitle,!session.host&&!!detailLink(remote?.state)&&!sameMedia(stateFromPlayer(api.player.state()),remote?.state));
      }
      function wakeComposer(){
        lastChatActivity=clock();
        if(!composerActive){composerActive=true;updateChatControls();}
      }
      function updateChatControls(){
        show(overlayControls,inPlayer);
        const collapsed=inPlayer&&chatCollapsed;
        show(chatLog,!collapsed);show(chatRow,!collapsed);
        chatSection.dataset.collapsed=collapsed?'yes':'no';
        const idle=inPlayer&&!composerActive;
        chatRow.dataset.idle=idle?'yes':'no';
        chatRow.setAttribute('aria-hidden',idle||collapsed?'true':'false');
        chatInput.tabIndex=sendButton.tabIndex=idle||collapsed?-1:0;
        collapseButton.textContent=collapsed?'⌄':'⌃';
        collapseButton.setAttribute('aria-expanded',collapsed?'false':'true');
        collapseButton.setAttribute('aria-label',collapsed?'Expand chat':'Collapse chat');
        collapseButton.setAttribute('title',collapsed?'Expand chat':'Collapse chat');
      }
      function setCollapsed(value){
        chatCollapsed=value;
        if(value&&chatInput===document.activeElement)chatInput.blur();
        if(!value){wakeComposer();collapseButton.dataset.unread="no";}
        updateChatControls();applyChatPosition();
        if(!value)scrollChat();
      }
      function updateComposer(t){
        if(!inPlayer||!session||!chatVisible||chatCollapsed)return;
        if(composerActive&&t-lastChatActivity>=COMPOSER_IDLE_MS&&
           !chatInput.value.trim()&&!drag){
          if(document.activeElement===chatInput)chatInput.blur();
          if(document.activeElement===sendButton)sendButton.blur();
          composerActive=false;updateChatControls();
        }
      }
      const clamp=(n,min,max)=>Math.max(min,Math.min(max,n));
      function applyChatPosition(){
        if(!inPlayer||!savedPosition){
          chatSection.style.left='';chatSection.style.right='';chatSection.style.bottom='';
          chatSection.dataset.customPosition='no';
          return;
        }
        if(chatSection.hidden)return;
        const w=window.innerWidth,h=window.innerHeight,rect=chatSection.getBoundingClientRect();
        if(!(w>0&&h>0&&rect.width>0))return;
        chatSection.dataset.customPosition='yes';
        chatSection.style.right='auto';
        chatSection.style.left=clamp(savedPosition.x*w,8,Math.max(8,w-rect.width-8))+'px';
        chatSection.style.bottom=clamp(savedPosition.y*h,8,Math.max(8,h-rect.height-8))+'px';
      }
      function setChatPosition(left,bottom){
        const w=window.innerWidth,h=window.innerHeight,rect=chatSection.getBoundingClientRect();
        if(!(w>0&&h>0&&rect.width>0))return;
        savedPosition={x:clamp(left,8,Math.max(8,w-rect.width-8))/w,y:clamp(bottom,8,Math.max(8,h-rect.height-8))/h};
        applyChatPosition();
      }
      function savePosition(){if(savedPosition)api.storage?.set('chatPosition',savedPosition);}
      function startDrag(e){
        if(!inPlayer||!chatVisible||e.button!==0||drag)return;
        e.preventDefault();e.stopPropagation();
        const rect=chatSection.getBoundingClientRect();
        drag={id:e.pointerId,x:e.clientX,y:e.clientY,left:rect.left,bottom:window.innerHeight-rect.bottom};
        dragButton.setPointerCapture?.(e.pointerId);
        chatSection.dataset.dragging='yes';
        wakeComposer();
      }
      function moveDrag(e){
        if(!drag||e.pointerId!==drag.id)return;
        e.preventDefault();e.stopPropagation();
        setChatPosition(drag.left+e.clientX-drag.x,drag.bottom-(e.clientY-drag.y));
      }
      function endDrag(e){
        if(!drag||e.pointerId!==drag.id)return;
        const id=drag.id;drag=null;chatSection.dataset.dragging='no';
        if(dragButton.hasPointerCapture?.(id))dragButton.releasePointerCapture(id);
        savePosition();wakeComposer();
      }
      function renderMembers(){
        memberTitle.textContent='Members · '+members.length;
        memberList.replaceChildren();
        for(const m of members) {
          const suffix=(m.host?' · Host':'')+(m.id===session?.id?' · You':'')+(!m.online?' · Offline':'');
          const chip=el('span','wp-member',String(m.name).slice(0,32)+suffix);chip.dataset.offline=m.online?'no':'yes';
          memberList.append(chip);
        }
      }
      function scrollChat(){chatLog.scrollTop=chatLog.scrollHeight;}
      function renderChat(){
        chatLog.replaceChildren();
        if(!messages.length)chatLog.append(el('div','wp-muted wp-empty','No messages yet.'));
        for(const m of messages.slice(-40)){
          const row=el('div','wp-message'), who=String(m.name).slice(0,32);
          const sender=el('b','',who+': ');
          const palette=['#bb9aff','#77dfff','#87eaa1','#ffac87','#ff8ebc','#f8d875','#9fbbff','#73e0ca'];
          let hash=0;for(const c of String(m.from||who))hash=(hash*31+c.charCodeAt(0))>>>0;
          sender.style.color=palette[hash%palette.length];
          row.append(sender,document.createTextNode(String(m.text).slice(0,400)));chatLog.append(row);
        }
        scrollChat();applyChatPosition();
      }
      function sendChat(){
        const text=chatInput.value.trim();
        if(text&&send({type:'chat',text:text.slice(0,400)})){chatInput.value='';wakeComposer();}
      }
      function send(data){
        if(!socket || socket.readyState!==1)return false;
        try{socket.send(JSON.stringify(data));return true;}catch{return false;}
      }
      function begin(type){
        if(intent||session)return;
        setNotice('');
        let url;
        try{url=endpoint(server.value);}catch(e){setNotice(e.message);return;}
        const room=code(invite.value);
        if(type==='join'&&!validCode(room)){setNotice('Enter the 12-character room code.');return;}
        const who=name.value.trim().slice(0,32)||'Guest';
        api.settings.set('server',server.value.trim());api.settings.set('name',who);
        intent={type,protocol:1,name:who,...(type==='join'?{room}:{}) ,url};
        retryCount=0;lostAt=0;connect();repaint();
      }
      function connect(){
        if(!alive||socket||(!intent&&!session))return;
        const plan=session?{type:'resume',protocol:1,room:session.room,token:session.token,url:session.url}:intent;
        let ws;
        try{ws=new WebSocket(plan.url);}catch(e){connectionLost('Unable to connect to the relay.');return;}
        socket=ws;handshakeAt=clock();lastPacketAt=clock();
        ws.onopen=()=>{if(!alive||socket!==ws)return;const {url,...hello}=plan;send(hello);};
        ws.onmessage=e=>{
          if(!alive||socket!==ws)return;
          let message;try{message=JSON.parse(e.data);}catch{return;}
          if(!message||typeof message!=='object')return;
          lastPacketAt=clock();handle(message,ws,plan);
        };
        ws.onerror=()=>{}; // close or handshake timeout handles failure
        ws.onclose=e=>{
          if(!alive||socket!==ws)return;
          socket=null;connected=false;
          if(e.code===4001){clearRoom('Your party session moved to another client.');return;}
          connectionLost('Could not connect. Check the relay URL and that the server is running.');
        };
      }
      function connectionLost(reason){
        connected=false;
        if(session){
          if(!lostAt)lostAt=clock();
          retryAt=clock()+Math.min(8000,1000*2**Math.min(retryCount++,3));
          setStatus('Connection lost · reconnecting…');
        } else {
          intent=null;setNotice(reason);setOpen(true);
        }
        repaint();
      }
      function handle(m,ws,plan){
        if(m.type==='error'){
          if(!connected){clearRoom(String(m.message||'Room request failed.').slice(0,150));return;}
          setNotice(String(m.message||'Relay error').slice(0,150));return;
        }
        if(m.type==='welcome'){
          if(m.protocol!==1||!validCode(m.room)||typeof m.token!=='string'||!/^[\w-]{43}$/.test(m.token)||typeof m.id!=='string'){
            clearRoom('Incompatible relay.');return;
          }
          const isNew=!session;
          session={room:m.room,token:m.token,id:m.id,host:m.host===true,url:plan.url};
          intent=null;connected=true;lostAt=0;retryCount=0;retryAt=0;revision=-1;remote=null;
          lastHostAt=-Infinity;lastHost=null;lastPing=-Infinity;lastSeek=-Infinity;lastToggle=-Infinity;playFailed=false;rtt=0;
          if(isNew){following=true;chatVisible=true;chatCollapsed=false;collapseButton.dataset.unread='no';chatInput.value='';wakeComposer();follow.checked=true;setOpen(!inPlayer);}
          setNotice('');members=Array.isArray(m.members)?m.members.slice(0,12):[];
          messages=Array.isArray(m.messages)?m.messages.slice(-40):[];
          applyState(m.playback);
          renderMembers();renderChat();repaint();
          if(isNew)api.ui.toast(session.host?'Watch party created':'Joined watch party',{kind:'success'});
          tick();return;
        }
        if(!connected||!session)return;
        if(m.type==='members') {
          members=Array.isArray(m.members)?m.members.slice(0,12):[];
          hostOnline=m.hostOnline===true;renderMembers();repaint();
        }else if(m.type==='state')applyState(m);
        else if(m.type==='chat'&&typeof m.text==='string'&&typeof m.name==='string'){
          if(!messages.some(x=>x.id===m.id)){messages.push(m);messages=messages.slice(-40);renderChat();if(inPlayer&&chatCollapsed&&m.from!==session.id)collapseButton.dataset.unread='yes';}
          if(!opened&&!(inPlayer&&chatVisible)&&m.from!==session.id)api.ui.toast(String(m.name).slice(0,32)+': '+m.text.slice(0,100),{duration:2800});
        }else if(m.type==='pong'&&Number.isFinite(m.stamp)){
          const measured=clock()-m.stamp;if(measured>=0&&measured<10000)rtt=rtt?rtt*.7+measured*.3:measured;
        }else if(m.type==='ended')clearRoom(String(m.message||'Party ended').slice(0,150));
      }
      function applyState(m){
        if(!m||m.type!=='state'||!Number.isInteger(m.revision)||m.revision<revision)return;
        revision=m.revision;hostOnline=m.hostOnline===true;
        const s=m.state;
        if(s && validTitle.test(s.title||'') && typeof s.episode==='string' && detailLink(s) &&
          Number.isFinite(s.position)&&Number.isFinite(s.duration)&&s.duration>0&&s.duration<=86400&&s.position>=0&&s.position<=s.duration+.5&&
          Number.isFinite(s.rate)&&s.rate>=.1&&s.rate<=4&&typeof s.paused==='boolean'&&typeof s.buffering==='boolean'){
          remote={state:s,received:clock(),age:Math.max(0,Math.min(120000,Number(m.ageMs)||0))+Math.min(1500,rtt/2)};
        }else remote=null;
        repaint();
      }
      function clearRoom(message=''){
        const ws=socket;socket=null;connected=false;session=null;intent=null;retryAt=0;lostAt=0;
        remote=null;members=[];messages=[];revision=-1;hostOnline=false;lastHost=null;playFailed=false;
        if(ws)try{ws.close();}catch{}
        setNotice(message);repaint();
      }
      function leave(explicit){
        if(explicit&&connected)send({type:'leave'});
        clearRoom('');setOpen(true);
      }
      function tick(){
        if(!alive)return;
        mountForFullscreen();
        const t=clock();
        updateComposer(t);applyChatPosition();
        if(socket&&!connected&&t-handshakeAt>10000){const ws=socket;socket=null;try{ws.close();}catch{}connectionLost('Relay did not respond. Check the URL and server status.');}
        if(socket&&connected&&t-lastPacketAt>20000){const ws=socket;socket=null;try{ws.close();}catch{}connectionLost('Connection timed out.');}
        if(!socket&&session&&lostAt){
          if(t-lostAt>85000){clearRoom('Reconnect window expired. Join a new room.');return;}
          if(t>=retryAt)connect();
        }
        if(!session||!connected)return;
        if(t-lastPing>=4000){lastPing=t;send({type:'ping',stamp:t});}
        if(session.host)publishHost(t);
        else syncGuest(false);
      }
      function publishHost(t){
        const p=stateFromPlayer(api.player.state());
        const changed=!!p!==!!lastHost || (p&&lastHost&&(!sameMedia(p,lastHost)||p.paused!==lastHost.paused||p.buffering!==lastHost.buffering||p.rate!==lastHost.rate||Math.abs(p.position-targetTime(lastHost,t-lastHostAt))>1));
        if(changed||t-lastHostAt>=1400){
          if(send({type:'state',state:p})){lastHost=p;lastHostAt=t;}
        }
        setStatus(p?(p.buffering?'Host · buffering':p.paused?'Host · paused':'Host · playing')+' · '+Math.floor(p.position/60)+':'+String(Math.floor(p.position%60)).padStart(2,'0'):'Host · open a movie or episode to synchronize.');
      }
      function syncGuest(force){
        if(!session||session.host||!connected||!following){
          if(session&&!session.host&&connected)setStatus('Following is off · you control playback.');
          return;
        }
        const t=clock(), host=remote?.state;
        if(!hostOnline){setStatus('Host disconnected · synchronization suspended.');return;}
        if(!host||t-remote.received+remote.age>10000){setStatus('Waiting for the host to open or resume playback.');return;}
        const p=stateFromPlayer(api.player.state());
        if(!p||!sameMedia(p,host)){setStatus('Open the same movie or episode as the host.');repaint();return;}
        if(!sameCut(p,host)){setStatus('Different video duration · choose the same cut as the host.');return;}
        const media=JSON.stringify([p.title,p.episode,p.duration]);
        if(lastMedia!==media){lastMedia=media;mediaChangedAt=t;lastSeek=-Infinity;lastToggle=-Infinity;playFailed=false;}
        if(p.buffering){setStatus('Buffering · will synchronize when ready.');return;}
        // Ignore transient engine state just after a navigation unless the guest explicitly resyncs.
        if(!force&&t-mediaChangedAt<500){setStatus('Matching video…');return;}
        const shouldPause=host.paused||host.buffering;
        const desired=targetTime(host,t-remote.received+remote.age);
        const drift=desired-p.position;
        if(shouldPause&&!p.paused&&t-lastToggle>=1200){
          lastToggle=t;api.player.pause();
        }
        if((force||Math.abs(drift)>(shouldPause ? .55 : 1.35))&&t-lastSeek>=1600){
          lastSeek=t;
          if(!api.player.seek(desired)){setStatus('Seek unavailable · try the built-in player.');return;}
          // Give the engine a moment to complete the seek before attempting resume.
          if(!shouldPause&&p.paused){setStatus('Synchronizing position…');return;}
        }
        if(!shouldPause&&p.paused&&!playPending&&t-lastToggle>=1800&&t-lastSeek>=500){
          lastToggle=t;playPending=true;
          const savedSession=session, savedMedia=media;
          const current=()=>alive&&connected&&session===savedSession&&following&&lastMedia===savedMedia&&
            remote?.state&&!remote.state.paused&&!remote.state.buffering&&sameMedia(stateFromPlayer(api.player.state()),remote.state);
          resumePlayer(api,current).then(ok=>{if(current())playFailed=!ok;}).catch(()=>{if(current())playFailed=true;}).finally(()=>{playPending=false;});
        }
        if(!p.paused||shouldPause)playFailed=false;
        if(playFailed&&!shouldPause&&p.paused)setStatus('Press Play once to resume · this player may block automatic playback.');
        else if(Math.abs(p.rate-host.rate)>.05&&!shouldPause)setStatus('Different playback speed · match the host’s speed.');
        else if(host.buffering)setStatus('Host is buffering · paused.');
        else if(host.paused)setStatus('Host paused · synchronized.');
        else if(p.paused)setStatus('Resuming playback…');
        else if(Math.abs(drift)>1.35)setStatus('Correcting playback offset…');
        else setStatus('In sync · following host.');
      }
    }
  };
})()

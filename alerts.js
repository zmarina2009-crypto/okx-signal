/* OKX Signal Pro — independent Alerts module */
(function(){
  "use strict";
  const KEY="okx_alerts_v1";
  const defaults={volume:true,volumePeriod:20,volumeMult:2,rsi:true,rsiPeriod:14,rsiLow:30,rsiHigh:70,sma:true,smaPeriod:21,smaTolerance:0,vp:true,vpPeriod:60,vpRows:30,vpMode:"poc",hiddenDivergenceEnabled:true,hiddenDivergenceSwingLength:3,hiddenDivergenceMinRsiDelta:2,comboEnabled:false,comboModeActive:false,comboComposition:"any",comboCount:2,comboWindow:1,vpRsiWindow:3,vpRsiAtrTolerance:0.35,vpRsiChopEnabled:false,chopEnabled:true,chopPeriod:14,chopThreshold:61.8,sound:true,volumeLevel:.65,cooldown:30,selectedPairs:[],alertTf:"15m"};
  let cfg=Object.assign({},defaults,(()=>{try{return JSON.parse(localStorage.getItem(KEY)||"{}")}catch{return{}}})());
  if(!Number.isFinite(Number(cfg.smaTolerance))||Number(cfg.smaTolerance)===.15)cfg.smaTolerance=0;
  cfg.vpPeriod=Math.max(20,Math.min(300,Math.round(Number(cfg.vpPeriod)||60)));cfg.vpRows=Math.max(10,Math.min(60,Math.round(Number(cfg.vpRows)||30)));if(!["poc","va","all"].includes(cfg.vpMode))cfg.vpMode="poc";
  if(!["any","vpRsi"].includes(cfg.comboComposition))cfg.comboComposition="any";
  cfg.vpRsiWindow=Math.max(1,Math.min(5,Math.round(Number(cfg.vpRsiWindow)||3)));
  cfg.vpRsiAtrTolerance=Math.max(0.1,Math.min(2,Number(cfg.vpRsiAtrTolerance)||0.35));
  cfg.vpRsiChopEnabled=!!cfg.vpRsiChopEnabled;
  cfg.hiddenDivergenceEnabled=cfg.hiddenDivergenceEnabled!==false;
  cfg.hiddenDivergenceSwingLength=Math.max(1,Math.min(20,Math.round(Number(cfg.hiddenDivergenceSwingLength)||3)));
  cfg.hiddenDivergenceMinRsiDelta=Math.max(0,Math.min(25,Number.isFinite(Number(cfg.hiddenDivergenceMinRsiDelta))?Number(cfg.hiddenDivergenceMinRsiDelta):2));
  if(Number(cfg.comboCount)===4){cfg.volume=cfg.rsi=cfg.sma=cfg.vp=true;cfg.comboEnabled=true;cfg.comboWindow=1;}
  let audioCtx=null,lastClosedTs=0,lastPair="",lastTf="",lastTouch=false,lastAlertAt={},pairState={},pollBusy=false,comboSignals=[],comboLastAt={},comboFilterLastAt={},currentComboCandles=[],vpRsiStates={};
  const $=id=>document.getElementById(id);
  const esc=s=>String(s).replace(/[&<>"']/g,m=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[m]));
  function save(){localStorage.setItem(KEY,JSON.stringify(cfg))}
  function ensureAudio(){
    try{
      if(!audioCtx)audioCtx=new (window.AudioContext||window.webkitAudioContext)();
      if(audioCtx.state==="suspended")return audioCtx.resume();
      return Promise.resolve();
    }catch(e){return Promise.reject(e)}
  }
  function tone(kind){
    if(!cfg.sound)return;
    const run=()=>{
      if(!audioCtx)return;
      const now=audioCtx.currentTime,level=Math.max(.02,cfg.volumeLevel*.12);
      const play=(freq,start,dur,type="triangle",gain=level)=>{
        const o=audioCtx.createOscillator(),g=audioCtx.createGain();
        o.type=type;o.frequency.value=freq;
        g.gain.setValueAtTime(.0001,now+start);
        g.gain.exponentialRampToValueAtTime(gain,now+start+.02);
        g.gain.exponentialRampToValueAtTime(.0001,now+start+dur);
        o.connect(g);g.connect(audioCtx.destination);o.start(now+start);o.stop(now+start+dur+.03);
      };
      // Volume: two rising beeps — energetic signal.
      if(kind==="volume"){play(520,0,.32,"triangle");play(780,.38,.38,"triangle",level*.9);return}
      // RSI: three alternating beeps — clearly different from Volume/SMA.
      if(kind==="rsi"){play(740,0,.24,"square",level*.9);play(560,.30,.24,"square",level*.8);play(740,.60,.24,"square",level*.9);return}
      // SMA: two-note soft alert — clearly different from Volume/RSI.
      if(kind==="sma"){play(330,0,.55,"sine",level*.9);play(440,.62,.32,"sine",level*.65);return}
      // Volume Profile: distinct paired tone for a price-level signal.
      if(kind==="vp"){play(620,0,.24,"sawtooth",level*.8);play(920,.29,.34,"sawtooth",level);return}
      // Combo: three quick notes, distinct from single-indicator alerts.
      if(kind==="combo"){play(880,0,.20,"triangle",level);play(660,.24,.20,"triangle",level*.85);play(1040,.48,.36,"triangle",level);return}
      // Hidden divergence: a warm three-note alert, distinct from the existing indicators.
      if(kind==="hidden-divergence-alert"){play(440,0,.24,"sine",level*.85);play(660,.28,.24,"sine",level);play(880,.56,.42,"sine",level);return}
      // Test fallback.
      play(660,0,.40,"triangle");
    };
    ensureAudio().then(run).catch(()=>{});
  }
  function now(){return Date.now()}
  function canAlert(key){
    const t=now(),cd=Math.max(1,+cfg.cooldown||30)*1000;
    if(t-(lastAlertAt[key]||0)<cd)return false;
    lastAlertAt[key]=t;return true;
  }
  function sma(a,n,field="c"){if(!a||a.length<n)return null;let s=0;for(let i=a.length-n;i<a.length;i++)s+=Number(a[i][field])||0;return s/n}
  function choppiness(candles,n){
    const period=Math.max(5,Math.min(50,Math.round(Number(n)||14)));
    if(!Array.isArray(candles)||candles.length<period+1)return null;
    const window=candles.slice(-period);let sumTR=0,highest=-Infinity,lowest=Infinity;
    for(let i=0;i<window.length;i++){
      const candle=window[i],previous=i===0?candles[candles.length-period-1]:window[i-1];
      const h=Number(candle.h),l=Number(candle.l),pc=Number(previous.c);
      if(![h,l,pc].every(Number.isFinite))return null;
      sumTR+=Math.max(h-l,Math.abs(h-pc),Math.abs(l-pc));highest=Math.max(highest,h);lowest=Math.min(lowest,l);
    }
    const span=highest-lowest;if(span<=0||sumTR<=0)return null;
    return Math.max(0,Math.min(100,100*Math.log10(sumTR/span)/Math.log10(period)));
  }
  function rsi(a,n){
    if(!a||a.length<n+1)return null;
    let gain=0,loss=0;
    for(let i=a.length-n;i<a.length;i++){const d=(Number(a[i].c)||0)-(Number(a[i-1].c)||0);if(d>0)gain+=d;else loss-=d}
    if(loss===0)return 100;
    if(gain===0)return 0;
    return 100-(100/(1+gain/loss));
  }
  function atr(candles,n=14){
    if(!Array.isArray(candles)||candles.length<n+1)return null;
    let sum=0;
    for(let i=candles.length-n;i<candles.length;i++){
      const c=candles[i],prev=Number(candles[i-1]?.c),h=Number(c.h),l=Number(c.l);
      if(![prev,h,l].every(Number.isFinite))return null;
      sum+=Math.max(h-l,Math.abs(h-prev),Math.abs(l-prev));
    }
    return sum/n;
  }
  function hiddenDivergenceRsiSeries(bars,period){
    const n=Math.max(2,Math.round(Number(period)||14));
    const data=Array.isArray(bars)?bars:[];
    return data.map((_,index)=>rsi(data.slice(0,index+1),n));
  }
  function confirmedSwingPivots(bars,length,type){
    const field=type==="high"?"h":"l",pivots=[],lastCandidate=bars.length-1-length;
    for(let i=length;i<=lastCandidate;i++){
      const price=Number(bars[i]&&bars[i][field]);
      if(!Number.isFinite(price))continue;
      let isPivot=true;
      for(let j=i-length;j<=i+length;j++){
        if(j===i)continue;
        const other=Number(bars[j]&&bars[j][field]);
        if(!Number.isFinite(other)||(type==="high"?other>=price:other<=price)){isPivot=false;break;}
      }
      if(isPivot)pivots.push({price,ts:Number(bars[i].ts),index:i});
    }
    return pivots;
  }
  // Returns a signal only when the second pivot is the newest fully confirmed swing.
  function detectHiddenDivergence(bars,rsiValues,swingLength,minRsiDelta){
    const swing=Math.max(1,Math.min(20,Math.round(Number(swingLength)||3)));
    const minimumDelta=Math.max(0,Math.min(25,Number.isFinite(Number(minRsiDelta))?Number(minRsiDelta):2));
    if(!Array.isArray(bars)||!Array.isArray(rsiValues)||bars.length<swing*2+3||rsiValues.length!==bars.length)return null;
    const latestCandidateIndex=bars.length-1-swing;
    const lows=confirmedSwingPivots(bars,swing,"low"),highs=confirmedSwingPivots(bars,swing,"high");
    let bullish=null,bearish=null;
    if(lows.length>=2){
      const previous=lows[lows.length-2],current=lows[lows.length-1];
      const previousRaw=rsiValues[previous.index],currentRaw=rsiValues[current.index];
      const previousRsi=Number(previousRaw),currentRsi=Number(currentRaw);
      const rsiDelta=previousRsi-currentRsi;
      if(current.index===latestCandidateIndex&&current.price>previous.price&&previousRaw!=null&&currentRaw!=null&&
        Number.isFinite(previousRsi)&&Number.isFinite(currentRsi)&&rsiDelta>0&&rsiDelta>=minimumDelta){
        bullish={type:"HIDDEN_BULLISH",direction:"LONG",previousPivot:previous,currentPivot:current,previousRsi,currentRsi,rsiDelta};
      }
    }
    if(highs.length>=2){
      const previous=highs[highs.length-2],current=highs[highs.length-1];
      const previousRaw=rsiValues[previous.index],currentRaw=rsiValues[current.index];
      const previousRsi=Number(previousRaw),currentRsi=Number(currentRaw);
      const rsiDelta=currentRsi-previousRsi;
      if(current.index===latestCandidateIndex&&current.price<previous.price&&previousRaw!=null&&currentRaw!=null&&
        Number.isFinite(previousRsi)&&Number.isFinite(currentRsi)&&rsiDelta>0&&rsiDelta>=minimumDelta){
        bearish={type:"HIDDEN_BEARISH",direction:"SHORT",previousPivot:previous,currentPivot:current,previousRsi,currentRsi,rsiDelta};
      }
    }
    if(bullish&&bearish)return null;
    return bullish||bearish;
  }
  function volumeProfileLevels(bars,rowCount){
    const data=(Array.isArray(bars)?bars:[]).filter(x=>x&&Number.isFinite(Number(x.h))&&Number.isFinite(Number(x.l))&&Number.isFinite(Number(x.c)));
    if(data.length<3)return null;
    const lo=Math.min(...data.map(x=>Number(x.l))),hi=Math.max(...data.map(x=>Number(x.h))),range=hi-lo||1;
    const rows=Math.max(10,Math.min(60,Math.floor(Number(rowCount)||30))),bins=new Array(rows).fill(0);
    data.forEach(x=>{const typical=(Number(x.h)+Number(x.l)+Number(x.c))/3,k=Math.max(0,Math.min(rows-1,Math.floor((typical-lo)/range*rows)));bins[k]+=Math.max(0,Number(x.v)||0)});
    const maxV=Math.max(...bins,0),total=bins.reduce((sum,value)=>sum+value,0);
    if(maxV<=0||total<=0)return null;
    const poc=bins.indexOf(maxV),target=total*.70;let left=poc,right=poc,value=bins[poc];
    while(value<target&&(left>0||right<rows-1)){
      const lv=left>0?bins[left-1]:-1,rv=right<rows-1?bins[right+1]:-1;
      if(rv>=lv){right++;value+=Math.max(0,rv)}else{left--;value+=Math.max(0,lv)}
    }
    const priceAt=k=>lo+(k+.5)*range/rows;
    return {poc:priceAt(poc),val:lo+left*range/rows,vah:lo+(right+1)*range/rows};
  }
  function app(){return window.OKXSignalApp&&window.OKXSignalApp.getState?window.OKXSignalApp.getState():null}
  function markets(){return window.OKXSignalApp&&window.OKXSignalApp.getMarkets?window.OKXSignalApp.getMarkets():[]}
  function fetchCandles(pair,tf){return window.OKXSignalApp&&window.OKXSignalApp.fetchCandles?window.OKXSignalApp.fetchCandles(pair,tf,80):Promise.reject(Error("OKX data unavailable"))}
  const ALERT_LOG_KEY="okx_alert_log_v1";
  const ALERT_RETENTION_MS=7*24*60*60*1000;
  const ALERT_LOG_LIMIT=500;
  function loadAlertLog(){
    const cutoff=Date.now()-ALERT_RETENTION_MS;
    try{
      const saved=JSON.parse(localStorage.getItem(ALERT_LOG_KEY)||"[]");
      return (Array.isArray(saved)?saved:[]).filter(e=>e&&Number(e.ts)>=cutoff&&typeof e.text==="string").slice(-ALERT_LOG_LIMIT);
    }catch{return[]}
  }
  let alertLogEntries=loadAlertLog();
  function saveAlertLog(){try{localStorage.setItem(ALERT_LOG_KEY,JSON.stringify(alertLogEntries.slice(-ALERT_LOG_LIMIT)))}catch(e){}}
  function renderAlertLog(){
    const box=$("alertsLog");if(!box)return;
    const visibleEntries=cfg.comboModeActive?alertLogEntries.filter(entry=>entry.kind==="combo"||entry.kind==="hidden-divergence-alert"||(entry.kind==="other"&&String(entry.text||"").includes("COMBO заблокирован фильтром флета"))):alertLogEntries;
    box.innerHTML=visibleEntries.slice().reverse().map(entry=>{
      const kind=["volume","rsi","sma","vp","combo","hidden-divergence-alert"].includes(entry.kind)?entry.kind:"other";
      const stamp=new Date(Number(entry.ts)).toLocaleString("ru-RU",{day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit"});
      return '<div class="alertlogrow"><span class="alertdot '+kind+'"></span><span title="'+esc(stamp)+'">'+esc(stamp)+'</span><b title="'+esc(entry.text)+'">'+esc(entry.text)+'</b></div>';
    }).join("");
  }
  function log(kind,text){
    const ts=Date.now(),cleanKind=["volume","rsi","sma","vp","combo","hidden-divergence-alert"].includes(kind)?kind:"other";
    alertLogEntries.push({ts,kind:cleanKind,text:String(text??"")});
    const cutoff=ts-ALERT_RETENTION_MS;
    alertLogEntries=alertLogEntries.filter(e=>Number(e.ts)>=cutoff).slice(-ALERT_LOG_LIMIT);
    saveAlertLog();renderAlertLog();
  }
  const MARKER_KEY="okx_v2_alert_markers";
  const MARKER_RETENTION_MS=7*24*60*60*1000;
  const MARKER_TF_MS={"1m":60000,"5m":300000,"15m":900000,"30m":1800000,"1h":3600000,"4h":14400000,"1d":86400000};
  // A situation is local to one pair, timeframe, direction and ATR-sized price zone.
  const SITUATION_MAX_GAP_BARS=8;
  const SITUATION_SOURCES=["volume","rsi","sma","vpPoc","vpOther","bos","combo","scalping","hidden-divergence-alert"];
  const SITUATION_SOURCE_LABELS={volume:"Volume",rsi:"RSI",sma:"SMA21",vpPoc:"VP POC",vpOther:"VP",bos:"BOS",combo:"COMBO",scalping:"Scalping","hidden-divergence-alert":"Скрытая дивергенция · Alerts"};
  function normalizeMarkerTf(tf){return String(tf||"15m").toLowerCase()}
  function markerSource(meta){
    const kind=String(meta&&meta.kind||"").toLowerCase();
    const label=String(meta&&meta.label||"").toUpperCase();
    if(kind==="bos")return "bos";
    if(kind==="vp")return /\bPOC\b/.test(label)?"vpPoc":"vpOther";
    if(SITUATION_SOURCES.includes(kind))return kind;
    return "";
  }
  function markerSources(marker){
    const counts=Object.fromEntries(SITUATION_SOURCES.map(key=>[key,0]));
    const saved=marker&&marker.situationSources;
    if(saved&&typeof saved==="object"){
      SITUATION_SOURCES.forEach(key=>{counts[key]=Math.max(0,Math.round(Number(saved[key])||0))});
      // Migrate the original VP POC + BOS marker format without losing counts.
      if(!Object.keys(saved).some(key=>SITUATION_SOURCES.includes(key))){
        counts.vpPoc=Math.max(0,Math.round(Number(saved.vpPoc)||0));
        counts.bos=Math.max(0,Math.round(Number(saved.bos)||0));
      }
      return counts;
    }
    const source=markerSource(marker);
    if(source)counts[source]=1;
    return counts;
  }
  function sourceCountTotal(counts){return SITUATION_SOURCES.reduce((sum,key)=>sum+(Number(counts[key])||0),0)}
  function markerEntryPrice(marker){
    const entry=Number(marker&&marker.entryPrice);
    const price=Number(marker&&marker.price);
    return Number.isFinite(entry)&&entry>0?entry:price;
  }
  function markerRadius(price,meta){
    const supplied=Math.abs(Number(meta&&meta.zoneRadius)||0);
    return Math.max(supplied,Math.abs(Number(price)||0)*.00025,1e-8);
  }
  function situationLabel(counts){
    const names=SITUATION_SOURCES.filter(key=>Number(counts[key])>0).map(key=>SITUATION_SOURCE_LABELS[key]);
    return names.join(" + ")||"Сигнал";
  }
  function isSituationMarker(marker){
    const counts=markerSources(marker);
    return sourceCountTotal(counts)>0;
  }
  function normalizeSituationMarker(marker){
    const counts=markerSources(marker);
    const entry=markerEntryPrice(marker);
    const eventCount=Math.max(1,Number(marker.eventCount)||sourceCountTotal(counts)||1);
    marker.situationSources=counts;
    marker.eventCount=eventCount;
    marker.touches=eventCount;
    marker.anchorPrice=Number(marker.anchorPrice)>0?Number(marker.anchorPrice):entry;
    marker.lastEntryPrice=Number(marker.lastEntryPrice)>0?Number(marker.lastEntryPrice):entry;
    marker.firstTs=Number(marker.firstTs)||Number(marker.ts)||now();
    marker.lastEventTs=Number(marker.lastEventTs)||Number(marker.ts)||now();
    marker.zoneRadius=markerRadius(marker.anchorPrice,{zoneRadius:marker.zoneRadius});
    marker.tolerance=marker.zoneRadius;
    marker.label=situationLabel(counts);
    if(!Array.isArray(marker.situationEventIds))marker.situationEventIds=marker.id?[marker.id]:[];
    if(!Array.isArray(marker.situationEvents)){
      marker.situationEvents=[{id:marker.id||"",kind:marker.kind||"signal",label:marker.label,ts:Number(marker.ts)||now(),entryPrice:entry,direction:marker.direction}];
    }
    return marker;
  }
  function markerMatchesSituation(existing,incoming,entry,tolerance,ts){
    if(!isSituationMarker(existing))return false;
    if(existing.pair!==incoming.pair||normalizeMarkerTf(existing.tf)!==normalizeMarkerTf(incoming.tf)||existing.direction!==incoming.direction)return false;
    const lastTs=Number(existing.lastEventTs)||Number(existing.ts)||0;
    const gap=Number(ts)-lastTs;
    const maxGap=(MARKER_TF_MS[normalizeMarkerTf(incoming.tf)]||900000)*SITUATION_MAX_GAP_BARS;
    if(gap<0||gap>maxGap)return false;
    const anchor=Number(existing.anchorPrice)||markerEntryPrice(existing);
    // Keep the original situation boundary fixed: a later high-ATR candle must not
    // stretch an old zone and accidentally absorb a separate trading setup.
    const radius=Number(existing.zoneRadius)>0?Number(existing.zoneRadius):tolerance;
    return Number.isFinite(anchor)&&Math.abs(entry-anchor)<=radius;
  }
  function mergeSituationMarker(target,incoming){
    const previousCount=Math.max(1,Number(target.eventCount)||sourceCountTotal(markerSources(target))||1);
    const targetCounts=markerSources(target),incomingCounts=markerSources(incoming);
    SITUATION_SOURCES.forEach(key=>{targetCounts[key]=(Number(targetCounts[key])||0)+(Number(incomingCounts[key])||0)});
    const incomingCount=Math.max(1,Number(incoming.eventCount)||sourceCountTotal(incomingCounts)||1);
    target.eventCount=previousCount+incomingCount;
    target.situationSources=targetCounts;
    target.touches=target.eventCount;
    target.label=situationLabel(targetCounts);
    // The first signal defines the ATR zone; later events do not widen it.
    target.zoneRadius=Number(target.zoneRadius)||Number(incoming.zoneRadius)||0;
    target.tolerance=target.zoneRadius;
    const incomingTs=Number(incoming.lastEventTs)||Number(incoming.ts)||now();
    if(incomingTs>=Number(target.lastEventTs||target.ts||0)){
      target.lastEventTs=incomingTs;
      target.ts=incomingTs;
      target.lastEntryPrice=markerEntryPrice(incoming);
      target.entryPrice=markerEntryPrice(incoming);
      target.lastEventPrice=Number(incoming.lastEventPrice)||Number(incoming.price)||target.lastEventPrice||null;
      target.price=target.lastEventPrice;
    }
    const ids=[...(target.situationEventIds||[]),...(incoming.situationEventIds||[incoming.id].filter(Boolean))];
    target.situationEventIds=[...new Set(ids.filter(Boolean))].slice(-250);
    const events=[...(target.situationEvents||[]),...(incoming.situationEvents||[])];
    if(!incoming.situationEvents&&incoming.id)events.push({id:incoming.id,kind:incoming.kind,label:incoming.label,ts:incoming.ts,entryPrice:markerEntryPrice(incoming),direction:incoming.direction});
    target.situationEvents=events.slice(-20);
    target.mergedCount=Math.max(0,target.eventCount-1);
    return target;
  }
  function consolidateStoredMarkers(marks){
    const result=[];
    const ordered=marks.slice().sort((a,b)=>(Number(a.ts)||0)-(Number(b.ts)||0));
    ordered.forEach(original=>{
      if(!isSituationMarker(original)){result.push(original);return}
      const candidate=normalizeSituationMarker(Object.assign({},original));
      const entry=markerEntryPrice(candidate),ts=Number(candidate.lastEventTs)||Number(candidate.ts)||now();
      const radius=markerRadius(entry,{zoneRadius:candidate.zoneRadius});
      const duplicateIds=new Set(candidate.situationEventIds||[]);
      const existing=result.slice().reverse().find(item=>
        markerMatchesSituation(item,candidate,entry,radius,ts)&&
        !(item.situationEventIds||[]).some(id=>duplicateIds.has(id))
      );
      if(existing)mergeSituationMarker(existing,candidate);
      else result.push(candidate);
    });
    return result.sort((a,b)=>(Number(a.lastEventTs)||Number(a.ts)||0)-(Number(b.lastEventTs)||Number(b.ts)||0)).slice(-500);
  }
  function pruneStoredMarkers(){
    let marks=[];try{marks=JSON.parse(localStorage.getItem(MARKER_KEY)||"[]");if(!Array.isArray(marks))marks=[]}catch{}
    const cutoff=Date.now()-MARKER_RETENTION_MS;
    const clean=marks.filter(m=>m&&Number(m.lastEventTs||m.ts)>=cutoff&&m.pair&&m.tf&&["LONG","SHORT"].includes(m.direction));
    const consolidated=consolidateStoredMarkers(clean);
    try{if(JSON.stringify(consolidated)!==JSON.stringify(marks))localStorage.setItem(MARKER_KEY,JSON.stringify(consolidated))}catch{}
  }
  pruneStoredMarkers();
  function recordAlertMarker(meta){
    if(!meta||!meta.pair||!meta.tf||!["LONG","SHORT"].includes(meta.direction))return null;
    const price=Number(meta.price),ts=Number(meta.ts)||now();
    if(!Number.isFinite(price)||price<=0)return null;
    const entryPrice=Number(meta.entryPrice)>0?Number(meta.entryPrice):price;
    const tolerance=markerRadius(entryPrice,meta);
    const tf=normalizeMarkerTf(meta.tf);
    const id=[meta.pair,tf,meta.kind,ts,meta.direction].join("|");
    let marks=[];try{marks=JSON.parse(localStorage.getItem(MARKER_KEY)||"[]");if(!Array.isArray(marks))marks=[]}catch{}
    const cutoff=Date.now()-MARKER_RETENTION_MS;
    marks=marks.filter(m=>m&&Number(m.lastEventTs||m.ts)>=cutoff&&m.pair&&m.tf&&["LONG","SHORT"].includes(m.direction));
    const duplicate=marks.find(m=>m.id===id||(Array.isArray(m.situationEventIds)&&m.situationEventIds.includes(id)));
    if(duplicate)return {marker:duplicate,merged:true,duplicate:true};
    const source=markerSource(meta);
    if(source){
      const incoming={
        id,pair:meta.pair,tf,kind:meta.kind,direction:meta.direction,price,entryPrice,ts,
        anchorPrice:entryPrice,lastEntryPrice:entryPrice,lastEventPrice:price,firstTs:ts,lastEventTs:ts,
        zoneRadius:tolerance,tolerance,situationSources:Object.fromEntries(SITUATION_SOURCES.map(key=>[key,key===source?1:0])),
        eventCount:1,touches:1,label:SITUATION_SOURCE_LABELS[source]||source,
        situationEventIds:[id],
        situationEvents:[{id,kind:meta.kind,label:meta.label||meta.kind,ts,price,entryPrice,direction:meta.direction}]
      };
      const match=marks.slice().reverse().find(m=>markerMatchesSituation(m,incoming,entryPrice,tolerance,ts));
      let marker,merged=false;
      if(match){marker=mergeSituationMarker(match,incoming);merged=true}
      else{marker=incoming;marks.push(marker)}
      try{localStorage.setItem(MARKER_KEY,JSON.stringify(marks.slice(-500)))}catch{}
      window.dispatchEvent(new CustomEvent("okx-alert-marker",{detail:marker}));
      return {marker,merged,duplicate:false};
    }
    const same=marks.filter(m=>m.pair===meta.pair&&normalizeMarkerTf(m.tf)===tf&&m.kind===meta.kind&&m.direction===meta.direction&&Math.abs(markerEntryPrice(m)-entryPrice)<=Math.max(tolerance,Number(m.tolerance)||0));
    const marker={id,pair:meta.pair,tf,kind:meta.kind,direction:meta.direction,price,entryPrice,ts,touches:1+same.length,label:meta.label||meta.kind,tolerance};
    marks.push(marker);
    try{localStorage.setItem(MARKER_KEY,JSON.stringify(marks.slice(-500)))}catch{}
    window.dispatchEvent(new CustomEvent("okx-alert-marker",{detail:marker}));
    return {marker,merged:false,duplicate:false};
  }
  window.OKXSignalMarkers=Object.assign({},window.OKXSignalMarkers||{},{add:recordAlertMarker});
  // Deterministic test seam: enabled only by the Node test harness, never in the app.
  if(window.__OKX_ALERTS_TEST__){
    window.__OKXAlertsTest={add:recordAlertMarker,clear:()=>localStorage.removeItem(MARKER_KEY),read:()=>JSON.parse(localStorage.getItem(MARKER_KEY)||"[]"),rsiSeries:hiddenDivergenceRsiSeries,detectHiddenDivergence,config:()=>Object.assign({},cfg)};
    return;
  }
  const COMBO_SOURCES=["volume","rsi","sma","vp"];
  const COMBO_TF_MS={"1m":60000,"5m":300000,"15m":900000,"30m":1800000,"1h":3600000,"4h":14400000,"1d":86400000};
  function observeCombo(kind,marker){
    if(!cfg.comboEnabled||!marker||!COMBO_SOURCES.includes(kind)||!cfg[kind])return;
    const pair=marker.pair,tf=String(marker.tf||cfg.alertTf||"15m").toLowerCase(),direction=marker.direction,ts=Number(marker.ts)||now();
    if(!pair||!["LONG","SHORT"].includes(direction)||!Number.isFinite(ts))return;
    const bars=Math.max(1,Math.min(5,Number(cfg.comboWindow)||1)),windowMs=(COMBO_TF_MS[tf]||900000)*bars;
    const id=[pair,tf,kind,ts,direction].join("|");
    if(!comboSignals.some(s=>s.id===id))comboSignals.push({id,pair,tf,kind,ts,direction,price:Number(marker.price)||0,entryPrice:Number(marker.entryPrice)||Number(marker.price)||0,label:marker.label||kind});
    comboSignals=comboSignals.slice(-300);
    const matching=comboSignals.filter(s=>s.pair===pair&&s.tf===tf&&(Number(cfg.comboCount)===4?s.ts===ts:Math.abs(ts-s.ts)<=windowMs));
    const byKind=new Map();
    matching.forEach(s=>{const old=byKind.get(s.kind);if(!old||Math.abs(ts-s.ts)<Math.abs(ts-old.ts))byKind.set(s.kind,s)});
    const chosen=[...byKind.values()],required=Math.max(2,Math.min(4,Number(cfg.comboCount)||2));
    if(chosen.length<required){
      if(required===4){
        const names={volume:"Volume",rsi:"RSI",sma:"SMA",vp:"Volume Profile"};
        const missing=COMBO_SOURCES.filter(source=>!byKind.has(source)).map(source=>names[source]);
        const badge=$("alertsLast");
        if(badge){badge.textContent="COMBO 4/4 • получено "+chosen.length+"/4 • ждём: "+missing.join(", ")+" • "+pair+" • "+tf;badge.className="alerts-last combo";}
      }
      return;
    }
    // Volume is a non-directional confirmation; RSI, SMA and Volume Profile must agree on direction.
    // RSI, SMA and VP are directional; all included directional signals must agree.
    const directed=chosen.filter(s=>s.kind!=="volume");
    if(!directed.length)return;
    const comboDirection=directed[0].direction;
    if(directed.some(s=>s.direction!==comboDirection)){
      if(required===4){
        const details=directed.map(s=>s.kind.toUpperCase()+":"+s.direction).join(" · ");
        const badge=$("alertsLast");
        if(badge){badge.textContent="COMBO 4/4 • сигналы есть, но направления не совпали • "+details+" • "+pair+" • "+tf;badge.className="alerts-last";}
      }
      return;
    }
    const comboTs=Math.max(...chosen.map(s=>Number(s.ts)||0));
    if(cfg.chopEnabled){
      const chop=choppiness(currentComboCandles,cfg.chopPeriod),threshold=Math.max(20,Math.min(100,Number(cfg.chopThreshold)||61.8));
      if(chop==null||chop>=threshold){
        const blockedKey="combo:"+pair+":"+tf,blockTs=comboTs;
        if(comboFilterLastAt[blockedKey]!==blockTs){
          comboFilterLastAt[blockedKey]=blockTs;
          const detail=chop==null?"недостаточно свечей":"CHOP "+chop.toFixed(1)+" ≥ "+threshold.toFixed(1);
          const note="⛔ COMBO заблокирован фильтром флета • "+detail+" • "+pair+" • "+tf;
          log("other",note);const b=$("alertsLast");if(b){b.textContent=note;b.className="alerts-last";}
        }
        return;
      }
    }
    const directionSignal=[...directed].sort((x,y)=>Math.abs(ts-x.ts)-Math.abs(ts-y.ts))[0];
    const alertKey="combo:"+pair+":"+tf+":"+comboDirection,lastAt=comboLastAt[alertKey]||0;
    if(lastAt&&(required===4?comboTs===lastAt:Math.abs(comboTs-lastAt)<=windowMs))return;
    if(!canAlert(alertKey))return;
    comboLastAt[alertKey]=comboTs;
    const kinds=chosen.map(s=>s.kind.toUpperCase());
    const message="✨ COMBO "+chosen.length+"/4 "+comboDirection+" • "+kinds.join(" + ")+" • "+pair+" • "+tf;
    recordAlertMarker({pair,tf,ts:comboTs,price:Number(directionSignal.price)||Number(marker.price)||chosen.at(-1)?.price||0,entryPrice:Number(directionSignal.entryPrice)||Number(marker.entryPrice)||Number(directionSignal.price)||Number(marker.price)||0,direction:comboDirection,label:"COMBO "+kinds.join("+"),kind:"combo"});
    log("combo",message);tone("combo");
    const badge=$("alertsLast");if(badge){badge.textContent=message;badge.className="alerts-last combo"}
  }
  function evaluateVpRsiCombo(bars,pair,tf,closed){
    const diagnostic=$("alertVpRsiDiagnostic");
    if(cfg.comboComposition!=="vpRsi"||!cfg.comboEnabled){
      if(diagnostic)diagnostic.textContent=cfg.comboEnabled?"VP + RSI · режим не выбран; выбери VP + RSI · гибкий.":"VP + RSI · комбо-алерт выключен.";
      return false;
    }
    if(diagnostic)diagnostic.textContent="VP + RSI · проверяю закрытую свечу "+pair+" · "+tf+"…";
    const wait=message=>{if(diagnostic)diagnostic.textContent="VP + RSI · ожидание: "+message+" · "+pair+" · "+tf;return false;};
    const period=Math.max(20,Math.min(300,Math.round(Number(cfg.vpPeriod)||60)));
    const profileBars=bars.slice(0,-1).slice(-period);
    if(profileBars.length<period)return wait("недостаточно истории VP "+profileBars.length+"/"+period);
    const levels=volumeProfileLevels(profileBars,cfg.vpRows);
    if(!levels)return wait("не удалось рассчитать профиль объёма");
    const rsiPeriod=Math.max(2,Math.round(Number(cfg.rsiPeriod)||14));
    const currentRsi=rsi(bars,rsiPeriod),previousRsi=rsi(bars.slice(0,-1),rsiPeriod);
    if(currentRsi==null||previousRsi==null)return wait("недостаточно истории RSI");
    let direction=null;
    if(previousRsi<=Number(cfg.rsiLow)&&currentRsi>Number(cfg.rsiLow))direction="LONG";
    else if(previousRsi>=Number(cfg.rsiHigh)&&currentRsi<Number(cfg.rsiHigh))direction="SHORT";
    if(cfg.vpRsiChopEnabled){
      const chop=choppiness(bars,cfg.chopPeriod),threshold=Math.max(20,Math.min(100,Number(cfg.chopThreshold)||61.8));
      if(chop==null||chop>=threshold)return wait(chop==null?"недостаточно свечей для CHOP":"CHOP "+chop.toFixed(1)+" ≥ "+threshold.toFixed(1));
    }
    const averageRange=atr(bars,14);
    if(!(averageRange>0))return wait("недостаточно данных для ATR(14)");
    const close=Number(closed.c),ts=Number(closed.ts);
    if(!Number.isFinite(close)||!Number.isFinite(ts))return wait("нет цены или времени закрытия свечи");
    const tolerance=Math.max(0.1,Math.min(2,Number(cfg.vpRsiAtrTolerance)||0.35));
    const candidates=[];
    for(const side of ["LONG","SHORT"]){
      const relevant=side==="LONG"?[["VAL",levels.val],["POC",levels.poc]]:[["VAH",levels.vah],["POC",levels.poc]];
      const nearest=relevant.map(([name,price])=>({name,price:Number(price),distance:Math.abs(close-Number(price))})).filter(x=>Number.isFinite(x.price)).sort((a,b)=>a.distance-b.distance)[0];
      if(nearest&&nearest.distance<=averageRange*tolerance)candidates.push({direction:side,level:nearest.name,price:nearest.price,distanceAtr:nearest.distance/averageRange});
    }
    const key=pair+"|"+tf,state=vpRsiStates[key]||(vpRsiStates[key]={rsi:[],vp:[],emitted:[]});
    const tfMs=COMBO_TF_MS[String(tf).toLowerCase()]||900000;
    if(direction&&!state.rsi.some(x=>x.ts===ts))state.rsi.push({ts,direction,previous:previousRsi,value:currentRsi});
    candidates.forEach(x=>{if(!state.vp.some(v=>v.ts===ts&&v.direction===x.direction))state.vp.push({ts,direction:x.direction,level:x.level,price:x.price,distanceAtr:x.distanceAtr});});
    const horizon=tfMs*Math.max(1,Math.min(5,Number(cfg.vpRsiWindow)||3));
    state.rsi=state.rsi.filter(x=>ts-x.ts<=horizon&&ts>=x.ts).slice(-12);
    state.vp=state.vp.filter(x=>ts-x.ts<=horizon&&ts>=x.ts).slice(-24);
    state.emitted=state.emitted.slice(-30);
    const match=state.rsi.filter(x=>!state.emitted.includes(x.ts)).map(r=>({r,level:state.vp.filter(v=>v.direction===r.direction&&Math.abs(v.ts-r.ts)<=horizon).sort((a,b)=>Math.abs(ts-a.ts)-Math.abs(ts-b.ts))[0]})).filter(x=>x.level).sort((a,b)=>Math.abs(ts-a.r.ts)-Math.abs(ts-b.r.ts))[0];
    if(match){
      state.emitted.push(match.r.ts);
      const message="✨ COMBO VP + RSI "+match.r.direction+" · RSI "+match.r.previous.toFixed(1)+" → "+match.r.value.toFixed(1)+" · рядом с "+match.level.level+" "+match.level.price.toFixed(4)+" · "+match.level.distanceAtr.toFixed(2)+" ATR · окно "+cfg.vpRsiWindow+" свечи · "+pair+" · "+tf;
      fire("combo",message,"combo-vp-rsi:"+pair+":"+tf+":"+match.r.ts,{pair,tf,ts,price:close,entryPrice:close,direction:match.r.direction,label:"COMBO VP+RSI"});
      if(diagnostic)diagnostic.textContent="Последний сигнал: "+message;
      return true;
    }
    if(direction){
      if(diagnostic)diagnostic.textContent="VP + RSI · RSI "+direction+" подтверждён ("+previousRsi.toFixed(1)+" → "+currentRsi.toFixed(1)+"), но VP пока не рядом с уровнем. Допуск ≤ "+tolerance.toFixed(2)+" ATR · "+pair+" · "+tf;
      return false;
    }
    const nearText=candidates.length?("VP рядом: "+candidates.map(x=>x.level+" "+x.direction+" ("+x.distanceAtr.toFixed(2)+" ATR)").join(", ")):("цена дальше "+tolerance.toFixed(2)+" ATR от релевантных уровней POC/VAL/VAH");
    return wait("ждём выход RSI из зон "+cfg.rsiLow+"/"+cfg.rsiHigh+"; "+nearText);
  }
  function fire(kind,text,key,marker){
    const comboSource=marker&&COMBO_SOURCES.includes(kind);
    const source=comboSource;
    // In COMBO-only mode, all enabled combo sources (including Volume Profile) are collected without standalone alerts.
    if(cfg.comboModeActive&&source){if(comboSource)observeCombo(kind,marker);return;}
    if(!canAlert(key)){
      if(source)observeCombo(kind,marker);
      return;
    }
    const markerWithZone=marker?Object.assign({},marker,{
      kind,
      zoneRadius:Number(marker.zoneRadius)||Math.max((atr(currentComboCandles,14)||0)*.75,Math.abs(Number(marker.entryPrice||marker.price)||0)*.00025)
    }):null;
    const markerResult=markerWithZone?recordAlertMarker(markerWithZone):null;
    log(kind,text);
    if(!markerResult||!markerResult.merged)tone(kind);
    const badge=$("alertsLast");if(badge){badge.textContent=text;badge.className="alerts-last "+kind}
    if(source)observeCombo(kind,marker);
  }
  function evaluate(s){
    const a=s.candles||[],live=s.liveCandle,pair=s.currentPair||"",tf=s.tf||"";
    const selected=new Set(cfg.selectedPairs||[]);
    const diagnostic=$("alertVpRsiDiagnostic");
    if(cfg.comboComposition==="vpRsi"&&cfg.comboEnabled&&diagnostic){
      if(!pair)diagnostic.textContent="VP + RSI · ожидание: не определена текущая пара графика.";
      else if(!selected.has(pair))diagnostic.textContent="VP + RSI · ожидание: "+pair+" не отмечена в парах для оповещений.";
      else if(tf!==cfg.alertTf)diagnostic.textContent="VP + RSI · ожидание: таймфрейм графика "+tf+" не совпадает с таймфреймом оповещений "+cfg.alertTf+".";
      else if(a.length<5)diagnostic.textContent="VP + RSI · ожидание: загружено только "+a.length+" свечей; нужно минимум 5.";
      else diagnostic.textContent="VP + RSI · проверка активна: "+pair+" · "+tf+"; ожидаем закрытия новой свечи.";
    }
    if(tf!==cfg.alertTf||!selected.has(pair))return;
    if(pair!==lastPair||tf!==lastTf){lastPair=pair;lastTf=tf;lastClosedTs=0;lastTouch=false}
    if(a.length<5)return;
    evaluatePair({a,live,pair,tf,updateUi:true});
  }
  function evaluatePair(o){
    const raw=o.a||[],pair=o.pair,tf=o.tf||"15m",updateUi=o.updateUi;
    if(raw.length<6)return;
    const polled=o.polled===true;
    const hist=raw;
    const live=polled?null:o.live;
    if(hist.length<5)return;
    currentComboCandles=hist;
    const st=pairState[pair]||(pairState[pair]={lastClosedTs:0,lastTouch:false});
    const closed=hist[hist.length-1];
    if(closed&&closed.ts!==st.lastClosedTs){
      st.lastClosedTs=closed.ts;
      if(cfg.volume&&hist.length>=Math.max(3,+cfg.volumePeriod||20)+1){
        const n=Math.max(2,+cfg.volumePeriod||20),base=hist.slice(0,-1).slice(-n),avg=base.reduce((z,x)=>z+(Number(x.v)||0),0)/base.length,v=Number(closed.v)||0,m=avg>0?v/avg:0;
        if(m>=Math.max(1,+cfg.volumeMult||2)){const isLong=Number(closed.c)>=Number(closed.o),dir=isLong?"🟢 BUY":"🔴 SELL",side=isLong?"LONG":"SHORT";fire("volume","⚡ VOLUME SPIKE "+dir+" • ×"+m.toFixed(1)+" • "+pair+" • "+tf,"volume:"+pair+":"+tf,{pair,tf,ts:closed.ts,price:Number(closed.c),direction:side,label:"VOLUME"});}
      }
      if(cfg.rsi){
        const n=Math.max(2,+cfg.rsiPeriod||14),rv=rsi(hist,n),prev=rsi(hist.slice(0,-1),n);
        if(rv!=null&&prev!=null){
          if(prev>=cfg.rsiLow&&rv<cfg.rsiLow)fire("rsi","📉 RSI OVERSOLD LONG • ниже "+cfg.rsiLow+" → "+rv.toFixed(1)+" • "+pair+" • "+tf,"rsi-low:"+pair+":"+tf,{pair,tf,ts:closed.ts,price:Number(closed.c),direction:"LONG",label:"RSI"});
          if(prev<=cfg.rsiHigh&&rv>cfg.rsiHigh)fire("rsi","📈 RSI OVERBOUGHT SHORT • выше "+cfg.rsiHigh+" → "+rv.toFixed(1)+" • "+pair+" • "+tf,"rsi-high:"+pair+":"+tf,{pair,tf,ts:closed.ts,price:Number(closed.c),direction:"SHORT",label:"RSI"});
        }
      }
      if(cfg.hiddenDivergenceEnabled){
        const values=hiddenDivergenceRsiSeries(hist,cfg.rsiPeriod);
        const divergence=detectHiddenDivergence(hist,values,cfg.hiddenDivergenceSwingLength,cfg.hiddenDivergenceMinRsiDelta);
        if(divergence){
          const isLong=divergence.direction==="LONG";
          const label=isLong?"HIDDEN BULLISH DIVERGENCE":"HIDDEN BEARISH DIVERGENCE";
          const fmtPrice=value=>Number(value).toFixed(8).replace(/\.?0+$/,"");
          const message=(isLong?"🟢 LONG":"🔴 SHORT")+" • "+label+
            " • цена "+fmtPrice(divergence.previousPivot.price)+" → "+fmtPrice(divergence.currentPivot.price)+
            " • RSI "+divergence.previousRsi.toFixed(1)+" → "+divergence.currentRsi.toFixed(1)+
            " (Δ "+divergence.rsiDelta.toFixed(1)+") • "+pair+" • "+tf;
          const close=Number(closed.c)||0;
          const zoneRadius=Math.max((atr(hist,14)||0)*1.25,Math.abs(close)*.00025);
          const alertKey=["hidden-divergence-alert",pair,tf,divergence.direction,divergence.previousPivot.ts,divergence.currentPivot.ts].join(":");
          fire("hidden-divergence-alert",message,alertKey,{pair,tf,ts:Number(closed.ts)||now(),price:close,entryPrice:close,zoneRadius,direction:divergence.direction,label,previousPivot:divergence.previousPivot,currentPivot:divergence.currentPivot});
        }
      }
      evaluateVpRsiCombo(hist,pair,tf,closed);
      if(cfg.comboEnabled&&Number(cfg.comboCount)===4&&cfg.sma){
        const comboSmaPeriod=Math.max(2,+cfg.smaPeriod||21),comboSma=sma(hist,comboSmaPeriod),comboSmaPrice=Number(closed.c)||0;
        if(comboSma>0&&comboSmaPrice>0){
          const comboSmaHigh=Number(closed.h)||comboSmaPrice,comboSmaLow=Number(closed.l)||comboSmaPrice,comboTol=Math.max(0,+cfg.smaTolerance||0)/100;
          const comboSmaTouched=(comboSmaLow<=comboSma&&comboSmaHigh>=comboSma)||(comboTol>0&&Math.abs(comboSmaPrice-comboSma)/comboSma<=comboTol);
          if(comboSmaTouched){
            const previousPrice=Number(hist[hist.length-2]?.c)||comboSmaPrice,previousSma=sma(hist.slice(0,-1),comboSmaPeriod)||comboSma;
            const comboSmaDirection=previousPrice<previousSma?"LONG":previousPrice>previousSma?"SHORT":comboSmaPrice>=comboSma?"LONG":"SHORT";
            observeCombo("sma",{pair,tf,ts:Number(closed.ts),price:comboSma,entryPrice:comboSmaPrice,direction:comboSmaDirection,label:"SMA"+comboSmaPeriod});
          }
        }
      }
    }
    if(cfg.vp&&(!st.lastVPTf||st.lastVPTf!==tf||st.lastVPTs!==closed.ts)){
      st.lastVPTf=tf;st.lastVPTs=closed.ts;
      const period=Math.max(20,Math.min(300,+cfg.vpPeriod||60)),profileBars=hist.slice(0,-1).slice(-period);
      if(profileBars.length>=period){
        const levels=volumeProfileLevels(profileBars,cfg.vpRows),prevClose=Number(hist[hist.length-2]?.c),close=Number(closed.c);
        if(levels&&Number.isFinite(prevClose)&&Number.isFinite(close)){
          const crossings=[];
          if(cfg.vpMode==="poc"||cfg.vpMode==="all"){
            if(prevClose<levels.poc&&close>=levels.poc)crossings.push({direction:"LONG",level:"POC",price:levels.poc});
            else if(prevClose>levels.poc&&close<=levels.poc)crossings.push({direction:"SHORT",level:"POC",price:levels.poc});
          }
          if(cfg.vpMode==="va"||cfg.vpMode==="all"){
            if(prevClose<levels.vah&&close>=levels.vah)crossings.push({direction:"LONG",level:"VAH",price:levels.vah});
            if(prevClose>levels.val&&close<=levels.val)crossings.push({direction:"SHORT",level:"VAL",price:levels.val});
          }
          crossings.forEach(c=>{
            const message=(c.direction==="LONG"?"🟢 LONG":"🔴 SHORT")+" • VP "+c.level+" crossed at "+c.price.toFixed(2)+" • close "+close.toFixed(2)+" • "+pair+" • "+tf;
            const zoneRadius=Math.max((atr(hist,14)||0)*1.25,close*.00025);
            fire("vp",message,"vp:"+pair+":"+tf+":"+c.level,{pair,tf,ts:closed.ts,price:close,entryPrice:close,zoneRadius,direction:c.direction,label:"VP "+c.level});
          });
        }
      }
    }
    if(cfg.sma){
      const n=Math.max(2,+cfg.smaPeriod||21),m=sma(hist,n);
      if(m){
        const src=live||closed,price=Number(src?.c)||0,high=Number(src?.h)||price,low=Number(src?.l)||price,tol=Math.max(0,+cfg.smaTolerance||0)/100;
        const exactTouch=price>0&&low<=m&&high>=m;
        const nearTouch=tol>0&&price>0&&Math.abs(price-m)/m<=tol;
        const touched=exactTouch||nearTouch;
        if(touched&&!st.lastTouch){
          const prevPrice=Number(hist[hist.length-2]?.c)||price;
          const prevSma=sma(hist.slice(0,-1),n)||m;
          const direction=prevPrice<prevSma?"LONG":prevPrice>prevSma?"SHORT":price>=m?"LONG":"SHORT";
          const icon=direction==="LONG"?"↑":"↓";
          const label=icon+" SMA"+n+" "+direction+" TOUCH";
          fire("sma",label+" • "+pair+" • "+tf+" • Price "+price.toFixed(2)+" / SMA "+m.toFixed(2),"sma:"+pair+":"+tf,{pair,tf,ts:Number(src?.ts)||Number(closed?.ts)||now(),price:m,entryPrice:Number(src?.c)||m,direction,label:"SMA"+n});}
        st.lastTouch=touched;
      }
    }
    if(updateUi)updateStats({pair},hist);
  }
  function updateStats(s,a){
    const m=a.length?Number(a[a.length-1].c):0,sm=cfg.sma?sma(a,Math.max(2,+cfg.smaPeriod||21)):null,rv=cfg.rsi?rsi(a,Math.max(2,+cfg.rsiPeriod||14)):null;
    if($("alertsSmaValue"))$("alertsSmaValue").textContent=sm?sm.toFixed(2):"—";
    if($("alertsRsiValue"))$("alertsRsiValue").textContent=rv!=null?rv.toFixed(1):"—";
    if($("alertsPriceValue"))$("alertsPriceValue").textContent=m?m.toFixed(2):"—";
  }
  function build(){
    if(document.getElementById("alertsPanel"))return;
    const chartPanel=document.querySelector(".grid main > .panel");
    if(!chartPanel)return;
    const layout=document.createElement("div");
    layout.id="chartAlertsLayout";
    const target=document.createElement("div");
    target.id="chartAlertsSide";
    chartPanel.parentNode.insertBefore(layout,chartPanel);
    layout.appendChild(chartPanel);
    layout.appendChild(target);
    const p=document.createElement("div");p.id="alertsPanel";p.className="panel";
    p.innerHTML='<h2>🔔 Alerts</h2>'+
      '<div class="alerts-note">⚡ Volume = всплеск объёма · 📈/📉 RSI = выход в перекупленность/перепроданность · 🟢/🔴 SMA = пересечение или касание SMA · ▥ VP = пересечение уровней профиля объёма. Каждый сигнал показывает направление, пару и таймфрейм.</div>'+
      '<div class="alerts-section"><b>⏱️ Таймфрейм оповещений</b><select id="alertTf" class="alerts-tf"><option value="1m">1m</option><option value="5m">5m</option><option value="15m">15m</option><option value="30m">30m</option><option value="1h">1h</option><option value="4h">4h</option><option value="1d">1d</option></select><div class="alerts-note">Таймфрейм оповещений независим от таймфрейма графика.</div></div><div class="alerts-section"><b>📋 Пары для оповещений</b><div class="alerts-pair-actions"><button id="alertsPairsAll">Все доступные</button><button id="alertsPairsClear">Очистить</button></div><div id="alertsPairs" class="alerts-pairs"></div><div class="alerts-note">Выбери пары. Максимум 20 одновременно.</div></div>'+
      '<div class="alerts-section"><label class="alerts-check"><input id="alertVolume" type="checkbox"><span>Volume Spike</span></label><div class="alerts-grid"><label>Период<input id="alertVolPeriod" type="number" min="2" value="'+cfg.volumePeriod+'"></label><label>Порог ×<input id="alertVolMult" type="number" min="1" step=".1" value="'+cfg.volumeMult+'"></label></div></div>'+
      '<div class="alerts-section"><label class="alerts-check"><input id="alertRsi" type="checkbox"><span>RSI</span></label><div class="alerts-grid"><label>Период<input id="alertRsiPeriod" type="number" min="2" value="'+cfg.rsiPeriod+'"></label><label>Зоны<input id="alertRsiLow" type="number" min="1" max="49" value="'+cfg.rsiLow+'"> / <input id="alertRsiHigh" type="number" min="51" max="99" value="'+cfg.rsiHigh+'"></label></div></div>'+
      '<div class="alerts-section"><label class="alerts-check"><input id="alertSma" type="checkbox"><span>SMA Touch</span></label><div class="alerts-grid"><label>Период<input id="alertSmaPeriod" type="number" min="2" value="'+cfg.smaPeriod+'"></label><label>Допуск %<input id="alertSmaTol" type="number" min="0" step=".05" value="'+cfg.smaTolerance+'"></label></div></div>'+
      '<div class="alerts-section"><label class="alerts-check"><input id="alertVP" type="checkbox"><span>Volume Profile</span></label><div class="alerts-grid"><label>История, свечей<input id="alertVPPeriod" type="number" min="20" max="300" value="'+cfg.vpPeriod+'"></label><label>Строк профиля<input id="alertVPRows" type="number" min="10" max="60" value="'+cfg.vpRows+'"></label><label>Сигнал<select id="alertVPMode"><option value="poc">Пересечение POC</option><option value="va">Пробой VAH / VAL</option><option value="all">Все уровни: POC, VAH, VAL</option></select></label></div><div class="alerts-note">Проверка только после закрытия свечи. Профиль рассчитывается по предшествующим свечам.</div></div>'+
      '<div class="alerts-section"><label class="alerts-check"><input id="alertHiddenDivergence" type="checkbox"><span>🔀 Скрытая дивергенция</span></label><div class="alerts-grid"><label>Длина swing<input id="alertHiddenDivergenceSwing" type="number" min="1" max="20" value="'+cfg.hiddenDivergenceSwingLength+'"></label><label>Мин. разница RSI<input id="alertHiddenDivergenceDelta" type="number" min="0" max="25" step=".5" value="'+cfg.hiddenDivergenceMinRsiDelta+'"></label></div><div class="alerts-note">LONG: цена — более высокий минимум, RSI — более низкий. SHORT: цена — более низкий максимум, RSI — более высокий. Сигнал только после закрытия свечей, подтверждающих второй swing. Работает независимо от RSI, Volume, COMBO и скальпинга.</div></div>'+
      '<div class="alerts-section"><label class="alerts-check"><input id="alertCombo" type="checkbox"><span>✨ Комбо-алерт</span></label><div class="alerts-grid"><label>Совпадение<select id="alertComboCount"><option value="2">2 из 4 индикаторов</option><option value="3">3 из 4 индикаторов</option><option value="4">Все 4 индикатора</option></select></label><label>Окно<select id="alertComboWindow"><option value="1">1 свеча</option><option value="2">2 свечи</option><option value="3">3 свечи</option></select></label></div><div class="alerts-note">Сигналы должны совпасть по паре, таймфрейму и окну. Volume подтверждает активность; направление LONG/SHORT задают RSI, SMA и/или Volume Profile. Направления сработавших RSI, SMA и VP должны совпадать. Можно выбрать 2, 3 или все 4 источника: Volume, RSI, SMA и Volume Profile. Для COMBO 4/4 все четыре сигнала обязаны относиться к одной и той же закрытой свече; сигналы с разных свечей не складываются. Самостоятельные алерты всех четырёх источников работают отдельно.</div><button type="button" id="comboModeToggle" class="primary" style="width:100%;margin-top:8px">✨ Включить режим COMBO</button><div id="comboModeStatus" class="alerts-note" style="margin-top:6px">Обычные алерты работают независимо.</div></div>'+
      '<div class="alerts-section"><b>Состав COMBO</b><label>Режим<select id="alertComboComposition"><option value="any">Общий режим: выбранное число из 4</option><option value="vpRsi">VP + RSI · гибкий</option></select></label><div class="alerts-grid"><label>Окно VP + RSI, свечей<input id="alertVpRsiWindow" type="number" min="1" max="5" step="1" value="'+cfg.vpRsiWindow+'"></label><label>Допуск к уровню VP, ATR<input id="alertVpRsiAtrTolerance" type="number" min=".1" max="2" step=".05" value="'+cfg.vpRsiAtrTolerance+'"></label></div><label class="alerts-check"><input id="alertVpRsiChop" type="checkbox">Фильтр CHOP для VP + RSI (по умолчанию выключен)</label><div id="alertVpRsiDiagnostic" class="alerts-note" role="status">VP + RSI: гибкий режим ожидает настройки.</div></div>'+
      '<div class="alerts-section"><label class="alerts-check"><input id="alertChopFilter" type="checkbox"><span>Фильтр флета CHOP для COMBO</span></label><div class="alerts-grid"><label>Период<input id="alertChopPeriod" type="number" min="5" max="50" step="1" value="'+cfg.chopPeriod+'"></label><label>Блокировать при CHOP ≥<input id="alertChopThreshold" type="number" min="20" max="100" step=".1" value="'+cfg.chopThreshold+'"></label></div><div class="alerts-note">Блокирует только COMBO при высоком CHOP. Отдельные индикаторные сигналы остаются доступными. Работает и на 1m: выбери 1m в таймфрейме оповещений.</div></div>'+
      '<div class="alerts-section"><div class="alerts-grid"><label>Громкость<input id="alertVolumeLevel" type="range" min="0" max="1" step=".05" value="'+cfg.volumeLevel+'"></label><label>Антиспам, сек<input id="alertCooldown" type="number" min="1" value="'+cfg.cooldown+'"></label></div><div class="alerts-actions"><button id="alertsSound" class="primary">🔊 Включить звук</button></div><div class="alerts-sound-tests"><button id="testVolume">⚡ Volume</button><button id="testRsi">📈 RSI</button><button id="testSma">〽️ SMA</button><button id="testVP">▥ VP</button><button id="testCombo">✨ Combo</button><button id="testDivergence">🔀 Дивергенция</button><button id="testAll">▶ Все сигналы</button></div><div class="alerts-note">Нажми кнопки, чтобы сравнить реальные звуки каждого сигнала.</div></div>'+
      '<div class="alerts-stats"><div><small>Price</small><b id="alertsPriceValue">—</b></div><div><small>SMA</small><b id="alertsSmaValue">—</b></div><div><small>RSI</small><b id="alertsRsiValue">—</b></div></div>'+
      '<div id="alertsLast" class="alerts-last">Ожидание сигнала…</div><div class="alerts-log-head"><b>📚 Журнал алертов · хранение 7 дней</b><button type="button" id="clearAlertsLog">Очистить</button></div><div id="alertsLog" class="alerts-log"></div>';
    target.appendChild(p);
    renderAlertLog();
    const clearHistory=$("clearAlertsLog");
    if(clearHistory)clearHistory.onclick=()=>{if(!confirm("Очистить сохранённый журнал алертов за последние 7 дней?"))return;alertLogEntries=[];saveAlertLog();renderAlertLog()};
    $("alertTf").value=cfg.alertTf||"15m";
    $("alertTf").onchange=()=>{cfg.alertTf=$("alertTf").value;pairState={};save();log("sma","Таймфрейм Alerts: "+cfg.alertTf)};
    renderPairs();
    $("alertsPairsAll").onclick=()=>{cfg.selectedPairs=markets().slice(0,20).map(x=>x.instId);save();renderPairs()};
    $("alertsPairsClear").onclick=()=>{cfg.selectedPairs=[];save();renderPairs()};
    function renderPairs(){
      const box=$("alertsPairs");if(!box)return;
      const ms=markets(),sel=new Set(cfg.selectedPairs||[]);
      box.innerHTML=ms.slice(0,60).map(m=>{const id=m.instId,short=id.replace("-USDT-SWAP","");return '<label class="alert-pair"><input type="checkbox" data-pair="'+esc(id)+'" '+(sel.has(id)?"checked":"")+'><span>'+esc(short)+'</span></label>'}).join("")||'<span class="small">Список пар появится после загрузки рынка.</span>';
      box.querySelectorAll("input[data-pair]").forEach(el=>el.onchange=()=>{let s=new Set(cfg.selectedPairs||[]);if(el.checked){if(s.size>=20){el.checked=false;return}s.add(el.dataset.pair)}else s.delete(el.dataset.pair);cfg.selectedPairs=[...s];save()});
    }
    ["alertVolume","alertRsi","alertSma"].forEach((id,i)=>{const el=$(id);el.checked=[cfg.volume,cfg.rsi,cfg.sma][i];el.onchange=()=>{if(cfg.comboCount===4&&!el.checked){el.checked=true;log("combo","Для COMBO 4/4 нельзя отключить один из четырёх индикаторов.");return;}if(i===0)cfg.volume=el.checked;if(i===1)cfg.rsi=el.checked;if(i===2)cfg.sma=el.checked;save()}});
    $("alertVP").checked=!!cfg.vp;$("alertVP").onchange=()=>{if(cfg.comboCount===4&&!$("alertVP").checked){$("alertVP").checked=true;log("combo","Для COMBO 4/4 нельзя отключить Volume Profile.");return;}cfg.vp=$("alertVP").checked;save()};$("alertVPMode").value=cfg.vpMode;
    $("alertHiddenDivergence").checked=!!cfg.hiddenDivergenceEnabled;
    $("alertHiddenDivergence").onchange=()=>{cfg.hiddenDivergenceEnabled=$("alertHiddenDivergence").checked;save()};
    const bindHiddenDivergence=(id,key,parse)=>{const el=$(id);el.onchange=()=>{cfg[key]=parse(el.value);pairState={};save()}};
    bindHiddenDivergence("alertHiddenDivergenceSwing","hiddenDivergenceSwingLength",v=>Math.max(1,Math.min(20,Math.round(+v||3))));
    bindHiddenDivergence("alertHiddenDivergenceDelta","hiddenDivergenceMinRsiDelta",v=>Math.max(0,Math.min(25,Number.isFinite(+v)?+v:2)));
    $("alertCombo").checked=!!cfg.comboEnabled;
    $("alertCombo").onchange=()=>{cfg.comboEnabled=$("alertCombo").checked;comboSignals=[];comboLastAt={};vpRsiStates={};save()};
    function renderComboComposition(){
      const flexible=cfg.comboComposition==="vpRsi";
      $("alertComboComposition").value=flexible?"vpRsi":"any";
      $("alertComboCount").disabled=flexible;
      $("alertComboWindow").disabled=flexible||Number(cfg.comboCount)===4;
      $("alertVpRsiWindow").disabled=!flexible;
      $("alertVpRsiAtrTolerance").disabled=!flexible;
      $("alertVpRsiChop").disabled=!flexible;
      $("alertVpRsiChop").checked=!!cfg.vpRsiChopEnabled;
      if(flexible){$("alertCombo").checked=!!cfg.comboEnabled;$("alertRsi").checked=!!cfg.rsi;$("alertVP").checked=!!cfg.vp;}
    }
    $("alertVpRsiChop").onchange=()=>{cfg.vpRsiChopEnabled=$("alertVpRsiChop").checked;vpRsiStates={};save()};
    $("alertComboComposition").onchange=()=>{
      cfg.comboComposition=$("alertComboComposition").value==="vpRsi"?"vpRsi":"any";
      if(cfg.comboComposition==="vpRsi"){
        cfg.comboCount=2;cfg.comboEnabled=true;cfg.rsi=true;cfg.vp=true;
        $("alertCombo").checked=true;$("alertRsi").checked=true;$("alertVP").checked=true;
        $("alertComboCount").value="2";
      }
      comboSignals=[];comboLastAt={};vpRsiStates={};save();renderComboComposition();
      const badge=$("alertsLast");if(badge){badge.textContent=cfg.comboComposition==="vpRsi"?"Включён гибкий COMBO VP + RSI":"Включён общий режим COMBO";badge.className="alerts-last combo";}
    };
    $("alertChopFilter").checked=!!cfg.chopEnabled;
    $("alertChopFilter").onchange=()=>{cfg.chopEnabled=$("alertChopFilter").checked;comboSignals=[];comboLastAt={};comboFilterLastAt={};save()};
    const comboModeButton=$("comboModeToggle"),comboModeStatus=$("comboModeStatus");
    function renderComboMode(){
      if(!comboModeButton||!comboModeStatus)return;
      comboModeButton.textContent=cfg.comboModeActive?"■ Выключить режим COMBO":"✨ Включить режим COMBO";
      comboModeButton.classList.toggle("primary",!!cfg.comboModeActive);
      comboModeButton.style.borderColor=cfg.comboModeActive?"#4b3b68":"";
      comboModeStatus.textContent=cfg.comboModeActive?"COMBO ACTIVE — отдельные Volume, RSI, SMA и VP подавлены; BOS, скальпинг и скрытая дивергенция остаются самостоятельными.":"COMBO OFF — Volume, RSI, SMA, Volume Profile и скрытая дивергенция работают независимо.";
    }
    if(cfg.comboModeActive){cfg.comboEnabled=true;$("alertCombo").checked=true;}
    comboModeButton.onclick=()=>{
      cfg.comboModeActive=!cfg.comboModeActive;
      if(cfg.comboModeActive){cfg.comboEnabled=true;$("alertCombo").checked=true;}
      comboSignals=[];comboLastAt={};save();
      try{localStorage.setItem("okx_combo_mode_active",cfg.comboModeActive?"1":"0")}catch(e){}
      window.dispatchEvent(new CustomEvent("okx-combo-mode-change",{detail:{active:cfg.comboModeActive}}));
      renderComboMode();renderAlertLog();
      const badge=$("alertsLast");if(badge){badge.textContent=cfg.comboModeActive?"COMBO ACTIVE — ожидание совпадения индикаторов":"COMBO OFF — обычные алерты включены";badge.className="alerts-last "+(cfg.comboModeActive?"combo":"");}
    };
    try{localStorage.setItem("okx_combo_mode_active",cfg.comboModeActive?"1":"0")}catch(e){}
    renderComboMode();
    $("alertComboCount").value=String(cfg.comboCount||2);
    $("alertComboWindow").value=String(cfg.comboCount===4?1:(cfg.comboWindow||1));$("alertComboWindow").disabled=Number(cfg.comboCount)===4;
    renderComboComposition();
    const bind=(id,key,parse)=>{const el=$(id);el.onchange=()=>{cfg[key]=parse(el.value);comboSignals=[];comboLastAt={};vpRsiStates={};save()}};
    bind("alertVolPeriod","volumePeriod",v=>Math.max(2,+v||20));bind("alertVolMult","volumeMult",v=>Math.max(1,+v||2));bind("alertRsiPeriod","rsiPeriod",v=>Math.max(2,+v||14));bind("alertRsiLow","rsiLow",v=>Math.min(49,Math.max(1,+v||30)));bind("alertRsiHigh","rsiHigh",v=>Math.min(99,Math.max(51,+v||70)));bind("alertSmaPeriod","smaPeriod",v=>Math.max(2,+v||21));bind("alertSmaTol","smaTolerance",v=>Math.max(0,+v||0));bind("alertVPPeriod","vpPeriod",v=>Math.max(20,Math.min(300,+v||60)));bind("alertVPRows","vpRows",v=>Math.max(10,Math.min(60,+v||30)));bind("alertVPMode","vpMode",v=>["poc","va","all"].includes(v)?v:"poc");bind("alertVpRsiWindow","vpRsiWindow",v=>Math.max(1,Math.min(5,Math.round(+v||3))));bind("alertVpRsiAtrTolerance","vpRsiAtrTolerance",v=>Math.max(.1,Math.min(2,+v||.35)));$("alertComboCount").onchange=()=>{cfg.comboCount=Math.max(2,Math.min(4,+$("alertComboCount").value||2));if(cfg.comboCount!==4)$("alertComboWindow").disabled=false;if(cfg.comboCount===4){cfg.volume=cfg.rsi=cfg.sma=cfg.vp=true;cfg.comboEnabled=true;$("alertVolume").checked=$("alertRsi").checked=$("alertSma").checked=$("alertVP").checked=true;$("alertCombo").checked=true;cfg.comboWindow=1;$("alertComboWindow").value="1";$("alertComboWindow").disabled=true;}comboSignals=[];comboLastAt={};save();const badge=$("alertsLast");if(badge&&cfg.comboCount===4){badge.textContent="COMBO 4/4 включён: Volume + RSI + SMA + Volume Profile на одной закрытой свече";badge.className="alerts-last combo";}};bind("alertComboWindow","comboWindow",v=>cfg.comboCount===4?1:Math.max(1,Math.min(3,+v||1)));bind("alertChopPeriod","chopPeriod",v=>Math.max(5,Math.min(50,+v||14)));bind("alertChopThreshold","chopThreshold",v=>Math.max(20,Math.min(100,+v||61.8)));bind("alertVolumeLevel","volumeLevel",v=>Math.min(1,Math.max(0,+v||0)));bind("alertCooldown","cooldown",v=>Math.max(1,+v||30));
    $("alertsSound").onclick=async()=>{try{await ensureAudio();cfg.sound=true;save();tone("test");$("alertsSound").textContent="🔊 Звук включён";log("sma","Звук включён")}catch{$("alertsSound").textContent="⚠️ Звук недоступен"}};
    const testSound=async(kind,label)=>{try{await ensureAudio();cfg.sound=true;save();tone(kind);log(kind,"Тест звука: "+label)}catch{}};    $("testVolume").onclick=()=>testSound("volume","Volume");    $("testRsi").onclick=()=>testSound("rsi","RSI");    $("testSma").onclick=()=>testSound("sma","SMA21");    $("testVP").onclick=()=>testSound("vp","Volume Profile");    $("testCombo").onclick=()=>testSound("combo","Combo");    $("testDivergence").onclick=()=>testSound("hidden-divergence-alert","Скрытая дивергенция");    $("testAll").onclick=async()=>{try{await ensureAudio();cfg.sound=true;save();tone("volume");setTimeout(()=>tone("rsi"),1100);setTimeout(()=>tone("sma"),2200);setTimeout(()=>tone("vp"),3300);setTimeout(()=>tone("hidden-divergence-alert"),4400);log("vp","Тест звуков: Volume → RSI → SMA21 → VP → скрытая дивергенция")}catch{}};
  }
  function injectCss(){
    if(document.getElementById("alertsCss"))return;
    const st=document.createElement("style");st.id="alertsCss";st.textContent='#chartAlertsLayout{display:grid;grid-template-columns:minmax(0,1fr) 330px;gap:12px;align-items:start}.alerts-tf{width:100%;margin-top:6px;padding:8px}.alerts-note{color:var(--m);font-size:10px;line-height:1.35;margin:-2px 0 9px}.alerts-section{padding:8px 0;border-top:1px solid #1a2530}.alerts-check{display:flex;gap:7px;align-items:center;font-weight:700;font-size:12px}.alerts-check input{width:auto}.alerts-grid{display:grid;grid-template-columns:1fr 1fr;gap:7px;margin-top:7px}.alerts-grid label{color:var(--m);font-size:10px}.alerts-grid input{width:100%;margin-top:3px;padding:7px}.alerts-grid select{width:100%;margin-top:3px;padding:7px}.alerts-grid input[type=range]{padding:0}.alerts-pair-actions{display:flex;gap:6px;margin:7px 0}.alerts-pair-actions button{flex:1;padding:6px;font-size:10px}.alerts-pairs{display:grid;grid-template-columns:repeat(3,1fr);gap:4px;max-height:150px;overflow:auto;padding:2px 0}.alert-pair{display:flex;gap:4px;align-items:center;background:#101823;border:1px solid #17212d;border-radius:6px;padding:5px;font-size:9px}.alert-pair input{width:auto}.alerts-actions{display:flex;gap:7px;margin-top:8px}.alerts-actions button{flex:1;padding:8px;font-size:11px}.alerts-sound-tests{display:grid;grid-template-columns:repeat(6,1fr);gap:6px;margin-top:7px}.alerts-sound-tests button{padding:7px 4px;font-size:10px}.alerts-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:8px}.alerts-stats>div{background:var(--p2);border:1px solid #17212d;border-radius:8px;padding:7px}.alerts-stats small{display:block;color:var(--m);font-size:9px}.alerts-stats b{display:block;margin-top:2px;font-size:11px}.alerts-last{margin-top:8px;padding:8px;border-radius:8px;background:#111923;color:var(--m);font-size:10px}.alerts-last.volume{color:var(--y);border:1px solid #4b3e15}.alerts-last.rsi{color:#55a8ff;border:1px solid #25496c}.alerts-last.sma{color:var(--g);border:1px solid #205f45}.alerts-last.combo{color:#c5a3ff;border:1px solid #4b3b68}.alerts-log{margin-top:6px;max-height:280px;overflow:auto}.alerts-log-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:10px;color:var(--m);font-size:10px}.alerts-log-head button{padding:5px 8px;font-size:10px;color:var(--m)}.alertlogrow{display:grid;grid-template-columns:8px 100px minmax(0,1fr);gap:6px;align-items:start;padding:5px 0;border-bottom:1px solid #17212d;font-size:9px}.alertlogrow b{font-size:9px;overflow-wrap:anywhere;white-space:normal}.alertdot{width:7px;height:7px;border-radius:50%;background:#8290a0}.alertdot.volume{background:#ffd166}.alertdot.rsi{background:#55a8ff}.alertdot.sma{background:#27e58a}.alertdot.vp{background:#ff9f43}.alertdot.combo{background:#c5a3ff}.alertdot.hidden-divergence-alert{background:#d6a6ff}@media(max-width:900px){#chartAlertsLayout{grid-template-columns:1fr}.alerts-grid{grid-template-columns:1fr 1fr}}';
    document.head.appendChild(st);
  }
  injectCss();build();
  setInterval(()=>{try{const s=app();if(s)evaluate(s)}catch(e){console.warn("Alerts",e)}},500);
  async function pollSelected(){
    if(pollBusy)return;
    const sel=(cfg.selectedPairs||[]).slice(0,20),tf=cfg.alertTf||"15m";
    if(!sel.length)return;
    pollBusy=true;
    try{
      const results=await Promise.allSettled(sel.map(async pair=>({pair,a:await fetchCandles(pair,tf)})));
      for(const r of results)if(r.status==="fulfilled"&&r.value.a?.length)evaluatePair({a:r.value.a,live:r.value.a[r.value.a.length-1],pair:r.value.pair,tf,polled:true,updateUi:r.value.pair===app()?.currentPair});
    }finally{pollBusy=false}
  }
  setInterval(()=>{pollSelected().catch(e=>console.warn("Alerts poll",e))},15000);
  setInterval(()=>{try{renderPairs()}catch(e){}},5000);
  window.OKXAlerts={test:()=>tone("test"),getConfig:()=>Object.assign({},cfg)};
})();
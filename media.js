const $ = id => document.getElementById(id);
const token = location.hash.slice(1);
const remotePage=location.pathname==='/join'||typeof PeerIntro!=='undefined';
const peerOptions=lookup=>({iceServers:lookup===true?[{urls:'stun:stun.l.google.com:19302'}]:[]});
const socketURL=(remotePage?'wss://':'ws://')+location.host+'/signal';

function signalSocket(hello,onmessage,onclose) {
    const socket = new WebSocket(socketURL);
    const send = msg => {
        if (socket.readyState===WebSocket.OPEN) socket.send(JSON.stringify(msg));
    };
    socket.onopen = () => send({...hello,token});
    socket.onmessage = event => onmessage(JSON.parse(event.data));
    socket.onclose = event => onclose(event.reason || 'Room disconnected');
    return {send,close:()=>socket.close()};
}

// One bidirectional connection per guest, never a second JPEG or PCM return.
function mediaPeer({outgoing,video,signal,changed,failed,host,studioReturn=false,hdRoom=false,sharedReturn=false,lookup=false,onStats,onAudio,onLocalPause,onRemotePause,onMotion,motionSource,sourceOffset,onPlayback,reference,playoutContext}) {
    const pc = new RTCPeerConnection(peerOptions(lookup));
    const incoming = new MediaStream();
    const pressure=receiverPressure();
    const policy=videoPolicy();
    const pulse=studioReturn&&typeof pulseClock==='function'?pulseClock():null;
    let returnReceiver,reportTiming,playback,returnAudio;
    let sharedClock=false,sourcePaced=false,offset=null,offsetUntil=0;
    const wantDetail=typeof detailPolicy==='function'?detailPolicy():()=>false;
    let detail=false,preference='balanced';
    let needRelief=false,peerNeedsRelief=false,level=0,backstage=!host,paused=false,tileHeight=0;
    video.srcObject = incoming;
    const queued = [];
    let work = Promise.resolve(), stopped=false, busy=false;
    let previous, timeout = setTimeout(fail,25000),fastTimer,previousDelay;
    const senders=outgoing.getTracks().map(track=>pc.addTrack(track,outgoing));
    const videoSender=senders.find(sender=>sender.track.kind==='video');
    let fan,channel,ready=false,active=false,sharedPlayer,nativeTrack=videoSender?.track,standby=false,handshake;
    const lag=()=>performance.now()<offsetUntil&&offset!==null?offset:50;
    const label='dono-stage-v1';
    function setFan(next){
        fan?.remove(channel);
        fan=next;
        if(fan&&ready)fan.add(channel,reference);
        if(!fan&&channel)channel.close();
    }
    if(host&&sharedReturn){
        channel=pc.createDataChannel(label,{ordered:true,maxRetransmits:0});
        channel.onmessage=({data})=>{
            if(stopped)return;
            if(data==='ready'&&!ready){ready=true;fan?.add(channel,reference)}
            if(data==='playing'&&fan&&ready&&!active){
                clearTimeout(handshake);
                active=true;
            }
        };
        channel.onclose=()=>{
            fan?.remove(channel);
            ready=false;
            clearTimeout(handshake);
            if(standby&&!stopped){
                active=standby=false;
                changes=changes.then(()=>videoSender.replaceTrack(nativeTrack)).catch(fail);
                applyVideo();
            }
        };
    }else if(!host&&studioReturn&&onPlayback&&typeof FusionFan!=='undefined'){
        pc.ondatachannel=({channel:c})=>{
            if(c.label!==label||sharedPlayer||stopped)return c.close();
            function start(){
                if(stopped||sharedPlayer)return;
                sharedPlayer=FusionFan.receiver(c,{incoming,video,bridge:lag,changed,playoutContext,
                    audioStats:globalThis.testFusionCooperative===true?()=>returnAudio?.getStats?.():null,notify:mode=>{
                    if(stopped)return;
                    if(mode==='standard')restoreTiming();
                    onPlayback(mode);
                }});
            }
            if(c.readyState==='open')start();else c.onopen=start;
        };
    }
    const motionPolicy=pulse&&typeof pulseMotion==='function'?pulseMotion():null;
    const makeSource=()=>!host&&motionPolicy&&videoSender?pulseSource(videoSender.track):null;
    let source=makeSource(),roomSize=1,boost=false,runningFast=false,pulsePeer=false;
    // Prefer VP8 in both Studio directions. Main had much more variable
    // playout with H.264; keep it available to peers without VP8.
    const transceiver=pc.getTransceivers().find(t=>t.sender===videoSender);
    if(transceiver?.setCodecPreferences && RTCRtpSender.getCapabilities) {
        const codecs=RTCRtpSender.getCapabilities('video')?.codecs||[];
        const preferred=c=>c.mimeType.toLowerCase()===(host||studioReturn?'video/vp8':'video/h264');
        if(codecs.some(preferred)){
            try { transceiver.setCodecPreferences([...codecs.filter(preferred),...codecs.filter(c=>!preferred(c))]); }
            catch { /* Keep browser preferences if capabilities are asymmetric. */ }
        }
    }

    function fail(){
        if (!stopped) { close(); failed(); }
    }
    const nativeTiming=()=>!playback||playback.native;
    function restoreTiming(){
        if(returnReceiver&&nativeTiming()){
            try{returnReceiver.jitterBufferTarget=85}catch{returnReceiver=null}
        }
    }
    pc.ontrack=({track,receiver})=>{
        if(!host&&studioReturn&&track.kind==='audio')returnAudio=receiver;
        // Account for the Studio mixer's local audio hop. Let WebRTC
        // manage network jitter; no extra render loop or audio buffering.
        if(!host && studioReturn && !sourcePaced && track.kind==='video' && receiver && 'jitterBufferTarget' in receiver){
            returnReceiver=receiver;
            restoreTiming();
        }
        incoming.addTrack(track);
        video.play().catch(()=>{});
        changed(incoming);
    };
    pc.onicecandidate=({candidate})=>{
        if(candidate && !stopped) signal({ice:candidate.toJSON()});
    };
    pc.onconnectionstatechange=()=>{
        if (stopped) return;
        if (pc.connectionState==='connected') {clearTimeout(timeout); applyVideo();}
        if (pc.connectionState==='failed') fail();
        if (pc.connectionState==='disconnected'){
            clearTimeout(timeout);
            timeout=setTimeout(fail,12000);
        }
    };
    async function describe() {
        const original=host ? await pc.createOffer() : await pc.createAnswer();
        try{await pc.setLocalDescription(typeof callAudio==='function'?callAudio(original):original)}
        catch{if(!stopped)await pc.setLocalDescription(original)}
        // Keep the negotiated transceiver for unsupported peers, but detach
        // Main before signaling so even the first frame isn't encoded twice.
        if(channel&&!stopped){
            standby=true;
            changes=changes.then(()=>videoSender.replaceTrack(null));
            await changes;
            if(!stopped)handshake=setTimeout(()=>channel.close(),8000);
        }
        const paced=host?!!sourceOffset&&globalThis.DonoFusion?.testReturnPacing===true:sourcePaced;
        if (!stopped) signal({description:pc.localDescription,...(!host&&studioReturn?{tileProtocol:1}:{}),...(sharedReturn?{singleEncode:true}:{}),...(pulse?{pulse:1,sourceClock:true,...(paced?{sourcePaced:true}:{})}:{})});
    }
    async function receive(data){
        if (stopped) return;
        if(data&&Object.hasOwn(data,'tileHeight')){
            if(host||!studioReturn||!hdRoom||![0,270,360,540,720].includes(data.tileHeight))return;
            tileHeight=data.tileHeight;
            return applyVideo();
        }
        if(data&&Object.hasOwn(data,'sourceOffset')){
            if(!host&&sharedClock){
                const v=data.sourceOffset;
                offset=Number.isInteger(v)&&v>=-40&&v<=150?v:null;
                offsetUntil=performance.now()+3500;
            }
            return;
        }
        if(!host&&studioReturn&&Number.isInteger(data?.pulseSeats)&&data.pulseSeats>=1&&data.pulseSeats<=10){
            hdRoom=data.hdRoom===true;
            return setRoomSize(data.pulseSeats);
        }
        if(typeof data?.paused==='boolean'){
            onRemotePause?.(data.paused);
            return;
        }
        if(typeof data?.relief==='boolean'){
            peerNeedsRelief=data.relief;
            return applyVideo();
        }
        if (data?.ice) {
            if(typeof data.ice.candidate!=='string'||/\btyp\s+relay\b/i.test(data.ice.candidate))return fail();
            if (pc.remoteDescription) await pc.addIceCandidate(data.ice);
            else if (queued.length<64) queued.push(data.ice);
            return;
        }
        const desc=data?.description;
        if (!desc || desc.type!==(host?'answer':'offer') || pc.remoteDescription) return fail();
        if(typeof desc.sdp!=='string'||/\btyp\s+relay\b/i.test(desc.sdp))return fail();
        // ontrack may fire inside setRemoteDescription, before it resolves.
        sourcePaced=!!pulse&&data.pulse===1&&data.sourceClock===true&&data.sourcePaced===true&&
            (!host||globalThis.DonoFusion?.testReturnPacing===true);
        if(!host&&studioReturn&&onPlayback&&!sourcePaced&&!data.singleEncode&&data.sourceClock===true&&typeof FusionPlayback!=='undefined'){
            playback=FusionPlayback.attach({pc,incoming,video,
                bridge:lag,
                notify:mode=>{
                    if(stopped)return;
                    if(mode==='standard')restoreTiming();
                    onPlayback(mode);
                    if(incoming.getTracks().length)changed(incoming);
                }});
        }
        await pc.setRemoteDescription(desc);
        if(stopped)return;
        pulsePeer=!!pulse&&data.pulse===1;
        sharedClock=pulsePeer&&data.sourceClock===true;
        if(host&&pulsePeer)announceRoom();
        for(const ice of queued.splice(0)) await pc.addIceCandidate(ice);
        if (!host) await describe();
    }
    // Serialize updates so an old sample cannot undo a stage change.
    let changes=Promise.resolve();
    function announceRoom(){
        signal({pulseSeats:roomSize,...(hdRoom?{hdRoom:true}:{})});
    }
    // In HD rooms 720p is already the ceiling. Start relief one tier
    // below it, otherwise the first overload signal has no effect.
    function senderTier(){
        const reduced=Math.max(level,peerNeedsRelief?1:0);
        return pulse&&hdRoom&&roomSize>2&&!backstage&&reduced?Math.max(2,reduced):reduced;
    }
    function setRoomSize(n){
        roomSize=n;
        if(host&&pulsePeer)announceRoom();
        return applyVideo();
    }
    function applyVideo(){
        changes=changes.then(async()=>{
            if(stopped || !videoSender?.track || standby || pc.connectionState!=='connected')return;
            const tier=senderTier();
            if(backstage||tier||roomSize!==1){
                boost=false;
                motionPolicy?.(null);
            }
            if(boost!==runningFast){
                if(host)onMotion?.(boost);
                else if(source&&boost)boost=await source.set(true);
                if(stopped)return;
                runningFast=boost;
            }
            const {width,height}=videoSender.track.getSettings();
            const desired=videoLimits(width,height,tier,backstage);
            // Bound aggregate camera decode as well as return encoding.
            // Backstage and individual congestion limits remain stricter.
            if(pulse&&!backstage&&(host||boost||roomSize>2)){
                const budget=pulseBudget(roomSize,tier,boost,hdRoom);
                desired.maxBitrate=budget.maxBitrate;
                desired.maxFramerate=budget.maxFramerate;
                desired.scaleResolutionDownBy=Math.max(1,(Math.min(width,height)||1080)/budget.height);
            }
            if(!host&&studioReturn&&hdRoom&&tileHeight&&!backstage){
                // Only lower the negotiated ceiling; network relief wins.
                desired.scaleResolutionDownBy=Math.max(desired.scaleResolutionDownBy,
                    (Math.min(width,height)||720)/tileHeight);
                desired.maxFramerate=Math.min(30,desired.maxFramerate);
            }
            const params=videoSender.getParameters();
            const enc=params.encodings?.[0];
            if(!enc)return;
            const next=detail&&!backstage&&!level&&!peerNeedsRelief&&roomSize===1?'maintain-resolution':'balanced';
            if(next!==preference||Object.keys(desired).some(k=>enc[k]!==desired[k])){
                Object.assign(enc,desired);
                if(next!==preference)params.degradationPreference=next;
                try{await videoSender.setParameters(params);preference=next}
                catch(error){
                    if(stopped||next===preference)throw error;
                    const retry=videoSender.getParameters();
                    Object.assign(retry.encodings[0],desired);
                    await videoSender.setParameters(retry);
                }
            }
            if(!stopped && paused===desired.active){
                paused=!desired.active;
                signal({paused});
                onLocalPause?.(paused);
            }
        }).catch(()=>{ /* Unsupported browsers retain native WebRTC adaptation. */ })
          .finally(()=>{
              // Lower sender limits first; retry a rejected device change next tick.
              if(!runningFast&&source?.fast)return source.set(false);
          });
        return changes;
    }
    // Observe only during stage startup. Keep bandwidth adaptation on its
    // original cadence: its loss thresholds count samples, not seconds.
    function trackStartup(report){
        clearInterval(fastTimer);
        reportTiming=report;
        fastTimer=null;
        previousDelay=null;
        pulse?.sample(null,null,0);
        if(!report||stopped)return;
        let remaining=20;
        const measure=async()=>{
            if(!remaining--){clearInterval(fastTimer);fastTimer=null;return}
            try{
                const id=fastTimer,stats=await pc.getStats();
                if(stopped||id!==fastTimer)return;
                const pair={};
                stats.forEach(s=>{if(s.type==='inbound-rtp'&&s.jitterBufferEmittedCount)pair[s.kind]=s});
                if(pulse){
                    const point=pulse.sample(pair.audio,pair.video,performance.now());
                    if(point)report(point.videoMs,point.audioMs,point.local);
                    return;
                }
                if(!pair.audio||!pair.video)return;
                const last=previousDelay;
                previousDelay=pair;
                const delay=k=>{
                    const s=pair[k],old=last?.[k];
                    const count=s.jitterBufferEmittedCount-(old?.jitterBufferEmittedCount||0);
                    return count>0?1000*(s.jitterBufferDelay-(old?.jitterBufferDelay||0))/count:NaN;
                };
                const v=delay('video'),a=delay('audio');
                if(Number.isFinite(v)&&Number.isFinite(a))report(v,a);
            }catch{/* Stats are optional. */}
        };
        fastTimer=setInterval(measure,500);
        measure();
    }
    // Only change this sender. A slow return must never resize the shared canvas.
    async function adapt(){
        if(stopped || busy || !videoSender || pc.connectionState!=='connected') return;
        busy=true;
        try {
            const stats=await pc.getStats();
            if(stopped)return;
            let remote,local,received,audio;
            stats.forEach(s=>{
                if(s.kind==='audio'&&s.type==='inbound-rtp'){audio=s;onAudio?.(s)}
                if(s.kind!=='video')return;
                if(s.type==='inbound-rtp')received=s;
                if(s.type==='remote-inbound-rtp')remote=s;
                if(s.type==='outbound-rtp')local=s;
            });
            sharedPlayer?.sample(audio);
            if(host&&sharedClock&&!sourcePaced&&sourceOffset){
                const value=sourceOffset();
                if(value!==null||offset!==null)signal({sourceOffset:value});
                offset=value;
            }
            if(pulse && (host?reportTiming&&!fastTimer:!sourcePaced&&nativeTiming())){
                const now=performance.now();
                const point=pulse.sample(audio,received,now,!host&&now<offsetUntil?offset:null);
                if(point && host)reportTiming(point.videoMs,point.audioMs,point.local);
                if(point && returnReceiver && returnReceiver.jitterBufferTarget!==point.target){
                    try{returnReceiver.jitterBufferTarget=point.target}catch{returnReceiver=null}
                }
            }
            if(received && !stopped){
                const next=pressure(received.framesDecoded,received.framesDropped);
                if(needRelief!==next){
                    needRelief=next;
                    signal({relief:next});
                }
                onStats?.(received,needRelief);
            }
            if(stopped)return;
            let sample=null,motionSample;
            if(remote && local && videoSender.track&&!active){
                const last=previous;
                const transport=stats.get?.(local.transportId);
                const pair=stats.get?.(transport?.selectedCandidatePairId);
                const track=videoSender.track;
                const settings=track?.getSettings();
                const motion=!backstage&&track?.enabled&&!track.muted&&settings.frameRate>=20;
                const tier=senderTier();
                const cap=videoLimits(settings?.width,settings?.height,tier,backstage);
                const roomFps=pulse&&!backstage&&roomSize>2?pulseBudget(roomSize,tier,false,hdRoom).maxFramerate:Infinity;
                const expectedFps=Math.min(settings?.frameRate,cap.maxFramerate,roomFps);
                const captured=stats.get?.(local.mediaSourceId)?.frames;
                previous={...local,packetsLost:remote.packetsLost,available:pair?.availableOutgoingBitrate,
                    motion,expectedFps,captured,studioOutput:host&&studioReturn};
                if(typeof senderSample==='function')sample=senderSample(last,previous);
                if(sample&&motionPolicy&&motion&&pulsePeer){
                    const frames=local.framesEncoded-last.framesEncoded;
                    motionSample={...sample,count:roomSize,capable:host?!!onMotion:source?.capable,
                        generation:host?(motionSource?.()??null):source,
                        fps:1000*frames/(local.timestamp-last.timestamp),
                        encodeMs:1000*(local.totalEncodeTime-last.totalEncodeTime)/frames};
                }
            }
            if(motionPolicy){
                boost=motionPolicy(motionSample);
            }
            level=policy(sample);
            detail=wantDetail(sample);
            await applyVideo();
        } catch { /* Adaptive limits are optional on older browsers. */ }
        finally {busy=false;}
    }
    const interval=setInterval(adapt,2500);
    function close(){
        stopped=true;
        clearTimeout(handshake);
        clearTimeout(timeout);
        clearInterval(interval);
        clearInterval(fastTimer);
        if(host&&runningFast)onMotion?.(false);
        playback?.stop();
        sharedPlayer?.stop();
        fan?.remove(channel);
        channel?.close();
        pc.close();
        video.srcObject=null;
    }
    if(host) work=describe().catch(fail);
    return {close,trackStartup,setRoomSize,setFan,get tileHeight(){return tileHeight},get sharedVideo(){return active},get playback(){return sharedPlayer?.state??playback?.state},get sourcePaced(){return sourcePaced},async switchAudio(track){
        const sender=senders.find(s=>s.track?.kind==='audio');
        if(!sender||stopped)throw Error('No microphone');
        await sender.replaceTrack(track);
    },async switchVideo(track){
        const replace=changes.then(async()=>{
            if(stopped)throw Error('Call ended');
            nativeTrack=track;
            if(standby)return;
            await source?.set(false);
            await videoSender.replaceTrack(track);
            source=makeSource();
            boost=runningFast=false;
            motionPolicy?.(null);previous=null;
        });
        changes=replace.catch(()=>{});
        await replace;
        return applyVideo();
    },setStaged(on){if(!host){backstage=!on;if(!on)tileHeight=0;applyVideo();}},receive:data=>{work=work.then(()=>receive(data)).catch(fail)}};
}

function stopTracks(stream) {
    stream?.getTracks().forEach(track=>track.stop());
}

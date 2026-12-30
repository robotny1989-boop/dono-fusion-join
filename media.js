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
function mediaPeer({outgoing,video,signal,changed,failed,host,lookup=false,onStats,onAudio,onLocalPause,onRemotePause}) {
    const pc = new RTCPeerConnection(peerOptions(lookup));
    const incoming = new MediaStream();
    const pressure=receiverPressure();
    const policy=videoPolicy();
    let needRelief=false,peerNeedsRelief=false,level=0,backstage=!host,paused=false;
    video.srcObject = incoming;
    const queued = [];
    let work = Promise.resolve(), stopped=false, busy=false;
    let previous, timeout = setTimeout(fail,25000);
    const senders=outgoing.getTracks().map(track=>pc.addTrack(track,outgoing));
    const videoSender=senders.find(sender=>sender.track.kind==='video');
    // This Electron build starts VP8 at very small resolutions even on loopback.
    // Prefer H.264 when supported, retaining the browser's other codecs for negotiation.
    const transceiver=pc.getTransceivers().find(t=>t.sender===videoSender);
    if(transceiver?.setCodecPreferences && RTCRtpSender.getCapabilities) {
        const codecs=RTCRtpSender.getCapabilities('video')?.codecs||[];
        const h264=c=>c.mimeType.toLowerCase()==='video/h264';
        if(codecs.some(h264)){
            try { transceiver.setCodecPreferences([...codecs.filter(h264),...codecs.filter(c=>!h264(c))]); }
            catch { /* Keep browser preferences if capabilities are asymmetric. */ }
        }
    }

    function fail(){
        if (!stopped) { close(); failed(); }
    }
    pc.ontrack=({track})=>{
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
        await pc.setLocalDescription(host ? await pc.createOffer() : await pc.createAnswer());
        if (!stopped) signal({description:pc.localDescription});
    }
    async function receive(data){
        if (stopped) return;
        if(typeof data?.paused==='boolean'){
            onRemotePause?.(data.paused);
            return;
        }
        if(typeof data?.relief==='boolean'){
            peerNeedsRelief=data.relief;
            return;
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
        await pc.setRemoteDescription(desc);
        for(const ice of queued.splice(0)) await pc.addIceCandidate(ice);
        if (!host) await describe();
    }
    // Serialize updates so an old sample cannot undo a stage change.
    let changes=Promise.resolve();
    function applyVideo(){
        changes=changes.then(async()=>{
            if(stopped || !videoSender || pc.connectionState!=='connected')return;
            const {width,height}=videoSender.track.getSettings();
            const desired=videoLimits(width,height,Math.max(level,peerNeedsRelief?1:0),backstage);
            const params=videoSender.getParameters();
            const enc=params.encodings?.[0];
            if(!enc)return;
            if(Object.keys(desired).some(k=>enc[k]!==desired[k])){
                Object.assign(enc,desired);
                await videoSender.setParameters(params);
            }
            if(!stopped && paused===desired.active){
                paused=!desired.active;
                signal({paused});
                onLocalPause?.(paused);
            }
        }).catch(()=>{ /* Unsupported browsers retain native WebRTC adaptation. */ });
        return changes;
    }
    // Only change this sender. A slow return must never resize the shared canvas.
    async function adapt(){
        if(stopped || busy || !videoSender || pc.connectionState!=='connected') return;
        busy=true;
        try {
            const stats=await pc.getStats();
            let remote,local,received;
            stats.forEach(s=>{
                if(s.kind==='audio'&&s.type==='inbound-rtp')onAudio?.(s);
                if(s.kind!=='video')return;
                if(s.type==='inbound-rtp')received=s;
                if(s.type==='remote-inbound-rtp')remote=s;
                if(s.type==='outbound-rtp')local=s;
            });
            if(received && !stopped){
                const next=pressure(received.framesDecoded,received.framesDropped);
                if(needRelief!==next){
                    needRelief=next;
                    signal({relief:next});
                }
                onStats?.(received,needRelief);
            }
            if(stopped)return;
            let sample=null;
            if(remote && local){
                const last=previous;
                previous={lost:remote.packetsLost,sent:local.packetsSent};
                if(last && previous.sent>last.sent && previous.lost>=last.lost){
                    sample={loss:(previous.lost-last.lost)/(previous.sent-last.sent),
                        rtt:remote.roundTripTime,cpu:local.qualityLimitationReason==='cpu'};
                }
            }
            level=policy(sample);
            await applyVideo();
        } catch { /* Adaptive limits are optional on older browsers. */ }
        finally {busy=false;}
    }
    const interval=setInterval(adapt,2500);
    function close(){
        stopped=true;
        clearTimeout(timeout);
        clearInterval(interval);
        pc.close();
        video.srcObject=null;
    }
    if(host) work=describe().catch(fail);
    return {close,async switchAudio(track){
        const sender=senders.find(s=>s.track?.kind==='audio');
        if(!sender||stopped)throw Error('No microphone');
        await sender.replaceTrack(track);
    },async switchVideo(track){
        await changes;
        await videoSender.replaceTrack(track);
        applyVideo();
    },setStaged(on){if(!host){backstage=!on;applyVideo();}},receive:data=>{work=work.then(()=>receive(data)).catch(fail)}};
}

function stopTracks(stream) {
    stream?.getTracks().forEach(track=>track.stop());
}

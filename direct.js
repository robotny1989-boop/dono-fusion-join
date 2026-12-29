'use strict';
// One-time, non-trickle SDP exchange for a data-only link. Media negotiation
// stays on the existing, separately approved Fusion path.
const Direct=(()=>{
    const encode=value=>btoa(JSON.stringify(value)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
    async function gather(pc){
        await pc.setLocalDescription();
        if(pc.iceGatheringState!=='complete')await new Promise(resolve=>{
            const done=()=>{clearTimeout(timer);pc.onicegatheringstatechange=null;resolve()};
            const timer=setTimeout(done,6500);
            pc.onicegatheringstatechange=()=>{if(pc.iceGatheringState==='complete')done()};
        });
        const sdp=pc.localDescription?.sdp;
        if(!sdp?.includes('a=candidate:'))throw Error('No network route');
        return sdp;
    }
    function channel(lookup,ended){
        const pc=new RTCPeerConnection(peerOptions(lookup));
        const dc=pc.createDataChannel('fusion',{negotiated:true,id:0});
        let closed=false, timer;
        function close(){
            if(closed)return;
            closed=true;clearTimeout(timer);
            dc.close();pc.close();ended();
        }
        const timeout=ms=>{clearTimeout(timer);if(ms)timer=setTimeout(close,ms)};
        pc.onconnectionstatechange=()=>{
            if(pc.connectionState==='failed')close();
            if(pc.connectionState==='disconnected')timeout(15000);
            if(pc.connectionState==='connected')timeout(0);
        };
        dc.onclose=dc.onerror=close;
        dc.onmessage=({data})=>{
            if(typeof data!=='string'||data.length>60000)return close();
            try{link.receive(JSON.parse(data))}catch{close()}
        };
        const link={pc,dc,close,timeout,send(msg){
            if(dc.readyState==='open' && dc.bufferedAmount<524288)dc.send(JSON.stringify(msg));
            else close();
        }};
        return link;
    }
    function guest(key,onmessage,finish){
        const pages=typeof PeerIntro!=='undefined';
        if(pages?!/^p1\.[a-f0-9-]{36}\.[\w-]{43}$/.test(key):!/^d2\.[\w-]{43}\.[\w-]{43}$/.test(key))throw Error('Invalid link');
        const ctl=new AbortController();
        let link,socket,timer,answered=false,closed=false;
        function close(){
            if(closed)return;
            closed=true;clearTimeout(timer);
            ctl.abort();socket?.close();link?.close();
            $('lookupRow').hidden=true;
        }
        function fail(reason){if(!closed)finish(reason)}
        const routeError='Direct connection unavailable. Ask for a new link and try address lookup or a different network.';
        function join(name){
            $('lookupRow').hidden=true;
            $('notice').textContent='Connecting directly. Your preview is still private.';
            if(pages){
                timer=setTimeout(()=>fail(routeError),32000);
                link=channel($('lookup').checked,()=>fail(routeError));
                link.receive=onmessage;
                link.dc.onopen=()=>{clearTimeout(timer);link.send({type:'join',name})};
                gather(link.pc).then(sdp=>PeerIntro.guest(key,sdp,{signal:ctl.signal}))
                    .then(sdp=>{if(!closed)return link.pc.setRemoteDescription({type:'answer',sdp})})
                    .catch(()=>fail('Could not connect. Check your connection or ask for a new link.'));
                return;
            }
            const [,route,secret]=key.split('.');
            const bytes=str=>Uint8Array.from(atob(str.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
            const body=(role,sdp)=>new TextEncoder().encode(JSON.stringify(['d2',route,role,sdp]));
            socket=new WebSocket(location.origin.replace(/^http/,'ws')+'/guest');
            timer=setTimeout(()=>fail(routeError),25000);
            socket.onopen=()=>socket.send(JSON.stringify({type:'join',key:route}));
            socket.onclose=event=>{
                if(!answered)fail(event.code===4004?'This link expired or was used. Ask for a new link.':'Unable to reach the host. Ask for a new link.');
            };
            socket.onmessage=async event=>{
                try{
                    const msg=JSON.parse(event.data);
                    if(link || msg.type!=='offer'||typeof msg.sdp!=='string'||/typ\s+relay/i.test(msg.sdp))throw Error();
                    const auth=await crypto.subtle.importKey('raw',bytes(secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
                    if(!await crypto.subtle.verify('HMAC',auth,bytes(msg.proof),body('offer',msg.sdp)))throw Error();
                    if(closed||link)return;
                    link=channel($('lookup').checked,()=>fail('Direct call ended. Ask for a new link or try another network.'));
                    link.dc.onopen=()=>{
                        clearTimeout(timer);
                        link.send({type:'join',name});
                    };
                    link.receive=onmessage;
                    await link.pc.setRemoteDescription({type:'offer',sdp:msg.sdp});
                    const sdp=await gather(link.pc);
                    if(closed)return;
                    const signature=await crypto.subtle.sign('HMAC',auth,body('answer',sdp));
                    const proof=btoa(String.fromCharCode(...new Uint8Array(signature))).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
                    socket.send(JSON.stringify({type:'answer',sdp,proof}));
                    answered=true;
                }catch{fail(routeError)}
            };
        }
        return {send(msg){
            if(msg.type==='join'){
                try{join(msg.name)}catch{fail(routeError)}
            }else link?.send(msg);
        },close};
    }
    return {guest};
})();

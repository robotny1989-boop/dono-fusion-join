'use strict';
// PeerServer wire adapter only. No PeerJS media client, TURN defaults or media calls.
const PeerIntro=(()=>{
    const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
    const b64=data=>btoa(String.fromCharCode(...new Uint8Array(data))).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
    const bytes=str=>Uint8Array.from(atob(str.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
    function valid(sdp){
        if(typeof sdp!=='string'||sdp.length>20000||!sdp.startsWith('v=0')||/\0|\btyp\s+relay\b/i.test(sdp))return false;
        const lines=sdp.split(/[\r\n]+/).filter(s=>/^m=/i.test(s.trim()));
        return lines.length===1 && /^m=application \d+ (?:UDP\/)?DTLS\/SCTP webrtc-datachannel$/i.test(lines[0]);
    }
    const importKey=secret=>crypto.subtle.importKey('raw',bytes(secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
    const body=(src,dst,id,desc)=>new TextEncoder().encode(JSON.stringify(['fusion1',src,dst,id,desc.type,desc.sdp]));
    async function send(socket,key,src,dst,connectionId,type,sdp,deadline=Infinity){
        if(!valid(sdp))throw Error('Invalid direct data description');
        const desc={type,sdp};
        const proof=b64(await crypto.subtle.sign('HMAC',key,body(src,dst,connectionId,desc)));
        if(socket.readyState!==1||Date.now()>=deadline)throw Error('Signaling closed');
        socket.send(JSON.stringify({type:type.toUpperCase(),dst,payload:{
            type:'data',connectionId,sdp:desc,metadata:{proof},label:'fusion',reliable:true,serialization:'json'
        }}));
    }
    async function verified(key,msg,dst,type){
        const p=msg?.payload;
        if(!uuid.test(msg?.src)||msg.type!==type.toUpperCase()||p?.type!=='data'||p.sdp?.type!==type||
            !uuid.test(p.connectionId)||!valid(p.sdp.sdp)||!/^[-\w]{43}$/.test(p.metadata?.proof))return false;
        return crypto.subtle.verify('HMAC',key,bytes(p.metadata.proof),body(msg.src,dst,p.connectionId,p.sdp));
    }
    function open(id,factory,onMessage,onFailure){
        const url='wss://0.peerjs.com/peerjs?key=peerjs&id='+id+'&token='+crypto.randomUUID()+'&version=1.5.5';
        const socket=factory?factory(url):new WebSocket(url);
        const pulse=setInterval(()=>{
            if(socket.readyState===1)socket.send(JSON.stringify({type:'HEARTBEAT'}));
        },5000);
        socket.onmessage=({data})=>{
            if(typeof data!=='string'||data.length>49152)return onFailure();
            let msg;
            try{msg=JSON.parse(data)}catch{return onFailure()}
            if(!msg||['ERROR','ID-TAKEN','INVALID-KEY','EXPIRE','LEAVE'].includes(msg.type))return onFailure();
            onMessage(msg).catch(onFailure);
        };
        socket.onerror=socket.onclose=onFailure;
        return {socket,stop(){
            clearInterval(pulse);
            socket.onmessage=socket.onclose=null;
            socket.onerror=()=>{};
            socket.close();
        }};
    }
    async function guest(fragment,sdp,{socket,signal,timeout=25000}={}){
        const [version,dst,secret,...extra]=fragment.split('.');
        if(version!=='p1'||extra.length||!uuid.test(dst)||!/^[-\w]{43}$/.test(secret)||!valid(sdp))throw Error('Invalid link');
        const key=await importKey(secret);
        signal?.throwIfAborted();
        const src=crypto.randomUUID(),id=crypto.randomUUID();
        return new Promise((resolve,reject)=>{
            let done=false,started=false;
            function stop(answer){
                if(done)return;
                done=true;
                signal?.removeEventListener('abort',fail);
                clearTimeout(timer);conn.stop();
                if(answer)resolve(answer);else reject(Error('Connection unavailable'));
            }
            const fail=()=>stop();
            const conn=open(src,socket,async msg=>{
                if(msg.type==='OPEN'&&!started){
                    started=true;
                    await send(conn.socket,key,src,dst,id,'offer',sdp);
                }else if(msg.src===dst && msg.payload?.connectionId===id && await verified(key,msg,src,'answer')){
                    stop(msg.payload.sdp.sdp);
                }
            },fail);
            const timer=setTimeout(fail,timeout);
            signal?.addEventListener('abort',fail,{once:true});
        });
    }
    return {guest};
})();
if(typeof module!=='undefined')module.exports=PeerIntro;

'use strict';
// Use interval deltas, not lifetime drop counts. Two bad intervals engage relief;
// five clean intervals clear it. One monitor belongs to one receiver only.
function receiverPressure(){
    let previous, bad=0, clean=0, relief=false;
    return (decoded,dropped)=>{
        if(!Number.isFinite(decoded) || !Number.isFinite(dropped))return relief;
        const last=previous;
        previous={decoded,dropped};
        if(!last || decoded<last.decoded || dropped<last.dropped){
            bad=clean=0;
            return relief=false;
        }
        const lost=dropped-last.dropped;
        const frames=decoded-last.decoded+lost;
        if(frames<8)return relief;
        bad=lost/frames>0.08?bad+1:0;
        clean=lost/frames<0.025?clean+1:0;
        if(bad>=2)relief=true;
        if(clean>=5)relief=false;
        return relief;
    };
}
// Video only. Backstage is a ceiling, never a substitute for measured network health.
const videoTiers=[
    [1080,30,6000000], [720,30,3000000], [540,24,1250000],
    [360,15,480000], [180,10,145000]
];
function videoLimits(width,height,level,backstage){
    const [short,fps,bitrate]=videoTiers[Math.min(4,Math.max(level,backstage?3:0))];
    const size=Math.min(width,height);
    return {active:level!==5, maxBitrate:bitrate, maxFramerate:fps,
        scaleResolutionDownBy:Math.max(1,(size>0?size:1080)/short)};
}
// A distant peer can have a high RTT without a growing send queue. Time
// spent encoding and waiting to send is cumulative; use only this window.
function senderSample(last,now){
    if(!last||last.id!==now.id)return null;
    const sent=now.packetsSent-last.packetsSent,lost=now.packetsLost-last.packetsLost;
    if(!(sent>0&&lost>=0))return null;
    const frames=now.framesEncoded-last.framesEncoded;
    const elapsed=now.timestamp-last.timestamp;
    const minimum=now.expectedFps ? now.expectedFps*.78 : 9;
    const captured=now.captured-last.captured;
    const fallingBehind=!Number.isFinite(captured)||frames<captured*.8;
    const encode=(now.totalEncodeTime-last.totalEncodeTime)/frames;
    // On an overloaded Studio, capture and encoding can slow together.
    // Only back off a costly full-HD return, not a static or low-rate slide.
    const costly=now.studioOutput&&now.frameHeight>=1080&&encode>=.005&&
        frames*1000>=elapsed*10&&frames*1000<elapsed*22;
    const starved=now.motion&&(fallingBehind||costly)&&elapsed>=1000&&frames>0&&frames*1000<elapsed*minimum;
    const queued=(now.totalPacketSendDelay-last.totalPacketSendDelay)/sent;
    return {loss:lost/sent,available:now.available,cpu:starved||now.qualityLimitationReason==='cpu'||(frames>=8&&encode>.035),
        queue:sent>=10&&queued>(now.available<1500000 ? .07 : .12)};
}
function detailPolicy(){
    let good=0,detail=false;
    return sample=>{
        if(!sample||!(sample.available>=3400000)||sample.cpu||sample.queue||sample.loss>=.02){
            detail=false;
            good=0;
        }else if(!detail){
            good=sample.available>=4600000?good+1:0;
            detail=good>=2;
        }
        return detail;
    };
}
function videoPolicy(){
    let level=0,poor=0,clean=0,paused=0;
    return sample=>{
        // No packets arrive for an inactive sender. Probe at 180p after 12.5s.
        if(level===5){
            if(++paused>=5){paused=0;level=4;}
            return level;
        }
        if(!sample){poor=clean=0;return level;}
        const {loss,cpu,queue}=sample;
        const congestion=loss>0.05;
        poor=congestion||cpu||queue ? poor+1:0;
        clean=!cpu && !queue && loss<0.01 ? clean+1:0;
        if(poor>=2){
            level=Math.min(congestion?5:4,level+1);
            poor=clean=0;
        }else if(clean>=5){
            level=Math.max(0,level-1);
            poor=clean=0;
        }
        return level;
    };
}
// Opus preferences describe the receive direction, not the local mic.
// The host offers for a centered voice. The guest answers for the stage mix.
function callAudio({type,sdp}){
    const stereo=type==='answer';
    const tuned=sdp.replace(/^m=audio [\s\S]*?(?=^m=|(?![\s\S]))/gm,section=>{
        const codec=section.match(/^a=rtpmap:(\d+) opus\/48000\/2[ \t]*\r?$/mi);
        if(!codec||section.startsWith('m=audio 0 '))return section;
        const fmt='a=fmtp:'+codec[1]+' ';
        const line=new RegExp('^'+fmt+'([^\\r\\n]*)','mi');
        const original=section.match(line)?.[1]||'';
        const parts=original?[original]:[];
        if(!/(?:^|;)\s*maxaveragebitrate\s*=/i.test(original))parts.push('maxaveragebitrate='+(stereo?128000:96000));
        if(stereo&&!/(?:^|;)\s*stereo\s*=/i.test(original))parts.push('stereo=1');
        const replacement=fmt+parts.join(';');
        if(line.test(section))return section.replace(line,()=>replacement);
        const nl=section.includes('\r\n')?'\r\n':'\n';
        return section.replace(codec[0],()=>codec[0].trimEnd()+nl+replacement+(codec[0].endsWith('\r')?'\r':''));
    });
    return {type,sdp:tuned};
}
// The private mix is a sum, not an average. Keep unity gain through -3 dB
// and round only peaks from overlapping sources. No audio lookahead.
function mixCurve(){
    return Float32Array.from({length:8193},(_,i)=>{
        const x=(i-4096)/256;
        const over=Math.abs(x)-.7;
        return over<=0?x:Math.sign(x)*(.7+.25*over/(.25+over));
    });
}
// Pulse: project paired queue delays one fraction of a sampling window
// ahead. Counters share a local sample time, not an RTP timestamp scale.
// This estimates queue skew, not physical loudspeaker/display latency.
function pulseClock(){
    let last,filtered,target=85;
    const clamp=(x,min,max)=>Math.max(min,Math.min(max,x));
    function snapshot(s){
        if(!s||!Number.isFinite(s.jitterBufferDelay)||s.jitterBufferDelay<0||
           !Number.isFinite(s.jitterBufferEmittedCount)||s.jitterBufferEmittedCount<0)return null;
        return {id:s.id,count:s.jitterBufferEmittedCount,delay:s.jitterBufferDelay,pts:s.estimatedPlayoutTimestamp};
    }
    function interval(s,prev){
        if(s.id!==prev.id||s.count<=prev.count||s.delay<prev.delay)return NaN;
        return (s.delay-prev.delay)*1000/(s.count-prev.count);
    }
    function reset(){filtered=undefined;return null}
    return {sample(audio,video,now,bridge){
        const a=snapshot(audio),v=snapshot(video),prev=last;
        last=a&&v&&Number.isFinite(now)?{a,v,now}:null;
        if(!prev||!last||now-prev.now<250||now-prev.now>6000)return reset();
        const audioMs=interval(a,prev.a),videoMs=interval(v,prev.v);
        if(!(audioMs<=1000&&videoMs<=1000))return reset();
        const delta=clamp(videoMs-audioMs,-160,200);
        const trend=clamp((delta-(filtered??delta))*1000/(now-prev.now),-20,20);
        filtered=(filtered??delta)*.55+delta*.45;
        const projected=filtered+trend;
        // The return includes the Studio mixer hop. Don't chase individual
        // packets or accumulate an unlimited delay when the decoder stalls.
        // Playout estimates include processing outside the jitter buffer.
        // Use only advancing, paired sender-clock estimates. Never integrate
        // a persistent offset: native WebRTC also targets A/V alignment.
        const skew=a.pts-v.pts;
        const paired=Number.isFinite(prev.a.pts)&&prev.a.pts>0&&Number.isFinite(prev.v.pts)&&prev.v.pts>0&&
            Number.isFinite(a.pts)&&Number.isFinite(v.pts)&&Math.abs(skew)<500&&a.pts>prev.a.pts&&v.pts>prev.v.pts;
        // Audio concealment and native sync can grow the sound queue long
        // after a video stall. Do not follow a conflicting stale clock hint.
        // Crossfade only when the sustained audio backlog exceeds one
        // video frame. A tiny queue reversal must not flip the servo.
        const weight=paired?clamp((filtered+65)/32,0,1):0;
        const estimate=weight?skew*weight+projected*(1-weight):projected;
        const aligned=paired&&Number.isFinite(bridge)&&bridge>=-40&&bridge<=150;
        // The relative age of audio at the source is the desired playout
        // skew. Do not apply the nominal mixer delay a second time.
        const fallback=clamp(85+(50-estimate)*.65,25,projected<0?135:105);
        const desired=aligned?fallback+weight*(clamp(85+(bridge-skew)*.65,25,135)-fallback):fallback;
        if(Math.abs(desired-target)>7)target+=Math.round(clamp(desired-target,-15,15));
        // Studio reads the decoded track before the HTML player's playout.
        return {audioMs,videoMs,target,local:clamp(Math.round(68-projected),0,100),sourceAligned:aligned&&weight>0};
    }};
}
// Per-sender ceilings, not a bandwidth guarantee. Reserve 160 kb/s per
// voice (128k stereo + overhead) before sharing the 16 Mb/s room budget.
function pulseBudget(count,level,fast=false,hdRoom=false){
    const peers=Math.max(1,count);
    const share=Math.max(0,Math.floor(16000000/peers)-160000);
    const tier=Math.max(level,peers>5&&!hdRoom?2:peers>2?1:0);
    const [height,fps,rate]=videoTiers[Math.min(4,tier)];
    const boost=fast&&peers===1&&!tier;
    return {height,active:level!==5,maxBitrate:Math.min(share,boost?9500000:rate),
        maxFramerate:boost?60:fps};
}
function pulseMotion(){
    let good=0,fast=false,generation,blocked=false;
    return sample=>{
        if(sample&&sample.generation!==generation){
            generation=sample.generation;
            good=0;fast=blocked=false;
        }
        if(fast&&sample?.fps<48)blocked=true;
        if(blocked||generation===null||!sample?.capable||sample.count!==1||!(sample.fps>=(fast?48:28))||
           !(sample.encodeMs>0&&sample.encodeMs<8)||!(sample.loss<.01)||
           !(sample.available>=(fast?9500000:11000000))||sample.cpu||sample.queue){
            good=0;fast=false;
        }else if(++good>=3)fast=true;
        return fast;
    };
}
// Only change the rate of the already-open guest camera. A photo, sample,
// or unsupported camera stays on its original track and settings.
function pulseSource(track){
    let original,capable=false,fast=false;
    try{
        original=track.getConstraints();
        capable=!!track.applyConstraints && track.getCapabilities().frameRate.max>=55 &&
            !track.getSettings?.().displaySurface;
    }catch{}
    return {get capable(){return capable},get fast(){return fast},async set(on){
        if(fast===on||!capable)return fast;
        try{
            await track.applyConstraints(on?{...original,frameRate:{ideal:60,max:60}}:original);
            fast=on;
        }catch{if(on)capable=false}
        // A failed restore is retried later, never a reason to raise sender limits.
        return on&&fast;
    }};
}
function cameraFrame(w,h,zoom){
    const even=x=>Math.max(2,Math.floor(x/2)*2);
    const scale=Math.min(1,1280/Math.max(w,h),720/Math.min(w,h));
    const sw=even(w/zoom),sh=even(h/zoom);
    return {x:Math.floor((w-sw)/4)*2,y:Math.floor((h-sh)/4)*2,
        w:sw,h:sh,width:even(w*scale),height:even(h*scale)};
}
// Guest-only opt-in. The default path never copies a frame. A single
// pending frame bounds latency; preserve capture timestamps across the crop.
function guestLens(input,mode){
    if(!mode||mode==='original')return null;
    let canvas,ctx,bytes;
    const read=new MediaStreamTrackProcessor({track:input,maxBufferSize:1}).readable.getReader();
    const track=new MediaStreamTrackGenerator({kind:'video'}),write=track.writable.getWriter();
    let closed=false;
    track.enabled=input.enabled;
    function close(){
        if(closed)return;
        closed=true;track.stop();
        read.cancel().catch(()=>{});write.abort().catch(()=>{});
    }
    (async()=>{
        while(!closed){
            const {value:f,done}=await read.read();
            if(done)break;
            let out;
            try{
                if(closed||!track.enabled)continue;
                const r=cameraFrame(f.displayWidth,f.displayHeight,mode==='close'?1.5:1);
                const v=f.visibleRect;
                if(mode==='close'&&v.width===f.displayWidth&&v.height===f.displayHeight){
                    out=new VideoFrame(f,{visibleRect:{x:v.x+r.x,y:v.y+r.y,width:r.w,height:r.h},
                        displayWidth:r.width,displayHeight:r.height});
                }else if(mode==='mono'&&['I420','NV12'].includes(f.format)){
                    const n=f.allocationSize();
                    if(bytes?.length!==n)bytes=new Uint8Array(n);
                    const planes=await f.copyTo(bytes);
                    bytes.fill(128,planes[1].offset);
                    out=new VideoFrame(bytes,{format:f.format,codedWidth:v.width,codedHeight:v.height,
                        displayWidth:r.width,displayHeight:r.height,timestamp:f.timestamp,layout:planes});
                }else{
                    if(canvas?.width!==r.width||canvas?.height!==r.height){
                        canvas=new OffscreenCanvas(r.width,r.height);
                        ctx=canvas.getContext('2d',{alpha:false,willReadFrequently:true});
                        ctx.filter=mode==='mono'?'grayscale(100%)':'none';
                    }
                    ctx.drawImage(f,r.x,r.y,r.w,r.h,0,0,r.width,r.height);
                    out=new VideoFrame(canvas,{timestamp:f.timestamp});
                }
                if(closed)break;
                await write.write(out);
            }finally{out?.close();f.close()}
        }
    })().catch(()=>{}).finally(()=>{
        if(!closed){close();input.onended?.()}
    });
    return {track,close};
}
if(typeof module!=='undefined')module.exports={cameraFrame,guestLens,receiverPressure,videoPolicy,videoLimits,senderSample,detailPolicy,callAudio,mixCurve,pulseClock,pulseBudget,pulseMotion,pulseSource};

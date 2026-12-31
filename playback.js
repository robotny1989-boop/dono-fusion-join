'use strict';
const FusionPlayback=(()=>{
    function holds(ms){
        const value=Math.max(-120,Math.min(120,ms));
        return {audio:Math.max(0,value),video:Math.max(0,-value)};
    }
    // Until sender reports arrive, estimate relative queue depths over
    // advancing intervals. Never fill holes after establishing a paired clock.
    function startup(){
        let previous;
        return (a,v,bridge,local)=>{
            const last=previous;
            previous=a&&v?{a,v}:null;
            if(!previous||!last)return null;
            function depth(s,p){
                const n=s.jitterBufferEmittedCount-p.jitterBufferEmittedCount;
                const ms=(s.jitterBufferDelay-p.jitterBufferDelay)*1000/n;
                return n>0&&ms>=0&&ms<500?ms:NaN;
            }
            const ms=depth(v,last.v)-depth(a,last.a)-bridge-local;
            return Number.isFinite(ms)?holds(Math.round(ms)):null;
        };
    }
    // Frame timestamps have their own arbitrary origin. Anchor deltas to
    // the audio clock. Consume the hold on a late wake rather than stacking it.
    function frameClock(){
        let base,last,prevOffset;
        return (stamp,now,hold)=>{
            if(!Number.isFinite(stamp))return hold;
            const offset=now-stamp;
            if(last==null||stamp<=last||stamp-last>500||Math.abs(offset-base)>250)base=offset;
            else if((prevOffset-base)*(offset-base)>0)base+=Math.max(-10,Math.min(2,(offset-base)*.12));
            last=stamp;
            prevOffset=offset;
            return Math.max(0,Math.min(120,hold+base-offset));
        };
    }
    // Both estimates are in the sender's time domain. A positive difference
    // means sound is ahead. Never subtract unrelated raw RTP timestamps.
    function timing(){
        let last,hold=0,history=[];
        function reset(){last=null;history=[];hold=0;return null}
        function sample(a,v,bridge,now,local=0,audioCount,videoCount){
            if(![a,v,bridge,now,local].every(Number.isFinite)||a<=0||v<=0||
                Math.abs(a-v)>500||bridge< -40||bridge>150)return reset();
            const prev=last;
            // Browsers can extrapolate both timestamps across a frozen
            // decoder. Require real media progress before steering again.
            if(prev&&(audioCount<=prev.audioCount||videoCount<=prev.videoCount))return reset();
            if(prev&&(now<=prev.now||now-prev.now>1000||a<=prev.a||v<=prev.v||
                Math.abs(a-prev.a-(now-prev.now))>350||Math.abs(v-prev.v-(now-prev.now))>350))reset();
            const fresh=!last;
            last={a,v,now,audioCount,videoCount};
            if(fresh)return null;
            history.push(a-v-bridge-local);
            if(history.length>3)history.shift();
            const sorted=history.slice().sort((x,y)=>x-y);
            const target=Math.max(-120,Math.min(120,sorted[Math.floor(sorted.length/2)]));
            // Absolute targets, never an integrator: native jitter queues also move.
            hold+=Math.max(-12,Math.min(12,target-hold));
            if(history.length===1)hold=target;
            return holds(hold);
        }
        return {sample,reset};
    }
    // Keep at most 120 ms at 60 fps plus the frame being written. A late
    // timer paints only the newest due frame, never a burst of old frames.
    function frameQueue(write,fail,{now=()=>performance.now(),wall=now,later=setTimeout,cancel=clearTimeout,observe}={}){
        const frames=[];
        let timer=null,watch=null,writing=false,closed=false;
        async function pump(){
            timer=null;
            if(closed||writing||!frames.length)return;
            const time=now();
            const at=wall();
            if(observe&&frames[0].due<=time)observe(frames[0].wait,at-frames[0].at);
            while(frames.length&&at-frames[0].at>120)frames.shift().frame.close();
            if(!frames.length)return;
            while(frames.length>1&&frames[1].due<=time)frames.shift().frame.close();
            if(frames[0].due>time){
                timer=later(pump,Math.ceil(frames[0].due-time));
                return;
            }
            const {frame,at:entered}=frames.shift();
            writing=true;
            watch=later(()=>{if(!closed)fail()},Math.max(0,120-(at-entered)));
            try{await write(frame)}catch{if(!closed)fail()}
            finally{cancel(watch);watch=null;frame.close();writing=false}
            if(!closed)pump();
        }
        return {push(frame,delay){
            if(closed){frame.close();return}
            const time=now();
            const due=time+Math.min(116,Math.max(0,delay));
            while(frames.length&&frames.at(-1).due>=due)frames.pop().frame.close();
            if(!frames.length&&timer!==null){cancel(timer);timer=null}
            if(frames.length>=9)frames.shift().frame.close();
            frames.push({frame,due,wait:due-time,at:wall()});
            if(timer!==null&&frames[0].due<=time){cancel(timer);timer=null}
            if(timer===null&&!writing)pump();
        },stop(){
            closed=true;
            if(timer!==null)cancel(timer);
            if(watch!==null)cancel(watch);
            while(frames.length)frames.shift().frame.close();
        }};
    }
    // Keep the received audio track on the selected player. Advance video
    // against that receiver's playout timestamps without republishing audio.
    function health(){
        let presented,quiet,lastSignal;
        return (now,progress,input,output)=>{
            if(progress||presented==null)presented=now;
            // Missing packets during speech and a muted receiver are distinct
            // from legitimate silence. Short gaps must not hide a dead track.
            if(output||now-lastSignal>1250)quiet=null;
            if(input){
                lastSignal=now;
                if(!output)quiet??=now;
            }
            return now-presented<=1500&&(!input||quiet==null||now-quiet<=1250);
        };
    }
    function attach({video,incoming,pc,bridge,notify}){
        const clock=timing(),warm=startup(),remaining=frameClock();
        const healthy=health();
        let rendered,generated,paired=false;
        let reader,writer,track,queue,timer,waiting=false,closed=false;
        let mode='standard',target,lastMatch,lastFrame,firstPoll,early;
        function switchTo(stream){
            video.srcObject=stream;
            notify(mode);
        }
        function dispose(){
            queue?.stop();
            reader?.cancel().catch(()=>{});
            writer?.abort().catch(()=>{});
            track?.stop();
        }
        function restore(){
            if(closed)return;
            closed=true;
            clearInterval(timer);
            const wasActive=generated&&video.srcObject===generated;
            mode='standard';
            dispose();
            if(wasActive)switchTo(incoming);
            else notify(mode);
        }
        async function start(){
            track=new MediaStreamTrackGenerator({kind:'video'});
            writer=track.writable.getWriter();
            reader=new MediaStreamTrackProcessor({track:incoming.getVideoTracks()[0],maxBufferSize:2}).readable.getReader();
            generated=new MediaStream([track,...incoming.getAudioTracks()]);
            queue=frameQueue(async frame=>{
                await writer.write(frame);
                if(closed)return;
                lastFrame=performance.now();
                if(video.srcObject!==generated){
                    switchTo(generated);
                    rendered=video.getVideoPlaybackQuality().totalVideoFrames;
                }
            },restore);
            while(!closed){
                const {value,done}=await reader.read();
                if(done)return restore();
                queue.push(value,remaining(value.timestamp/1000,performance.now(),target.video));
            }
        }
        async function poll(){
            const now=performance.now();
            if(closed)return;
            if(!paired&&now-firstPoll>12000)return restore();
            if(generated&&(now-lastMatch>1250||now-lastFrame>1500))return restore();
            if(generated&&video.srcObject===generated){
                const counts=video.getVideoPlaybackQuality();
                const shown=counts.totalVideoFrames-counts.droppedVideoFrames;
                const progress=shown>rendered&&!video.paused&&video.readyState>=2;
                rendered=shown;
                const audio=generated.getAudioTracks()[0];
                if(!healthy(now,progress,audio.readyState==='live',!audio.muted)||audio.readyState!=='live'||!audio.enabled)return restore();
                if(progress&&paired&&mode!=='precision'){
                    mode='precision';notify(mode);
                }
            }
            if(waiting||!incoming.getAudioTracks().length||!incoming.getVideoTracks().length)return;
            firstPoll??=now;
            waiting=true;
            try{
                const stats=await pc.getStats();
                if(closed)return;
                const pts={};
                stats.forEach(s=>{
                    if(s.type==='inbound-rtp'&&s.jitterBufferEmittedCount>0)pts[s.kind]=s;
                });
                const local=0,lag=bridge();
                let next=clock.sample(pts.audio?.estimatedPlayoutTimestamp,pts.video?.estimatedPlayoutTimestamp,lag,now,local,
                    pts.audio?.jitterBufferEmittedCount,pts.video?.jitterBufferEmittedCount);
                if(next)paired=true;
                else if(!paired)next=warm(pts.audio,pts.video,lag,local);
                if(!next){early=null;return}
                lastMatch=now;
                // No second audio sink. If video cannot catch up even with
                // zero hold, hand control back to native synchronization.
                if(paired&&next.audio>30)early??=now;
                else early=null;
                if(early!=null&&now-early>=1250)return restore();
                target={audio:0,video:next.video};
                if(!generated){
                    lastFrame=now;
                    start().catch(restore);
                }
            }catch{restore()}finally{waiting=false}
        }
        if([globalThis.MediaStreamTrackGenerator,globalThis.MediaStreamTrackProcessor,
            pc.getStats,video?.getVideoPlaybackQuality].every(f=>typeof f==='function')){
            mode='starting';
            timer=setInterval(poll,250);
        }
        else closed=true;
        notify(mode);
        return {get native(){return closed},get state(){return {mode,...(mode==='precision'?target:{})}},
            stop(){if(!closed){closed=true;clearInterval(timer);dispose()}}};
    }
    return {timing,frameQueue,frameClock,startup,health,attach};
})();
if(typeof module!=='undefined')module.exports=FusionPlayback;

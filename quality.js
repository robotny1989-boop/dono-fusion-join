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
    [1080,30,4500000], [720,30,2300000], [540,24,1250000],
    [360,15,480000], [180,10,145000]
];
function videoLimits(width,height,level,backstage){
    const [short,fps,bitrate]=videoTiers[Math.min(4,Math.max(level,backstage?3:0))];
    const size=Math.min(width,height);
    return {active:level!==5, maxBitrate:bitrate, maxFramerate:fps,
        scaleResolutionDownBy:Math.max(1,(size>0?size:1080)/short)};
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
        const {loss,rtt,cpu}=sample;
        const congestion=loss>0.05 || rtt>0.45;
        poor=congestion||cpu ? poor+1:0;
        clean=!cpu && loss<0.01 && rtt<0.20 ? clean+1:0;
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
if(typeof module!=='undefined')module.exports={receiverPressure,videoPolicy,videoLimits};

'use strict';
let stream, peer, room, sampleTimer, finished=false, request=0, isSample=false;
let admitted=false, staged=false, muted=false, studio=false;
let playbackBlocked=false;
const enabled={audio:true,video:true};
// Ask for a centered voice at the call clock rate, including on mid-call
// swaps. These are preferences: never reject other supported microphones.
function voiceInput(device){
    return {echoCancellation:true,noiseSuppression:true,sampleRate:{ideal:48000},
        channelCount:{ideal:1},...device};
}
const profile=document.createElement('div');
profile.innerHTML='<input hidden id="profileFile" type="file" accept="image/png,image/jpeg,image/webp"><div class="buttons"><canvas id="face" width="64" height="64" hidden></canvas><button id="choosePhoto">Choose profile photo</button><button id="clearPhoto" hidden>Remove</button></div><small id="photoHint" role="status">Optional · Use instead of your camera during this call.</small>';
$('refreshDevices').after(profile);
const swap=document.createElement('button');
swap.id='photoSwitch';swap.hidden=true;
$('toggles').after(swap);
let portrait,photoStream,ticker,photoBusy=false;
let lens,look;
if(globalThis.testFusionCooperative===true&&typeof MediaStreamTrackProcessor==='function'&&
    typeof MediaStreamTrackGenerator==='function'&&typeof OffscreenCanvas==='function'&&typeof VideoFrame==='function'){
    const choices=document.createElement('label');
    choices.innerHTML='My camera framing<select><option value="original">Original</option><option value="close">Close-up</option><option value="mono">Black &amp; white</option></select>';
    look=choices.querySelector('select');
    profile.before(choices);
    look.onchange=()=>{
        if(!stream||photoStream||photoBusy||finished||$('setup').hidden)return;
        try{
            const next=guestLens(stream.getVideoTracks()[0],look.value);
            lens?.close();lens=next;
            $('self').srcObject=sourceStream();
        }catch{
            $('notice').textContent='Camera effect unavailable. Previous framing kept.';
            look.value=look.dataset.last||'original';
        }
        look.dataset.last=look.value;
    };
}
function sourceStream(){
    const track=photoStream?.getVideoTracks()[0]||lens?.track;
    return track?new MediaStream([...stream.getAudioTracks(),track]):stream;
}
function photoControls(){
    if(admitted)refreshSignal();
    if(look)look.disabled=!!photoStream||photoBusy;
    swap.hidden=!portrait||!stream||finished;
    swap.textContent=photoStream?'Return to camera':'Use profile photo';
    $('video').hidden=!!photoStream;
    $('face').hidden=$('clearPhoto').hidden=!portrait;
    $('clearPhoto').disabled=!!photoStream||photoBusy;
    $('choosePhoto').disabled=photoBusy;
    $('choosePhoto').textContent=portrait?'Change photo':'Choose profile photo';
}
$('choosePhoto').onclick=()=>$('profileFile').click();
$('clearPhoto').onclick=()=>{
    portrait=null;photoControls();
    $('photoHint').textContent='Photo removed.';
};
$('profileFile').onchange=async e=>{
    const file=e.target.files[0];e.target.value='';
    if(!file||photoBusy)return;
    try{
        if(file.size>10485760||!['image/png','image/jpeg','image/webp'].includes(file.type))throw Error();
        const image=await createImageBitmap(file);
        const c=document.createElement('canvas');c.width=c.height=720;
        const ctx=c.getContext('2d'),size=Math.min(image.width,image.height);
        ctx.fillStyle='#101923';ctx.fillRect(0,0,720,720);
        ctx.save();ctx.beginPath();ctx.arc(360,360,192,0,2*Math.PI);ctx.clip();
        ctx.drawImage(image,(image.width-size)/2,(image.height-size)/2,size,size,168,168,384,384);
        ctx.restore();image.close();
        if(finished||photoBusy)return;
        if(photoStream){
            pendingPhoto=c;
            $('face').getContext('2d').drawImage(c,168,168,384,384,0,0,64,64);
            $('photoHint').textContent='Preview only. Apply to replace the current photo.';
            applyPhoto.hidden=false;
            return;
        }
        portrait=c;
        $('face').getContext('2d').drawImage(c,168,168,384,384,0,0,64,64);
        $('photoHint').textContent='Ready · Switch anytime with Use profile photo.';
        photoControls();
    }catch{$('photoHint').textContent='Choose a valid JPG, PNG or WebP up to 10 MB.'}
};
let pendingPhoto;
const applyPhoto=document.createElement('button');
applyPhoto.textContent='Apply new photo';applyPhoto.hidden=true;profile.append(applyPhoto);
applyPhoto.onclick=()=>{
    if(!pendingPhoto||!photoStream||photoBusy)return;
    portrait.getContext('2d').drawImage(pendingPhoto,0,0);
    pendingPhoto=null;applyPhoto.hidden=true;
    $('photoHint').textContent='Photo updated.';
};
function endPhoto(){
    if(pendingPhoto){
        pendingPhoto=null;applyPhoto.hidden=true;
        $('face').getContext('2d').drawImage(portrait,168,168,384,384,0,0,64,64);
        $('photoHint').textContent='New photo discarded.';
    }
    clearInterval(ticker);stopTracks(photoStream);photoStream=null;
}
swap.onclick=async()=>{
    if(changingInput||photoBusy||!stream||!portrait)return;
    const camera=stream.getVideoTracks()[0],original=stream;
    photoBusy=swap.disabled=true;photoControls();
    let next;
    try{
        if(!photoStream)next=portrait.captureStream(2);
        if(peer)await peer.switchVideo(next?next.getVideoTracks()[0]:lens?.track||camera);
        if(finished||original!==stream){stopTracks(next);return}
        endPhoto();
        photoStream=next;
        camera.enabled=!next;
        if(lens)lens.track.enabled=!next;
        enabled.video=!next;
        $('video').textContent='Camera off';
        $('video').setAttribute('aria-pressed','false');
        $('self').srcObject=sourceStream();
        $('source').textContent=next?'Profile photo':isSample?'Test feed · Silent':'You';
        if(next){
            const refresh=()=>portrait.getContext('2d').drawImage(portrait,0,0,1,1,0,0,1,1);
            refresh();ticker=setInterval(refresh,1000);
        }
    }catch{stopTracks(next);if(!finished)$('notice').textContent='Could not switch video. Try again.'}
    finally{photoBusy=swap.disabled=false;photoControls()}
};

function synthetic(){
    const canvas=document.createElement('canvas');
    canvas.width=1280;canvas.height=720;
    const ctx=canvas.getContext('2d');
    const colors=[['#225978','#90e1e5'],['#654580','#dcb8fa'],['#205e55','#99e6c1'],['#8d4c40','#ffbe99']];
    const name=$('name').value.trim()||'Guest';
    const [dark,light]=colors[name.charCodeAt(0)%colors.length];
    const bg=ctx.createLinearGradient(0,0,1280,720);
    bg.addColorStop(0,dark);bg.addColorStop(1,'#111727');
    function paint(){
        const t=performance.now()/1100;
        ctx.fillStyle=bg;ctx.fillRect(0,0,1280,720);
        for(let i=0;i<3;i++){
            ctx.beginPath();ctx.fillStyle=light+'16';
            ctx.moveTo(0,720);
            for(let x=0;x<=1280;x+=8)ctx.lineTo(x,455+i*71+75*Math.cos(x/220+t+i));
            ctx.lineTo(1280,720);ctx.fill();
        }
        ctx.beginPath();ctx.arc(640,320,122,0,Math.PI*2);ctx.fillStyle=light;ctx.fill();
        ctx.fillStyle='#102134';ctx.font='bold 96px Segoe UI';ctx.textAlign='center';
        ctx.fillText(name.split(/\s+/).slice(0,2).map(n=>[...n][0]).join('').toUpperCase(),640,354,208);
        ctx.font='600 23px Segoe UI';ctx.fillStyle='#ffffffbf';ctx.fillText('TEST FEED',640,510);
    }
    paint();
    sampleTimer=setInterval(paint,80);
    return canvas.captureStream(12);
}
function release(){
    clearInterval(sampleTimer);
    if(photoStream)enabled.video=true;
    endPhoto();swap.hidden=true;
    lens?.close();lens=null;
    stopTracks(stream);stream=null;
    $('self').srcObject=null;
    $('toggles').hidden=true;
    $('source').hidden=true;
    $('off').hidden=false;
    $('join').disabled=true;
    $('stopPreview').hidden=true;
}
const outputPanel=document.createElement('div');
outputPanel.innerHTML='<label for="speaker">Headphones or speakers</label><select id="speaker"><option value="">System default</option></select><div class="buttons"><button id="testOutput">Test sound</button><button id="moreOutputs">Find device</button></div><small role="status" id="outputHint"></small>';
$('audio').after(outputPanel);
const speaker=$('speaker'),playerOutput=$('return'),outputHint=$('outputHint');
let selectedOutput='',switching=false;
const canRoute=typeof playerOutput.setSinkId==='function';
speaker.disabled=!canRoute;
$('moreOutputs').hidden=!canRoute||!navigator.mediaDevices?.selectAudioOutput;
function listOutputs(all){
    if(!canRoute){outputHint.textContent='Change output in your system sound settings.';return}
    if(switching)return;
    speaker.length=1;
    for(const d of all){
        if(d.kind==='audiooutput'&&d.deviceId&&d.deviceId!=='default')
            speaker.add(new Option(d.label||'Output '+speaker.length,d.deviceId));
    }
    speaker.value=selectedOutput;
    if(speaker.selectedIndex<0){
        speaker.add(new Option('Previous output unavailable',selectedOutput));
        speaker.value=selectedOutput;
        outputHint.textContent='Headphones disconnected? Choose another output.';
    }else outputHint.textContent=speaker.length===1?'Allow microphone access to see more devices.':'';
}
async function chooseOutput(id){
    if(switching)return;
    switching=speaker.disabled=true;
    $('testOutput').disabled=$('moreOutputs').disabled=true;
    try{
        await playerOutput.setSinkId(id);
        selectedOutput=id;
        outputHint.textContent='Output selected.';
    }catch{
        outputHint.textContent='Could not switch. Check device permissions or choose another output.';
    }finally{
        speaker.value=selectedOutput;
        switching=speaker.disabled=false;
        $('testOutput').disabled=$('moreOutputs').disabled=false;
    }
}
speaker.onchange=()=>chooseOutput(speaker.value);
$('moreOutputs').onclick=async()=>{
    try{
        const d=await navigator.mediaDevices.selectAudioOutput();
        if(!Array.from(speaker.options).some(o=>o.value===d.deviceId))
            speaker.add(new Option(d.label||'Selected headphones',d.deviceId));
        await chooseOutput(d.deviceId);
    }catch{outputHint.textContent='Output unchanged.'}
};
$('testOutput').onclick=async()=>{
    let ctx,probe;
    $('testOutput').disabled=true;
    try{
        ctx=new AudioContext();
        const dest=ctx.createMediaStreamDestination();
        probe=new Audio();probe.srcObject=dest.stream;
        if(selectedOutput)await probe.setSinkId(selectedOutput);
        await ctx.resume();await probe.play();
        const osc=ctx.createOscillator(),level=ctx.createGain(),now=ctx.currentTime;
        osc.connect(level).connect(dest);
        level.gain.setValueAtTime(0,now);
        level.gain.linearRampToValueAtTime(.09,now+.04);
        level.gain.linearRampToValueAtTime(0,now+.55);
        osc.start();osc.stop(now+.56);
        await new Promise(ok=>setTimeout(ok,800));
        outputHint.textContent='Test finished. No sound? Try another output.';
    }catch{outputHint.textContent='Test unavailable. Check your sound settings.'}
    finally{
        if(probe){probe.pause();stopTracks(probe.srcObject);probe.srcObject=null}
        ctx?.close().catch(()=>{});
        $('testOutput').disabled=switching;
    }
};
let scan=0,previewRequested=false;
async function devices(){
    const pass=++scan;
    let all;
    try { all=await navigator.mediaDevices.enumerateDevices(); }
    catch { $('deviceHint').textContent='Could not list devices. Check site permissions, then refresh devices.';return; }
    if(pass!==scan || finished)return;
    listOutputs(all);
    for(const [id,kind] of [['camera','videoinput'],['audio','audioinput']]){
        const select=$(id),old=select.value;
        const current=!isSample && stream?.getTracks().find(t=>kind===t.kind+'input')?.getSettings().deviceId;
        select.length=1;
        for(const device of all.filter(d=>d.kind===kind && d.deviceId && d.deviceId!=='default')){
            select.add(new Option(device.label||'Device '+select.length,device.deviceId));
        }
        select.value=old||current||'';
        if(select.selectedIndex<0)select.selectedIndex=0;
    }
    const available=$('camera').length>1 && $('audio').length>1;
    $('deviceHint').textContent=available?'Choose your inputs below. Changing one updates your private preview.':
        'Allow camera and microphone access to see your devices. If blocked, check site permissions and refresh.';
    $('devices').textContent=available?'Preview camera & mic':'Allow & preview camera and mic';
    $('devices').hidden=!!stream&&!isSample;
}
$('refreshDevices').onclick=devices;
navigator.mediaDevices?.addEventListener?.('devicechange',devices);
async function preview(sample){
    const id=++request;
    previewRequested=!sample;
    scan++;
    release();
    isSample=sample;
    $('stopPreview').hidden=false;
    try {
        const result=sample?synthetic():await navigator.mediaDevices.getUserMedia({
            video:{width:{ideal:1920},height:{ideal:1080},frameRate:{ideal:30,max:30},
                ...($('camera').value?{deviceId:{exact:$('camera').value}}:{})},
            audio:voiceInput($('audio').value?{deviceId:{exact:$('audio').value}}:{})
        });
        if(finished || request!==id)return stopTracks(result);
        for(const track of result.getTracks())if(!sample)track.enabled=enabled[track.kind];
        stream=result;
        lens=guestLens(result.getVideoTracks()[0],look?.value);
        $('self').srcObject=sourceStream();
        photoControls();
        $('source').textContent=sample?'Test feed · Silent':'You';
        $('off').hidden=true;
        $('toggles').hidden=sample;
        $('mic').textContent=enabled.audio?'Mute mic':'Unmute mic';
        $('video').textContent=enabled.video?'Camera off':'Camera on';
        $('source').hidden=false;
        $('join').disabled=false;
        $('notice').textContent='Only you can see this. The host gets your feed after you ask to join and they approve.';
        if(!sample) devices().catch(()=>{});
        stream.getTracks().forEach(track=>track.onended=()=>{
            if(stream!==result)return;
            if($('setup').hidden)return finish('A device disconnected. Ask for a new link to choose your devices.');
            release();
            devices();
            $('notice').textContent='Device disconnected. Choose another camera or mic to preview again.';
        });
    } catch (error) {
        if(request!==id || finished)return;
        release();
        $('stopPreview').hidden=true;
        $('devices').hidden=false;
        await devices();
        if(request!==id || finished)return;
        $('notice').textContent=error.name==='NotAllowedError'?
            'Allow the camera and microphone in your browser’s site settings, then preview again.':
            'Camera or mic unavailable. Choose a different device, or close other apps using it and retry.';
    }
}
$('stopPreview').onclick=()=>{request++;previewRequested=false;release();$('devices').hidden=false;$('notice').textContent='Preview stopped. Your devices are off.'};
$('sample').onclick=()=>{$('devices').hidden=false;preview(true)};
$('devices').onclick=()=>preview(false);
const settings=document.createElement('details');
settings.id='guestSettings';settings.innerHTML='<summary>Devices &amp; profile photo</summary><small id="switchHint" role="status"></small>';
const selectedInputs={};
let changingInput=false;
for(const select of [$('camera'),$('audio')])select.onchange=async()=>{
    if($('setup').hidden){
        if(!admitted||changingInput||photoBusy||finished||isSample)return;
        const video=select.id==='camera',kind=video?'video':'audio';
        const old=stream.getTracks().find(t=>t.kind===kind);
        const deviceId=select.value?{deviceId:{exact:select.value}}:{};
        changingInput=true;
        $('camera').disabled=$('audio').disabled=swap.disabled=$('mic').disabled=$('video').disabled=true;
        $('switchHint').textContent='Switching…';
        let fresh,nextLens;
        try{
            const input=await navigator.mediaDevices.getUserMedia(video?
                {video:{...deviceId,width:{ideal:1920},height:{ideal:1080},frameRate:{ideal:30,max:30}}}:
                {audio:voiceInput(deviceId)});
            fresh=input.getTracks()[0];
            if(finished)throw Error();
            fresh.enabled=enabled[kind]&&!(video&&photoStream);
            if(!video)await peer.switchAudio(fresh);
            else {
                nextLens=guestLens(fresh,look?.value);
                if(!photoStream)await peer.switchVideo(nextLens?.track||fresh);
            }
            if(finished)throw Error();
            if(video){lens?.close();lens=nextLens;nextLens=null}
            fresh.onended=old.onended;old.onended=null;
            stream.removeTrack(old);stream.addTrack(fresh);old.stop();
            selectedInputs[select.id]=select.value;
            $('self').srcObject=sourceStream();
            $('switchHint').textContent=video&&photoStream?'Camera ready. Photo stays on.':'Device changed.';
        }catch{
            nextLens?.close();fresh?.stop();select.value=selectedInputs[select.id];
            $('switchHint').textContent='Cannot switch. Previous device kept.';
        }finally{
            changingInput=false;
            $('camera').disabled=$('audio').disabled=swap.disabled=$('mic').disabled=$('video').disabled=false;
        }
        return;
    }
    if(previewRequested&&!finished&&!$('setup').hidden)preview(false);
};
for(const [id,kind,on,off] of [['mic','audio','Mute mic','Unmute mic'],['video','video','Camera off','Camera on']]){
    $(id).onclick=()=>{
        const track=stream?.getTracks().find(t=>t.kind===kind);
        if(!track)return;
        track.enabled=!track.enabled;
        if(kind==='video'&&lens)lens.track.enabled=track.enabled;
        enabled[kind]=track.enabled;
        $(id).textContent=track.enabled?on:off;
        $(id).setAttribute('aria-pressed',String(!track.enabled));
        if(admitted)refreshSignal();
    };
}
$('join').onclick=()=>{
    if(!$('name').value.trim()){
        $('notice').textContent='Enter a display name first.';
        $('name').focus();return;
    }
    $('return').muted=false;
    $('name').disabled=true;
    settings.append(profile);
    if(!isSample)for(const id of ['camera','audio']){
        selectedInputs[id]=$(id).value;
        $(id).disabled=true;
        settings.append(document.querySelector('label[for="'+id+'"]'),$(id));
    }
    settings.append(outputPanel,$('refreshDevices'));
    $('callBar').append(settings);
    $('setup').hidden=$('join').hidden=true;
    $('leave').hidden=false;
    $('status').textContent='Requesting…';
    room.send({type:'join',token,name:$('name').value.trim()});
};
const narrow=matchMedia('(max-width: 1000px)');
function panel(kind,open){
    const chat=kind==='chat';
    if(open&&narrow.matches){
        settings.open=false;
        panel(chat?'mix':'chat',false);
    }
    $(chat?'roomChat':'personalMix').hidden=!open;
    $(kind+'Toggle').setAttribute('aria-expanded',String(open));
    if(chat&&open){
        tabs(pane);
        const feed=$('room'+pane);
        feed.scrollTop=feed.scrollHeight;
    }
}
settings.ontoggle=()=>{
    if(settings.open&&narrow.matches){panel('chat',false);panel('mix',false)}
};
narrow.onchange=()=>{
    if(narrow.matches){panel('chat',false);panel('mix',false)}
};
for(const kind of ['mix','chat']){
    const button=$(kind+'Toggle');
    button.onclick=()=>panel(kind,button.getAttribute('aria-expanded')!=='true');
    $(kind+'Close').onclick=()=>{panel(kind,false);button.focus()};
}
document.addEventListener('keydown',e=>{
    if(e.key!=='Escape')return;
    if(settings.open)settings.open=false;
    else if(!$('personalMix').hidden)$('mixClose').click();
    else if(!$('roomChat').hidden)$('chatClose').click();
});
let lastAudible=100;
function master(){
    const value=Number($('masterLevel').value);
    if(value)lastAudible=value;
    $('masterValue').textContent=value+'%';
    playerOutput.volume=value/100;
    reportPlayer();
}
$('masterLevel').oninput=master;
const levels=[100,100,100,100];
let mixMode='',mixTimer;
function queueLevels(){
    // Limit slider traffic on the existing authenticated connection.
    if(mixTimer||!mixMode)return;
    mixTimer=setTimeout(()=>{
        mixTimer=null;
        if(admitted&&!finished)room.send({type:'signal',data:{mixLevels:levels.slice()}});
    },65);
}
function drawChannels(mode){
    if(!admitted||finished||!['combined','groups'].includes(mode))return;
    mixMode=mode;
    const group=$('mixChannels');
    group.replaceChildren();
    const combined=mode==='combined';
    const names=[combined?'Studio mix':'Host mic','Other guests','Shared desktop','Studio media'];
    names.forEach((name,index)=>{
        if(combined&&index>1)return;
        const label=document.createElement('label'),value=document.createElement('output'),slider=document.createElement('input');
        slider.type='range';slider.min=0;slider.max=100;
        label.htmlFor=slider.id=['mixMic','mixGuests','mixScreen','mixMedia'][index];
        label.append(name,value);
        slider.value=combined&&!index?Math.min(levels[0],levels[2],levels[3]):levels[index];
        value.textContent=slider.value+'%';
        slider.oninput=()=>{
            levels[index]=Number(slider.value);
            if(combined&&!index)levels[2]=levels[3]=levels[0];
            value.textContent=slider.value+'%';
            queueLevels();
        };
        group.append(label,slider);
    });
}
$('mixReset').onclick=()=>{
    $('masterLevel').value=100;master();
    levels.fill(100);drawChannels(mixMode);queueLevels();
};
function refreshSignal(){
    if(finished||!admitted)return;
    const mic=isSample?'Sample':muted?'Host muted':enabled.audio?'On':'Muted';
    const cam=photoStream?'Photo':isSample?'Sample':enabled.video?'On':'Off';
    $('micState').textContent=mic;
    $('camState').textContent=cam;
    $('myName').textContent=$('name').value+' · You';
    $('status').textContent=(staged?'On stage':'Backstage')+(muted?' · Host muted you':'');
    $('status').classList.toggle('onstage',staged);
    $('notice').textContent=(staged?(studio?'May be live or recorded.':'Rehearsal only.'):'Not on stage. Host has preview access.')+' Mic: '+mic+' · Camera: '+cam;
}
const unread={Private:0,Public:0};
let pane='Private';
function tabs(next){
    pane=next;if(!$('roomChat').hidden)unread[pane]=0;
    const count=unread.Private+unread.Public;
    $('chatToggle').textContent=count?'Chat · '+count:'Chat';
    for(const key of Object.keys(unread)){
        const button=$('room'+key+'Tab'),feed=$('room'+key);
        if(!button)continue;
        button.textContent=(key==='Private'?'Private chat':'Multi-Chat')+(unread[key]?' · '+unread[key]:'');
        button.setAttribute('aria-pressed',String(pane===key));
        feed.hidden=pane!==key;
    }
    $('roomForm').hidden=pane==='Public';
    $('roomInfo').textContent=pane==='Public'?'Audience messages · read only':'Only the host and approved guests';
}
if($('roomChat')){
    for(const key of Object.keys(unread))$('room'+key+'Tab').onclick=()=>{
        tabs(key);const feed=$('room'+key);feed.scrollTop=feed.scrollHeight;
    };
    $('roomForm').onsubmit=e=>{
        e.preventDefault();
        const input=$('roomInput'),text=input.value.trim();
        if(finished||!admitted||!text||pane!=='Private')return;
        room.send({type:'privateChat',text});input.value='';
    };
}
function message(msg){
    if(finished)return;
    if(msg.type==='chatWait')$('roomInfo').textContent='Not sent. Please slow down and try again.';
    if(msg.type==='roomChat'&&admitted&&$('roomChat')){
        const key=msg.scope==='public'?'Public':'Private',feed=$('room'+key);
        const line=document.createElement('div'),name=document.createElement('b');
        name.textContent=(key==='Public'?msg.platform+' · '+msg.sender:msg.role==='host'?'Host':msg.sender+' · Guest')+' ';
        line.append(name,document.createTextNode(msg.text));feed.append(line);
        if(feed.childElementCount>120)feed.firstChild.remove();
        if(pane===key&&!$('roomChat').hidden)feed.scrollTop=feed.scrollHeight;
        else {unread[key]++;tabs(pane)}
        return;
    }
    if(msg.type==='preview'){
        studio=msg.studio===true;
        if(studio){
            document.querySelector('.mode').textContent='Studio guest';
            document.querySelector('#remote .label').textContent='Guest call';
            $('privacy').hidden=false;
            $('privacy').textContent='After approval the host can see and hear you and may put you on a live broadcast or recording. Direct calls may reveal your IP to the host. Join only if you trust them.';
        }
        $('devices').disabled=$('sample').disabled=false;
        devices().catch(()=>{});
    }
    if(msg.type==='waiting'){
        $('status').textContent='Waiting for approval';
        $('notice').textContent='The host sees your name only. Your preview is still private.';
    }
    if(msg.type==='admitted'){
        admitted=true;
        $('camera').disabled=$('audio').disabled=false;
        canReport=msg.listenStatus===true;
        reportPlayer();
        document.body.classList.add('inCall');
        $('callBar').hidden=false;
        $('callBar').prepend($('toggles'),swap);
        $('chatToggle').hidden=!msg.chat;
        if(msg.chat)panel('chat',!narrow.matches);
        $('title').textContent=studio?'Studio program':'Rehearsal room';
        $('remote').hidden=false;
        $('listen').hidden=false;
        $('views').classList.add('connected');
        // Release gate: retain native playback outside the isolated test fixture.
        const testPlayback=location.hostname==='127.0.0.1'&&globalThis.testFusionPlayback===true;
        if(!testPlayback)playbackMode='native';
        peer=mediaPeer({host:false,studioReturn:studio,lookup:remotePage && $('lookup').checked,outgoing:sourceStream(),video:$('return'),onAudio:checkAudio,
            onPlayback:testPlayback?mode=>{playbackMode=mode;reportPlayer()}:null,
            signal:data=>room.send({type:'signal',data}),
            onLocalPause:paused=>{$('uploadPause').hidden=!paused;},
            onRemotePause:paused=>{
                $('return').style.visibility=paused?'hidden':'visible';
                $('downloadPause').hidden=!paused;
            },
            changed:()=>{const player=$('return');
                player.play().then(reportPlayer,error=>{
                    if(error.name==='AbortError')return;
                    if(!player.muted){
                        playbackBlocked=true;
                        player.muted=true;
                        player.play().catch(()=>{});
                        reportPlayer();
                        $('listen').focus({preventScroll:true});
                    }
                });
            },failed:()=>finish('Connection failed. Ask for a new link and try another network.')});
    }
    if(msg.type==='signal'){
        if(msg.data?.mixMode!==undefined)drawChannels(msg.data.mixMode);
        else peer?.receive(msg.data);
    }
    if(msg.type==='stage'){
        staged=msg.on;
        peer?.setStaged(staged);
        $('selfToggle').hidden=!staged;
        $('local').hidden=staged;
        $('selfToggle').textContent='Show my preview';
    }
    if(msg.type==='mute')muted=msg.on;
    if(admitted&&['admitted','mute','stage'].includes(msg.type))refreshSignal();
}
$('selfToggle').onclick=()=>{
    $('local').hidden=!$('local').hidden;
    $('selfToggle').textContent=$('local').hidden?'Show my preview':'Hide my preview';
};
let canReport=false,lastStatus,lastReport=0,lastEnergy=0,lastPackets=0,signalState='waiting',playbackMode='native',lastMode;
function reportPlayer(){
    const video=$('return');
    const hearing=playbackBlocked?'blocked':video.muted||!video.volume?'muted':!video.srcObject?'waiting':video.paused?'blocked':signalState;
    if(hearing!==lastStatus||!canReport){
        $('heard').textContent=({blocked:'Blocked',muted:'Muted',waiting:'Waiting',active:'Receiving',quiet:'Quiet'})[hearing];
        $('listen').textContent=hearing==='blocked'?'Enable stage audio':video.muted?'Turn on stage audio':!video.volume?'Restore volume':'Mute stage audio';
        $('listen').classList.toggle('attention',hearing==='blocked'||hearing==='muted');
    }
    if(canReport&&!finished&&(hearing!==lastStatus||lastMode!==playbackMode||Date.now()-lastReport>5000)){
        lastReport=Date.now();
        room.send({type:'signal',data:{hearing,mixer:1,...(studio&&playbackMode!=='native'?{playback:playbackMode}:{})}});
        lastMode=playbackMode;
        lastStatus=hearing;
    }
}
function checkAudio(stats){
    signalState=stats.packetsReceived<=lastPackets?'waiting':stats.totalAudioEnergy>lastEnergy+.000001?'active':'quiet';
    lastEnergy=stats.totalAudioEnergy||0;lastPackets=stats.packetsReceived;
    reportPlayer();
}
$('listen').onclick=()=>{
    const video=$('return');
    video.muted=!!video.volume&&!playbackBlocked&&!video.muted&&!video.paused;
    if(!video.volume){$('masterLevel').value=lastAudible;master()}
    playbackBlocked=false;
    video.play().then(reportPlayer,()=>{playbackBlocked=true;reportPlayer()});
};
function finish(reason){
    if(finished)return;
    finished=true;
    admitted=false;
    clearTimeout(mixTimer);
    document.body.classList.remove('inCall');
    $('callBar').hidden=$('personalMix').hidden=true;
    $('myName').textContent='';
    $('status').classList.remove('onstage');
    $('title').textContent='Guest green room';
    $('selfToggle').hidden=true;
    if($('roomChat')){$('roomChat').hidden=true;$('roomPrivate').replaceChildren();$('roomPublic').replaceChildren();$('roomInput').value=''}
    peer?.close();room?.close();release();
    $('remote').hidden=true;
    $('local').hidden=false;
    $('uploadPause').hidden=$('downloadPause').hidden=$('selfToggle').hidden=true;
    $('setup').hidden=$('join').hidden=$('leave').hidden=$('listen').hidden=true;
    outputPanel.hidden=true;
    settings.hidden=true;
    $('views').classList.remove('connected');
    $('status').textContent='Disconnected';
    $('notice').textContent=reason;
    $('off').querySelector('strong').textContent='You are offline';
    $('off').querySelector('small').textContent='Your camera and mic are off.';
}
$('leave').onclick=()=>finish('You left the room. Ask for a new invite to join again.');
window.addEventListener('pagehide',()=>finish('Left'));
if(remotePage){
    try{
        room=Direct.guest(token,message,finish);
        const localTest=location.hostname==='127.0.0.1'&&typeof PeerIntro==='undefined';
        $('lookupRow').hidden=localTest;
        $('lookup').checked=!localTest;
        message({type:'preview',studio:true});
        if(typeof PeerIntro!=='undefined')$('privacy').textContent+=' GitHub serves this page. PeerJS handles network setup only. No media relay.';
    }catch{
        finish('Ask the host to send you a private guest link.');
        if(!token){
            $('off').querySelector('strong').textContent='Dono Fusion';
            $('off').querySelector('small').textContent='Open the full invitation from your host to join.';
            $('status').textContent='Invite required';
        }
    }
}else if(!token)finish('Missing invitation. Ask the host for a new link.');
else {
    $('devices').disabled=$('sample').disabled=true;
    room=signalSocket({type:'preview'},message,finish);
}

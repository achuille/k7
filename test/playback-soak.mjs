// Offline integration run. Exercise four full queues with synthetic test tones.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {MusicSession} from '../dist/session.js';
import {QUEUE_LIMIT} from '../dist/collections.js';

globalThis.fetch=async()=>{throw Error('Network access is not part of this test')};
function tone(seconds){
  return execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration='+seconds,
    '-ac','2','-f','wav','pipe:1']);
}
const lengths=[0.6,0.72,0.8,1,1.12];
const audio=lengths.map(tone),short=tone(0.2);

class Transport extends EventEmitter {
  state={status:'ready'};
  sent=0;
  subscribe(player){player.subscribe(this);}
  setSpeaking(){}
  prepareAudioPacket(packet){this.payload=packet;}
  dispatchAudio(){
    if(this.payload?.length>3)this.sent++;
    this.payload=null;
    return true;
  }
  destroy(){this.state={status:'destroyed'};}
}

async function run(room){
  const voice=new Transport();
  const s=new MusicSession(voice,String(room),()=>{});
  const started=[],failed=[];
  let expectedFrames=0,expectedRetries=0;
  const entries=Array.from({length:QUEUE_LIMIT},(_,i)=>{
    const index=(i+room)%lengths.length,duration=lengths[index];
    const fail=i%10===0,cut=i%10===5;
    let attempts=0;
    expectedFrames+=Math.round(duration*50);
    if(fail||cut)expectedRetries++;
    return {name:String(i),duration,openSource(){
      attempts++;
      if(attempts===1&&fail)throw Error('injected start failure');
      return Readable.from([attempts===1&&cut?short:audio[index]]);
    }};
  });
  const done=Promise.withResolvers();
  s.player.on('playing',(_before,{resource})=>{
    started.push(resource.metadata.name);
    if(started.length%50===0)console.log('Room',room,'started',started.length);
  });
  s.changed=()=>{
    if(!s.current&&!s.queue.length)done.resolve();
    if(!s.current&&s.queue[0]?.batch?.held)done.reject(Error('unexpected held entries'));
  };
  const timeout=setTimeout(()=>done.reject(Error('queue stalled')),300000);
  try{
    assert.ok(s.enqueueMany(entries,name=>failed.push(name)));
    await done.promise;
    assert.deepEqual(failed,[]);
    assert.deepEqual(started,entries.map(t=>t.name));
    assert.equal(s.stats.finished,QUEUE_LIMIT);
    assert.equal(s.stats.recovered,expectedRetries);
    assert.equal(voice.sent,expectedFrames);
    console.log('Room',room,'finished',s.stats.finished,'recovered',s.stats.recovered,'Opus frames',voice.sent);
  }finally{
    s.close();
    clearTimeout(timeout);
  }
}

await Promise.all([0,1,2,3].map(async room=>{
  await delay(room*60);
  await run(room);
}));

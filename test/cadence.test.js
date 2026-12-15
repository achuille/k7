import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { createAudioPlayer, createAudioResource, StreamType, AudioPlayerStatus } from '@discordjs/voice';

test('a late audio tick does not send buffered frames in a burst', {timeout:4000}, async t=>{
  const player=createAudioPlayer();
  t.after(()=>player.stop(true));
  const arrivals=[];
  player.subscribe({ state:{status:'ready'},dispatchAudio(){},setSpeaking(){},
    prepareAudioPacket(){
      arrivals.push(performance.now());
      if(arrivals.length===12) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,180);
    }
  });
  const end=once(player,AudioPlayerStatus.Idle,{signal:t.signal});
  player.play(createAudioResource(Readable.from(Array(50).fill(Buffer.from([0xf8,0xff,0xfe]))),
    {inputType:StreamType.Opus,silencePaddingFrames:0}));
  await end;
  assert.equal(arrivals.length,50);
  assert.ok(arrivals[20]-arrivals[12]>=125,'Eight frames should occupy about 160 ms');
});

test('the first payload leaves in the same clock tick as preparation', {timeout:3000}, async t=>{
  const player=createAudioPlayer();
  t.after(()=>player.stop(true));
  const order=[];
  player.subscribe({state:{status:'ready'},setSpeaking(){},
    prepareAudioPacket(){
      order.push('prepare');
      queueMicrotask(()=>order.push('next'));
    },
    dispatchAudio(){order.push('dispatch');}
  });
  const end=once(player,AudioPlayerStatus.Idle,{signal:t.signal});
  player.play(createAudioResource(Readable.from([Buffer.from([0xf8,0xff,0xfe])]),
    {inputType:StreamType.Opus,silencePaddingFrames:0}));
  await end;
  assert.deepEqual(order.slice(0,3),['prepare','dispatch','next']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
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

test('a manual pause sends its five silent packets then stops ticking until resume',{timeout:3000},async t=>{
  const player=createAudioPlayer(), quiet=Promise.withResolvers(), audio=[];
  t.after(()=>player.stop(true));
  let dispatches=0, silence=0;
  player.subscribe({state:{status:'ready'},setSpeaking(){},
    prepareAudioPacket(packet){
      if(packet.length===3)silence++;
      else audio.push(packet[1]);
    },
    dispatchAudio(){
      dispatches++;
      if(dispatches===1)player.pause();
      if(silence===5)quiet.resolve(dispatches);
    }
  });
  const input=Array.from({length:8},(_,n)=>Buffer.from([0xf8,n]));
  const end=once(player,'idle',{signal:t.signal});
  player.play(createAudioResource(Readable.from(input),{inputType:StreamType.Opus,silencePaddingFrames:0}));
  const parked=await quiet.promise;
  await delay(100);
  assert.equal(dispatches,parked);
  assert.equal(silence,5);
  assert.ok(player.unpause());
  await end;
  assert.deepEqual(audio,input.map(p=>p[1]));
});

test('repeated short stalls do not slow playback or bunch subsequent packets', {timeout: 6500}, async t => {
  const player = createAudioPlayer();
  t.after(() => player.stop(true));
  const arrivals = [];
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const packets = Array.from({length: 192}, (_, i) => Buffer.from([0xf8, i]));
  const sent = [];
  player.subscribe({
    state: {status: 'ready'}, setSpeaking() {},
    prepareAudioPacket(packet) { sent.push(packet); },
    dispatchAudio() {
      if (sent.length === arrivals.length) return;
      arrivals.push(performance.now());
      if (arrivals.length % 24 === 6) {
        const delay = arrivals.length % 48 === 6 ? 48 : 36;
        queueMicrotask(() => Atomics.wait(pause, 0, 0, delay));
      }
    }
  });
  const end = once(player, AudioPlayerStatus.Idle, {signal: t.signal});
  player.play(createAudioResource(Readable.from(packets), {inputType: StreamType.Opus, silencePaddingFrames: 0}));
  await end;
  assert.deepEqual(sent, packets);
  assert.equal(arrivals.length, packets.length);
  const drift = arrivals.at(-1) - arrivals[0] - (packets.length - 1) * 20;
  const shortest = Math.min(...arrivals.slice(1).map((at, i) => at - arrivals[i]));
  t.diagnostic(`drift ${drift.toFixed(1)} ms, shortest gap ${shortest.toFixed(1)} ms`);
  assert.ok(Math.abs(drift) < 50);
  assert.ok(shortest >= 14);
});

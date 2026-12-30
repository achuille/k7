import test from 'node:test';
import assert from 'node:assert/strict';
import {levelFrames} from '../dist/level.js';
import {samples,FRAME_BYTES,mixFrame} from '../dist/mixer.js';
import {execFileSync} from 'node:child_process';

function tone(amplitude,count=100){
  return Array.from({length:count},()=>{
    const frame=Buffer.alloc(FRAME_BYTES), pcm=samples(frame);
    for (let i=0;i<960;i++) pcm[2*i]=pcm[2*i+1]=Math.round(amplitude*32767*Math.sin(i*Math.PI/24));
    return frame;
  });
}
function loudness(frames){
  const result=execFileSync('ffmpeg',['-hide_banner','-f','s16le','-ar','48000','-ac','2','-i','pipe:0','-af','ebur128=peak=true:metadata=1,ametadata=print:file=-','-f','null','-'],{input:Buffer.concat(frames),stdio:['pipe','pipe','ignore']}).toString();
  return Number([...result.matchAll(/lavfi.r128.I=([-\d.]+)/g)].at(-1)[1]);
}
test('quiet and loud masters converge without altering length, pitch or stereo',async()=>{
  for (const amplitude of [0.07,0.70]){
    const input=tone(amplitude,103);
    const out=(await Array.fromAsync(levelFrames(input))).map(mixFrame);
    const measured=loudness(out);
    console.log('1 kHz input/output LUFS',loudness(input),measured);
    assert.ok(Math.abs(measured+16)<0.6);
    assert.equal(out.length,input.length);
    const pcm=samples(out[0]);
    assert.equal(pcm.filter((x,i)=>i%2===0&&x>0&&pcm[i-2]<=0).length,20);
    for(let i=0;i<pcm.length;i+=2) assert.equal(pcm[i],pcm[i+1]);
  }
});
test('silence stays silent, gain is per track, peaks never wrap, last short block survives',async()=>{
  const data=[...tone(0,20),...tone(.05,20),...tone(1,1)];
  const out=await Array.fromAsync(levelFrames(data));
  assert.equal(out.length,41);
  assert.ok(out[0].equals(data[0]));
  const peak=samples(out.at(-1));
  assert.ok(peak[24]>26500 && peak[24]<32767 && peak[72]<-26500);
  assert.deepEqual((await Array.fromAsync(levelFrames(tone(.05,20))))[0],out[20]);
});

test('owned decoder frames and borrowed PCM level identically, even with an odd byte offset',async()=>{
  const original=[...tone(.05,20),...tone(.95,21)];
  const copy=original.map((frame,i)=>i%2 ? Buffer.from(frame) : Buffer.concat([Buffer.alloc(1),frame]).subarray(1));
  const reference=await Array.fromAsync(levelFrames(original));
  assert.deepEqual(original,copy);
  const resource={};
  const output=await Array.fromAsync(levelFrames(copy,resource));
  assert.ok(resource.complete);
  assert.equal(output[1],copy[1]);
  assert.deepEqual(output,reference);
});

test('either stereo channel can drive the gain without bleeding into the other',async()=>{
  const left=[...tone(.05,20),...tone(.95,21)];
  const right=left.map(frame=>{
    const copy=Buffer.from(frame), a=samples(frame), b=samples(copy);
    for(let i=0;i<a.length;i+=2)a[i+1]=b[i]=0;
    return copy;
  });
  const a=samples(Buffer.concat(await Array.fromAsync(levelFrames(left))));
  const b=samples(Buffer.concat(await Array.fromAsync(levelFrames(right))));
  assert.ok(a.some(value=>value!==0));
  assert.ok(a.every((value,i)=>i%2 ? value===0 && b[i]===a[i-1] : b[i]===0));
});

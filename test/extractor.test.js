import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,stat,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {once,getEventListeners} from 'node:events';
import {subscribe,unsubscribe} from 'node:diagnostics_channel';
import {PublicAudio} from '../dist/external.js';
import {run} from '../dist/metadata.js';

const alive = pid=>{
  try { process.kill(pid,0); return true; }
  catch (error) { assert.equal(error.code,'ESRCH'); return false; }
};

test('fallback replay respects the selected format size even when metadata arrives late',{skip:process.platform==='win32'},async t=>{
  const folder=await mkdtemp(join(tmpdir(),'k7-replay-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const file=join(folder,'extractor');
  await writeFile(file,`#!${process.execPath}
const args=process.argv, size=Number(args.at(-1).split('=').at(-1));
if(!args[args.indexOf('--print')+1].includes('filesize'))process.exit(1);
process.stdout.write('signal',()=>console.error('K7'+JSON.stringify({title:'Signal',duration:180,filesize:size})));
`,{mode:0o700});
  const player=new PublicAudio(file);
  for(const size of [6,12,12*1024*1024]){
    const url='https://www.youtube.com/watch?v='+String(size).padStart(11,'0');
    let details;
    const audio=player.openResolved(url,t.signal,data=>{details=data});
    assert.equal(Buffer.concat(await Array.fromAsync(audio)).toString(),'signal');
    assert.equal(details.filesize,size);
    assert.equal(player.replays.has(url),size===6);
  }
});

test('metadata subprocesses release their signal and stop even if SIGTERM is ignored',{timeout:5000,skip:process.platform==='win32'},async t=>{
  const controller=new AbortController(),{signal}=controller;
  const echo=await run(process.execPath,['-e','process.stdin.pipe(process.stdout)'],{signal,input:Buffer.from('cover')});
  assert.equal(echo.stdout,'cover');
  assert.equal(getEventListeners(signal,'abort').length,0);
  const launches=[];
  const watch=({process})=>launches.push(process);
  subscribe('child_process',watch);
  t.after(()=>{unsubscribe('child_process',watch);controller.abort();});
  const job=run(process.execPath,['-e',`
    process.on('SIGTERM',()=>{});
    process.stdout.write('ready');
    setTimeout(()=>process.exit(2),3000);
  `],{signal});
  const [child]=launches;
  await once(child.stdout,'data',{signal:t.signal});
  const reason=new DOMException('Stopped','AbortError');
  controller.abort(reason);
  await assert.rejects(job,e=>e===reason);
  assert.equal(child.signalCode,'SIGKILL');
  assert.equal(alive(child.pid),false);
  assert.equal(getEventListeners(signal,'abort').length,0);
  await assert.rejects(run(process.execPath,['--version'],{signal}),e=>e===reason);
  assert.equal(launches.length,1);
});

for (const mode of ['stop','abandon']) {
  test('a stalled extractor and its working folder are released on '+mode,{timeout:5000,skip:process.platform==='win32'},async t=>{
    const folder=await mkdtemp(join(tmpdir(),'k7-extractor-test-'));
    const file=join(folder,'extractor');
    const controller=new AbortController();
    let pid;
    t.after(async()=>{
      controller.abort();
      if (pid && alive(pid)) process.kill(pid,'SIGKILL');
      await rm(folder,{recursive:true,force:true});
    });
    await writeFile(file,`#!${process.execPath}
process.on('SIGTERM',()=>{});
process.stdout.on('error',()=>{});
process.stdout.write(JSON.stringify({pid:process.pid,cwd:process.cwd()})+'\\n');
setTimeout(()=>process.exit(2),3000);
`,{mode:0o700});
    const player=new PublicAudio(file);
    const iterator=player.open('https://example.invalid/synthetic',controller.signal);
    const info=JSON.parse((await iterator.next()).value.toString());
    pid=info.pid;
    assert.ok(alive(pid));
    assert.ok((await stat(info.cwd)).isDirectory());
    const closing=mode==='stop'?iterator.next():iterator.return();
    const settled=mode==='stop'?assert.rejects(closing,{name:'AbortError'}):closing.then(result=>assert.ok(result.done));
    if (mode==='stop') controller.abort();
    for(let i=0;i<50 && alive(pid);i++) await delay(10);
    assert.equal(alive(pid),false);
    await settled;
    await assert.rejects(stat(info.cwd),{code:'ENOENT'});
  });
}

test('stop also releases an extractor helper holding the output pipe open',{timeout:5000,skip:process.platform==='win32'},async t=>{
  const folder=await mkdtemp(join(tmpdir(),'k7-extractor-tree-'));
  const file=join(folder,'extractor');
  const controller=new AbortController();
  const owned=[];
  t.after(async()=>{
    controller.abort();
    for(const pid of owned) if(alive(pid)) process.kill(pid,'SIGKILL');
    await rm(folder,{recursive:true,force:true});
  });
  await writeFile(file,`#!${process.execPath}
const {spawn}=require('node:child_process');
const helper=spawn(process.execPath,['-e','setTimeout(()=>{},3000)'],{stdio:['ignore','inherit','inherit']});
process.stdout.write(JSON.stringify({parent:process.pid,helper:helper.pid,cwd:process.cwd()})+'\\n');
`,{mode:0o700});
  const player=new PublicAudio(file);
  const output=player.open('https://example.invalid/synthetic',controller.signal);
  const info=JSON.parse((await output.next()).value.toString());
  owned.push(info.parent,info.helper);
  assert.ok(owned.every(alive));
  const settled=assert.rejects(output.next(),{name:'AbortError'});
  controller.abort();
  for(let i=0;i<60 && owned.some(alive);i++) await delay(10);
  assert.deepEqual(owned.map(alive),[false,false]);
  await settled;
  await assert.rejects(stat(info.cwd),{code:'ENOENT'});
});

test('cancellation during setup and a missing executable leave no temporary files',{timeout:3000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'k7-extractor-cleanup-'));
  const old=process.env.TMPDIR;
  process.env.TMPDIR=dir;
  t.after(async()=>{
    if(old) process.env.TMPDIR=old;
    else delete process.env.TMPDIR;
    await rm(dir,{recursive:true,force:true});
  });
  const player=new PublicAudio(join(dir,'not-installed'));
  const next=signal=>player.open('https://example.invalid/synthetic',signal).next();
  const controller=new AbortController();
  const stopped=assert.rejects(next(controller.signal),{name:'AbortError'});
  controller.abort();
  await stopped;
  await assert.rejects(next(t.signal),{code:'ENOENT'});
  assert.deepEqual(await readdir(dir),[]);
});

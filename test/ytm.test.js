import test from 'node:test';
import assert from 'node:assert/strict';
import {commands} from '../dist/commands.js';
import {provider} from '../dist/provider.js';
import {editLibrary,lookupYtm,suggestYtm,youtubeRequest,ytmTrack} from '../dist/ytm.js';
import {parsePlayRequest} from '../dist/requests.js';
import {trackLabel} from '../dist/views.js';

const song={name:'One',kind:'track',key:'abcdefghijk',video:'abcdefghijk',duration:120};
const other={...song,name:'Two',key:'12345678901',video:'12345678901'};
const interaction=(values,focus='query',user='me',commandName='play')=>({
  commandName,user:{id:user},options:{
    getString:n=>values[n]??null,getFocused:()=>({name:focus,value:values[focus]||''})}
});

test('YouTube commands register with the right mode and preserve video vs playlist intent',()=>{
  assert.equal(commands.has('ytm'),false);
  assert.equal(commands.has('ytm-library'),false);
  const modes=commands.get('play').options.find(o=>o.name==='type').choices;
  assert.equal(modes.length,14);
  assert.ok(modes.some(c=>c.value==='releases'));
  assert.equal(commands.get('play').options.find(o=>o.name==='action').choices[3].value,'dislike');
  const mixed='https://music.youtube.com/watch?v=abcdefghijk&list=PLabc';
  assert.equal(youtubeRequest(mixed).key,song.key);
  assert.equal(youtubeRequest('playlist '+mixed).key,'PLabc');
  assert.equal(youtubeRequest('https://youtu.be/abcdefghijk @-2:30').trim,'@-2:30');
  assert.equal(youtubeRequest(parsePlayRequest('ytmusic_free://track/abcdefghijk@15-90').query).trim,'@15-90');
  assert.equal(youtubeRequest('https://www.deezer.com/track/1'),undefined);
  assert.throws(()=>youtubeRequest('https://www.youtube.com.example/watch?v=abcdefghijk'));
});

test('long cuts keep their time range visible in links, history and the skip button',()=>{
  const title='A long recital '.repeat(9).trim();
  for(const [range,start,end] of [['0:11–0:12',11,12],['–0:32',undefined,32],['1:00:00–',3600,undefined]]){
    const item={...song,start,end,title:title+' ['+range+']',name:'Artist — '+title+' ['+range+']'};
    const t=ytmTrack({},item);
    assert.equal(t.name,range+' · Artist — '+title);
    assert.equal(t.title,range+' · '+title);
    assert.ok(trackLabel(t).startsWith('['+range+' · Artist'));
    assert.equal(t.ytm.item.name,item.name);
    assert.deepEqual(t.window,{start:start??0,end});
  }
  assert.equal(ytmTrack({},{...song,name:'Song [0:11–0:12]'}).name,'Song [0:11–0:12]');
});

test('autocomplete pins one release and one track without a second search',async t=>{
  const root={name:'Same album',kind:'album',key:'album2',year:2024,count:2};
  const calls=t.mock.method(provider,'call',async r=>{
    if(r.op==='search')return [{...root,key:'album1'},root];
    assert.equal(r.item.key,'album2');
    return [song,other];
  });
  const values={query:'Same album',type:'album'};
  const [,choice]=await suggestYtm(interaction(values));
  assert.equal(choice.name,'Same album  [2024 · 2 tracks]');
  values.query=choice.value;
  values.item=(await suggestYtm(interaction(values,'item')))[1].value;
  const {tracks}=await lookupYtm(interaction(values),t.signal);
  assert.equal(tracks[0].name,'Two');
  assert.equal(calls.mock.callCount(),2);
  await assert.rejects(lookupYtm(interaction(values,'query','someone'),t.signal),/fresh/);
  await assert.rejects(lookupYtm(interaction({...values,profile:'second'}),t.signal),/fresh/);
});

test('podcasts, radio and discography expand in provider order and respect queue limits',async t=>{
  t.mock.method(provider,'call',async req=>{
    if(req.op==='search')return [req.mode==='radio'?song:{kind:req.mode==='releases'?'artist':req.mode,name:'Root',key:'root'}];
    if(req.item.kind==='artist')return [{kind:'album',name:'A',key:'album'}];
    if(req.item.kind==='playlist')return Array(201).fill(song);
    return [other,song];
  });
  const go=type=>lookupYtm(interaction({type,query:'find'}),t.signal);
  assert.deepEqual((await go('radio')).tracks.map(t=>t.name),['Two','One']);
  assert.deepEqual((await go('releases')).tracks.map(t=>t.name),['Two','One']);
  assert.deepEqual((await go('podcast')).tracks.map(t=>t.name),['Two']);
  await assert.rejects(go('playlist'),/200-track/);
});

test('a library change needs a deliberate selection and only acts on the caller’s profile',async t=>{
  const calls=t.mock.method(provider,'call',async req=>req.op==='search'?[song]:true);
  const values={type:'track',query:'One',action:'like'};
  const i=interaction(values,'query','listener','play');
  await assert.rejects(editLibrary(i),/fresh/);
  assert.equal(calls.mock.callCount(),0);
  values.query=(await suggestYtm(i))[0].value;
  assert.match(await editLibrary(i),/Liked/);
  assert.deepEqual(calls.mock.calls.at(-1).arguments[0],{owner:'listener',profile:'default',mode:'track',op:'like',item:song});
  values.query=null;
  await assert.rejects(editLibrary(i,ytmTrack({owner:'somebody',profile:'default'},song)),/fresh/);
  const track=ytmTrack({owner:'listener',profile:'default'},song);
  track.report(30340,false,true);
  assert.equal(calls.mock.calls.at(-1).arguments[0].seconds,30);
  assert.equal(ytmTrack({},song).report,undefined);
});

test('each public playlist item can independently leave the original provider',async t=>{
  const {PublicAudio}=await import('../dist/external.js');
  const {Readable}=await import('node:stream');
  const {text}=await import('node:stream/consumers');
  const {lookupLink}=await import('../dist/ytm.js');
  const songs=[song,other].map(row=>({...row,artist:'Artist',title:row.name}));
  songs.splice(1,0,{kind:'track',key:'catalog-only-2',catalogOnly:true,artist:'Artist',title:'Unavailable',name:'Unavailable',duration:120});
  t.mock.method(provider,'call',async r=>r.op==='get'?{kind:'playlist',key:'PL',name:'Collection'}:songs);
  t.mock.method(provider,'stream',(_,item)=>{
    if(item.video===song.video)return Readable.from(['provider']);
    throw Error('blocked');
  });
  const audio=new PublicAudio('stub',provider);
  audio.recordings=async()=>[];
  audio.catalogs=[async item=>[{...item,url:'other'}]];
  audio.openResolved=(url,signal,describe)=>{
    if(url!=='other')throw Error('refused');
    describe({sourcePage:url,duration:120});
    return Readable.from(['alternative']);
  };
  const {tracks}=await lookupLink({kind:'playlist',key:'PL'},t.signal,audio);
  assert.deepEqual(await Promise.all(tracks.map(track=>text(track.openSource(t.signal)))),['provider','alternative','alternative']);
});

test('a selection belongs to its server as well as its listener, profile and parent',async t=>{
  const values={query:'Room library',type:'track',profile:'home'};
  const i={...interaction(values),guildId:'first'};
  t.mock.method(provider,'call',async r=>r.op==='search'?[song]:true);
  values.query=(await suggestYtm(i))[0].value;
  const otherRoom={...i,guildId:'second'};
  await assert.rejects(lookupYtm(otherRoom,t.signal),/fresh/);
  values.action='like';
  await assert.rejects(editLibrary(otherRoom),/fresh/);
  assert.match(await editLibrary(i),/Liked/);
});

test('public item filters reuse the same listing, private profiles and radio stay independent',async t=>{
  const root={name:'Filtered album',kind:'album',key:'filter-root'};
  const searches=[], children=[];
  t.mock.method(provider,'call',async r=>{
    if (r.op==='search') {
      searches.push(r);
      return [r.mode==='radio'?song:root];
    }
    children.push(r);
    return r.owner==='alice' && r.profile?[other]:[song,other];
  });
  async function filter(owner,profile,type='album') {
    const values={query:'Filtered album',type,profile};
    values.query=(await suggestYtm(interaction(values,'query',owner)))[0].value;
    const i=interaction(values,'item',owner);
    const [first]=await suggestYtm(i);
    values.item='Two';
    const [pick]=await suggestYtm(i);
    assert.ok(pick.name.startsWith('Two'));
    values.item=pick.value;
    assert.equal((await lookupYtm(i,t.signal)).tracks[0].name,'Two');
    return first.name;
  }
  assert.match(await filter('alice',''),/^One/);
  assert.match(await filter('bob',''),/^One/);
  assert.equal(searches.length,1);
  assert.equal(children.length,1);
  assert.match(await filter('alice','default'),/^Two/);
  assert.match(await filter('bob','default'),/^One/);
  assert.equal(children.length,5);
  await filter('alice','','radio');
  await filter('bob','','radio');
  assert.equal(children.length,9);
});

test('one cancelled lookup does not cancel the shared public list for another server',async t=>{
  const started=Promise.withResolvers(), answer=Promise.withResolvers();
  let requests=0;
  t.mock.method(provider,'call',async (req,signal)=>{
    requests++;
    started.resolve();
    await answer.promise;
    signal.throwIfAborted();
    return [song];
  });
  const a=new AbortController();
  const search=guildId=>({...interaction({query:'Shared public search'}),guildId});
  const stop=assert.rejects(lookupYtm(search('first'),a.signal),{name:'AbortError'});
  const keep=lookupYtm(search('second'),t.signal);
  await started.promise;
  a.abort();
  answer.resolve();
  await stop;
  assert.equal((await keep).tracks[0].name,'One');
  assert.equal(requests,1);
});

test('filtering a large playlist stops at the last visible choice or the first selected row',async t=>{
  const root={name:'Long playlist',kind:'playlist',key:'many'};
  let scanned=0;
  const rows=Array.from({length:4000},(_,i)=>({...song,get name(){scanned++;return 'Track '+i;}}));
  t.mock.method(provider,'call',async r=>r.op==='search'?[root]:rows);
  const values={query:'Long playlist',type:'playlist'};
  values.query=(await suggestYtm(interaction(values)))[0].value;
  const choices=await suggestYtm(interaction({...values,item:'TraCk '},'item'));
  assert.equal(choices.length,25);
  assert.ok(scanned<=50,'visited '+scanned+' rows and names');
  scanned=0;
  const {tracks}=await lookupYtm(interaction({...values,item:'Track 350'}),t.signal);
  assert.equal(tracks[0].name,'Track 350');
  assert.ok(scanned<=352);
});

test('a provider returning a podcast instead of its episodes cannot loop',async t=>{
  const root={name:'Cyclic podcast',kind:'podcast',key:'cycle'};
  let calls=0;
  t.mock.method(provider,'call',async()=>{
    if(++calls>3) throw Error('Unexpected extra request');
    return [root];
  });
  const i=interaction({query:'Cyclic podcast',type:'podcast',profile:'profile'});
  await assert.rejects(lookupYtm(i,t.signal),/No YouTube Music results/);
  assert.equal(calls,2);
});

test('an album with no count reuses the visible listing when selected',async t=>{
  const root={name:'Blue Skies',kind:'album',key:'blue-skies',year:2021,count:0};
  const calls=t.mock.method(provider,'call',async r=>r.op==='search'?[root]:[song,other]);
  const values={query:root.name,type:'album'};
  const [choice]=await suggestYtm(interaction(values));
  assert.equal(choice.name,'Blue Skies  [2021 · 2 tracks]');
  values.query=choice.value;
  const {collection}=await lookupYtm(interaction(values),t.signal);
  assert.equal(collection.year,2021);
  assert.equal(collection.total,2);
  assert.equal(calls.mock.callCount(),2);
});

test('slow album previews never hide a cached count or exceed three public lookups',async t=>{
  const rows=Array.from({length:6},(_,n)=>({kind:'album',key:'winter-'+n,name:'Winter '+n}));
  const children=[];
  t.mock.method(provider,'call',async (req,signal)=>{
    if(req.op==='search')return req.query==='Winter 5'?[rows[5]]:rows;
    children.push(req.item.key);
    if(req.item===rows[5])return [{...song,albumYear:2007},other];
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  });
  const suggest=(query,profile)=>suggestYtm(interaction({query,type:'album',profile}));
  const [cached]=await suggest('Winter 5');
  assert.equal(cached.name,'Winter 5  [2007 · 2 tracks]');
  const choices=await suggest('Winter');
  assert.equal(choices.length,6);
  assert.equal(choices[5].name,cached.name);
  const personal=await suggest('Winter','account');
  assert.equal(personal[5].name,'Winter 5');
  assert.deepEqual(children,['winter-5','winter-0','winter-1','winter-2']);
});

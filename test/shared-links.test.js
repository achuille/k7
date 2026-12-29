import {test} from 'node:test';
import assert from 'node:assert/strict';
import {collectionRequest,identifyExternalLink,pageTitle} from '../dist/collections.js';
import {parsePlayRequest} from '../dist/requests.js';
import {autocomplete,lastSearch,remember,suggestions} from '../dist/suggestions.js';

const request={guildId:'links',user:{id:'me'},commandName:'play',respond:c=>c};
const query=text=>parsePlayRequest(text,true).query;
const id='abcdefghijk';

test('links and private selection handles never become shared recent searches or modal defaults',async()=>{
  const room='recent-links';
  remember(room,'Previous search');
  for(const text of ['https://youtu.be/'+id,'album https://music.apple.com/fr/album/sample/123?si=example',
    'playlist https://open.spotify.com/playlist/abcdef?si=example','Artist HTTPS://www.deezer.com/artist/123',
    'playlist ytmusic_free--example://playlist/VLPLabc','ytm:placeholder']){
    remember(room,text);
  }
  assert.equal(lastSearch(room),'Previous search');
  assert.deepEqual(await suggestions(room,''),[{name:'Previous search',value:'Previous search'}]);
  assert.equal(lastSearch('another-room'),'');
});

test('Music Assistant links and bare YouTube links identify one item without search',()=>{
  const music='https://music.youtube.com/watch?v='+id;
  for(const input of ['ytmusic_free://track/'+id,'<ytmusic_free://track/'+id+'>','music.youtube.com/watch?v='+id,'<'+music+'&list=PLabc>']){
    const parsed=query(input);
    assert.equal(collectionRequest(parsed),undefined);
    assert.equal(identifyExternalLink(parsed).url,music);
  }
  assert.equal(identifyExternalLink(query('youtu.be/'+id+'?si=private')).url,'https://www.youtube.com/watch?v='+id);
  const list='https://www.youtube.com/playlist?list=PLabc';
  for(const input of ['ytmusic_free://playlist/PLabc','youtube.com/watch?list=PLabc','playlist music.youtube.com/watch?v='+id+'&list=PLabc']){
    assert.equal(collectionRequest(query(input)).value,list);
  }
  assert.deepEqual(parsePlayRequest('play next ytmusic_free://track/'+id,true),{query:music,next:true});
  assert.equal(query('Next to Me'),'Next to Me');
  assert.equal(query('Music for Airports'),'Music for Airports');
});

test('malformed provider identifiers and disguised hosts never trigger a metadata lookup',async t=>{
  const fetch=t.mock.method(globalThis,'fetch',async()=>assert.fail('unexpected request'));
  for(const input of ['ytmusic_free://track/short','ytmusic_free://track/abcdefghijk?next=1','ytmusic_free://playlist/../../foo','ytmusic_free://track/abcdefghijk@evil.example']){
    assert.throws(()=>query(input),/link/i);
  }
  for(const input of ['https://music.youtube.com.example/watch?v='+id,'https://name@music.youtube.com/watch?v='+id,'https://music.youtube.com:444/watch?v='+id]){
    assert.deepEqual(await autocomplete(request,input,false),[]);
  }
  assert.equal(fetch.mock.callCount(),0);
});

test('a time range can never expand to an entire playlist or be dropped from a pasted video',async t=>{
  const {youtubeRequest}=await import('../dist/ytm.js');
  const fetch=t.mock.method(globalThis,'fetch',async()=>assert.fail('unexpected request'));
  const mixed='https://music.youtube.com/watch?v='+id+'&list=PLabc @10-40';
  assert.equal(youtubeRequest(mixed).trim,'@10-40');
  assert.deepEqual(await autocomplete(request,mixed,false),[]);
  for(const input of ['playlist '+mixed,'https://youtube.com/playlist?list=PLabc @10-40']){
    assert.throws(()=>youtubeRequest(input),/trim/i);
    assert.deepEqual(await autocomplete(request,input,false),[]);
  }
  assert.equal(fetch.mock.callCount(),0);
});

test('Music Assistant instance IDs and browse prefixes stay out of public playlist URLs',async t=>{
  const instance='ytmusic_free--A2x8sRf0';
  const playlist='https://www.youtube.com/playlist?list=PLabc';
  assert.equal(query('<'+instance+'://track/'+id+'>'),'https://music.youtube.com/watch?v='+id);
  const bare=query(instance+'://playlist/VLPLabc');
  assert.equal(collectionRequest(bare).value,playlist);
  const calls=[];
  t.mock.method(globalThis,'fetch',async input=>{
    const u=new URL(input);
    calls.push(u.searchParams.get('url'));
    assert.equal(u.pathname,'/oembed');
    return Response.json({title:'Test list',author_name:'Test list'});
  });
  for(const text of [bare,'playlist https://music.youtube.com/watch?v='+id+'&list=PLabc']){
    const [option]=await autocomplete(request,text,false);
    assert.equal(option.value,playlist);
    assert.equal(option.name,'Playlist · Test list');
  }
  assert.deepEqual(calls,[playlist]);
  const long=query(instance+'://playlist/PL'+'a'.repeat(90));
  assert.equal((await autocomplete(request,long,false)).length,0);
  assert.equal(collectionRequest(long).value.endsWith('a'.repeat(90)),true);
});

test('private Music Assistant collections and invalid instance names are never searched as text',()=>{
  for(const item of ['playlist/LM','playlist/VLLM','playlist/SE','playlist/RDPN','playlist/ytmusic_free_uploads']){
    assert.throws(()=>query('ytmusic_free://'+item),/public playlist/i);
  }
  for(const bad of ['ytmusic_free--://track/'+id,'ytmusic_free--me.example://track/'+id,'ytmusic_free--foo://playlist/../../evil']){
    assert.throws(()=>query(bad),/link/i);
  }
});

test('a pasted link stays first and reuses its public caption without looking up any audio',async t=>{
  const url='https://music.youtube.com/watch?v='+id;
  const calls=[];
  t.mock.method(globalThis,'fetch',async input=>{
    const u=new URL(input);
    calls.push(u.hostname+u.pathname);
    assert.equal(u.pathname,'/oembed');
    assert.equal(u.searchParams.get('url'),'https://www.youtube.com/watch?v='+id);
    return Response.json({title:'Example - One',author_name:'Example'});
  });
  let warmed=false;
  const result=await autocomplete(request,url+'&list=PLabc&si=ignore',false,{resolve(){warmed=true}});
  assert.equal(result[0].value,url);
  assert.match(result[0].name,/Example - One/);
  assert.equal((await pageTitle(identifyExternalLink(url))).name,'Example - One');
  assert.deepEqual(calls,['www.youtube.com/oembed']);
  assert.equal(warmed,false);
});

test('a failed or stalled caption never loses the chosen link or blocks Discord',async t=>{
  t.mock.method(globalThis,'fetch',async()=>new Promise(()=>{}));
  const url='https://www.youtube.com/watch?v=otherlink01';
  const gate=new Promise((_,reject)=>{
    const timer=setTimeout(()=>reject(Error('caption stalled')),1250);
    t.after(()=>clearTimeout(timer));
  });
  const [choice]=await Promise.race([autocomplete(request,url,true),gate]);
  assert.equal(choice.value,'play next '+url);
  assert.match(choice.name,/YouTube/);
});

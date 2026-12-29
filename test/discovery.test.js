import test from 'node:test';
import assert from 'node:assert/strict';
import {rankSongs, sameRecording, youtubeResults} from '../dist/discovery.js';
import {suggestions, selectedSong} from '../dist/suggestions.js';

function song(artist, title, duration, rank = 0, provider = 'music') {
  return {artist,title,duration,rank,provider,url: 'https://www.youtube.com/watch?v=' + String(rank).padStart(11,'0')};
}

test('music search tolerates typos and favors the original over a literal cover or short upload', () => {
  const original = song('underscores','Your favorite sidekick (feat. 8485)',370);
  const hits = [song('Cover Band','Your favorite sidekick',215,1), song('Another Band','Your favorite sidekick',233,4),
    song('underscores','Your favorite sidekick',26.935,2), original];
  for (const q of ['your favorite sidekick', 'undersocres your favorite sidekick', 'underscores your favorite sidekcik']) {
    assert.equal(rankSongs(q,hits)[0]?.url,original.url);
  }
  assert.equal(rankSongs('Your favorite sidekick',hits).some(x=>x.duration < 32),false);
  assert.equal(rankSongs('ninajirach ipod touhc',[song('Ninajirachi','iPod Touch',215)]).length,1);
});

test('does not silently substitute a remix, a different artist, or a radio cut', () => {
  const original = song('Kraftwerk','Autobahn',283);
  const remix = song('Kraftwerk','Autobahn (Club Remix)',293,1);
  assert.deepEqual(rankSongs('Kraftwerk Autobahn',[remix,song('Other','Autobahn',283,2)]),[]);
  assert.equal(rankSongs('Kraftwerk Autobahn remix',[original,remix])[0].url,remix.url);
  assert.equal(sameRecording(original,song('Kraftwerk','Autobahn (Official Video)',211)),false);
  assert.equal(sameRecording(original,song('Kraftwerk','Autobahn (Official Audio)',284)),true);
  assert.equal(rankSongs('aphex twin pthex',[song('Aphex Twin','P.T.H.E.X',243)])[0].artist,'Aphex Twin');
});

test('description search needs corroboration, while explicit song requests stay literal', () => {
  const songHit = song('Aphex Twin','Xtal',171);
  const videoHit = song('Film Music','Aphex Twin - Xtal',170,1,'video');
  assert.equal(rankSongs('ambient electronic opener',[songHit]).length,0);
  assert.equal(rankSongs('ambient electronic opener',[songHit,videoHit])[0].title,'Xtal');
  assert.equal(rankSongs('Un autre — titre',[songHit,videoHit]).length,0);
});

test('autocomplete pins a valid video ID and preserves the displayed title', async t => {
  const videoRenderer = {title:{runs:[{text:'P.T.H.E.X'}]},videoId:'P0Nryn0YZ-A',
    ownerText:{simpleText:'Aphex Twin'},ownerBadges:[{metadataBadgeRenderer:{style:'BADGE_STYLE_TYPE_VERIFIED_ARTIST'}}],lengthText:{simpleText:'4:03'}};
  const data = {contents:[{videoRenderer},{videoRenderer:{...videoRenderer,videoId:'bad/url'}}]};
  assert.equal(youtubeResults(data,false).length,1);
  t.mock.method(globalThis,'fetch',async()=>Response.json(data));
  const [choice]=await suggestions('room','aphex twin pthex');
  assert.equal(choice.value,'https://www.youtube.com/watch?v=P0Nryn0YZ-A');
  assert.match(choice.name,/4:03/);
  assert.equal(selectedSong(choice.value).artist,'Aphex Twin');
});

test('deep catalog shelves keep their display order and stop after 16 playable songs',()=>{
  const result=i=>({videoRenderer:{
    videoId:String(i).padStart(11,'0'), title:{simpleText:'Part '+i},
    ownerText:{simpleText:'Artist - Topic'}, lengthText:{simpleText:'3:01'}
  }});
  let first=result(0);
  for(let i=0;i<12000;i++) first={nested:first};
  const contents=[null,first,...Array.from({length:24},(_,i)=>result(i+1))];
  const songs=youtubeResults({contents},false);
  assert.deepEqual(songs.map(s=>s.title),Array.from({length:16},(_,i)=>'Part '+i));
  assert.ok(songs.every(s=>s.artist==='Artist' && s.duration===181));
});

test('audio is preferred even at equal duration, but a clip requested explicitly wins',()=>{
  const track=song('Ninajirachi','Infohazard',233,5);
  const clip={...song('Ninajirachi','Infohazard (Official Video)',233,0,'video'),official:true};
  const filmed={...song('Ninajirachi','Infohazard',233,1),videoType:'MUSIC_VIDEO_TYPE_OMV'};
  for (const q of ['ninajirachi infohazard','infohazard audio','infohazard']) {
    assert.equal(rankSongs(q,[clip,filmed,track])[0]?.url,track.url);
    assert.equal(rankSongs(q,[clip,filmed,track],{suggestions:true})[0]?.url,track.url);
  }
  assert.equal(rankSongs('infohazard clip',[clip,track])[0].url,clip.url);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {rankSongs, sameRecording, youtubeResults} from '../dist/discovery.js';
import {suggestions, selectedSong} from '../dist/suggestions.js';

function song(artist, title, duration, rank = 0, provider = 'music') {
  return {artist,title,duration,rank,provider,url: 'https://www.youtube.com/watch?v=' + String(rank).padStart(11,'0')};
}

test('music search tolerates typos and favors the original over a literal cover or short upload', () => {
  const original = song('Daft Punk','Get Lucky (feat. Pharrell Williams and Nile Rodgers)',370);
  const hits = [song('Cover Band','Get Lucky',215,1), song('Russkaja','Get Lucky',233,4),
    song('Daft Punk','Get Lucky',26.935,2), original];
  for (const q of ['get lucky', 'daftpnuk get lucky', 'daft punk get lukcy']) {
    assert.equal(rankSongs(q,hits)[0]?.url,original.url);
  }
  assert.equal(rankSongs('Get Lucky',hits).some(x=>x.duration < 32),false);
  assert.equal(rankSongs('stroma alor on danse',[song('Stromae','Alors on danse',215)]).length,1);
});

test('does not silently substitute a remix, a different artist, or a radio cut', () => {
  const original = song('Justice','Generator',283);
  const remix = song('Justice','Generator (Club Remix)',293,1);
  assert.deepEqual(rankSongs('Justice Generator',[remix,song('Other','Generator',283,2)]),[]);
  assert.equal(rankSongs('Justice Generator remix',[original,remix])[0].url,remix.url);
  assert.equal(sameRecording(original,song('Justice','Generator (Official Video)',211)),false);
  assert.equal(sameRecording(original,song('Justice','Generator (Official Audio)',284)),true);
  assert.equal(rankSongs('justice dance',[song('Justice','D.A.N.C.E.',243)])[0].artist,'Justice');
});

test('description search needs corroboration, while explicit song requests stay literal', () => {
  const songHit = song('Camille','Le Festin',171);
  const videoHit = song('Film Music','Camille - Le Festin',170,1,'video');
  assert.equal(rankSongs('chanson ratatouille fin',[songHit]).length,0);
  assert.equal(rankSongs('chanson ratatouille fin',[songHit,videoHit])[0].title,'Le Festin');
  assert.equal(rankSongs('Un autre — titre',[songHit,videoHit]).length,0);
});

test('autocomplete pins a valid video ID and preserves the displayed title', async t => {
  const videoRenderer = {title:{runs:[{text:'D.A.N.C.E.'}]},videoId:'P0Nryn0YZ-A',
    ownerText:{simpleText:'Justice'},ownerBadges:[{metadataBadgeRenderer:{style:'BADGE_STYLE_TYPE_VERIFIED_ARTIST'}}],lengthText:{simpleText:'4:03'}};
  const data = {contents:[{videoRenderer},{videoRenderer:{...videoRenderer,videoId:'bad/url'}}]};
  assert.equal(youtubeResults(data,false).length,1);
  t.mock.method(globalThis,'fetch',async()=>Response.json(data));
  const [choice]=await suggestions('room','justice dance');
  assert.equal(choice.value,'https://www.youtube.com/watch?v=P0Nryn0YZ-A');
  assert.match(choice.name,/4:03/);
  assert.equal(selectedSong(choice.value).artist,'Justice');
});

test('audio is preferred even at equal duration, but a clip requested explicitly wins',()=>{
  const track=song('Stromae','Papaoutai',233,5);
  const clip={...song('Stromae','Papaoutai (Official Video)',233,0,'video'),official:true};
  const filmed={...song('Stromae','Papaoutai',233,1),videoType:'MUSIC_VIDEO_TYPE_OMV'};
  for (const q of ['stromae papaoutai','papaoutai audio','papaoutai']) {
    assert.equal(rankSongs(q,[clip,filmed,track])[0]?.url,track.url);
    assert.equal(rankSongs(q,[clip,filmed,track],{suggestions:true})[0]?.url,track.url);
  }
  assert.equal(rankSongs('papaoutai clip',[clip,track])[0].url,clip.url);
});

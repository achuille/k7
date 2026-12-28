import { setTimeout as delay } from 'node:timers/promises';
import { LRUCache } from 'lru-cache';
import { provider } from './provider.js';
import { collectionRequest, identifyExternalLink, QUEUE_LIMIT } from './collections.js';
import { MAX_SECONDS } from './discovery.js';
import { clip } from './views.js';

const active = new Map();
const choices = new LRUCache({max:2500,ttl:600000});
const privateMode = mode => /^(library_|home$|uploads$)/.test(mode);
const playable = obj => ['track','podcast_episode'].includes(obj.kind);
const matches = (rows, q) => rows.filter(row => row.name.toLowerCase().includes(q.toLowerCase()));
const missing = () => Error('No YouTube Music results.');
const expired = () => Error('Select a fresh YouTube Music suggestion.');

function context(i) {
  const edit = i.options.getString('action');
  const mode = i.options.getString('type') || 'track';
  const profile = i.options.getString('profile')?.trim() || (edit || privateMode(mode) ? 'default' : '');
  return {owner:i.user.id, profile, mode};
}

function selected(ctx, value, parent) {
  if (!value?.startsWith('ytm:')) return;
  const hit = choices.get(value);
  if (!hit || hit.scope !== JSON.stringify([ctx, parent])) throw expired();
  return hit.row;
}

async function results(ctx, query, signal) {
  if (!query && !privateMode(ctx.mode)) return [];
  return provider.call({...ctx,op:'search',query}, signal);
}

async function choose(ctx, query, signal) {
  const row = selected(ctx, query) || (await results(ctx,query,signal))[0];
  if (!row) throw missing();
  return row;
}

const children = (ctx, item, signal) => provider.call({...ctx,op:'children',item}, signal);
export async function suggestYtm(i) {
  const ctx = context(i);
  const {name, value} = i.options.getFocused(true);
  const key = JSON.stringify([i.guildId,ctx.owner,i.commandName,name]);
  active.get(key)?.abort();
  const controller = new AbortController();
  active.set(key,controller);
  const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(2300)]);
  try {
    await delay(110,undefined,{signal});
    return await suggestions(i,ctx,name,value,signal);
  } finally {
    if (active.get(key) === controller) active.delete(key);
  }
}

async function suggestions(i,ctx,name,value,signal) {
  let rows, parent;
  if (name === 'item') {
    parent = i.options.getString('query') || '';
    const root = await choose(ctx,parent,signal);
    rows = matches(await children(ctx,root,signal),value);
  } else {
    rows = await results(ctx,value.trim(),signal);
  }
  return rows.slice(0,25).map(row => {
    const token = 'ytm:'+crypto.randomUUID();
    choices.set(token,{scope:JSON.stringify([ctx,parent]),row});
    const duration = row.duration ? ' · '+Math.floor(row.duration/60)+':'+String(row.duration%60).padStart(2,'0') : '';
    return {name:clip(row.name.replace(/\s+/g,' ')+duration,100),value:token};
  });
}

export function ytmTrack(ctx, item, audio) {
  if (item.catalogOnly && audio && !ctx.profile && item.kind === 'track' && item.artist && item.title && item.duration) {
    return {...audio.fromCatalog(item),ytm:{ctx,item}};
  }
  if (!playable(item) || !/^[\w-]{11}$/.test(item.video)) throw missing();
  const {name, title, artist, duration, start, end} = item;
  const sourcePage = 'https://music.youtube.com/watch?v='+item.video;
  const track = {name, title, artist, duration, sourcePage, externalUrl:sourcePage,
    ytm:{ctx,item}, openSource:signal => provider.stream(ctx,item,signal)};
  if (start != null || end != null) {
    if ((start || 0) >= MAX_SECONDS || (end != null && end <= (start || 0))) throw Error('Invalid YouTube trim.');
    track.window = {start:start || 0,end};
  }
  // Never send a private title to another catalog or substitute a different
  // video for a time-specific cut or a spoken episode.
  if (audio && !ctx.profile && !track.window && item.kind === 'track' && artist && title && duration > 0) {
    const direct = {url:sourcePage,duration,ytm:item};
    const recording = audio.fromCatalog({name,title,artist,duration,catalogUrl:sourcePage,direct});
    track.openSource = recording.openSource;
  } else if (audio && !ctx.profile) {
    const open = track.openSource;
    track.openSource = (signal,describe,retry) => retry ? audio.openResolved(sourcePage,signal) : open(signal);
  }
  if (ctx.profile) track.report = (ms,complete,playing) => {
    provider.call({...ctx,op:'played',item,seconds:Math.floor(ms/1000),complete,playing}).catch(()=>{});
  };
  return track;
}

async function expand(ctx, root, signal, audio, pick) {
  if (playable(root) && ctx.mode !== 'radio') return {tracks:[ytmTrack(ctx,root,audio)]};
  const rows = await children(ctx,root,signal);
  if (!rows.length) throw missing();
  if (pick || ['podcast','shelf'].includes(root.kind) || ctx.mode === 'releases') {
    const row = (pick ? matches(rows,pick.text) : rows)[0];
    if (!row) throw missing();
    return expand({...ctx,mode:row.kind},row,signal,audio);
  }
  if (rows.length > QUEUE_LIMIT) throw Error('Collection exceeds the 200-track limit.');
  const tracks = rows.map(row=>ytmTrack(ctx,row,audio));
  return {tracks,collection:{name:root.name,kind:root.kind,total:tracks.length}};
}

export async function lookupYtm(i, signal, audio) {
  const ctx = context(i);
  const query = i.options.getString('query') || '';
  const pick = i.options.getString('item');
  const row = pick && selected(ctx,pick,query);
  if (row) return expand({...ctx,mode:row.kind},row,signal,audio);
  const root = await choose(ctx,query,signal);
  if (pick && playable(root) && ctx.mode !== 'radio') throw missing();
  return expand(ctx,root,signal,audio,pick && {text:pick});
}

export async function editLibrary(i, current) {
  const ctx = context(i);
  const op = i.options.getString('action');
  const value = i.options.getString('query');
  const query = value === 'current' ? null : value;
  // Never apply a write to the first fuzzy search hit.
  const item = query ? selected(ctx,query) : current?.ytm?.item;
  if (!item || item.catalogOnly || item.kind !== ctx.mode || (!query && current.ytm.ctx.profile && current.ytm.ctx.owner !== ctx.owner))
    throw expired();
  if (['like','dislike'].includes(op) && item.kind !== 'track') throw expired();
  const ok = await provider.call({...ctx,op,item});
  return ok ? 'YouTube Music · '+({add:'Added',remove:'Removed',like:'Liked',dislike:'Disliked'})[op]+' · '+clip(item.name,120)
    : 'YouTube Music couldn’t update your library.';
}

// Keep K7's existing host and ID checks before routing ordinary /play links.
export function youtubeRequest(text) {
  const parts = /^((?:playlist|album)\s+)?(https:\/\/\S+?)(?:\s*(@[\dhms:]*-[\dhms:]*))?$/i.exec(text);
  if (!parts) return;
  const [,prefix,url,trim] = parts;
  const list = collectionRequest((prefix || '')+url);
  if (list) {
    if (list.provider !== 'extractor' || !list.value.startsWith('https://www.youtube.com/')) return;
    return {kind:'playlist',key:new URL(list.value).searchParams.get('list')};
  }
  const link = identifyExternalLink(url);
  if (!link.service.startsWith('YouTube')) return;
  return {kind:'track',key:new URL(link.url).searchParams.get('v'),trim};
}

export async function lookupLink(request, signal, audio) {
  const ctx = {mode:request.kind,profile:''};
  const root = await provider.call({...ctx,op:'get',item:request},signal);
  return expand(ctx,root,signal,audio);
}

export async function searchYtm(mode, query, signal, audio) {
  const ctx = {mode,profile:''};
  return expand(ctx,await choose(ctx,query,signal),signal,audio);
}

import {albumLabel,ALBUM_PREVIEW_MS} from './albums.js'
import {LRUCache} from 'lru-cache'
import {provider} from './provider.js'
import {collectionRequest,identifyExternalLink} from './collections.js'
import {MAX_SECONDS,checkLength,sharedMetadata,within} from './metadata.js'
import {complete} from './requests.js'
import {clip,clock} from './views.js'

choices = new LRUCache max:2500,ttl:600000
listings = new LRUCache maxSize:3200,maxEntrySize:500,sizeCalculation:((rows) -> rows.length),ttl:30000
personal = (mode) -> /^(library_|home$|uploads$)/.test mode
playable = (row) -> row.kind in ['track','podcast_episode']
missing = -> Error 'No YouTube Music results.'
expired = -> Error 'Select a fresh YouTube Music suggestion.'
matches = (rows,text) ->
  term = text.toLowerCase()
  rows.values().filter (row) -> row.name.toLowerCase().includes term

context = ({options,user}) ->
  mode = options.getString('type') or 'track'
  profile = options.getString('profile')?.trim() or if options.getString('action') or personal(mode) then 'default' else ''
  {owner:user.id,profile,mode}

scope = (i,ctx,parent) -> JSON.stringify [i.guildId,ctx,parent]
selected = (i,ctx,value,parent) ->
  return unless value?.startsWith 'ytm:'
  hit = choices.get value
  throw expired() unless i and hit?.scope is scope(i,ctx,parent)
  hit.row

# Public listings can serve several listeners. Never share a profile or radio mix.
listKey = ({mode,profile},target) ->
  return if profile or mode is 'radio' or not target
  JSON.stringify ['ytm',mode,if typeof target is 'string' then target else [target.kind,target.key]]
export providerRows = (ctx,target,signal,client=provider) ->
  signal?.throwIfAborted()
  return [] unless target or personal(ctx.mode)
  req = if typeof target is 'string' then {op:'search',query:target} else {op:'children',item:target}
  load = (scope) -> client.call {...ctx,...req},scope
  key = listKey ctx,target
  if key and client is provider then sharedMetadata key,signal,load,listings else load signal
choose = (i,ctx,query,signal) ->
  selected(i,ctx,query) or (await providerRows(ctx,query,signal))[0] or throw missing()

export suggestYtm = (i) ->
  ctx = context i
  {name,value} = i.options.getFocused true
  if name is 'item'
    parent = i.options.getString('query') or ''
    target = selected i,ctx,parent
  else target = value.trim()
  # Opening a selected album is a deliberate action, independent of the filter text.
  key = listKey ctx,target
  uncached = value unless key and (target.key or listings.has key)
  results = await complete i,uncached,(signal) ->
    if name is 'item'
      root = target or await choose i,ctx,parent,signal
      rows = matches (await providerRows(ctx,root,signal)),value
    else rows = (await providerRows ctx,target,signal).values()
    signal.throwIfAborted()
    owner = scope i,ctx,parent
    visible = [...rows.take(25)]
    if not ctx.profile and visible.some((r) -> r.kind is 'album' and not r.count)
      albumCtx = {...ctx,mode:'album'}
      remaining = 3
      deadline = within ALBUM_PREVIEW_MS,signal
      fill = (row,index) ->
        unless songs = listings.get listKey(albumCtx,row)
          return unless remaining
          remaining--
          songs = await providerRows albumCtx,row,deadline
        visible[index] = {...row,count:songs.length,year:row.year or songs[0]?.albumYear}
      await Promise.allSettled (fill row,i for row,i in visible when row.kind is 'album' and not row.count)
    for row in visible
      token = 'ytm:'+crypto.randomUUID()
      choices.set token,{scope:owner,row}
      duration = if row.duration then ' · '+clock(row.duration) else ''
      label = if row.kind is 'album' then albumLabel(row.name,row) else clip(row.name.replace(/\s+/g,' ')+duration,100)
      {name:label,value:token}
  results or []

export ytmTrack = (ctx,item,audio) ->
  {name,title,artist,duration,start,end,kind,video} = item
  publicSong = audio and not ctx.profile and kind is 'track' and artist and title and duration>0
  return {...audio.fromCatalog(item),ytm:{ctx,item}} if publicSong and item.catalogOnly
  throw missing() unless playable(item) and /^[\w-]{11}$/.test video
  sourcePage = "https://music.youtube.com/watch?v=#{video}"
  track = {name,title,artist,duration,sourcePage,externalUrl:sourcePage,ytm:{ctx,item}}
  if start? or end?
    start ?= 0
    throw Error 'Invalid YouTube trim.' if start>=MAX_SECONDS or end? and end<=start
    track.window = {start,end}
    # Keep the cut visible even in Discord's shortest button and menu labels.
    rangeFirst = (s) -> s?.replace /^(.*) \[([\d:]*–[\d:]*)\]$/,'$2 · $1'
    track.name = rangeFirst name
    track.title = rangeFirst title
  # Only an uncut public song may substitute the same recording from another source.
  if publicSong and not track.window
    direct = {url:sourcePage,duration,ytm:item}
    {openSource:track.openSource,invalidate:track.invalidate} = audio.fromCatalog {name,title,artist,duration,catalogUrl:sourcePage,direct}
  else
    track.ytm.originalOnly = true
    track.openSource = (signal,describe,retry) ->
      return audio.openResolved(sourcePage,signal) if retry and audio and not ctx.profile
      provider.stream ctx,item,signal
  if ctx.profile
    track.report = (ms,complete,playing) ->
      provider.call({...ctx,op:'played',item,seconds:Math.floor(ms/1000),complete,playing}).catch(->)
  track

expand = (ctx,root,signal,audio,pick) ->
  if playable(root) and ctx.mode isnt 'radio'
    throw missing() if pick
    return {tracks:[ytmTrack(ctx,root,audio)]}
  rows = await providerRows ctx,root,signal
  throw missing() unless rows.length
  if pick or root.kind in ['podcast','shelf'] or ctx.mode is 'releases'
    row = if pick then matches(rows,pick).next().value else rows[0]
    throw missing() if not row or row.kind is 'shelf' or root.kind is 'podcast' and not playable row
    return expand {...ctx,mode:row.kind},row,signal,audio
  checkLength rows.length
  tracks = rows.map (row) -> ytmTrack ctx,row,audio
  collection = {name:root.name,kind:root.kind,total:tracks.length}
  if root.kind is 'album'
    collection.title = root.title
    collection.year = root.year or rows[0].albumYear
    collection.total = Math.max tracks.length,root.count or 0
  {tracks,collection}

export lookupYtm = (i,signal,audio) ->
  ctx = context i
  query = i.options.getString('query') or ''
  pick = i.options.getString 'item'
  if row = selected i,ctx,pick,query
    return expand {...ctx,mode:row.kind},row,signal,audio
  expand ctx,(await choose i,ctx,query,signal),signal,audio,pick

actions = {add:'Added',remove:'Removed',like:'Liked',dislike:'Disliked'}
export editLibrary = (i,current) ->
  ctx = context i
  op = i.options.getString 'action'
  query = i.options.getString 'query'
  # Never apply a write to the first fuzzy search hit.
  if query and query isnt 'current'
    item = selected i,ctx,query
  else
    throw expired() if current?.ytm?.ctx.profile and current.ytm.ctx.owner isnt ctx.owner
    item = current?.ytm?.item
  throw expired() unless Object.hasOwn(actions,op) and item?.kind is ctx.mode and not item.catalogOnly
  throw expired() if op in ['like','dislike'] and item.kind isnt 'track'
  return 'YouTube Music couldn’t update your library.' unless await provider.call {...ctx,op,item}
  "YouTube Music · #{actions[op]} · #{clip(item.name,120)}"

# Keep the normal host and ID checks before routing /play links.
export youtubeRequest = (text) ->
  parts = /^((?:playlist|album)\s+)?(https:\/\/\S+?)(?:\s*(@[\dhms:]*-[\dhms:]*))?$/i.exec text
  return unless parts
  [,prefix='',url,trim] = parts
  if collection = collectionRequest(prefix+url)
    return unless collection.provider is 'extractor' and collection.value.startsWith('https://www.youtube.com/')
    throw Error 'Invalid YouTube trim.' if trim
    link = {service:'YouTube',url:collection.value}
    return {link,kind:'playlist',key:new URL(link.url).searchParams.get('list')}
  link = identifyExternalLink url
  return unless link.service.startsWith 'YouTube'
  {link,kind:'track',key:new URL(link.url).searchParams.get('v'),trim}

export lookupLink = ({kind,key,trim},signal,audio) ->
  ctx = {mode:kind,profile:''}
  root = await provider.call {...ctx,op:'get',item:{kind,key,trim}},signal
  expand ctx,root,signal,audio

export searchYtm = (mode,query,signal,audio) ->
  ctx = {mode,profile:''}
  expand ctx,(await choose null,ctx,query,signal),signal,audio

import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {Readable} from 'node:stream'
import {within,albumUpload,catalogMatch,albumEdition,ambiguousEdit,asksForClip,discover,
  eligible,isClip,rankSongs,sameEdition,trustedSong,instant,otherCut,recordingMatch,searchLimited,MAX_SECONDS} from './discovery.js'
import {YouTubeResolver,firstDirectAudio,raceAudio,playMatch,songInfo} from './youtube.js'
import {catalogSong} from './collections.js'
import {releaseTrack} from './releases.js'
import {ReplayCache} from './replay.js'
import {bandcampAudio} from './bandcamp.js'
import {localRecording} from './library.js'
import {soundcloudMatches} from './soundcloud.js'
import {bandcampMatches} from './bandcamp-search.js'
import {RecordingMemory} from './memory.js'

formats = ['bestaudio[protocol^=http]','bestaudio','best[protocol^=http]','best']
export AUDIO_FORMATS = formats.map((f) -> f+'[format_id!*=_preview]').join('/')
asStream = (iterator,signal) -> Readable.from iterator,{objectMode:false,signal}
unavailable = 'No matching official recording.'
queryName = (q) ->
  throw Error('Enter a song or artist (up to 200 characters).') unless q?.trim() and q.length<=200
  q.trim()

export class PublicAudio
  constructor: (@binary='yt-dlp', @library=process.env.MUSIC_LIBRARY, memory=process.env.K7_MEMORY) ->
    @replays = new ReplayCache()
    @memory = new RecordingMemory memory
    @catalogs = []
    return unless @binary is 'yt-dlp'
    @youtube = new YouTubeResolver()
    @catalogs = [bandcampMatches,soundcloudMatches]
  track: (key,details,open) ->
    source = null
    openSource = (signal,describe,retry=false) =>
      return @openResolved(source,signal,describe) if source and not retry
      @replays.delete(source or key) if retry
      capture = (data) ->
        source = data.sourcePage or source
        describe? data
      open signal,capture,retry
    {resolving:true,...details,openSource}
  fromLink: (external,selection) ->
    {url,service} = external
    details = if selection then {...selection,resolving:false} else {external,name:service}
    @track url,{...details,externalUrl:url},(signal,info,retry) =>
      unless external.id
        # A suggestion carries its artist, title and length, so another copy can be verified.
        return @openResolved(url,signal,info) unless @catalogs.length and service not in ['SoundCloud','Bandcamp'] and selection?.artist and selection.title and selection.duration
        describe = (data) -> info {...data,artist:selection.artist,title:selection.title,name:selection.name}
        return asStream @openFirst([[((scope,report) => @openResolved url,scope,report),5000],@otherCopies(selection)...],signal,describe),signal
      item = await catalogSong(external,within(6000,signal)) or throw Error 'Track unavailable.'
      @fromCatalog(item).openSource signal,info,retry
  fromCatalog: (item,album,index) ->
    title = item.title.replace(/\s*\((?:feat\.?|ft\.?|avec) [^)]*\)$/i,'')
    names = new Set [item.artist.split(/, | & | feat\. /i)[0],item.artist]
    [first,rest...] = Array.from names,(a) -> "#{a} — #{title}".slice(0,200)
    @fromSearch first,rest,item,album,index
  fromSearch: (q,alternatives=[],item,album,index) ->
    name = queryName q
    details = if item then {...item,resolving:false} else {name}
    @track item?.catalogUrl or name,details,(signal,info,retry) =>
      describe = if item then (d) -> info {...d,artist:item.artist,title:item.title,name:item.name} else info
      return asStream(@search(name,signal,info,retry),signal) unless item or alternatives.length
      return asStream @openItem([name,alternatives...],item,album,index,signal,describe,retry),signal if item
      open = (query) => (scope,report) => @search query,scope,report,retry
      asStream @openFirst(([open(query)] for query in [name,alternatives...]),signal,describe),signal
  openFirst: (sources,signal,describe) -> yield from playMatch await raceAudio(signal,sources),describe
  # Verify the published length before any audio reaches the queue.
  openSong: (song,signal,info) ->
    @openResolved song.url,signal,(data) ->
      throw Object.assign(Error(unavailable),code:'K7_DURATION') unless data.duration>0 and Math.abs(song.duration-data.duration)<=(song.tolerance or 2)
      info? data
  otherCopies: (item) ->
    @catalogs.map (matches) => [((scope,report) =>
      found = await matches item,scope
      throw Object.assign(Error('No matching album recording.'),code:'K7_MATCH') unless found.length
      @openFirst found[...2].map((song) => [((inner,tell) => @openSong song,inner,tell),4000]),scope,report
    ),3000]
  # Rank every verified copy of one catalog entry, asking another query only when needed.
  recordings: (item,queries,signal) ->
    found = new Map
    for query in queries
      hits = (await @candidates(query,signal,item)).filter (t) -> catalogMatch(item,t) or albumUpload(item,t)
      found.set t.url,t for t in hits when not found.has t.url
      break if found.size
    # Keep other valid uploads too: the best one can be age-restricted or removed.
    if @youtube and not (found.size and /\bsoundtrack\b/i.test(item.album or ''))
      for query in queries
        rows = (await discover query).map((t) -> {t...,tier:recordingMatch(item,t) or 0.5*otherCut(item,t)}).filter (t) -> t.tier
        signal.throwIfAborted()
        found.set t.url,t for t in rows.sort((a,b) -> b.tier-a.tier) when not found.has t.url
        break if found.size and [...found.values()].some (t) -> t.tier isnt 0.5
    songs = [...found.values()]
    throw Object.assign(Error('Search paused.'),code:'K7_SEARCH') if not songs.length and searchLimited()
    songs
  openItem: (queries,item,album,index,signal,describe,retry) ->
    if @library
      local = await localRecording @library,item,signal
      return yield from local if local
    key = item.catalogUrl
    known = @memory.get key
    if retry and known
      @memory.forget key
      known = null
    matched = await releaseTrack(album,index,signal) if album and not (retry or known)
    pending = null
    tried = new Set [known?.url,matched?.url].filter(Boolean)
    sameItem = {...item,albumArtist:album?.artist}
    nth = (n) => (scope,report) =>
      songs = (await (pending ?= @recordings sameItem,queries,signal)).filter (t) -> not tried.has t.url
      # Another cut of the same recording is the last resort.
      exact = songs.filter (t) -> t.tier isnt 0.5
      songs = exact if exact.length or n < 2
      at = if exact.length then n else 0
      song = songs[if retry and songs.length > 1 then (at+1) % songs.length else at]
      throw Object.assign(Error('No matching album recording.'),code:'K7_MATCH') unless song and at < songs.length
      @openSong song,scope,report
    sources = [known,matched].filter(Boolean).map (song) => [((scope,report) => @openSong song,scope,report),1400]
    youtube = [[nth(0),3000],[nth(1),3000]]
    other = @otherCopies sameItem
    # Ask the reachable catalog first while the other one is refusing searches.
    sources.push (if searchLimited() then [other...,youtube...] else [youtube...,other...])...
    sources.push [nth(2)]
    played = null
    yield from @openFirst sources,signal,(data) ->
      played = data
      describe data
    @memory.remember key,{url:played.sourcePage,duration:played.duration} if played?.sourcePage
  pick: (query,signal) ->
    q = queryName query
    early = instant(q,@youtube,signal).catch(-> null)
    full = @candidates q,signal
    songs = await Promise.race [full,early.then((hits) -> hits or full)]
    signal.throwIfAborted()
    throw Error(unavailable) unless best = songs[0]
    @track best.url,{...songInfo(best),artwork:best.artwork,externalUrl:best.url},(scope,info,retry) => asStream @search(q,scope,info,retry,songs),scope
  candidates: (q,signal,item) ->
    clip = asksForClip q
    rank = (rows) -> rankSongs(q,rows,{known:item?.duration}).filter (t) -> trustedSong(t) and (clip or not isClip(t))
    if item?.album and /\bsoundtrack\b/i.test(item.album)
      album = item.album.replace(/\s*\(original (?:game )?soundtrack\)$/i,'')
      rows = await discover "#{item.artist} #{album} #{item.title}"
      signal.throwIfAborted()
      matches = rows.filter (t) -> albumUpload(item,t)
      return matches if matches.length
    songs = await discover q
    signal.throwIfAborted()
    if item?.album
      uploads = songs.filter (t) -> albumUpload(item,t)
      return uploads if uploads.length
    hits = rank songs
    if edit = ambiguousEdit(q,songs,hits)
      confirmed = await albumEdition(edit,signal).catch(-> null)
      signal.throwIfAborted()
      return [confirmed] if confirmed
    top = songs.find (t) -> t.provider is 'music'
    if not clip and top and not eligible(q,top) and not hits.length and not /\balbum\b/i.test(q)
      hits = rank songs.concat(await discover(q+' album'))
    if edit then hits.filter((t) -> /official audio|album version/i.test(t.title)) else hits
  search: (q,signal,info,retry=false,selection) ->
    songs = selection or await @candidates q,signal
    throw Error(unavailable) unless best = songs[0]
    track = (retry and songs.find((t) -> t.url isnt best.url and sameEdition(best,t))) or best
    return yield from await @openSong track,signal,info unless @catalogs.length and best.artist and best.title and not isClip(best)
    others = songs.filter (t) -> t.url isnt track.url and sameEdition(best,t)
    sources = [track,others[...1]...].map (song) => [((scope,report) => @openSong song,scope,report),4000]
    yield from @openFirst [sources...,@otherCopies(best)...],signal,info
  openResolved: (url,signal,info= ->) ->
    return bandcampAudio(url,signal,info) if /^https:\/\/[a-z\d-]+\.bandcamp\.com\/track\/[\w%-]+$/.test(url)
    return asStream(@open(url,signal,info),signal) unless /^https:\/\/(www|music)\.youtube\.com\//.test(url)
    return cached if cached = @replays.get(url,signal,info)
    metadata = {}
    describe = (data) -> info Object.assign(metadata,data)
    @replays.capture url,@youtubeStream(url,signal,describe),signal,metadata
  youtubeStream: (url,signal,info) ->
    backup = (scope,report) => @open url,scope,report
    return yield from backup(signal,info) unless @youtube
    yield from playMatch await firstDirectAudio(url,signal,@youtube,backup),info
  open: (target,signal,info) ->
    signal.throwIfAborted()
    filters = "!is_live & duration <=? #{MAX_SECONDS} & title !~= (?i)\\b(teaser|preview|snippet|extrait|trailer)\\b"
    # Segmented streams use fixed fragment names in the working directory.
    # Separate folders keep the current song and the preloaded one apart.
    cwd = await mkdtemp join(tmpdir(),'k7-stream-')
    child = spawn @binary, [
      '--ignore-config','--no-plugin-dirs','--no-remote-components','--no-js-runtimes','--js-runtimes',"node:#{process.execPath}"
      '--no-playlist','--playlist-items','1','--no-progress','--quiet','--socket-timeout','5','--retries','2','--fragment-retries','6','--retry-sleep','fragment:0.3'
      '--match-filter',filters,'--print','before_dl:K7%(.{title,track,artist,uploader,duration,thumbnail})j','--no-simulate'
      '-f',AUDIO_FORMATS,'-o','-','--',target], {cwd,stdio:['ignore','pipe','pipe'],signal}
    done = once(child,'close').then (([code]) -> code is 0),(-> false)
    createInterface({input:child.stderr}).on 'line',(line) ->
      return unless info and not signal.aborted and line.startsWith('K7{')
      try
        data = JSON.parse line.slice(2)
        info {...songInfo(data,target),artwork:data.thumbnail} if data.title
      catch err then child.stdout.destroy err
    try
      yield from child.stdout
      throw Error('Source audio unavailable.') unless await done
    finally
      child.kill()
      done.then -> rm(cwd,recursive:true,force:true).catch(->)
      undefined

import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createInterface} from 'node:readline'
import {Readable} from 'node:stream'
import {within,albumUpload,catalogMatch,albumEdition,ambiguousEdit,asksForClip,discover,
  eligible,isClip,rankSongs,sameEdition,trustedSong,instant} from './discovery.js'
import {YouTubeResolver,firstDirectAudio,raceAudio,playMatch,songInfo} from './youtube.js'
import {catalogSong} from './collections.js'
import {releaseTrack} from './releases.js'
import {ReplayCache} from './replay.js'
import {bandcampAudio} from './bandcamp.js'
import {localRecording} from './library.js'

formats = ['bestaudio[protocol^=http]','bestaudio','best[protocol^=http]','best']
export AUDIO_FORMATS = formats.map((f) -> f+'[format_id!*=_preview]').join('/')
asStream = (iterator,signal) -> Readable.from iterator,{objectMode:false,signal}
unavailable = 'No matching official recording.'
queryName = (q) ->
  throw Error('Enter a song or artist (up to 200 characters).') unless q?.trim() and q.length<=200
  q.trim()

export class PublicAudio
  constructor: (@binary='yt-dlp', @library=process.env.MUSIC_LIBRARY) ->
    @replays = new ReplayCache()
    @youtube = new YouTubeResolver() if @binary is 'yt-dlp'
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
      return @openResolved(url,signal,info) unless external.id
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
      open = (query,matched) => (scope,report) =>
        if item
          hits = (await @candidates(query,scope,item)).filter (t) ->
            (not matched or t.url isnt matched.url) and (catalogMatch(item,t) or albumUpload(item,t))
        throw Object.assign(Error('No matching album recording.'),code:'K7_MATCH') if hits and not hits.length
        @search query,scope,report,retry,hits
      openAlbum = (song) => (scope,report) => @search name,scope,report,false,[song]
      library = @library
      stream = ->
        if library and item
          local = await localRecording library,item,signal
          return yield from local if local
        matched = await releaseTrack(album,index,signal) if album and not retry
        sources = ([open(query,matched)] for query in [name,...alternatives])
        sources.unshift [openAlbum(matched),1400] if matched
        yield from playMatch await raceAudio(signal,sources),describe
      asStream stream(),signal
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
    rank = (rows) -> rankSongs(q,rows).filter (t) -> trustedSong(t) and (clip or not isClip(t))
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
    describe = (data) ->
      throw Object.assign(Error(unavailable),code:'K7_DURATION') unless data.duration>=32 and Math.abs(track.duration-data.duration)<=2
      info? data
    yield from await @openResolved track.url,signal,describe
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
    filters = '!is_live & duration <=? 1800 & title !~= (?i)\\b(teaser|preview|snippet|extrait|trailer)\\b'
    child = spawn @binary, [
      '--ignore-config','--no-plugin-dirs','--no-remote-components','--no-js-runtimes','--js-runtimes',"node:#{process.execPath}"
      '--no-playlist','--playlist-items','1','--no-progress','--quiet','--socket-timeout','5','--retries','1','--fragment-retries','1'
      '--match-filter',filters,'--print','before_dl:K7%(.{title,track,artist,uploader,duration,thumbnail})j','--no-simulate'
      '-f',AUDIO_FORMATS,'-o','-','--',target], {stdio:['ignore','pipe','pipe'],signal}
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
    finally child.kill()

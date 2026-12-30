import {LRUCache} from 'lru-cache'
import {MAX_SECONDS,fetchJson,interruptible,isHttps,timedLookup,within} from './metadata.js'

PREFIX = 96 * 1024
export videoId = (url) -> /^https:\/\/(?:www|music)\.youtube\.com\/watch\?v=([\w-]{11})$/.exec(url)?[1]
client =
  clientName: 'IOS_PRODUCER', clientVersion: '0.147.945', deviceMake: 'Apple', deviceModel: 'iPhone16,2'
  userAgent: 'com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)'
  osName: 'iPhone', osVersion: '18.3.2.22D82', hl: 'en'
player = (videoId, signal) ->
  url = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false'
  fields = 'videoDetails(videoId,title,author,lengthSeconds,isPrivate,isLiveContent),playabilityStatus/status,adPlacements,adSlots,streamingData/adaptiveFormats'
  headers = {'user-agent':client.userAgent, 'x-youtube-client-name':'92', 'x-youtube-client-version':client.clientVersion}
  data = await fetchJson url,signal,{context:{client},videoId},headers,fields
  v = data?.videoDetails
  return unless data?.playabilityStatus?.status is 'OK' and v?.videoId is videoId
  return if v.isPrivate or v.isLiveContent or data.adPlacements?.length or data.adSlots?.length
  duration = Number v.lengthSeconds
  f = data.streamingData?.adaptiveFormats?.find (a) ->
    a.itag is 140 and a.url and not (a.drmFamilies?.length or a.licenseInfos?.length) and
      a.audioTrack?.audioIsDefault isnt false and a.mimeType?.startsWith('audio/mp4') and Math.abs(a.approxDurationMs/1000-duration)<2
  return unless f
  {id:videoId, title:v.title, uploader:v.author, duration, url:f.url, filesize:Number(f.contentLength)}
export class YouTubeResolver
  constructor: (@lookup=player) ->
    @pending = new Map
    @records = new LRUCache max:8,ttl:90000,perf:{now: -> Date.now()+1},ttlResolution:0,dispose:(job) -> job.controller.abort()
  close: ->
    job.controller.abort() for job from @pending.values()
    @pending.clear()
    @records.clear()
  invalidate: (data) -> @records.delete data.id if @records.get(data.id)?.value is data
  resolve: (url, speculative=false, signal) ->
    signal?.throwIfAborted()
    return unless id = videoId(url)
    return hit.value if hit = @records.get id
    unless (job = @pending.get id) and not job.controller.signal.aborted
      # Leave two of the six HTTP connections free for actual playback.
      return if speculative and @pending.size>=4
      @pending.set id,job = {controller:new AbortController(),users:0}
      job.promise = timedLookup(job.controller,1800,(scope) => @lookup id,scope).catch(-> null).then (data) =>
        @pending.delete id if @pending.get(id) is job
        return null if job.controller.signal.aborted or data?.id isnt id
        if speculative and not job.users and data.filesize>PREFIX
          request = range data,url,within(1500,job.controller.signal),0,PREFIX
          data.prefix = request.then((r) -> r.arrayBuffer()).then((bytes) -> Buffer.from(bytes) if bytes.byteLength is PREFIX).catch(-> null)
        @records.set id,{value:data,controller:job.controller}
        data
    if signal
      job.users++
      leave = -> job.controller.abort() unless --job.users
      signal.addEventListener 'abort', leave, once:true
      job.promise.then -> signal.removeEventListener 'abort', leave
    job.promise

validate = (data, target) ->
  media = URL.parse data?.url
  throw Error('No direct audio') unless data?.id is videoId(target) and isHttps(media) and media.hostname.endsWith('.googlevideo.com') and
    Number.isSafeInteger(data.filesize) and 0 < data.filesize<=160*1024*1024 and data.title and
    not /\b(teaser|preview|snippet|extrait|trailer)\b/i.test(data.title) and not data.is_live and not data.has_drm and
    0<data.duration<=MAX_SECONDS and (not data.availability or data.availability in ['public','unlisted'])
  media
range = (data,target,signal,start,end) ->
  media = validate data,target
  headers = {Range:"bytes=#{start}-#{end-1}",'User-Agent':client.userAgent}
  for hop in [0..2]
    r = await fetch media, {headers,redirect:'manual',signal}
    location = r.headers.get 'location'
    if location and r.status in [301,302,303,307,308]
      await r.body?.cancel()
      next = validate {...data,url:new URL(location,media).href}, target
      throw Error('Recording changed') unless next.searchParams.get('id') is media.searchParams.get('id')
      media = next
      continue
    exact = r.status is 206 and r.headers.get('content-range') is "bytes #{start}-#{end-1}/#{data.filesize}"
    if (exact or r.status is 200 and not start and end is data.filesize) and r.body and
        /^audio\/(webm|mp4)\b/.test(r.headers.get('content-type')) and Number(r.headers.get('content-length')) is end-start
      data.url = media.href
      return r
    await r.body?.cancel()
    throw Error "Invalid audio response #{r.status}"
  throw Error 'Invalid CDN redirect'
export songInfo = (data,sourcePage) ->
  artist = (data.artist or data.uploader or '').replace(/ - Topic$/, '')
  title = data.track or data.title
  name = if artist and not title?.toLowerCase().startsWith(artist.toLowerCase()+' - ') then "#{artist} — #{title}" else title
  {name,artist,title,duration:Number(data.duration) or undefined,sourcePage,resolving:false}

export directAudio = (data,target,signal,describe) ->
  scope = AbortSignal.any [signal,(controller = new AbortController).signal]
  announce = -> describe? {...songInfo(data,target),filesize:data.filesize}
  # A prefetched stream can wait minutes for the next read. Only time the CDN.
  deadline = -> setTimeout (-> controller.abort()),4000
  timer = deadline()
  try
    validate data,target if data.prefix
    prefix = await data.prefix
    scope.throwIfAborted()
    total = prefix?.length or 0
    if prefix
      delete data.prefix
      announce()
      clearTimeout timer
      yield prefix
      timer = deadline()
    # A prefetch can outlive several connections. Allow the first resume,
    # then one more per MiB delivered, with at least an intro between drops.
    resumes = 0
    resumeAt = total+1
    loop
      r = await range data,target,scope,total,data.filesize
      try
        for await chunk from r.body
          clearTimeout timer
          scope.throwIfAborted()
          announce() unless total
          total += chunk.length
          throw Error('Oversize audio') if total > data.filesize
          yield Buffer.from chunk.buffer,chunk.byteOffset,chunk.byteLength
          timer = deadline()
        return if total is data.filesize
        throw Error('Incomplete audio')
      catch err
        signal.throwIfAborted()
        throw err unless r.status is 206 and resumeAt <= total < data.filesize
        resumeAt = Math.max(total+PREFIX,++resumes*1024*1024)
      clearTimeout timer
      controller.abort()
      scope = AbortSignal.any [signal,(controller = new AbortController).signal]
      timer = deadline()
  finally
    clearTimeout timer
    controller.abort()
transport = (resolver,target,signal,describe,refresh=true) ->
  pending = resolver.resolve target,false,signal
  throw Error('No direct metadata') unless data = await pending
  try
    for await chunk from directAudio data,target,signal,describe
      refresh = false
      yield chunk
    return
  catch err
    signal.throwIfAborted()
    resolver.invalidate? data
    stale = data is pending and err.message is 'Invalid audio response 403'
    throw err unless refresh and (stale or err instanceof TypeError)
    yield from transport resolver,target,signal,describe,false

sourceError = (errors) ->
  return mismatch if mismatch = errors.find (e) -> e?.code is 'K7_DURATION'
  if errors.length and errors.every (e) -> e?.code in ['K7_SEARCH','K7_MATCH']
    return errors.find((e) -> e.code is 'K7_SEARCH') or errors[0]
  Object.assign Error('Audio source unavailable.'),code:'K7_SOURCE'

discarded = new DOMException 'Source discarded.','AbortError'
discard = (job) ->
  job.controller.abort discarded
  return unless job.source
  try job.source?.destroy?()
  try await job.stream?.return?()

# Open a fallback only after the previous attempt times out or rejects.
# A late rejection cannot launch the following attempt a second time.
export raceAudio = (signal,sources) ->
  signal.throwIfAborted()
  jobs = []
  failures = []
  throw sourceError([]) unless sources.length
  result = Promise.withResolvers()
  start = ->
    i = jobs.length
    [open,delay] = sources[i]
    jobs.push job = {controller:new AbortController()}
    scope = AbortSignal.any [signal,job.controller.signal]
    next = -> start() if jobs.length is i+1 and jobs.length < sources.length
    try
      pending = open scope,(details) -> job.details = details
      job.timer = setTimeout(next,delay) if delay? and i+1 < sources.length
      job.source = await pending
      job.stream = job.source[Symbol.asyncIterator]()
      return discard job if scope.aborted
      chunk = await job.stream.next()
      throw Error('Empty recording') if chunk.done or not chunk.value?.length
      job.first = chunk.value
      result.resolve job
    catch err
      return if scope.aborted
      clearTimeout job.timer
      failures.push err
      if failures.length is sources.length then result.reject sourceError(failures) else next()
  try
    match = await interruptible signal, ->
      start()
      result.promise
    signal.throwIfAborted()
    winner = match
  finally
    for job in jobs
      clearTimeout job.timer
      discard job unless job is winner
export firstDirectAudio = (target,signal,primary,backup,hedgeMs=550) ->
  initial = (scope,describe) -> transport primary,target,scope,describe
  retry = (scope,describe) ->
    data = primary.records.peek(videoId(target))?.value or throw Error 'No cached track'
    directAudio {...data,prefix:null},target,scope,describe
  delay = if primary.records then Math.min(160,hedgeMs) else hedgeMs
  raceAudio signal,[[initial,delay],(delay < hedgeMs and [retry,hedgeMs-delay]),[backup]].filter(Boolean)
export playMatch = (match,describe) ->
  throw Error('No matching album recording.') unless match
  try
    describe? match.details if match.details
    yield match.first
    yield from match.stream
  finally
    match.controller.abort()
    await match.stream.return?()

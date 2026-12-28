import {readFileSync} from 'node:fs'
import {albumText} from './albums.js'
import {songInfo} from './youtube.js'
import {librarySearch,searchCatalog,cachedSong,otherCatalog,pendingEdition,equivalent} from './catalog-search.js'
export {librarySearch}
import {LRUCache} from 'lru-cache'
import {sharedMetadata} from './metadata.js'
import {bandcampPage, run} from './bandcamp.js'
import {fetchJson, isHttps, within} from './discovery.js'
cache = new LRUCache max: 24, ttl: 90000
details = new LRUCache max: 250, ttl: 60000
export QUEUE_LIMIT = 200

export identifyExternalLink = (input) ->
  u = URL.parse input?.trim()
  throw Error('Enter an HTTPS track link or a song title.') unless isHttps u
  {hostname:host,pathname:path,searchParams:params} = u
  key = host+path.replace(/\/$/,'')
  if /^(?:(?:www|music|m)\.)?youtube\.com$/.test(host) or host is 'youtu.be'
    id = if host is 'youtu.be' then key.slice(9) else if path is '/watch' then params.get('v') else /^\/(?:shorts|live)\/([\w-]+)\/?$/.exec(path)?[1]
    throw Error('Use a link to one YouTube video.') unless /^[\w-]{11}$/.test(id or '')
    music = host is 'music.youtube.com'
    return {service:(if music then 'YouTube Music' else 'YouTube'),url:"https://#{if music then 'music' else 'www'}.youtube.com/watch?v=#{id}"}
  return {service:'SoundCloud',url:'https://'+key.replace(/^www\./,'')} if /^(www\.)?soundcloud\.com\/[\w-]{1,180}\/[\w-]{1,180}$/.test(key)
  return {service:'Bandcamp',url:'https://'+key} if /^[\w-]+\.bandcamp\.com\/track\/[\w%-]{1,180}$/.test(key)
  if m = /^(?:(?:www|player)\.)?vimeo\.com\/(?:video\/)?(\d{1,20})$/.exec(key)
    return {service:'Vimeo',url:'https://vimeo.com/'+m[1]}
  if m = /^open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/([a-z\d]{22})$/i.exec(key)
    return {service:'Spotify',id:m[1],url:'https://open.spotify.com/track/'+m[1]}
  if m = /^(?:www\.)?deezer\.com\/(?:[a-z]{2}\/)?track\/(\d{1,20})$/.exec(key)
    return {service:'Deezer',id:m[1],url:'https://www.deezer.com/track/'+m[1]}
  if m = /^music\.apple\.com\/([a-z]{2})\/(album|song)\/(?:[^/]+\/)?(\d{1,20})$/i.exec(key)
    album = m[2].toLowerCase() is 'album'
    id = if album then params.get('i') else m[3]
    return {service:'Apple Music',country:m[1],id,url:u.origin+path+(if album then '?i='+id else '')} if /^\d{1,20}$/.test(id)
  throw Error 'Use a YouTube, SoundCloud, Bandcamp, Vimeo, Spotify, Deezer or Apple Music track link.'

keyOf = ({id, service, url}) -> if id then "#{service}:#{id}" else url
text = (value) -> typeof value is 'string' and value.trim()
export findCatalogTrack = (link, catalog) -> catalog.get keyOf(link)

export buildCatalog = (entries = []) ->
  entries = JSON.parse(readFileSync(entries, 'utf8')) if typeof entries is 'string'
  throw Error 'The catalog must be a JSON array.' unless Array.isArray entries
  tracks = new Map
  for {titre, createur, soundcloud, liens = []} in entries
    source = identifyExternalLink soundcloud
    throw Error('Invalid SoundCloud entry.') unless source.service is 'SoundCloud' and text(titre) and text(createur) and Array.isArray(liens)
    track = {name: "#{createur.trim()} — #{titre.trim()}", permalink: source.url}
    for key in [source, liens.map(identifyExternalLink)...].map(keyOf)
      throw Error 'Duplicate link in the catalog.' if tracks.has key
      tracks.set key, track
  tracks

export collectionRequest = (input) ->
  prefix = /^(album|playlist|artiste?)\s+(.+)$/i.exec input
  value = prefix?[2].trim() or input
  parsed = URL.parse value
  if not parsed or prefix and /^[a-z][\w+.-]*:\s+/i.test(value) and not /^https?:/i.test(value)
    return unless prefix
    kind = prefix[1].toLowerCase().replace /e$/, ''
    throw Error 'Paste a public playlist link.' if kind is 'playlist'
    return {provider: "#{kind} search", value}
  return unless isHttps parsed
  {origin, hostname, pathname, searchParams} = parsed
  key = hostname + pathname.replace(/\/$/, '')
  url = origin + pathname
  return {provider: 'apple playlist', value: url} if /^music\.apple\.com\/[a-z]{2}\/playlist\/(?:[^/]+\/)?pl\.[\w-]+$/.test key
  return {provider: 'bandcamp', value: url} if /^[a-z\d-]+\.bandcamp\.com\/album\/[\w%-]+$/.test key
  return {provider: 'extractor', value: url} if /^(?:www\.)?soundcloud\.com\/[\w-]+\/sets\/[\w-]+$/.test key
  if match = /^open\.spotify\.com\/(?:intl-[a-z-]+\/)?((album|playlist|artist)\/[a-zA-Z0-9]{22})$/.exec key
    return {provider: 'spotify', kind: match[2], url: "#{origin}/#{match[1]}", value: "#{origin}/embed/#{match[1]}"}
  if match = /^music\.apple\.com\/([a-z]{2})\/(artist|album)\/(?:[^/]+\/)?(\d+)$/.exec key
    [, country, kind, value] = match
    return {provider: "apple #{kind}", country, value, url} if kind is 'artist' or prefix?[1].toLowerCase() is 'album' or not searchParams.has('i')
  if match = /^(?:www\.)?deezer\.com\/(?:[a-z]{2}\/)?(album|artist)\/(\d{1,20})$/.exec key
    return {provider:'deezer',kind:match[1],value:match[2],url}
  list = searchParams.get 'list'
  if /^[\w-]{2,100}$/.test(list or '') and /^(?:(?:www|music|m)\.)?youtube\.com\/(playlist|watch)$/.test(key)
    return {provider: 'extractor', value: "https://www.youtube.com/playlist?list=#{list}"} if prefix or key.endsWith('/playlist') or not searchParams.has('v')
  throw Error 'Use a supported album or playlist link.' if prefix

fetchHtml = (url, signal, redirect = 'manual') ->
  res = await fetch url, {signal, redirect}
  return res.text() if res.ok
  await res.body?.cancel()
  if redirect is 'manual' and res.status in [301, 302, 307, 308]
    next = URL.parse res.headers.get('location'), url
    return fetchHtml(next, signal, 'error') if next?.origin is 'https://music.apple.com' and next.pathname.includes('/playlist/')
  throw Error 'Collection unavailable.'

item = (artist, title, catalogUrl, ms, image) ->
  cover = image?.replace('{w}', '300').replace('{h}', '300').replace('{f}', 'jpg').replace('100x100bb', '300x300bb')
  {artist, title, name: "#{artist} — #{title}", catalogUrl, duration: (ms / 1000 if ms), cover}
apple = (path, params, signal) -> (await fetchJson(new URL("https://itunes.apple.com/#{path}?#{new URLSearchParams(params)}"), signal)).results
appleItem = (t, url) ->
  song = item t.artistName, t.trackName, url, t.trackTimeMillis, t.artworkUrl100
  song.album = t.collectionName if t.collectionName
  song
artistTracks = (songs,country) ->
  distinct = []
  for song in songs when song.trackName and song.artistName and song.trackId
    track = appleItem song,"https://music.apple.com/#{country}/song/#{song.trackId}"
    prior = distinct.find (other) ->
      other.catalogUrl is track.catalogUrl or (other.title is track.title and other.artist is track.artist and other.explicitness is song.trackExplicitness and
        Math.abs(other.duration-track.duration) <= 1)
    if prior
      (prior.alternates ?= []).push track unless prior.catalogUrl is track.catalogUrl
    else if distinct.length < 10
      distinct.push {...track,explicitness:song.trackExplicitness}
  distinct
trackLink = (url) -> try identifyExternalLink url
script = (html, pattern) ->
  for [, attrs, body] from html.matchAll(/<script\b([^>]*)>(.*?)<\/script>/gs) when pattern.test(attrs)
    try return JSON.parse body
  return

export parseSpotify = (html, kind) ->
  entity = script(html, /__NEXT_DATA__/)?.props?.pageProps?.state?.data?.entity
  rows = if kind is 'track' and entity then [{entity..., subtitle: entity.artists?.map((a) -> a.name).join(', ')}] else entity?.trackList
  tracks = rows?.flatMap (t) ->
    id = /^spotify:track:(\w{22})$/.exec(t.uri)?[1]
    return [] unless id and t.title and t.subtitle
    cover = (if kind is 'album' then entity else t).visualIdentity?.image?[0]?.url
    item t.subtitle, t.title, "https://open.spotify.com/track/#{id}", t.duration, cover
  return {name: entity?.title, tracks: tracks?[...10], total: undefined} if kind is 'artist'
  {name: entity?.title, artist:(entity?.subtitle if kind is 'album'), tracks, total: rows?.length}

export parseApple = (html) ->
  schema = script html, /application\/ld\+json/
  sections = script(html, /serialized-server-data/)?.data?[0]?.data?.sections
  tracks = sections?.find((s) -> s.itemKind is 'trackLockup')?.items?.flatMap (t) ->
    artist = t.subtitleLinks?.map((a) -> a.title).filter(Boolean).join(', ')
    link = trackLink(t.contentDescriptor.url) if t.contentDescriptor?.kind is 'song'
    return [] unless artist and t.title and link?.service is 'Apple Music'
    item artist, t.title, link.url, t.duration, t.artwork?.dictionary?.url
  unless tracks?.length
    tracks = (schema?.track or schema?.tracks or []).flatMap ({url, name}) ->
      if name and (link = trackLink(url))?.service is 'Apple Music' then {name, url: link.url} else []
  {name: schema?.name, total: schema?.numTracks, tracks}

extractTrack = (t) ->
  return [] if not t or /^(private|premium_only|subscriber_only)$/.test(t.availability) or /^\[(private|deleted) video\]$/i.test(t.title)
  if link = trackLink(t.webpage_url) or trackLink(t.url)
    name = t.title or new URL(link.url).pathname.split('/').pop().replaceAll('-', ' ') or link.service
    artist = t.artist or t.uploader or t.channel
    title = t.track or t.title
    duration = Number(t.duration)
    if artist and title and duration > 0 and not link.id
      return {url:link.url,name,artist,title,duration}
    return {url: link.url, name}
  if t.uploader and t.title then {name: "#{t.uploader} — #{t.title}"} else []

load = ({provider, kind, value, country, url}, signal) ->
  switch provider
    when 'spotify' then parseSpotify await fetchHtml(value, signal), kind
    when 'deezer'
      artist = kind is 'artist'
      path = if artist then "artist/#{value}/top?limit=30" else "album/#{value}?limit=#{QUEUE_LIMIT+1}"
      data = await fetchJson "https://api.deezer.com/#{path}",signal
      rows = if artist then data.data else data.tracks?.data
      tracks = []
      seen = new Set
      for t in rows or [] when t.title and t.artist?.name and Number.isSafeInteger(t.id) and not (artist and seen.has(t.id))
        seen.add t.id
        song = item t.artist.name,t.title,"https://www.deezer.com/track/#{t.id}",t.duration*1000,t.album?.cover_medium or data.cover_medium
        song.album = t.album.title if t.album?.title
        tracks.push song
        break if artist and tracks.length is 10
      return {name:tracks[0]?.artist,tracks} if artist
      {name:data.title,artist:data.artist?.name,tracks,total:data.nb_tracks}
    when 'apple playlist' then parseApple await fetchHtml(value, signal)
    when 'bandcamp'
      {artist, current, trackinfo} = await bandcampPage value, signal
      tracks = for {title, title_link, duration} from trackinfo or [] when title and /^\/track\/[\w%-]+$/.test(title_link)
        {name: title, title, artist, url: new URL(title_link, value).href, duration:(duration if Number.isFinite(duration) and duration > 0)}
      {name: current?.title, artist, tracks}
    when 'extractor'
      args = ['--ignore-config', '--flat-playlist', '--dump-single-json', '--playlist-end', String(QUEUE_LIMIT + 1), '--', value]
      {stdout} = await run 'yt-dlp', args, {signal, maxBuffer: 12 * 1024 * 1024}
      {title: name, playlist_count: total, entries} = JSON.parse stdout
      {name, total, tracks: entries?.flatMap(extractTrack)}
    else
      artist = provider is 'apple artist'
      limit = if artist then 30 else QUEUE_LIMIT + 1
      rows = await apple 'lookup', {id: value, country, entity: 'song', limit}, signal
      songs = rows.filter (t) -> t.kind is 'song' and t.artistName and t.trackName
      return {name:rows[0]?.artistName, tracks:artistTracks(songs,country)} if artist
      songs.sort (a, b) -> a.discNumber - b.discNumber or a.trackNumber - b.trackNumber
      tracks = for t in songs[...limit]
        appleItem t, if t.trackId then "https://music.apple.com/#{country}/song/#{t.trackId}" else url
      # Album totals sometimes include a music video or digital booklet.
      discs = new Map(([(s.discNumber or 1),s.trackCount] for s in songs))
      total = rows[0]?.trackCount
      if discs.size is (songs[0]?.discCount or 1) and [...discs.values()].every(Number.isInteger)
        audioCount = [...discs.values()].reduce (sum,n) -> sum+n
        total = audioCount if tracks.length is audioCount
      {name:rows[0]?.collectionName,artist:rows[0]?.artistName,total,tracks}

loadCollection = (request,signal) ->
  key = JSON.stringify request
  signal.throwIfAborted()
  return hit if hit = cache.get key
  sharedMetadata key,signal,(scope) -> readCollection request,key,scope
readCollection = (request,key,signal) ->
  {name, artist, tracks, total} = await load request, signal
  signal.throwIfAborted()
  throw Error 'No public tracks found.' unless tracks?.length
  throw Error 'Collection exceeds the 200-track limit.' if tracks.length > QUEUE_LIMIT or Number(total) > QUEUE_LIMIT
  kind = request.kind or request.provider.split(' ').at(-1)
  if kind is 'album'
    t.album = name for t in tracks
    artist ?= tracks[0].artist
  result = {kind,artist,name: name or 'Collection', tracks, url: request.url or request.value, total: Number(total) or tracks.length}
  if kind is 'album' and result.total > tracks.length
    cache.set key,result,{ttl:10000}
  else cache.set key,result
  result

# Accept a complete listing only if the existing songs are a subsequence
# of the same edition. Never splice individual tracks across catalogs.
completeEdition = (partial,full) ->
  return false unless full.total is partial.total and full.tracks.length is partial.total
  key = (text) -> text and (albumText(text) or text)
  return false unless key(full.artist) is key(partial.artist) and key(full.name) is key(partial.name)
  index = 0
  for track in full.tracks
    expected = partial.tracks[index]
    continue unless key(track.artist) is key(expected.artist) and key(track.title) is key(expected.title)
    continue if track.duration and expected.duration and Math.abs(track.duration-expected.duration)>3
    return true if ++index is partial.tracks.length
  false

export resolveCollection = (request, signal = AbortSignal.timeout(12000), preferred) ->
  if request.provider.endsWith ' search'
    [kind] = request.provider.split ' '
    hits = await searchCatalog kind, request.value, signal
    match = if preferred then hits.find((hit) -> hit.url is preferred) else hits[0]
    return resolveCollection(collectionRequest(preferred),signal) if preferred and not match
    throw Error "#{if kind is 'artist' then 'Artist' else 'Album'} not found." unless match
    primary = collectionRequest match.url
  else
    primary = request
  counterpart = (scope) ->
    return known if known = otherCatalog primary.url
    return pendingEdition(primary.url,scope) unless match
    # The first response can arrive while the second search is still running.
    more = await searchCatalog kind, request.value, scope, true
    more.find((hit) -> equivalent match,hit)?.url
  try
    deadline = if match or otherCatalog(primary.url) then within(3500,signal) else signal
    result = await loadCollection primary,deadline
  catch err
    signal.throwIfAborted()
    throw err if /200-track limit/.test err.message
    alternate = await counterpart signal
    signal.throwIfAborted()
    throw err unless alternate
    return loadCollection collectionRequest(alternate),signal
  return result unless result.kind is 'album' and result.tracks.length < result.total
  try
    check = within 1400,signal
    if alternate = await counterpart check
      full = await loadCollection collectionRequest(alternate),check
      return full if completeEdition result,full
  catch then signal.throwIfAborted()
  result

lookupDetails = (key,signal,lookup) ->
  signal.throwIfAborted()
  return {...cached} if cached = details.get key
  result = await sharedMetadata key,signal,(scope) ->
    data = await lookup scope
    scope.throwIfAborted()
    details.set key,data if data?.name and data.title
    data
  {...result} if result

export catalogSong = (link, signal = AbortSignal.timeout(6500)) ->
  signal.throwIfAborted()
  return {...cached} if cached = cachedSong link.url
  lookupDetails "song:#{link.url}",signal,(scope) -> readSong link,scope
readSong = ({service, country, id, url}, signal) ->
  if service is 'Deezer'
    track = await fetchJson "https://api.deezer.com/track/#{id}",signal
    return unless String(track.id) is id and track.title and track.artist?.name and track.duration
    song = item track.artist.name,track.title,url,track.duration*1000,track.album?.cover_medium
    song.album = track.album.title if track.album?.title
    return song
  if service is 'Spotify'
    return parseSpotify(await fetchHtml("https://open.spotify.com/embed/track/#{id}", signal), 'track').tracks?[0]
  rows = await apple 'lookup', {country, id, entity: 'song'}, signal
  song = rows?.find (row) -> String(row.trackId) is id
  appleItem(song, url) if song?.trackName and song.artistName

export pageTitle = (link, signal = AbortSignal.timeout(1800)) ->
  url = link.url.replace 'https://music.youtube.com/', 'https://www.youtube.com/'
  lookupDetails "caption:#{url}",signal,(scope) -> readCaption {...link,url},scope
readCaption = ({service, url}, signal) ->
  if service is 'Bandcamp'
    {artist, current:{title}} = await bandcampPage url, signal
    return {artist,title,name:[artist,title].filter(Boolean).join(' — ')} if title
  endpoint = {YouTube:'www.youtube.com', 'YouTube Music':'www.youtube.com', SoundCloud:'soundcloud.com', Vimeo:'vimeo.com/api'}[service]
  return unless endpoint
  {title, author_name} = await fetchJson new URL("https://#{endpoint}/oembed?#{new URLSearchParams({url, format: 'json'})}"), signal
  songInfo({title,artist:author_name},url) if typeof title is 'string' and title.trim()

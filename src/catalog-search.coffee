import {albumText, albumInfo, rankAlbums} from './albums.js'
import {bandcampAlbums} from './bandcamp-search.js'
import {LRUCache} from 'lru-cache'
import {interruptible,sharedMetadata} from './metadata.js'
import {fetchJson, normalize, fitsQuery, within, asksForClip, rankSongs, MAX_SECONDS} from './discovery.js'

# Retain only catalog metadata and cover art. Construct listening links from validated IDs.
cache = new LRUCache max:160,ttl:120000
searchText = (kind,term) -> if kind is 'album' then albumText(term) else normalize(term)
export hasResults = (kind,term) -> cache.has "#{kind}:#{searchText(kind,term)}"
pending = new Map()
tracks = new LRUCache max:500,ttl:60000
export cachedSong = (url) -> tracks.get url
editions = new LRUCache max:400,ttl:120000
export otherCatalog = (url) -> editions.get url
export pendingEdition = (url,signal) ->
  return unless url
  # A click carries just a URL, even while the other store is still answering.
  for job from pending.values() when job.kind is 'album' and job.rows.some((row) -> row.url is url)
    await interruptible signal, -> job.done
    return otherCatalog url
  return
export equivalent = (a,b) ->
  return false unless a.key is b.key and a.apple isnt b.apple
  return false if a.count and b.count and a.count isnt b.count
  return false if a.year and b.year and a.year isnt b.year
  !!a.clean is !!b.clean
rememberEditions = (hits,ttl) ->
  # A Discord selection returns only the URL. Retain the matching edition
  # so clicking the suggestion has the same recovery as typing its name.
  for hit in hits when hit.apple
    if other = hits.find((candidate) -> equivalent hit,candidate)
      editions.set hit.url,other.url,{ttl}
      editions.set other.url,hit.url,{ttl}
EDITION_WORDS = /\s+(?:deluxe|expanded|remaster(?:ed)?|anniversary|edition|version)\b/gi
appleFields = {artist:'musicArtist',album:'album',track:'song'}
lookup = (kind,term,apple,signal) ->
  key = JSON.stringify ['search',kind,term.toLowerCase(),apple]
  sharedMetadata key,signal,(scope) -> queryStore kind,term,apple,scope
queryStore = (kind,term,apple,signal) ->
  if apple
    params = new URLSearchParams {term,country:'fr',entity:appleFields[kind],limit:20}
    {results} = await fetchJson new URL("https://itunes.apple.com/search?#{params}"),signal
  else
    params = new URLSearchParams {q:term,limit:20}
    {data:results} = await fetchJson new URL("https://api.deezer.com/search/#{kind}?#{params}"),signal
  rows = []
  for row,rank in results or [] when row
    if apple
      id = row[{artist:'artistId',album:'collectionId',track:'trackId'}[kind]]
      artist = row.artistName
      title = if kind is 'album' then row.collectionName else row.trackName
      duration = row.trackTimeMillis/1000
      url = "https://music.apple.com/fr/#{if kind is 'track' then 'song' else kind}/#{id}"
    else
      id = row.id
      artist = if kind is 'artist' then row.name else row.artist?.name
      title = row.title
      duration = row.duration
      url = "https://www.deezer.com/#{kind}/#{id}"
    continue unless Number.isSafeInteger(id) and id>0 and typeof artist is 'string' and artist.trim()
    continue unless kind is 'artist' or typeof title is 'string' and title.trim()
    continue if kind is 'track' and not (0 < duration <= MAX_SECONDS)
    entry = {artist,title,duration,url,rank,apple}
    if kind is 'track'
      entry.album = if apple then row.collectionName else row.album?.title
      albumId = if apple then row.collectionId else row.album?.id
      # Some track results use a one-song single as the parent collection.
      # Without a track count, let the album search verify the release.
      if entry.album and Number.isSafeInteger(albumId) and albumId>0 and (row.trackCount or row.album?.nb_tracks)>1 and not / - Single$/i.test(entry.album)
        entry.albumUrl = if apple then "https://music.apple.com/fr/album/#{albumId}" else "https://www.deezer.com/album/#{albumId}"
      entry.cover = if apple then row.artworkUrl100?.replace('100x100bb','300x300bb') else row.album?.cover_medium
    Object.assign(entry,albumInfo(row,apple,title)) if kind is 'album'
    rows.push entry
  rows

ranked = (kind,term,rows) ->
  return rankAlbums(term,rows) if kind is 'album'
  query = normalize term
  hits = []
  for row in rows when fitsQuery(query,row.artist,row.title)
    artist = normalize row.artist
    title = normalize row.title
    key = JSON.stringify [artist,title]
    combined = "#{artist} #{title}".trim()
    exact = query in [combined,"#{title} #{artist}",title]
    prefix = combined.startsWith(query) or title.startsWith(query) or "#{title} #{artist}".startsWith(query)
    score = 100*exact + 40*prefix + 10*(artist is query) - row.rank
    hits.push {...row,key,score}
  hits.sort (a,b) -> b.score-a.score or b.apple-a.apple

# Share lookups between keystrokes and submission. A slow provider can fill
# the cache later without holding up a good result from the other provider.
export searchCatalog = (kind,term,signal,waitForBoth=false,quick=false) ->
  signal?.throwIfAborted()
  query = searchText kind,term
  key = fullKey = "#{kind}:#{query}"
  return [] unless query and appleFields[kind]
  if hits = cache.get key
    return hits
  # A mixed /play suggestion needs only the initial album results. Do not
  # broaden a song fragment or cache a partial result as a full album search.
  if quick
    key = "quick:#{key}"
    return hits if hits = cache.get key
  unless job = pending.get key
    # Reuse the last, shorter query while the listener is still typing.
    seed = []
    if kind is 'album'
      for n in [query.length-1..3] by -1 when prior = cache.get("album:#{query.slice(0,n)}")
        seed = rankAlbums term,prior
        break if seed.length
    return seed if pending.size>=16
    job = {kind,rows:[],seed,grace:90,ready:Promise.withResolvers()}
    scope = AbortSignal.timeout 2200
    tasks = [true,false].map (apple) ->
      rows = await lookup kind,term,apple,scope
      job.rows.push rows...
      [top] = ranked kind,term,rows
      if top
        # A partial title can arrive before an exact album on the other service.
        job.grace = 350 if kind is 'album' and (top.format isnt 'album' or top.score<130)
        job.ready.resolve()
    job.done = Promise.allSettled(tasks).then (results) ->
      if not quick and kind is 'album' and not seed.length and not rankAlbums(term,job.rows).length and not scope.aborted
        parts = term.trim().split /\s+/
        if parts.length >= 2
          prefix = parts[...-1].join ' '
          suffix = parts[1..].join ' '
          broader = await Promise.allSettled [lookup(kind,prefix,false,scope),lookup(kind,suffix,true,scope)]
          job.rows.push result.value... for result in broader when result.status is 'fulfilled'
        unless scope.aborted or rankAlbums(term,job.rows).length
          job.rows.push (await bandcampAlbums(term,scope).catch(-> []))...
      pending.delete key
      hits = ranked kind,term,job.rows
      complete = results.every((r) -> r.status is 'fulfilled')
      # Full searches broaden only on a miss. The same positive response
      # from both stores is safe to reuse, unlike an older prefix suggestion.
      target = if quick and complete and hits.length and not pending.has(fullKey) then fullKey else key
      # An edition that no store lists falls back to the usual one.
      job.seed = rankAlbums plain,job.rows if kind is 'album' and not hits.length and not seed.length and (plain = term.replace EDITION_WORDS,'') isnt term
      hits = job.seed unless hits.length
      job.hits = hits
      if hits.length
        ttl = if complete then 120000 else 10000
        rememberEditions hits,ttl if kind is 'album'
        cache.set target,hits,{ttl}
      job.ready.resolve()
    pending.set key,job
  job.ready.resolve() if job.seed[0]?.score>=170
  deadline = within 2000,signal
  timeout = Promise.withResolvers()
  deadline.addEventListener 'abort',timeout.resolve,once:true
  try
    deadline.throwIfAborted()
    await Promise.race [job.ready.promise,timeout.promise]
    unless deadline.aborted
      timer = setTimeout timeout.resolve,job.grace unless waitForBoth
      await Promise.race [job.done,timeout.promise]
    return job.hits if job.hits
    hits = ranked kind,term,job.rows
    if hits.length then hits else job.seed
  finally
    clearTimeout timer
    deadline.removeEventListener 'abort',timeout.resolve

export songMatches = (q,signal,strict=false) ->
  hits = await searchCatalog 'track',q,signal
  if asksForClip q
    # A title can itself be “Video”. Require the complete artist and title.
    matches = hits.filter ({title,artist}) ->
      normalize(title) in ['video','clip'] and normalize(q) in [normalize("#{artist} #{title}"),normalize("#{title} #{artist}")]
  else
    matches = rankSongs q,hits,{suggestions:not strict,known:true}
  for {url,artist,title,duration,album,cover} in matches
    tracks.set url,{artist,title,duration,album,cover,name:"#{artist} — #{title}",catalogUrl:url}
  matches

export librarySearch = (kind,term,signal) ->
  results = new Map
  for {artist,title,url,key,count,year,format,apple,clean} in await searchCatalog(kind,term,signal) when not results.has key
    title += " - #{if format is 'ep' then 'EP' else 'Single'}" if format in ['single','ep'] and not / - (ep|single)$/i.test(title)
    name = if title then "#{title} — #{artist}" else artist
    if kind is 'album'
      # Apple's collection count may include a booklet or a video.
      detail = if apple then year else if count then "#{count} #{if count is 1 then 'track' else 'tracks'}"
      detail = ['Clean',detail].filter(Boolean).join(' · ') if clean
      name = name[...97-detail.length].toWellFormed()+' · '+detail if detail
    results.set key,{name:name[...100].toWellFormed(),value:url}
    break if results.size is 9
  [...results.values()]

# Require the same metadata on a second service before linking a failed track.
export listeningLinks = ({artist,title,duration,url},signal) ->
  return [] unless artist and title and duration
  primary = artist.split(/, | & | feat\. /i)[0]
  hits = await searchCatalog 'track',"#{primary} #{title}",signal,true
  links = new Map()
  for hit in hits when normalize(hit.title) is normalize(title) and Math.abs(hit.duration-duration)<=2
    label = if hit.apple then 'Apple Music' else 'Deezer'
    continue if links.has(label) or new URL(hit.url).hostname is URL.parse(url)?.hostname
    if normalize(hit.artist) isnt normalize(artist)
      continue if hit.apple or normalize(hit.artist) isnt normalize(primary)
      id = new URL(hit.url).pathname.split('/').pop()
      detail = await fetchJson("https://api.deezer.com/track/#{id}",signal).catch(-> null)
      credits = detail?.contributors?.map((row) -> normalize(row.name))
      continue unless credits?.join(' ') is artist.split(/, | & | feat\. /i).map(normalize).join(' ')
    links.set label,{label,url:hit.url}
  [...links.values()]

import {albumText, albumInfo, albumLabel, rankAlbums} from './albums.js'
import {bandcampAlbums} from './bandcamp-search.js'
import {LRUCache} from 'lru-cache'
import {MAX_SECONDS,fetchJson,interruptible,sharedMetadata,upTo,within} from './metadata.js'
import {normalize,queryFilter,asksForClip,rankSongs} from './discovery.js'

# Retain only catalog metadata and cover art. Construct listening links from validated IDs.
cache = new LRUCache max:160,ttl:120000
searchText = (kind,term) -> if kind is 'album' then albumText(term) else normalize(term)
pending = new Map()
export hasResults = (kind,term) ->
  key = "#{kind}:#{searchText(kind,term)}"
  cache.has(key) or pending.get(key)?.preview?
details = new LRUCache max:500,ttl:60000
export cachedSong = (url) -> details.get url
export lookupDetails = (key,signal,lookup) ->
  result = await sharedMetadata key,signal,lookup,details,(data) -> Boolean(data?.name and data.title)
  {...result} if result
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
# Use identical metadata for a clicked suggestion, pasted link or imported track.
export storeUrl = (apple,kind,id,country='fr') ->
  if apple then "https://music.apple.com/#{country}/#{if kind is 'track' then 'song' else kind}/#{id}" else "https://www.deezer.com/#{kind}/#{id}"
export coverArt = (image) -> image?.replace('{w}','300').replace('{h}','300').replace('{f}','jpg').replace('100x100bb','300x300bb')
songData = (row,apple,art) ->
  if apple
    {artistName:artist,trackName:title,collectionName:album} = row
    {artist,title,album,duration:(row.trackTimeMillis/1000 if row.trackTimeMillis),cover:coverArt(row.artworkUrl100)}
  else
    {artist:row.artist?.name,title:row.title,album:row.album?.title,duration:Number(row.duration) or undefined,cover:coverArt(row.album?.cover_medium or art)}
track = ({artist,title,album,duration,cover},catalogUrl) -> {artist,title,album,duration,cover,catalogUrl,name:"#{artist} — #{title}"}
export storeTrack = (row,apple,url,art) -> track songData(row,apple,art),url
queryStore = (kind,term,apple,signal) ->
  if apple
    params = new URLSearchParams {term,country:'fr',entity:appleFields[kind],limit:20}
    {results} = await fetchJson new URL("https://itunes.apple.com/search?#{params}"),signal
  else
    params = new URLSearchParams {q:term,limit:20}
    {data:results} = await fetchJson new URL("https://api.deezer.com/search/#{kind}?#{params}"),signal
  rows = []
  for row,rank in results or [] when row
    id = if apple then row[{artist:'artistId',album:'collectionId',track:'trackId'}[kind]] else row.id
    continue unless Number.isSafeInteger(id) and id>0
    continue if kind is 'album' and not apple and row.album and row.duration
    if kind is 'track'
      entry = songData row,apple
      continue unless 0 < entry.duration <= MAX_SECONDS
      albumId = if apple then row.collectionId else row.album?.id
      # Don't suggest a one-song single as an album.
      if entry.album and Number.isSafeInteger(albumId) and albumId>0 and (row.trackCount or row.album?.nb_tracks)>1 and not / - Single$/i.test(entry.album)
        entry.albumUrl = storeUrl apple,'album',albumId
        entry.release = albumInfo (if apple then row else row.album),apple,entry.album
    else
      artist = if apple then row.artistName else if kind is 'artist' then row.name else row.artist?.name
      title = if kind is 'album' then (if apple then row.collectionName else row.title)
      entry = {artist,title}
    continue unless typeof entry.artist is 'string' and entry.artist.trim()
    continue unless kind is 'artist' or typeof entry.title is 'string' and entry.title.trim()
    Object.assign(entry,albumInfo(row,apple,entry.title)) if kind is 'album'
    rows.push Object.assign entry,{url:storeUrl(apple,kind,id),rank,apple}
  rows

ranked = (term,rows,prior) ->
  query = normalize term
  matches = queryFilter query
  hits = prior.slice()
  for row in rows when matches(row.artist,row.title)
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
  return hits if hits = cache.get key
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
    job = {kind,rows:[],hits:[],seed,grace:90,ready:Promise.withResolvers(),users:0,controller:new AbortController()}
    scope = within 2200,job.controller.signal
    append = (rows) ->
      return unless rows.length
      if kind is 'album'
        job.rows.push rows...
        job.hits = rankAlbums term,job.rows
      else job.hits = ranked term,rows,job.hits
      if top = job.hits[0]
        # A partial title can arrive before an exact album on the other service.
        job.grace = 350 if kind is 'album' and (top.format isnt 'album' or top.score<130)
        job.ready.resolve()
    tasks = [true,false].map (apple) -> lookup(kind,term,apple,scope).then append
    job.done = Promise.allSettled(tasks).then (results) ->
      if not quick and kind is 'album' and not seed.length and not job.hits.length and not scope.aborted
        parts = term.trim().split /\s+/
        if parts.length >= 2
          prefix = parts[...-1].join ' '
          suffix = parts[1..].join ' '
          broader = await Promise.allSettled [lookup(kind,prefix,false,scope),lookup(kind,suffix,true,scope)]
          append broader.flatMap (result) -> result.value or []
        append await bandcampAlbums(term,scope).catch(-> []) unless scope.aborted or job.hits.length
      return if job.controller.signal.aborted
      complete = results.every((r) -> r.status is 'fulfilled')
      # Full searches broaden only on a miss. The same positive response
      # from both stores is safe to reuse, unlike an older prefix suggestion.
      target = if quick and complete and job.hits.length and not pending.has(fullKey) then fullKey else key
      # An edition that no store lists falls back to the usual one.
      job.hits = rankAlbums plain,job.rows if kind is 'album' and not job.hits.length and not seed.length and (plain = term.replace EDITION_WORDS,'') isnt term
      hits = if job.hits.length then job.hits else seed
      if hits.length
        ttl = if complete then 120000 else 10000
        rememberEditions hits,ttl if kind is 'album'
        cache.set target,hits,{ttl}
    .catch((err) -> console.warn 'Catalog unavailable',err.name).finally ->
      pending.delete key if pending.get(key) is job
      job.ready.resolve()
    pending.set key,job
  # Apply the grace period once per lookup. A submit can use the rows just
  # displayed while edition recovery still waits for the other catalog.
  return job.preview if job.preview and not waitForBoth
  strong = job.seed[0]?.score>=170
  job.ready.resolve() if strong
  deadline = within 2000,signal
  job.users++
  # Detach synchronously so an immediate retry cannot inherit an abandoned
  # lookup. Keep the second store running if we already have a usable match.
  cancel = ->
    job.users--
    return if job.users or job.hits.length or pending.get(key) isnt job
    pending.delete key
    job.controller.abort()
  signal?.addEventListener 'abort',cancel,once:true
  try
    await upTo null,job.ready.promise,deadline
    await upTo (job.grace unless waitForBoth),job.done,deadline
  finally
    signal?.removeEventListener 'abort',cancel
    job.users-- unless signal?.aborted
  # The first store may only list a deluxe edition. Until both stores
  # answer, don't displace a better exact match from the preceding input.
  hits = if job.hits.length then job.hits else job.seed
  if pending.get(key) is job and not signal?.aborted
    hits = job.seed if strong and job.seed[0].score >= (hits[0]?.score or 0)
    job.preview = hits if hits.length
  hits

export songMatches = (q,signal,strict=false) ->
  hits = await searchCatalog 'track',q,signal
  if asksForClip q
    # A title can itself be “Video”. Require the complete artist and title.
    matches = hits.filter ({title,artist}) ->
      normalize(title) in ['video','clip'] and normalize(q) in [normalize("#{artist} #{title}"),normalize("#{title} #{artist}")]
  else
    matches = rankSongs q,hits,{suggestions:not strict,known:true}
  details.set row.url,track(row,row.url) for row in matches
  matches

export catalogChoices = (rows,label) ->
  results = new Map
  for row in rows when not results.has row.key
    results.set row.key,{name:label(row)[...100].toWellFormed(),value:row.url}
    break if results.size is 9
  [...results.values()]

# Keep same-name editions separate. Borrow missing metadata only when the
# other catalog has one unambiguous match for this edition.
export albumRows = (hits) ->
  seen = new Set
  for hit in hits
    others = hits.filter (other) -> equivalent hit,other
    if others.length is 1
      hit = {...hit,year:hit.year or others[0].year,count:hit.count or others[0].count}
    key = JSON.stringify [hit.key,hit.year,hit.count,!!hit.clean]
    continue if seen.has key
    seen.add key
    # Apple can include a booklet. Verify conflicting totals and unmatched
    # clean editions against their own songs, never another edition's list.
    verifyCount = hit.apple and not others.length and hit.count > 1 and
      (hit.clean or hits.some (r) -> not r.apple and r.key is hit.key and 0 < r.count < hit.count)
    {...hit,key,verifyCount}

export librarySearch = (kind,term,signal,withDetails=false) ->
  hits = await searchCatalog kind,term,signal
  return catalogChoices(hits,(row) -> row.artist) unless kind is 'album'
  for info in albumRows(hits)[...9]
    {title,artist,format} = info
    title += " - #{if format is 'ep' then 'EP' else 'Single'}" if format in ['single','ep'] and not / - (ep|single)$/i.test(title)
    name = "#{title} — #{artist}"
    choice = {name:albumLabel(name,info),value:info.url}
    choice.album = {name,info} if withDetails
    choice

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

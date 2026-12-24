import {LRUCache} from 'lru-cache'
import {fetchJson, normalize, fitsQuery, within, asksForClip, rankSongs} from './discovery.js'

# Both providers supply metadata only. Never retain a preview or a URL from a search response.
cache = new LRUCache max:160,ttl:120000
pending = new Map()
appleFields = {artist:'musicArtist',album:'album',track:'song'}
lookup = (kind,term,apple,signal) ->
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
    continue if kind is 'track' and not (0 < duration <= 1800)
    rows.push {artist,title,duration,url,rank,apple}
  rows

ranked = (term,rows) ->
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
export searchCatalog = (kind,term,signal,waitForBoth=false) ->
  signal?.throwIfAborted()
  key = "#{kind}:#{normalize(term)}"
  return [] unless normalize(term) and appleFields[kind]
  if hits = cache.get key
    return hits
  unless job = pending.get key
    return [] if pending.size>=16
    job = {rows:[],ready:Promise.withResolvers()}
    scope = AbortSignal.timeout 2200
    tasks = [true,false].map (apple) ->
      rows = await lookup kind,term,apple,scope
      job.rows.push rows...
      job.ready.resolve() if ranked(term,rows).length
    job.done = Promise.allSettled(tasks).then (results) ->
      pending.delete key
      hits = ranked term,job.rows
      if hits.length
        ttl = if results.every((r) -> r.status is 'fulfilled') then 120000 else 10000
        cache.set key,hits,{ttl}
      job.ready.resolve()
    pending.set key,job
  deadline = within 2000,signal
  timeout = Promise.withResolvers()
  deadline.addEventListener 'abort',timeout.resolve,once:true
  try
    deadline.throwIfAborted()
    await Promise.race [job.ready.promise,timeout.promise]
    unless deadline.aborted
      timer = setTimeout timeout.resolve,90 unless waitForBoth
      await Promise.race [job.done,timeout.promise]
    ranked term,job.rows
  finally
    clearTimeout timer
    deadline.removeEventListener 'abort',timeout.resolve

export songMatches = (q,signal,strict=false) ->
  return [] if asksForClip(q)
  hits = await searchCatalog 'track',q,signal
  rankSongs q,hits,{suggestions:not strict}

export librarySearch = (kind,term,signal) ->
  results = new Map
  for {artist,title,url,key} in await searchCatalog(kind,term,signal) when not results.has key
    name = if title then "#{title} — #{artist}" else artist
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

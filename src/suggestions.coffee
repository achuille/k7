import {LRUCache} from 'lru-cache'
import {sharedMetadata,upTo,within} from './metadata.js'
import {pageTitle,collectionRequest,loadCollection,cachedAlbum,previewAlbum} from './collections.js'
import {youtubeRequest} from './ytm.js'
import {songMatches,cachedSong,searchCatalog,hasResults,librarySearch,catalogChoices,albumRows} from './catalog-search.js'
import {complete,promptKey} from './requests.js'
import {albumText,albumLabel,rankAlbums,ALBUM_PREVIEW_MS} from './albums.js'
import {bandcampAlbums} from './bandcamp-search.js'
import {songInfo} from './youtube.js'
import {clock,clip,hasArtistPrefix} from './views.js'
import {discover,rememberSuggestion,rankedChoices,trustedSong,isClip,asksForClip,queryFilter} from './discovery.js'
selections = new LRUCache max:500,ttl:60000
recent = new LRUCache max:200
shown = new LRUCache max:500,ttl:60000
mixedResults = new LRUCache max:100,ttl:3000
previews = new Map()
suggested = (kind) -> (i,q) ->
  hit = shown.get promptKey(i)
  hit[kind] if hit?.query is q
export suggestedSong = suggested 'song'
export suggestedAlbum = suggested 'album'
http = /^https?:/i
export selectedSong = (url) -> selections.get url
export lastSearch = (guild) -> recent.get(guild)?[0] or ''
export remember = (guild,text) ->
  # Recent searches can be shown to everyone, including from the Add modal.
  return if /https?:|ytmusic_free(?:--[\w-]+)?:|\bytm:/i.test text
  value = clip text.trim(),100
  recent.set guild,[...new Set([value,...(recent.get(guild) or [])])][...8] if value
songChoices = (songs) -> catalogChoices songs,({title,artist,duration}) ->
  clip("#{title} — #{artist}",89)+' · '+clock(duration)
albumChoice = (hit,exact=false) ->
  name = "Album · #{hit.albumUrl and hit.album or hit.title}"
  name += " — #{hit.artist}" if hit.artist
  info = hit.release or hit
  {name:albumLabel(name,info),value:hit.albumUrl or hit.url,album:{name,info},exact}
remaster = /\s*\((?:(?:\d{4} )?remaster(?:ed)?(?: \d{4})?|\d{4} mix)\)$/i
soundtrack = /\s*\(original (?:game |motion picture )?soundtrack\)(?:\s*[(\[]expanded edition[)\]])?$/i
# An artist plus a title beats a different artist's song that happens to
# contain the whole query. Don't strip versions such as live, deluxe or remix.
nameMatch = (q,artist,title) ->
  return unless title and artist
  query = albumText q
  act = albumText artist
  bare = title.replace(remaster,'').replace(soundtrack,'')
  names = [albumText(title),albumText(bare),albumText(bare.replace(/(\p{L})\.(?=\p{L})/gu,'$1'))]
  return 'both' if names.some (s) -> s and query in ["#{act} #{s}","#{s} #{act}"]
  'title' if query and query in names
playChoices = (q,signal) ->
  started = performance.now()
  budget = within 800,signal
  tracks = songMatches(q,budget).catch(-> [])
  return songChoices(await tracks) unless q.length>=3 and not asksForClip(q) and albumText(q)
  # If one catalog stalls, keep enough time for the album search.
  fast = await upTo 190,tracks,signal
  signal.throwIfAborted()
  first = fast?[0]
  hasAlbum = first?.albumUrl and nameMatch(q,first.artist,first.album) is 'both'
  if first and (not first.album or hasAlbum) and nameMatch(q,first.artist,first.title) is 'both'
    choices = songChoices fast
    choices.splice 1,0,albumChoice(first) if first.albumUrl
    return choices[...9]
  [songs,albums] = await Promise.all [tracks,searchCatalog('album',q,budget,false,true).catch(-> [])]
  if not songs.length and not albums.length and q.trim().split(/\s+/).length>=3
    deadline = within Math.max(1,Math.floor(1250-(performance.now()-started))),signal
    albums = rankAlbums q,await bandcampAlbums(q,deadline).catch(-> [])
  choices = songChoices songs
  first = songs[0]
  song = first and nameMatch(q,first.artist,first.title)
  seen = new Set
  for hit in albumRows(albums) when hit.format isnt 'single' and hit.count isnt 1 and hit.url.length<=100 and not seen.has(hit.key)
    match = nameMatch(q,hit.artist,hit.title) or nameMatch(q,hit.alias,hit.title)
    continue if song is 'both' and albumText(hit.artist) isnt albumText(first.artist)
    related = song is 'both' and albumText(hit.title).includes(albumText(first.title))
    continue if not (match or related) and hit.score < 60
    seen.add hit.key
    strong = match is 'both' or match is 'title' and albumText(q) isnt albumText(hit.artist)
    wins = strong and (not song or match is 'both' and song isnt 'both')
    index = if wins and seen.size is 1 then 0 else Math.min(choices.length,seen.size+(if song or strong then 0 else 1))
    choices.splice index,0,albumChoice(hit,wins)
    break if seen.size is 2
  if not seen.size and song and first.albumUrl
    choices.splice 1,0,albumChoice(first)
  choices[...9]

# A fast submit can arrive before Discord shows autocomplete. Reuse the same
# short metadata lookup so the decision does not depend on which event won.
mixedChoices = (q,signal) ->
  load = (scope) -> playChoices(q,scope).catch(-> [])
  sharedMetadata "mixed:#{q.toLowerCase()}",signal,load,mixedResults
selection = (q,choice) ->
  return unless http.test choice?.value
  return {album:choice.value} if /^album /i.test(q) or choice.album and choice.exact
  if song = cachedSong choice.value
    {song:song.catalogUrl} if nameMatch(q,song.artist,song.title) is 'both'
export exactChoice = (q,signal) ->
  return if q.length < 3 or q.length>100 or http.test(q) or /^(album|playlist|artiste?)\s/i.test(q)
  hit = selection q,(await mixedChoices q,signal)[0]
  hit?.album or hit?.song

linkChoice = (input,signal) ->
  try request = youtubeRequest input
  return [] unless request and not request.trim and request.link.url.length<=100
  {link,key,kind} = request
  caption = await pageTitle(link,within(650,signal)).catch(->)
  label = if kind is 'playlist' then 'Playlist' else link.service
  title = if caption and caption.artist is caption.title then caption.title else caption?.name
  name = title?.replace(/[\r\n\t]+/g,' ') or key
  [{name:clip("#{label} · #{name}",100),value:link.url}]

catalogSignal = (kind,term,signal) ->
  return signal if hasResults kind,term
  within (if kind is 'album' then 1250 else 850),signal
export suggestions = (guild,value,current = (-> true),mixed=false,signal) ->
  value = value.trim()
  return linkChoice(value,signal) if mixed and /^(?:playlist\s+)?https?:/i.test(value)
  q = clip value,100
  if (m = /^(album|artiste?)\s+(.+)$/i.exec(q)) and not http.test(m[2])
    kind = m[1].toLowerCase().replace(/e$/,'')
    hits = await librarySearch kind,m[2],catalogSignal(kind,m[2],signal),signal?
    return hits if hits.length
    return [{name:clip("Search #{kind}s · #{m[2]}",100),value:q}]
  return [] if http.test(q) or /^(album|playlist|artiste?)\s/i.test(q)
  if q.length>=2
    started = performance.now()
    choices = []
    seen = new Set()
    video = asksForClip q
    # Give the catalogs a head start. A good match needs no video search.
    catalog = if mixed then mixedChoices(q,signal) else songMatches(q,catalogSignal('track',q,signal)).then(songChoices,-> [])
    early = if mixed then await catalog else (await upTo 290,catalog) or []
    return early if early.length or not current()
    remaining = Math.max 1,Math.min(510,840-(performance.now()-started))
    songs = await discover q,remaining
    return [] unless current()
    for song in rankedChoices(q,songs) when trustedSong(song) and (video or not isClip(song))
      {title,artist,duration,url} = song
      name = clip((if hasArtistPrefix(title,artist) then title else "#{title} — #{artist}"),89)+' · '+clock(duration)
      continue if seen.has(name) or seen.has(url)
      rememberSuggestion song unless choices.length
      seen.add(name).add(url)
      selections.set url,{...songInfo(song,url),artwork:song.artwork}
      choices.push {name,value:url}
      break if choices.length is 9
    return choices if choices.length
    late = await catalog
    return late if late.length
  history = recent.get(guild) or []
  items = if q then [q,...history.filter((t) -> t.toLowerCase().includes(q.toLowerCase()))] else history
  {name,value:name} for name in [...new Set(items)][...9]

discard = (pending,keep) ->
  for [link,job] from pending when not keep?(link,job.info)
    pending.delete link
    job.controller.abort()
  return

# Fill cached years before starting up to three lookups. Keep the display
# order independent of the order in which the listings become available.
fillAlbums = (results,pending,signal) ->
  signal.throwIfAborted()
  missing = []
  label = (choice,{year,count}) ->
    {name,info} = choice.album
    choice.name = albumLabel name,{year,count,clean:info.clean}
  visible = results.map (row) ->
    return row unless row.album
    info = row.album.info
    saved = cachedAlbum row.value,info
    return row if saved and saved.year is info.year and saved.count is info.count
    choice = {...row}
    if saved then label choice,saved else missing.push choice
    choice
  return visible unless missing.length and not signal.aborted
  if pending.size
    discard pending,(link) -> missing.some (row) -> row.value is link
    missing.sort (a,b) -> pending.has(b.value)-pending.has(a.value)
  # Bandcamp needs a full artist page after the stores miss. Leave space
  # for it in the same 2.3 s interaction without slowing store previews.
  limit = if /\.bandcamp\.com\/album\//.test(missing[0].value) then 800 else ALBUM_PREVIEW_MS
  budget = AbortSignal.timeout limit
  expires = performance.now()+limit
  cursor = 0
  fastest = limit
  fill = ->
    while cursor < missing.length and not signal.aborted and not budget.aborted
      # Avoid sending a new request that even the fastest listing cannot finish.
      now = performance.now()
      return if cursor >= 3 and now + fastest > expires
      choice = missing[cursor++]
      {info} = choice.album
      link = choice.value
      unless job = pending.get link
        controller = new AbortController()
        promise = previewAlbum link,info,AbortSignal.any([controller.signal,budget])
        pending.set link,job = {info,controller,promise}
      try
        label choice,await job.promise
        fastest = Math.min fastest,performance.now()-now
      catch then continue
      finally pending.delete link if pending.get(link) is job
    return
  await Promise.all (fill() for i in [0...Math.min(3,missing.length)])
  visible

export autocomplete = (i,q,next,resolver) ->
  key = promptKey i
  mixed = i.commandName is 'play'
  [,kind='track',input] = /^(?:(album|playlist|artiste?)\s+)?(.*)$/is.exec q
  if q.length>=2 and input and not http.test(input)
    warm = if mixed and kind is 'track' then mixedResults.has("mixed:#{q.toLowerCase()}") else hasResults(kind.toLowerCase().replace(/e$/,''),input)
    uncached = input unless warm
  # Transfer only the listings that can still match. They keep the first
  # turn's budget and never decide the order of the new results.
  pending = previews.get(key)?.pending or new Map()
  if pending.size
    matches = queryFilter albumText input if kind.toLowerCase() is 'album' and input
    discard pending,(_,row) -> row.artist and row.title and matches? albumText(row.artist),albumText(row.title)
  previews.set key,turn = {pending}
  choices = await complete i,uncached,(signal) ->
    return [] if i.commandName in ['artist','album'] and q.trim() is i.commandName
    if http.test(input) and (mixed or kind is 'album')
      try request = collectionRequest(q)
      if request?.kind is 'album' or request?.provider in ['apple album','bandcamp']
        url = request.url or request.value
        return [] if url.length>100
        album = await loadCollection request,within(700,signal)
        return [albumChoice {title:album.name,artist:album.artist,url,year:album.year,count:album.total}]
    # Deezer search omits release dates. Reuse the same cached listing as
    # playback and cap the work per keystroke. Never delay a direct submit.
    results = await suggestions i.guildId,q,(-> not signal.aborted),mixed,signal
    if results.some((row) -> row.album) then fillAlbums results,pending,signal else results
  if previews.get(key) is turn
    discard pending
    previews.delete key
  return i.respond([]) unless choices
  if i.commandName in ['artist','album']
    for choice in choices when choice.value.startsWith(i.commandName+' ')
      choice.value = choice.value.slice(i.commandName.length+1)
  if hit = selection q,choices[0] then shown.set key,{query:q,...hit}
  else shown.delete key
  if not http.test(q) and not choices[0]?.album and selections.has(choices[0]?.value)
    try resolver?.resolve choices[0].value,true
  i.respond ({name,value:(if next then 'play next '+value else value)} for {name,value} in choices when not next or value.length<=90)

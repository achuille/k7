import {LRUCache} from 'lru-cache'
import {scheduler} from 'node:timers/promises'
import {collectionRequest,identifyExternalLink,librarySearch,pageTitle} from './collections.js'
import {songMatches,cachedSong,searchCatalog,hasResults} from './catalog-search.js'
import {complete} from './requests.js'
import {albumText,rankAlbums} from './albums.js'
import {bandcampAlbums} from './bandcamp-search.js'
import {songInfo} from './youtube.js'
import {clock,clip,hasArtistPrefix} from './views.js'
import {discover,rememberSuggestion,rankedChoices,trustedSong,isClip,asksForClip} from './discovery.js'
selections = new LRUCache max:500,ttl:60000
recent = new LRUCache max:200
shownSongs = new LRUCache max:500,ttl:60000
shownAlbums = new LRUCache max:500,ttl:60000
mixedResults = new LRUCache max:100,ttl:3000
listener = (i) -> "#{i.guildId}:#{i.user.id}"
export suggestedSong = (i,q) ->
  shown = shownSongs.get listener(i)
  shown.url if shown?.query is q
export suggestedAlbum = (i,q) ->
  shown = shownAlbums.get listener(i)
  shown.url if shown?.query is q
http = /^https?:/i
export selectedSong = (url) -> selections.get url
export lastSearch = (guild) -> recent.get(guild)?[0] or ''
export remember = (guild,text) ->
  value = clip text.trim(),100
  recent.set guild,[...new Set([value,...(recent.get(guild) or [])])][...8] if value
catalogChoices = (songs) ->
  choices = new Map()
  for {title,artist,url,duration,key} in songs when not choices.has key
    name = clip("#{title} — #{artist}",89)+' · '+clock(duration)
    choices.set key,{name,value:url}
    break if choices.size is 9
  [...choices.values()]
albumChoice = (title,artist,url,exact=false) ->
  {name:clip("Album · #{title} — #{artist}",100),value:url,album:true,exact}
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
playChoices = (q) ->
  started = performance.now()
  budget = AbortSignal.timeout 800
  tracks = songMatches(q,budget).catch(-> [])
  return catalogChoices(await tracks) unless q.length>=3 and not asksForClip(q) and albumText(q)
  # If one catalog stalls, keep enough time for the album search.
  fast = await Promise.race [tracks,scheduler.wait(190).then(-> null)]
  first = fast?[0]
  hasAlbum = first?.albumUrl and nameMatch(q,first.artist,first.album) is 'both'
  if first and (not first.album or hasAlbum) and nameMatch(q,first.artist,first.title) is 'both'
    choices = catalogChoices fast
    choices.splice 1,0,albumChoice(first.album,first.artist,first.albumUrl) if first.albumUrl
    return choices[...9]
  [songs,albums] = await Promise.all [tracks,searchCatalog('album',q,budget,false,true).catch(-> [])]
  if not songs.length and not albums.length and q.trim().split(/\s+/).length>=3
    deadline = AbortSignal.timeout Math.max(1,Math.floor(1250-(performance.now()-started)))
    albums = rankAlbums q,await bandcampAlbums(q,deadline).catch(-> [])
  choices = catalogChoices songs
  first = songs[0]
  song = first and nameMatch(q,first.artist,first.title)
  seen = new Set
  for hit in albums when hit.format isnt 'single' and hit.count isnt 1 and hit.url.length<=100 and not seen.has(hit.key)
    match = nameMatch q,hit.artist,hit.title
    continue if song is 'both' and albumText(hit.artist) isnt albumText(first.artist)
    related = song is 'both' and albumText(hit.title).includes(albumText(first.title))
    continue if not (match or related) and hit.score < 60
    seen.add hit.key
    strong = match is 'both' or match is 'title' and albumText(q) isnt albumText(hit.artist)
    wins = strong and (not song or match is 'both' and song isnt 'both')
    index = if wins and seen.size is 1 then 0 else Math.min(choices.length,seen.size+(if song or strong then 0 else 1))
    choices.splice index,0,albumChoice(hit.title,hit.artist,hit.url,wins)
    break if seen.size is 2
  if not seen.size and song and first.albumUrl
    choices.splice 1,0,albumChoice(first.album,first.artist,first.albumUrl)
  choices[...9]

# A fast submit can arrive before Discord shows autocomplete. Reuse the same
# short metadata lookup so the decision does not depend on which event won.
mixedChoices = (q) ->
  key = q.toLowerCase()
  return hits if hits = mixedResults.get key
  hits = playChoices(q).catch(-> []).then (rows) ->
    mixedResults.delete(key) if not rows.length and mixedResults.peek(key) is hits
    rows
  mixedResults.set key,hits
  hits
exactSong = (q,url) ->
  if song = cachedSong url
    {artist,title} = song
    song.catalogUrl if nameMatch(q,artist,title) is 'both'
export exactChoice = (q) ->
  return if q.length < 3 or q.length>100 or http.test(q) or /^(album|playlist|artiste?)\s/i.test(q)
  [top] = await mixedChoices q
  if top?.album then (top.value if top.exact) else exactSong q,top?.value

linkChoice = (input) ->
  try
    list = collectionRequest(input)?.value
    if list?.startsWith('https://www.youtube.com/playlist?list=')
      return [] if list.length>100
      link = {service:'YouTube',url:list}
    else
      link = identifyExternalLink input
      return [] unless link.service in ['YouTube','YouTube Music']
  catch then return []
  caption = await pageTitle(link,AbortSignal.timeout(650)).catch(->)
  label = if list then 'Playlist' else link.service
  title = if caption and caption.artist is caption.title then caption.title else caption?.name
  name = title?.replace(/[\r\n\t]+/g,' ') or new URL(link.url).searchParams.get(if list then 'list' else 'v')
  [{name:clip("#{label} · #{name}",100),value:link.url}]

export suggestions = (guild,value,current = (-> true),mixed=false) ->
  return [] if /@[\dhms:]*-[\dhms:]*$/i.test(value.trim()) and http.test(value.trim())
  return linkChoice(value.trim()) if mixed and /^(?:playlist\s+)?https?:/i.test(value.trim())
  q = clip value.trim(),100
  if (m = /^(album|artiste?)\s+(.+)$/i.exec(q)) and not http.test(m[2])
    kind = m[1].toLowerCase().replace(/e$/,'')
    hits = await librarySearch kind,m[2],AbortSignal.timeout(850)
    return hits if hits.length
    return [{name:clip("Search #{kind}s · #{m[2]}",100),value:q}]
  return [] if http.test(q) or /^(album|playlist|artiste?)\s/i.test(q)
  if q.length>=2
    started = performance.now()
    choices = []
    seen = new Set()
    video = asksForClip q
    # Give the catalogs a head start. A good match needs no video search.
    catalog = if mixed then mixedChoices(q) else songMatches(q,AbortSignal.timeout(850)).then(catalogChoices,-> [])
    early = if mixed then await catalog else await Promise.race [catalog,scheduler.wait(290).then(-> [])]
    return early if early.length or not current()
    remaining = Math.max 1,Math.min(510,840-(performance.now()-started))
    for song in rankedChoices(q,await discover(q,remaining)) when trustedSong(song) and (video or not isClip(song))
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
export autocomplete = (i,q,next,resolver) ->
  key = listener i
  mixed = i.commandName is 'play'
  [,kind='track',input] = /^(?:(album|playlist|artiste?)\s+)?(.*)$/is.exec q
  if q.length>=2 and input and not http.test(input)
    warm = if mixed and kind is 'track' then mixedResults.has(q.toLowerCase()) else hasResults(kind.toLowerCase().replace(/e$/,''),input)
    delay = (if input.length<5 then 120 else 45) unless warm
  choices = await complete i,delay,(signal) ->
    return [] if i.commandName in ['artist','album'] and q.trim() is i.commandName
    suggestions i.guildId,q,(-> not signal.aborted),mixed
  return i.respond([]) unless choices
  if i.commandName in ['artist','album']
    for choice in choices when choice.value.startsWith(i.commandName+' ')
      choice.value = choice.value.slice(i.commandName.length+1)
  if (/^album /i.test(q) or choices[0]?.album and choices[0].exact) and http.test(choices[0]?.value)
    shownAlbums.set key,{query:q,url:choices[0].value}
  else shownAlbums.delete key
  shownSongs.delete key
  if song = exactSong q,choices[0]?.value
    shownSongs.set key,{query:q,url:song}
  if not http.test(q) and not choices[0]?.album and selections.has(choices[0]?.value)
    try resolver?.resolve choices[0].value,true
  i.respond ({name,value:(if next then 'play next '+value else value)} for {name,value} in choices when not next or value.length<=90)

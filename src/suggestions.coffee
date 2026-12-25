import {LRUCache} from 'lru-cache'
import {scheduler} from 'node:timers/promises'
import {identifyExternalLink,librarySearch} from './collections.js'
import {songMatches,cachedSong} from './catalog-search.js'
import {songInfo} from './youtube.js'
import {clock,clip,hasArtistPrefix} from './views.js'
import {normalize,discover,rememberSuggestion,rankedChoices,trustedSong,isClip,asksForClip} from './discovery.js'
selections = new LRUCache max:500
recent = new LRUCache max:200
latest = new Map()
shownSongs = new LRUCache max:500,ttl:60000
shownAlbums = new LRUCache max:500,ttl:60000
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
export suggestions = (guild,value,current = -> true) ->
  q = clip value.trim(),100
  if (m = /^(album|artiste?)\s+(.+)$/i.exec(q)) and not http.test(m[2])
    kind = m[1].toLowerCase().replace(/e$/,'')
    hits = await librarySearch kind,m[2],AbortSignal.timeout(850)
    return hits if hits.length
    return [{name:clip("Search #{kind}s · #{m[2]}",100),value:q}]
  return [] if http.test(q) or /^(album|playlist|artiste?)\s/i.test(q)
  if q.length>=2
    budget = AbortSignal.timeout 850
    choices = []
    seen = new Set()
    video = asksForClip q
    # Give the catalogs a head start. A good match needs no video search.
    catalog = songMatches(q,budget).then(catalogChoices,-> [])
    early = await Promise.race [catalog,scheduler.wait(290).then(-> [])]
    return early if early.length or not current()
    for song in rankedChoices(q,await discover(q,510)) when trustedSong(song) and (video or not isClip(song))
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
  latest.set key,turn = Symbol()
  if q.length>=2 and not http.test(q) and not /^(album|playlist|artiste?)\s/i.test(q)
    await scheduler.wait 120
  else await scheduler.yield()
  choices = []
  if latest.get(key) is turn and not (i.commandName in ['artist','album'] and q.trim() is i.commandName)
    choices = await suggestions(i.guildId,q,-> latest.get(key) is turn).catch(-> [])
  return i.respond([]) unless latest.get(key) is turn
  latest.delete key
  if i.commandName in ['artist','album']
    for choice in choices when choice.value.startsWith(i.commandName+' ')
      choice.value = choice.value.slice(i.commandName.length+1)
  if /^album /i.test(q) and http.test(choices[0]?.value)
    shownAlbums.set key,{query:q,url:choices[0].value}
  else shownAlbums.delete key
  shownSongs.delete key
  if song = cachedSong choices[0]?.value
    {artist,title} = song
    if normalize(q) in [normalize("#{artist} #{title}"),normalize("#{title} #{artist}")]
      shownSongs.set key,{query:q,url:song.catalogUrl}
  try resolver?.resolve (if http.test(q) then identifyExternalLink(q).url else choices[0]?.value),true
  i.respond if next then ({name,value:'play next '+value} for {name,value} in choices when value.length<=90) else choices

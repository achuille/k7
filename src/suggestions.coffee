import {LRUCache} from 'lru-cache'
import {scheduler} from 'node:timers/promises'
import {identifyExternalLink,librarySearch} from './collections.js'
import {songMatches} from './catalog-search.js'
import {songInfo} from './youtube.js'
import {clock,clip,hasArtistPrefix} from './views.js'
import {discover,rememberSuggestion,rankedChoices,trustedSong,isClip,asksForClip} from './discovery.js'
selections = new LRUCache max:500
recent = new LRUCache max:200
latest = new Map()
shownAlbums = new LRUCache max:500,ttl:60000
listener = (i) -> "#{i.guildId}:#{i.user.id}"
export suggestedAlbum = (i,q) ->
  shown = shownAlbums.get listener(i)
  shown.url if shown?.query is q
http = /^https?:/i
export selectedSong = (url) -> selections.get url
export lastSearch = (guild) -> recent.get(guild)?[0] or ''
export remember = (guild,text) ->
  value = clip text.trim(),100
  recent.set guild,[...new Set([value,...(recent.get(guild) or [])])][...8] if value
export suggestions = (guild,value) ->
  q = clip value.trim(),100
  if (m = /^(album|artiste?)\s+(.+)$/i.exec(q)) and not http.test(m[2])
    kind = m[1].toLowerCase().replace(/e$/,'')
    hits = await librarySearch kind,m[2],AbortSignal.timeout(850)
    return hits if hits.length
    return [{name:clip("Search #{kind}s · #{m[2]}",100),value:q}]
  return [] if http.test(q) or /^(album|playlist|artiste?)\s/i.test(q)
  if q.length>=2
    budget = AbortSignal.timeout 930
    choices = []
    seen = new Set()
    video = asksForClip q
    for song in rankedChoices(q,await discover(q,580)) when trustedSong(song) and (video or not isClip(song))
      {title,artist,duration,url} = song
      name = clip((if hasArtistPrefix(title,artist) then title else "#{title} — #{artist}"),89)+' · '+clock(duration)
      continue if seen.has(name) or seen.has(url)
      rememberSuggestion song unless choices.length
      seen.add(name).add(url)
      selections.set url,{...songInfo(song,url),artwork:song.artwork}
      choices.push {name,value:url}
      break if choices.length is 9
    return choices if choices.length
    unless video or budget.aborted
      for song in await songMatches(q,budget)
        key = song.key
        continue if seen.has key
        seen.add key
        name = clip("#{song.title} — #{song.artist}",89)+' · '+clock(song.duration)
        choices.push {name,value:song.url}
        break if choices.length is 9
      return choices if choices.length
  history = recent.get(guild) or []
  items = if q then [q,...history.filter((t) -> t.toLowerCase().includes(q.toLowerCase()))] else history
  {name,value:name} for name in [...new Set(items)][...9]
export autocomplete = (i,q,next,resolver) ->
  key = listener i
  latest.set key,turn = Symbol()
  await scheduler.yield()
  choices = []
  if latest.get(key) is turn and not (i.commandName in ['artist','album'] and q.trim() is i.commandName)
    choices = await suggestions(i.guildId,q).catch(-> [])
  return i.respond([]) unless latest.get(key) is turn
  latest.delete key
  if i.commandName in ['artist','album']
    for choice in choices when choice.value.startsWith(i.commandName+' ')
      choice.value = choice.value.slice(i.commandName.length+1)
  if /^album /i.test(q) and http.test(choices[0]?.value)
    shownAlbums.set key,{query:q,url:choices[0].value}
  else shownAlbums.delete key
  try resolver?.resolve (if http.test(q) then identifyExternalLink(q).url else choices[0]?.value),true
  i.respond if next then ({name,value:'play next '+value} for {name,value} in choices when value.length<=90) else choices

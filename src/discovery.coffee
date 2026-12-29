import {setTimeout as wait} from 'node:timers/promises'
import {LRUCache} from 'lru-cache'
import {interruptible,readText,upTo} from './metadata.js'
export fold = (s) -> String(s ? '').normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase()
export isHttps = (u) -> u?.protocol is 'https:' and not (u.username or u.password or u.port)
export within = (ms,signal) -> if signal then AbortSignal.any([signal,AbortSignal.timeout(ms)]) else AbortSignal.timeout(ms)
export fetchJson = (url,signal,body,headers={},fields,tries=2) ->
  options = {signal,redirect:'error'}
  Object.assign(options,method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)) if body
  r = await fetch (if fields then url+'&fields='+fields else url),options
  if r.ok
    data = JSON.parse await readText r
    # Deezer reports its short request quota inside a successful answer.
    return data unless data?.error?.code is 4 and String(url).startsWith('https://api.deezer.com/')
    throw Object.assign(Error('Search failed.'),status:429) unless tries
    await wait 700,undefined,{signal}
    return fetchJson url,signal,body,headers,fields,tries-1
  await r.body?.cancel()
  return fetchJson(url,signal,body,headers) if fields and r.status is 400
  throw Object.assign(Error('Search failed.'),status:r.status)

export MAX_SECONDS = 7200
# Pause a search host after a refusal instead of extending the limit with more requests.
# A refusal can take ten seconds to arrive, long after the caller gave up. The request keeps
# running so its real answer is known, and two overdue requests hold back new ones.
OVERDUE = 2000
PATIENCE = 12000
limits = new Map
paused = (limit) -> limit and (limit.late >= 2 or Date.now() < limit.until)
export guarded = (host,signal,request) ->
  signal.throwIfAborted()
  limits.set host,limit = {until:0,strikes:0,late:0} unless limit = limits.get host
  throw Object.assign Error('Search paused.'),code:'K7_SEARCH' if paused limit
  overdue = false
  timer = setTimeout (-> overdue = true; limit.late++),OVERDUE
  timer.unref()
  pause = ->
    return if Date.now() < limit.until
    limit.until = Date.now()+Math.min(900000,60000*2**limit.strikes)
    limit.strikes++
  await interruptible signal, ->
    try
      deadline = AbortSignal.timeout PATIENCE
      result = await interruptible deadline, -> request deadline
      limit.strikes = 0 unless Date.now() < limit.until
      result
    catch err
      pause() if err.status in [403,429] or err.name is 'TimeoutError'
      throw err
    finally
      clearTimeout timer
      limit.late-- if overdue
export searchLimited = -> [...limits.values()].some paused
export searchResumeAt = -> Math.max 0, ...[...limits.values()].map((limit) -> limit.until)
export clearLimits = -> limits.clear()

memo = (fn) ->
  cache = new Map()
  (key) ->
    return fn key unless typeof key is 'string' and key.length <= 200
    return hit if (hit = cache.get key)?
    cache.clear() if cache.size >= 128
    cache.set key, hit = fn key
    hit
export normalize = memo (s) -> fold(s).replace(/&/g,' and ').replace(/[^\p{L}\p{N}]+/gu,' ').trim()
words = (s) -> if text = normalize(s) then text.split(' ') else []
cleanQuery = (q) -> normalize q.replace(/\b(?:lyrics?|paroles|official|officiel|audio|video|clip)\b/gi,'')
exactTitle = (q,a,t) -> q in [t,"#{a} #{t}","#{t} #{a}"]
primary = (s) -> normalize s?.split(/, | & | feat\. /i)[0]
PAREN = /\s*\((?:feat\.?|ft\.?|avec|radio edit|remaster(?:ed)?)[^)]*\)/gi
CLIP = /\b(?:clip|music video|official video|video officielle?|videoclip|video clip)\b/
export asksForClip = (q) -> CLIP.test(text = normalize(q)) or /\bvideo$/.test(text)
export trustedSong = (s) -> s.provider is 'music' or s.official or s.topic
export isClip = (s) -> s.videoType is 'MUSIC_VIDEO_TYPE_OMV' or CLIP.test(normalize(s.title))
groups = [
  'edit', 'remix|rework|bootleg|flip|mash ?up', 'slowed|ralenti|reverb|slower|daycore', 'karaoke|instrumental',
  'live|concert|session', 'acoustic|acoustique|unplugged', 'extended|long version', 'tutorial|reaction|review|explained|making of',
  'cover|tribute|reprise|originally performed|as performed|made famous|lullaby',
  'radio (?:edit|mix)|(?:short|single) (?:edit|version)',
  '(?:12|club|dub|vip|dance|alternate) mix|alternative version|demo|re recorded',
  'dj set|full album|compilation|megamix|hour loop|1 hour',
  'nightcore|spee?d ?up|accelerated|accelere|pitch(?:ed)?(?: up| down)?|high pitched|chipmunk|8d|bass boosted',
].map (pattern) -> new RegExp "\\b(?:#{pattern})\\b"
mask = memo (s) -> groups.reduce ((bits,re,i) -> if re.test(s) then bits | (1 << i) else bits),0
export baseTitle = (s,artist=normalize(s.artist)) ->
  name = normalize String(s.title or '').replace(PAREN,'')
  name = name.slice(artist.length+1) if artist and name.startsWith(artist+' ')
  name.replace /\s+(?:official audio|audio officiel|album version|original mix|official music video|official video)$/, ''
norm = (song) ->
  artist = normalize song.artist
  raw = normalize song.title
  {song,artist,raw,title:baseTitle(song,artist),clip:isClip(song),mods:mask(raw)}
similar = (a,b) ->
  return true if a is b
  return false if Math.min(a.length,b.length)<4 or Math.abs(a.length-b.length)>1
  i = 0
  i++ while a[i] is b[i]
  [a,b] = [b,a] if a.length < b.length
  a.slice(i+1) is b.slice(if a.length>b.length then i else i+1) or
    (a[i] is b[i+1] and a[i+1] is b[i] and a.slice(i+2) is b.slice(i+2))
coverage = (query,candidate) ->
  keys = if Array.isArray(query) then query else [...new Set(words(query))]
  tokens = words candidate
  joined = tokens.join ''
  tokens.push tokens[i-1]+t for t,i in tokens when i and tokens[i-1].length>1 and t.length>1
  hit = (w) ->
    return 1 if w in tokens or w.length>4 and joined.includes(w)
    if tokens.some((t) -> similar(w,t)) then 0.84 else 0
  keys.reduce(((sum,w) -> sum+hit(w)),0) / (keys.length or 1)
# A catalog entry supplies the length, so interludes and long tracks are valid.
allowed = (req,{song,raw,mods},requested=mask(req),known) ->
  [least,most] = if known then [1,MAX_SECONDS] else [32,1800]
  Boolean(song.title and song.url and least<=song.duration<=most) and not (mods & ~requested) and
    not /\b(preview|teaser|snippet|extrait|trailer|shorts|sneak peek|audio commentary|votez pour|interview|behind the scenes)\b/.test(raw) and
    (not /\b(mix|version)\b/.test(raw) or /\b(original|album) (mix|version)\b/.test(raw) or
      /\b(mix|version|extended|club|instrumental|radio|acoustic|live|remix)\b/.test(req))
export eligible = (q,s) -> allowed normalize(q),norm(s)
original = (s,lead) -> trustedSong(s) and not isClip(s) and normalize(s.artist) is lead.artist and baseTitle(s) is lead.title
export ambiguousEdit = (q,songs,ranked) ->
  top = songs.find (t) -> t.provider is 'music' and not t.rank
  return unless top and /\(radio edit\)$/i.test(top.title) and not (asksForClip(q) or eligible(q,top))
  s = norm top
  return top if exactTitle(normalize(q),s.artist,s.title) and not ranked.some((t) -> original(t,s) and /\bofficial audio\b/i.test(t.title))
export albumEdition = (top,signal) ->
  s = norm top
  params = new URLSearchParams term:"#{top.artist} #{s.title}",country:'FR',entity:'song',limit:5
  [hit] = (await fetchJson('https://itunes.apple.com/search?'+params,within(1000,signal))).results
  return top if hit?.collectionName and not / - (single|ep)$/i.test(hit.collectionName) and
    normalize(hit.artistName) is s.artist and normalize(hit.trackName) is s.raw and
    Math.abs(hit.trackTimeMillis/1000-top.duration)<=2 and allowed(s.raw,s,s.mods)
# Every typed word must have a counterpart, including the unfinished word.
export queryFilter = (q) ->
  required = words q
  (artist,title='') ->
    tokens = words "#{artist} #{title}"
    joined = tokens.join ''
    required.every (word) ->
      (word.length >= 4 and joined.includes(word)) or tokens.some (token) ->
        token.startsWith(word) or similar(word,token)

export rankedChoices = (q,songs) ->
  all = rankSongs q,songs,suggestions:true
  first = if q.includes(' — ') then rankSongs(q,songs) else playable(all,songs,words(cleanQuery(q)).length,false)
  return [] if ambiguousEdit(q,songs,first)
  matches = queryFilter cleanQuery q
  unique = new Map()
  unique.set s.url,s for s in first.concat(all) when matches(s.artist,baseTitle(s))
  [...unique.values()]
export rankSongs = (q,songs,{suggestions,known}={}) ->
  request = normalize q
  clean = cleanQuery q
  clip = asksForClip q
  mods = mask clean
  requested = words clean
  keys = [...new Set(requested)]
  parts = q.split(' — ').map normalize
  items = songs.map norm
  lead = items.find (s) -> s.song.provider is 'music' and s.song.rank is 0
  pinned = lead?.artist and requested.length>1 and " #{clean} ".includes(" #{lead.artist} ") and not /\b(remix|rework|cover|bootleg|mashup)\b/.test(clean)
  unique = new Map()
  for s in items when allowed(request,s,mods,known) and (not clip or s.clip)
    {song,raw,artist,title} = s
    continue if pinned and artist isnt lead.artist and not artist.startsWith(lead.artist+' ')
    continue if /\b(tribute|karaoke|cover)\b/.test(artist) and not clean.includes(artist)
    continue if mods and (mods & ~mask(raw+' '+artist))
    byArtist = (p,i) -> p is artist or p.startsWith(artist+' ') or artist.startsWith(p+' ') or
      (trustedSong(song) and parts[1-i] is title and similar(p,artist))
    continue if not suggestions and parts.length is 2 and not parts.some(byArtist)
    matched = coverage keys,"#{artist} #{title} #{raw}"
    score = 65*matched + 24/(1+(song.rank ? 0)*0.5)
    score += if song.provider is 'music' then 11 else if song.official then 7 else 0
    score += 15 if lead?.artist and artist is lead.artist and title is lead.title
    score += 11 if artist is clean or exactTitle(clean,artist,title)
    score += 50 if artist and title and clean in ["#{artist} #{title}","#{title} #{artist}"]
    score += 3 if title.includes clean
    if s.clip then score += (if clip then 35 else -34)
    else score += 6 if song.topic or /\b(official audio|audio officiel|album version)\b/.test(raw)
    unique.set song.url,{...song,matched,score} if score > (unique.get(song.url)?.score ? -Infinity)
  ranked = [...unique.values()].sort (a,b) -> b.score-a.score
  return [] if lead and not clip and not allowed(request,lead,mods,known) and exactTitle(clean,lead.artist,lead.title) and not ranked.some((t) -> original(t,lead))
  if suggestions then ranked else playable(ranked,songs,requested.length,parts.length>1)
playable = (ranked,songs,count,split) ->
  strong = ranked.filter (s) -> s.matched>=0.78
  return strong if strong.length and (count<6 or split or strong[0].rank<3)
  return [] if count<3 or split
  agreed = ranked.filter (s) -> s.provider is 'music' and s.rank<2 and songs.some (v) ->
    v.provider is 'video' and v.rank<3 and sameRecording(s,v)
  if agreed.length then agreed else strong
# A remaster can be dated on the song or on its parent release, in either order.
MASTER = /\b(?:(\d{4}) (?:digital(?:ly)? )?)?remaster(?:ed)?(?: (?:in )?(\d{4}))?\b/
master = ({title,album}) -> MASTER.exec(normalize title) or MASTER.exec(normalize album)
symbol = (s) -> /^[^\p{L}\p{N}\s(\[]+(?=\s*(?:$|[(\[]))/u.exec(s)?[0]
compatibleEdition = (record,song) ->
  return false unless symbol(record.title) is symbol(song.title)
  return true unless /remaster/i.test(song.title) or /remaster/i.test(song.album)
  return true unless offered = master song
  return false unless wanted = master record
  year = wanted[1] or wanted[2]
  not year or year in [offered[1],offered[2]]
editionPair = (a,b) ->
  titles = [baseTitle(a),baseTitle(b)]
  return titles unless /remaster/i.test b.title
  title.replace(/ \d{4} (?:digital(?:ly)? )?remaster(?:ed)?$/, '') for title in titles
export sameEdition = (a,b) ->
  return true if a.url and a.url is b.url
  return false unless Math.abs(a.duration-b.duration)<=2 and compatibleEdition(a,b)
  [x,y] = editionPair a,b
  x is y and normalize(a.artist) is normalize(b.artist) and isClip(a) is isClip(b) and
    mask(normalize(a.title)) is mask(normalize(b.title))
# Soundtrack uploads often put the album before the track name.
export albumUpload = (record,song) ->
  return false unless record.album and record.duration and song.provider is 'video'
  album = normalize record.album.replace(/\s*\(original (?:game )?soundtrack\)$/i,'')
  return false unless album and normalize(song.artist) is normalize(record.artist)
  return false unless normalize(song.title) in ["#{album} official #{normalize(record.title)}", "#{album} #{normalize(record.title)}"]
  Math.abs(song.duration-record.duration)<=3
export catalogMatch = (record,candidate) -> compatibleEdition(record,candidate) and exactRecording(record,candidate)
exactRecording = (record,candidate) ->
  return false if record.duration and Math.abs(record.duration-candidate.duration)>Math.max(3,record.duration*0.012)
  performer = primary candidate.artist
  return false unless performer and (performer is primary(record.artist) or normalize(candidate.artist) is normalize(record.artist))
  return true if record.title and record.title is candidate.title
  raw = normalize record.title
  return false if /\bradio edit\b/.test(raw) isnt /\bradio edit\b/.test(normalize(candidate.title))
  [title,copy] = editionPair record,candidate
  Boolean(title and copy) and (title.replaceAll(' ','') is copy.replaceAll(' ','') or
    copy.startsWith(title+' x ') and " #{normalize(record.artist)} #{raw} ".includes(" #{copy.slice(title.length+3)} "))
# Store credits differ between services. Drop only notes that never name another recording.
CREDIT = /[(\[](?:(?:feat|ft|with|avec|prod)\b|bof\b|bande originale|from\b|(?:\d{4} )?(?:digital )?remaster|album version|official|audio|visuali[sz]er|lyrics?|hd\b|hq\b)[^)\]]*[)\]]?/gi
export primaryArtist = (s) -> String(s or '').split(/, | & | feat\. | x /i)[0].trim()
export plainTitle = (s) -> String(s or '').replace(CREDIT,' ').replace(/\s(?:ft|feat)\.?\s.+$/i,'').replace(/\s+/g,' ').trim() or String(s or '')
FILLER = new Set 'official audio video lyrics lyric hd hq prod by ft feat with and explicit full song track music visualizer'.split ' '
# Tracks that run into each other are cut at different points on each release.
export otherCut = (record,song) ->
  return false unless trustedSong(song) and not isClip(song) and record.duration>0
  return false if Math.abs(record.duration-song.duration) > Math.min(15,Math.max(5,record.duration*0.05))
  recordingMatch(record,{song...,duration:record.duration}) >= 2
# 3: same artist and title. 2: same with other credits. 1: a labeled upload. 0: no match.
export recordingMatch = (record,song) ->
  gap = Math.abs record.duration-song.duration
  return 0 unless record.duration > 0 and gap <= Math.max(3,record.duration*0.012) and compatibleEdition(record,song)
  return (if isClip(song) then 1 else 3) if exactRecording(record,song) or albumUpload(record,song)
  return 0 if gap > 2
  wanted = normalize plainTitle record.title
  return 0 unless wanted
  mods = mask normalize song.title
  return 0 if mods isnt (mods & mask(normalize record.title))
  return 0 if mask(wanted) and not mods
  title = normalize plainTitle song.title
  artist = normalize song.artist.replace(/ - Topic$/,'')
  names = [record.artist,primaryArtist(record.artist),record.albumArtist].filter(Boolean).map normalize
  own = artist in names or normalize(primaryArtist song.artist) in names
  # Stores word the same live or edition note differently.
  noted = own and gap <= 1.5 and mods and not isClip(song) and /[(\[]/.test(song.title) and
    normalize(song.title.split(/[(\[]/)[0]) is normalize(record.title.split(/[(\[]/)[0]) and
    coverage(wanted,title) >= 0.75 and coverage(title,wanted) >= 0.75 and String(wanted.match(/\d+/g)) is String(title.match(/\d+/g))
  return 2 if noted
  return (if isClip(song) then 1 else 2) if own and (title is wanted or names.some (name) -> title in ["#{name} #{wanted}","#{wanted} #{name}"])
  return 0 if gap > 1.5 or isClip(song)
  lead = names.find (name) -> name and " #{title} ".includes(" #{name} ")
  return 0 unless lead and " #{title} ".includes(" #{wanted} ")
  known = new Set words "#{record.artist} #{record.albumArtist or ''} #{record.title} #{record.album or ''}"
  if words(title).every((word) -> known.has(word) or FILLER.has(word)) then 1 else 0
export sameRecording = (a,b) ->
  text = "#{b.artist} #{b.title}"
  Math.abs(a.duration-b.duration)<=Math.max(8,a.duration*0.05) and coverage(a.title.replace(PAREN,''),text)>=0.9 and coverage(a.artist,text)>=0.8
providers = [
  {host:'www.youtube.com', clientName:'WEB', clientVersion:'2.20261201.01.00', params:'EgIQAQ==', renderer:'videoRenderer',
    fields:'contents/twoColumnSearchResultsRenderer/primaryContents/sectionListRenderer/contents/itemSectionRenderer/contents/videoRenderer(videoId,ownerText,longBylineText,title,lengthText,ownerBadges/metadataBadgeRenderer/style)'},
  {host:'music.youtube.com', clientName:'WEB_REMIX', clientVersion:'1.20261201.01.00', params:'EgWKAQIIAWoMEA4QChADEAQQCRAF', renderer:'musicResponsiveListItemRenderer',
    fields:'contents/tabbedSearchResultsRenderer/tabs/tabRenderer/content/sectionListRenderer/contents/musicShelfRenderer/contents/musicResponsiveListItemRenderer(thumbnail/musicThumbnailRenderer/thumbnail/thumbnails/url,playlistItemData/videoId,flexColumns/musicResponsiveListItemFlexColumnRenderer/text/runs/text,overlay/musicItemThumbnailOverlayRenderer/content/musicPlayButtonRenderer/playNavigationEndpoint/watchEndpoint/watchEndpointMusicSupportedConfigs/watchEndpointMusicConfig/musicVideoType)'},
]
export line = (obj) -> obj?.runs?.map((r) -> r.text).join('') or obj?.simpleText or ''
export seconds = (s) -> s.split(':').reduce(((n,v) -> n*60+Number(v)),0) if /^(?:\d+:)?\d+:[0-5]\d$/.test(s)
export column = (row,i) -> row.flexColumns?[i]?.musicResponsiveListItemFlexColumnRenderer?.text
# Follow display order, without recursively walking every section after a hit.
export renderers = (root,key) ->
  stack = [root]
  while stack.length
    node = stack.pop()
    continue unless node and typeof node is 'object'
    if node[key] then yield node[key]
    else stack.push child for child in Object.values(node) by -1
  return
export youtubeApi = (music,method,params,fields,signal,hl='en') ->
  {host,clientName,clientVersion} = providers[Number(music)]
  context = {client:{clientName,clientVersion,hl,gl:'FR'}}
  guarded host,signal,(scope) -> fetchJson "https://#{host}/youtubei/v1/#{method}?prettyPrint=false",scope,{context,params...},{},fields
export youtubeResults = (data,music,quick=false) ->
  songs = []
  for row from renderers data.contents,providers[Number(music)].renderer
    id = if music then row.playlistItemData?.videoId else row.videoId
    continue unless /^[\w-]{11}$/.test(id or '')
    runs = column(row,1)?.runs or []
    owner = line(row.ownerText or row.longBylineText)
    topic = not music and owner.endsWith(' - Topic')
    artist = if music then runs[if quick then 2 else 0]?.text else owner.replace(/ - Topic$/,'')
    title = line(if music then column(row,0) else row.title)
    duration = seconds(if music then runs.at(-1)?.text else line(row.lengthText))
    continue unless artist and title and (duration or quick)
    videoType = row.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig?.musicVideoType
    official = music or row.ownerBadges?.some((b) -> /ARTIST/.test(b.metadataBadgeRenderer?.style))
    artwork = row.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails?.at(-1)?.url
    songs.push {artist,title,duration,topic,videoType,official,artwork,rank:songs.length,provider:(if music then 'music' else 'video'),url:"https://www.youtube.com/watch?v=#{id}"}
    break if songs.length is 16
  songs
youtube = (query,music,quick=false) ->
  {params,fields} = providers[Number(music)]
  data = if quick
    await youtubeApi music,'music/get_search_suggestions',{input:query},null,within(350),'fr'
  else await youtubeApi music,'search',{query,params},fields,within(1900),'fr'
  youtubeResults data,music,quick

cache = new LRUCache max:120
pending = new Map()
exactTracks = new LRUCache max:120,ttl:90000
exactKeys = (song) ->
  {artist,raw,mods,clip} = norm song
  return [] unless song.videoType is 'MUSIC_VIDEO_TYPE_ATV' and artist and raw and not (mods or clip)
  [artist+' '+raw,raw+' '+artist]
export rememberSuggestion = (song) ->
  return if song.rank
  for key in exactKeys(song)
    prior = exactTracks.get key
    exactTracks.set key, if prior is false or prior and prior.url isnt song.url then false else song

# Verify a unique album track with the actual player before accepting a fast suggestion.
export instant = (q,resolver,signal) ->
  key = normalize q
  return if not resolver or key.length<3 or cache.has(q.toLowerCase()) or exactTracks.has(key) or pending.has(q.toLowerCase())
  rows = await youtube q,true,true
  hits = rows.filter (s) -> key in exactKeys(s)
  song = if hits.length then hits[0] else rows.find (s) -> normalize(s.artist) is key and exactKeys(s).length
  return unless song and hits.length<=1 and not signal.aborted
  data = await resolver.resolve song.url,false,signal
  return unless data and normalize(data.title) is normalize(song.title) and normalize(data.uploader?.replace(/ - Topic$/,'')) is normalize(song.artist)
  song.duration = data.duration
  return [song] if eligible(q,song) and not asksForClip(q)
export discover = (q,budget=0) ->
  key = q.trim().toLowerCase().replace(/\s+/g,' ')
  return hit if hit = cache.get key
  return [exact] if not budget and exact = exactTracks.get normalize(key)
  unless req = pending.get key
    return [] if pending.size>=16
    rows = [[],[]]
    tasks = [true,false].map (music,i) -> youtube(q,music).then (songs) -> rows[i] = songs
    done = Promise.allSettled(tasks).then (results) ->
      pending.delete key
      songs = rows.flat()
      ttl = if results.some((t) -> t.status is 'rejected') then 10000 else 180000
      cache.set(key,songs,{ttl}) if songs.length
      songs
    pending.set key,req = {rows,music:tasks[0],done}
  {rows,music,done} = req
  if budget
    available = music.then (songs) -> if not asksForClip(q) and rankedChoices(q,songs).some((t) -> not isClip(t)) then rows.flat() else done
    return (await upTo budget,available.catch(-> done)) or rows.flat()
  return done if asksForClip q
  [hit] = rankSongs q,await music.catch(-> [])
  return done unless hit and not hit.rank and hit.videoType is 'MUSIC_VIDEO_TYPE_ATV'
  {artist,title,clip} = norm hit
  clean = cleanQuery q
  exact = artist is clean or exactTitle(clean,artist,title) or q.includes(' — ') and title in q.split(' — ').map(normalize) and hit.matched>=0.9
  if exact and not clip then rows.flat() else done

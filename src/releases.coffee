import {albumUpload, fetchJson, fold, within} from './discovery.js'

# Resolve once per import. Cache identifiers only, never signed audio URLs.
releases = new WeakMap
key = (s) -> fold(s).replace(/[^\p{L}\p{N}]+/gu,' ').trim()
artistKey = (s) -> key s?.replace(/\s*(?:,|&| feat\.)\s*/gi,' ')
albumKey = (s) -> key s.replace(/\s+- (?:EP|Single)$/i,'')
trackKey = (s) -> key(s).replace(/ album version$/, '')
text = (field) -> field?.runs?.map((r) -> r.text).join('') or ''
column = (row,i) -> text row.flexColumns?[i]?.musicResponsiveListItemFlexColumnRenderer?.text
find = (node,key) ->
  return [] unless node and typeof node is 'object'
  return [node[key]] if node[key]
  Object.values(node).flatMap (child) -> find child,key

api = (method,params,signal,music=true) ->
  host = if music then 'music' else 'www'
  [clientName,clientVersion] = if music then ['WEB_REMIX','1.20261201.01.00'] else ['WEB','2.20261201.01.00']
  context = {client:{clientName,clientVersion,hl:'en',gl:'FR'}}
  columns = 'flexColumns/musicResponsiveListItemFlexColumnRenderer/text/runs/text'
  fields = if method is 'browse'
    shelf = if params.browseId.startsWith('VL') then 'musicPlaylistShelfRenderer' else 'musicShelfRenderer'
    "contents/twoColumnBrowseResultsRenderer/secondaryContents/sectionListRenderer/contents/#{shelf}/contents/musicResponsiveListItemRenderer(playlistItemData/videoId,musicItemRendererDisplayPolicy,#{columns},fixedColumns/musicResponsiveListItemFixedColumnRenderer/text/runs/text)"
  else if music
    "contents/tabbedSearchResultsRenderer/tabs/tabRenderer/content/sectionListRenderer/contents/musicShelfRenderer/contents/musicResponsiveListItemRenderer(navigationEndpoint/browseEndpoint/browseId,#{columns})"
  else
    'contents/twoColumnSearchResultsRenderer/primaryContents/sectionListRenderer/contents/itemSectionRenderer/contents/lockupViewModel(contentId,metadata/lockupMetadataViewModel(title/content,metadata/contentMetadataViewModel/metadataRows/metadataParts/text/content))'
  data = await fetchJson "https://#{host}.youtube.com/youtubei/v1/#{method}?prettyPrint=false",signal,{context,params...},{},fields
  data.contents

candidates = (album,signal,playlist) ->
  {name,artist} = album
  if playlist
    title = name.replace(/\s*\(original (?:game )?soundtrack\)$/i,'')
    data = await api 'search',{query:"#{artist} #{title}",params:'EgIQAw=='},signal,false
    return find(data,'lockupViewModel').flatMap (row) ->
      meta = row.metadata?.lockupMetadataViewModel
      owner = meta?.metadata?.contentMetadataViewModel?.metadataRows?[0]?.metadataParts?[0]?.text?.content
      return [] unless /^PL[\w-]{10,80}$/.test(row.contentId) and artistKey(owner) is artistKey(artist)
      label = key meta.title?.content
      return [] unless label is key(name) or label in ["#{key(title)} complete original soundtrack","#{key(title)} original soundtrack","#{key(title)} ost"]
      "VL#{row.contentId}"
  data = await api 'search',{query:"#{artist} #{name}",params:'EgWKAQIYAWoMEA4QChADEAQQCRAF'},signal
  find(data,'musicResponsiveListItemRenderer').flatMap (row) ->
    id = row.navigationEndpoint?.browseEndpoint?.browseId
    owner = column(row,1).split(' • ')[1]
    return [] unless /^MPRE[\w-]+$/.test(id) and artistKey(owner) is artistKey(artist)
    if albumKey(column(row,0)) is albumKey(name) then id else []

export matchRelease = (album,rows,playlist=false) ->
  return unless rows?.length >= album.tracks.length and (playlist or rows.length is album.tracks.length)
  seen = new Set
  result = []
  for track,i in album.tracks
    row = rows[i]?.musicResponsiveListItemRenderer
    id = row?.playlistItemData?.videoId
    return unless /^[\w-]{11}$/.test(id or '') and not seen.has(id) and not row.musicItemRendererDisplayPolicy?.includes('GREY_OUT')
    seen.add id
    time = text row.fixedColumns?[0]?.musicResponsiveListItemFixedColumnRenderer?.text
    return unless /^\d+:\d\d$/.test time
    duration = time.split(':').reduce ((n,v) -> n*60+Number(v)),0
    return unless Number.isFinite(track.duration) and 32<=duration<=1800 and Math.abs(duration-track.duration)<=3
    title = column row,0
    artist = column(row,1) or (unless playlist then album.artist)
    song = {title,artist,duration,provider:'video',url:"https://www.youtube.com/watch?v=#{id}"}
    return unless artistKey(artist) is artistKey(track.artist)
    return unless title and track.title
    return unless trackKey(title) is trackKey(track.title) or albumUpload(track,song)
    result.push song
  result

resolve = (album,signal) ->
  soundtrack = /\bsoundtrack\b/i.test album.name
  for playlist in (if soundtrack then [true,false] else [false,true])
    signal.throwIfAborted()
    ids = await candidates(album,signal,playlist).catch(-> [])
    for browseId in ids[...2]
      data = await api('browse',{browseId},signal).catch(-> null)
      shelf = if playlist then 'musicPlaylistShelfRenderer' else 'musicShelfRenderer'
      for list in find(data,shelf)
        return songs if songs = matchRelease(album,list.contents,playlist)
  return

export releaseTrack = (album,index,signal) ->
  return unless album?.artist and album.name and album.tracks.length is album.total
  signal.throwIfAborted()
  unless pending = releases.get album
    pending = resolve(album,within(3200,signal)).catch(-> null)
    releases.set album,pending
    pending.then (songs) -> releases.delete(album) if not songs and signal.aborted
  songs = await pending
  signal.throwIfAborted()
  songs?[index]

import {fold, recordingMatch, searchLimited, within, youtubeApi, renderers, column, line, seconds} from './discovery.js'
import {sharedMetadata} from './metadata.js'

# Resolve once per import. Cache identifiers only, never signed audio URLs.
releases = new WeakMap
key = (s) -> fold(s).replace(/[^\p{L}\p{N}]+/gu,' ').trim()
artistKey = (s) -> key s?.replace(/\s*(?:,|&| feat\.)\s*/gi,' ')
albumKey = (s) -> key s.replace(/\s+- (?:EP|Single)$/i,'')
api = (method,params,signal,music=true) ->
  columns = 'flexColumns/musicResponsiveListItemFlexColumnRenderer/text/runs/text'
  fields = if method is 'browse'
    shelf = if params.browseId.startsWith('VL') then 'musicPlaylistShelfRenderer' else 'musicShelfRenderer'
    "contents/twoColumnBrowseResultsRenderer/secondaryContents/sectionListRenderer/contents/#{shelf}/contents/musicResponsiveListItemRenderer(playlistItemData/videoId,musicItemRendererDisplayPolicy,#{columns},fixedColumns/musicResponsiveListItemFixedColumnRenderer/text/runs/text)"
  else if music
    "contents/tabbedSearchResultsRenderer/tabs/tabRenderer/content/sectionListRenderer/contents/musicShelfRenderer/contents/musicResponsiveListItemRenderer(navigationEndpoint/browseEndpoint/browseId,#{columns})"
  else
    'contents/twoColumnSearchResultsRenderer/primaryContents/sectionListRenderer/contents/itemSectionRenderer/contents/lockupViewModel(contentId,metadata/lockupMetadataViewModel(title/content,metadata/contentMetadataViewModel/metadataRows/metadataParts/text/content))'
  data = await youtubeApi music,method,params,fields,signal
  data.contents

candidates = (album,signal,playlist) ->
  {name,artist} = album
  if playlist
    title = name.replace(/\s*\(original (?:game )?soundtrack\)$/i,'')
    data = await api 'search',{query:"#{artist} #{title}",params:'EgIQAw=='},signal,false
    return [...renderers(data,'lockupViewModel')].flatMap (row) ->
      meta = row.metadata?.lockupMetadataViewModel
      owner = meta?.metadata?.contentMetadataViewModel?.metadataRows?[0]?.metadataParts?[0]?.text?.content
      return [] unless /^PL[\w-]{10,80}$/.test(row.contentId) and artistKey(owner) is artistKey(artist)
      label = key meta.title?.content
      return [] unless label is key(name) or label in ["#{key(title)} complete original soundtrack","#{key(title)} original soundtrack","#{key(title)} ost"]
      "VL#{row.contentId}"
  data = await api 'search',{query:"#{artist} #{name}",params:'EgWKAQIYAWoMEA4QChADEAQQCRAF'},signal
  [...renderers(data,'musicResponsiveListItemRenderer')].flatMap (row) ->
    id = row.navigationEndpoint?.browseEndpoint?.browseId
    owner = line(column(row,1)).split(' • ')[1]
    return [] unless /^MPRE[\w-]+$/.test(id) and artistKey(owner) is artistKey(artist)
    if albumKey(line(column(row,0))) is albumKey(name) then id else []

rowSong = (album,track,row,playlist) ->
  id = row?.playlistItemData?.videoId
  return unless /^[\w-]{11}$/.test(id or '') and not row.musicItemRendererDisplayPolicy?.includes('GREY_OUT')
  duration = seconds line row.fixedColumns?[0]?.musicResponsiveListItemFixedColumnRenderer?.text
  title = line column row,0
  artist = line(column(row,1)) or (unless playlist then album.artist)
  return unless title and artist and duration
  song = {title,artist,duration,provider:'video',url:"https://www.youtube.com/watch?v=#{id}"}
  song.artist = track.artist if artistKey(artist) is artistKey(track.artist)
  song if recordingMatch({track...,albumArtist:album.artist},song) >= 2

# Validate each position. A few missing rows leave gaps, a different edition is refused.
export matchRelease = (album,rows,playlist=false) ->
  return unless rows?.length >= album.tracks.length and (playlist or rows.length is album.tracks.length)
  songs = album.tracks.map (track,i) -> rowSong album,track,rows[i]?.musicResponsiveListItemRenderer,playlist
  found = songs.filter Boolean
  return unless found.length and found.length >= Math.ceil(songs.length*0.8)
  return unless new Set(found.map((song) -> song.url)).size is found.length
  songs

resolve = (album,signal) ->
  soundtrack = /\bsoundtrack\b/i.test album.name
  for playlist in (if soundtrack then [true,false] else [false,true])
    signal.throwIfAborted()
    ids = await candidates(album,signal,playlist).catch(-> [])
    for browseId in ids[...2]
      data = await api('browse',{browseId},signal).catch(-> null)
      shelf = if playlist then 'musicPlaylistShelfRenderer' else 'musicShelfRenderer'
      for list from renderers(data,shelf)
        return songs if songs = matchRelease(album,list.contents,playlist)
  return

export releaseTrack = (album,index,signal) ->
  return unless album?.artist and album.name and album.tracks.length is album.total
  load = (scope) ->
    deadline = within 3200,scope
    songs = await resolve(album,deadline).catch(-> null)
    return songs if songs or deadline.aborted or searchLimited()
    [] # A genuine miss needs only one lookup for this whole album.
  songs = await sharedMetadata album,signal,load,releases,Array.isArray
  songs?[index]

import {fold,recordingMatch,sameEditionTags,searchLimited,soundtrackTitle,youtubeApi,renderers,column,line,seconds} from './discovery.js'
import {bandcampAlbums} from './bandcamp-search.js'
import {collectionRequest,loadCollection} from './collections.js'
import {sharedMetadata,within} from './metadata.js'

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
    title = soundtrackTitle name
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
  # Deezer can cut a decorated title mid-word at 130 characters. Only the
  # same album position can complete that word, never add an edition label.
  if not playlist and track.title?.length is 130 and track.catalogUrl?.startsWith('https://www.deezer.com/track/') and
      song.artist is track.artist and duration is track.duration
    prefix = track.title.normalize 'NFD'
    full = title.normalize 'NFD'
    return song if full.startsWith(prefix) and /^\p{M}+\p{L}[\p{L}\p{M}]*$/u.test(full.slice(prefix.length))
  song if recordingMatch({track...,albumArtist:album.artist},song) >= 2

# Validate each position. A few missing rows leave gaps, a different edition is refused.
export matchRelease = (album,rows,playlist=false) ->
  return unless rows?.length >= album.tracks.length and (playlist or rows.length is album.tracks.length)
  songs = album.tracks.map (track,i) -> rowSong album,track,rows[i]?.musicResponsiveListItemRenderer,playlist
  found = songs.filter Boolean
  return unless found.length and found.length >= Math.ceil(songs.length*0.8)
  return unless new Set(found.map((song) -> song.url)).size is found.length
  songs

# Stores repeat the work before each movement. An artist's page may omit
# that prefix. Require the whole performance to line up to one audio frame.
workListing = ({name,artist,tracks},signal) ->
  return unless tracks.length>=5 and (prefix = /^(.{3,100}): /.exec tracks[0].title)
  work = prefix[1].replace /^the /i,''
  subject = " #{key work} "
  namesWork = (s) -> " #{key s} ".includes subject
  return unless /\d/.test(work) and namesWork(name) and tracks.every((t) -> t.artist is artist and t.title.startsWith(prefix[0]))
  rows = await bandcampAlbums "#{artist} #{work}",signal
  hit = rows.find (r) -> artistKey(r.artist) is artistKey(artist) and namesWork(r.title)
  return unless hit
  copy = await loadCollection collectionRequest(hit.url),signal
  return unless copy.total is tracks.length and artistKey(copy.artist) is artistKey(artist) and
    namesWork(copy.name) and sameEditionTags({title:name},{title:copy.name})
  # Allow spelling differences, never a different movement number or edit.
  movement = (s) -> [s.split(' ',2)...,(s.match(/\d+/g) or [])...].join ' '
  exact = 0
  for track,i in tracks
    song = copy.tracks[i]
    return unless Math.abs(track.duration-song.duration)<=0.02 and sameEditionTags(track,song)
    a = key track.title.slice(prefix[0].length)
    b = key song.title
    return unless a and b and movement(a) is movement(b)
    exact++ if a is b
  copy.tracks if exact>=0.8*tracks.length and new Set(copy.tracks.map((t) -> t.url)).size is tracks.length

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
  workListing album,signal

export releaseTrack = (album,index,signal) ->
  return unless album?.artist and album.name and album.tracks.length is album.total
  load = (scope) ->
    deadline = within 3200,scope
    songs = await resolve(album,deadline).catch(-> null)
    return songs if songs or deadline.aborted or searchLimited()
    [] # A genuine miss needs only one lookup for this whole album.
  songs = await sharedMetadata album,signal,load,releases,Array.isArray
  songs?[index]

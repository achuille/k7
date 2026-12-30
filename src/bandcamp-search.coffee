import {releaseYear} from './albums.js'
import {LRUCache} from 'lru-cache'
import {fetchJson,sharedMetadata,within} from './metadata.js'
import {normalize,plainTitle,primaryArtist,recordingMatch} from './discovery.js'

# Search artists' own pages. The page supplies the length, checked before playback.
cache = new LRUCache max:200,ttl:600000
PAGE = /^https:\/\/([a-z\d-]+)\.bandcamp\.com\/track\/[\w%-]{1,180}$/
squash = (s) -> normalize(s).replaceAll ' ',''

api = (text,filter,signal) ->
  data = await fetchJson 'https://bandcamp.com/api/bcsearch_public_api/1/autocomplete_elastic',signal,
    {search_text:text.slice(0,160),search_filter:filter,full_page:false,fan_id:null}
  (data.auto?.results or []).filter (row) ->
    row?.type is filter and typeof row.band_name is 'string' and row.band_name.trim() and typeof row.name is 'string' and row.name.trim()

# Releases missing from the two main catalogs. Only an artist's own page is accepted.
ALBUM = /^https:\/\/([a-z\d-]+)\.bandcamp\.com\/album\/[\w%-]{1,180}$/
export bandcampAlbums = (term,signal) ->
  rows = await sharedMetadata "albums:#{term.toLowerCase()}",signal,(scope) -> api term,'a',scope
  query = normalize term
  rows.flatMap ({band_name,name,item_url_path,release_date,track_count},rank) ->
    site = ALBUM.exec(item_url_path or '')?[1]
    owner = squash band_name
    # The listener has to name the artist, since any page can reuse an album title.
    return [] unless site and owner
    unless squash(site).includes(owner) and squash(term).includes owner
      # Some artists add a subtitle to their "Artist Music" profile. Require
      # the exact storefront and both names before accepting a shorter credit.
      alias = /^(.+ .+) music\b/.exec(normalize band_name)?[1]
      return [] unless alias and squash(site) is squash(alias)+'music'
      title = normalize name
      return [] unless title and [alias,normalize(band_name)].some (a) -> query in ["#{a} #{title}","#{title} #{a}"]
    {artist:band_name,alias,title:name,url:item_url_path,rank,apple:false,format:'album',year:releaseYear(release_date),count:track_count}

export bandcampMatches = (item,signal) ->
  query = "#{primaryArtist item.artist} #{plainTitle item.title}"
  load = (signal) ->
    (await api query,'t',within(4000,signal)).flatMap (t) ->
      site = PAGE.exec(t?.item_url_path or '')?[1]
      return [] unless site
      {artist:t.band_name,title:t.name,album:t.album_name,site,url:t.item_url_path,provider:'bandcamp'}
  rows = await sharedMetadata "bandcamp:#{query}",signal,load,cache
  owner = squash primaryArtist item.artist
  rows.flatMap (row) ->
    song = {row...,duration:item.duration,tolerance:3}
    # Fan pages reuse artist names. Accept the artist's site or a label carrying the same album.
    official = owner and squash(row.site).includes(owner) or item.album and squash(row.album) is squash(plainTitle item.album)
    if official and recordingMatch(item,song) >= 2 then song else []

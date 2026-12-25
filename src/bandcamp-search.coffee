import {LRUCache} from 'lru-cache'
import {fetchJson, normalize, plainTitle, primaryArtist, recordingMatch, within} from './discovery.js'

# Search artists' own pages. The page supplies the length, checked before playback.
cache = new LRUCache max:200,ttl:600000
PAGE = /^https:\/\/([a-z\d-]+)\.bandcamp\.com\/track\/[\w%-]{1,180}$/
squash = (s) -> normalize(s).replaceAll ' ',''

export bandcampMatches = (item,signal) ->
  query = "#{primaryArtist item.artist} #{plainTitle item.title}".slice 0,160
  unless rows = cache.get query
    data = await fetchJson 'https://bandcamp.com/api/bcsearch_public_api/1/autocomplete_elastic',within(4000,signal),
      {search_text:query,search_filter:'t',full_page:false,fan_id:null}
    rows = (data.auto?.results or []).flatMap (t) ->
      site = PAGE.exec(t?.item_url_path or '')?[1]
      return [] unless t.type is 't' and site and t.band_name and t.name
      {artist:t.band_name,title:t.name,album:t.album_name,site,url:t.item_url_path,provider:'bandcamp'}
    cache.set query,rows if rows.length
  owner = squash primaryArtist item.artist
  rows.flatMap (row) ->
    song = {row...,duration:item.duration,tolerance:3}
    # Fan pages reuse artist names. Accept the artist's site or a label carrying the same album.
    official = owner and squash(row.site).includes(owner) or item.album and squash(row.album) is squash(plainTitle item.album)
    if official and recordingMatch(item,song) >= 2 then song else []

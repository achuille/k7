import {LRUCache} from 'lru-cache'
import {sharedMetadata} from './metadata.js'
import {run} from './bandcamp.js'
import {recordingMatch, primaryArtist, plainTitle} from './discovery.js'

# A second catalog, independent of YouTube's search and playback limits.
cache = new LRUCache max:200,ttl:600000
PAGE = /^https:\/\/soundcloud\.com\/[\w-]{1,180}\/[\w-]{1,180}$/

export soundcloudMatches = (item,signal) ->
  query = "#{primaryArtist item.artist} #{plainTitle item.title}".slice 0,160
  load = (signal) ->
    {stdout} = await run 'yt-dlp', [
      '--ignore-config','--no-plugin-dirs','--flat-playlist','--dump-single-json','--no-warnings','--socket-timeout','5','--retries','1','--',"scsearch12:#{query}"
    ], {signal,timeout:9000,maxBuffer:4*1024*1024}
    (JSON.parse(stdout).entries or []).flatMap (t,rank) ->
      return [] unless PAGE.test(t?.webpage_url or '') and t.title and t.uploader and t.duration
      {artist:t.uploader,title:t.title,duration:t.duration,url:t.webpage_url,rank,provider:'soundcloud'}
  rows = await sharedMetadata "soundcloud:#{query}",signal,load,cache
  rows.map((song) -> {song...,tier:recordingMatch(item,song)}).filter((song) -> song.tier)
    .sort (a,b) -> b.tier-a.tier or a.rank-b.rank

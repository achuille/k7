import {constants, createReadStream} from 'node:fs'
import {lstat, readdir} from 'node:fs/promises'
import {join, extname, basename} from 'node:path'
import {run} from './bandcamp.js'
import {MAX_SECONDS} from './discovery.js'

# A catalog ID takes precedence over a name or folder match.
recordingKey = (url) ->
  if match = /^https:\/\/(?:music|www)\.youtube\.com\/watch\?v=([\w-]{11})$/.exec url
    return "youtube-#{match[1]}"
  if match = /^https:\/\/music\.apple\.com\/[a-z]{2}\/(?:song\/(?:[^/]+\/)?|album\/[^?]+\?i=)(\d+)$/.exec url
    return "apple-#{match[1]}"
  if match = /^https:\/\/open\.spotify\.com\/track\/([a-zA-Z0-9]{22})$/.exec url
    return "spotify-#{match[1]}"
  if match = /^https:\/\/www\.deezer\.com\/track\/(\d+)$/.exec url
    return "deezer-#{match[1]}"

normalize = (s) -> String(s or '').normalize('NFC').trim().toLowerCase()
audioFile = (file) -> file.isFile() and /^\.(flac|mp3|wav|m4a|ogg)$/i.test extname(file.name)
folder = (dir) ->
  return [] unless (await lstat dir).isDirectory()
  readdir dir, withFileTypes:true

# Only descend through names returned by readdir. Catalog strings are never paths.
candidates = (root,key,{album,artist,title}) ->
  files = await folder root
  exact = files.find (f) -> audioFile(f) and basename(f.name,extname(f.name)) is key
  return [{path:join(root,exact.name),pinned:true}] if exact
  return [] unless album and artist and title
  names = [normalize(artist),normalize(artist.split(/, | & | feat\. /i)[0])]
  dir = root
  for keys in [names,[normalize(album)]]
    sub = files.find (f) -> f.isDirectory() and normalize(f.name) in keys
    break unless sub
    dir = join dir,sub.name
    files = await folder dir
  found = files.filter (f) ->
    return false unless audioFile f
    stem = normalize basename(f.name,extname(f.name))
    stem is normalize(title) or stem.replace(/^(?:\d+-)?\d+[ ._-]+/,'') is normalize(title)
  ({path:join(dir,f.name)} for f in found[...3])

recording = (root, item, signal) ->
  key = recordingKey item.catalogUrl
  return unless key and 0 < item.duration <= MAX_SECONDS
  try
    for {path,pinned} in await candidates root,key,item
      signal.throwIfAborted()
      stat = await lstat path
      continue unless stat.isFile() and stat.size <= 100 * 1024 * 1024
      {stdout} = await run 'ffprobe', [
        '-v','error','-protocol_whitelist','file','-format_whitelist','flac,mp3,wav,mov,ogg'
        '-show_entries','format=duration:format_tags=artist,title,album','-of','json','-i',path
      ], {signal,timeout:3000}
      {duration,tags={}} = JSON.parse(stdout).format
      continue unless Math.abs(Number(duration)-item.duration) <= 2
      unless pinned
        fields = Object.fromEntries ([k.toLowerCase(),v] for own k,v of tags)
        continue unless ['artist','title','album'].every (k) -> normalize(fields[k]) is normalize(item[k])
      signal.throwIfAborted()
      return createReadStream path, {signal,flags:constants.O_RDONLY | constants.O_NOFOLLOW}
    return
  catch then signal.throwIfAborted()

export localRecording = (root, item, signal) ->
  for track in [item,(item.alternates or [])...]
    signal.throwIfAborted()
    stream = await recording root,track,signal
    return stream if stream
  return

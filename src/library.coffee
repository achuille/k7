import {constants, createReadStream} from 'node:fs'
import {lstat, readdir} from 'node:fs/promises'
import {join} from 'node:path'
import {run} from './bandcamp.js'

# Only files deliberately named for a catalog recording can be selected.
recordingKey = (url) ->
  if match = /^https:\/\/music\.apple\.com\/[a-z]{2}\/(?:song\/(?:[^/]+\/)?|album\/[^?]+\?i=)(\d+)$/.exec url
    return "apple-#{match[1]}"
  if match = /^https:\/\/open\.spotify\.com\/track\/([a-zA-Z0-9]{22})$/.exec url
    return "spotify-#{match[1]}"
  if match = /^https:\/\/www\.deezer\.com\/track\/(\d+)$/.exec url
    return "deezer-#{match[1]}"

export localRecording = (root, {catalogUrl, duration}, signal) ->
  key = recordingKey catalogUrl
  return unless key and 0 < duration <= 1800
  try
    return unless (await lstat root).isDirectory()
    files = await readdir root, withFileTypes:true
    file = files.find (f) -> f.isFile() and f.name.startsWith(key+'.') and /^(flac|mp3|wav|m4a|ogg)$/i.test(f.name[key.length+1..])
    return unless file
    path = join root,file.name
    return if (await lstat path).size > 100 * 1024 * 1024
    {stdout} = await run 'ffprobe', [
      '-v','error','-protocol_whitelist','file','-format_whitelist','flac,mp3,wav,mov,ogg'
      '-show_entries','format=duration','-of','csv=p=0','-i',path
    ], {signal,timeout:3000}
    return unless Math.abs(Number(stdout)-duration) <= 2
    signal.throwIfAborted()
    createReadStream path, {signal,flags:constants.O_RDONLY | constants.O_NOFOLLOW}
  catch then signal.throwIfAborted()

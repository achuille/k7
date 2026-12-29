import {readFileSync, writeFileSync, renameSync} from 'node:fs'
import {LRUCache} from 'lru-cache'

# Remember which public page supplied a full recording. Never store signed audio URLs.
PAGE = /^https:\/\/(?:(?:www|music)\.youtube\.com\/watch\?v=[\w-]{11}|soundcloud\.com\/[\w-]{1,180}\/[\w-]{1,180}|[a-z\d-]+\.bandcamp\.com\/track\/[\w%-]{1,180})$/
export class RecordingMemory
  constructor: (@file) ->
    @entries = new LRUCache max:5000
    return unless @file
    try
      for [key,song] in JSON.parse(readFileSync @file,'utf8') when typeof key is 'string' and PAGE.test(song?.url) and song.duration > 0
        @entries.set key,{url:song.url,duration:song.duration}
    catch err then console.warn 'Recording memory unreadable',err.code or err.name unless err.code is 'ENOENT'
  get: (key) -> @entries.get key if key
  remember: (key,{url,duration}) ->
    return unless key and PAGE.test(url) and duration > 0
    prior = @entries.peek key
    return if prior?.url is url and prior.duration is duration
    @entries.set key,{url,duration}
    @later()
  forget: (key) -> @later() if @entries.delete key
  later: -> @timer ?= setTimeout(@save,2000).unref() if @file
  save: =>
    clearTimeout @timer
    @timer = undefined
    return unless @file
    try
      writeFileSync @file+'.tmp',JSON.stringify([@entries.entries()...].reverse()),mode:0o600
      renameSync @file+'.tmp',@file
    catch err then console.warn 'Recording memory not saved',err.code or err.name

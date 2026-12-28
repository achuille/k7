# K7

A self-hosted Discord music bot with a shared queue, automatic crossfades and volume leveling.

![Jane Remover playing in K7 with Aphex Twin, Ninajirachi and underscores in the queue](docs/player.gif)

## Play

Join a voice channel and type `/play` in the text channel where you want the player. Enter the song or album name with the artist, or paste a link.

Try `/play Jane Remover Revengeseekerz` and choose **Album**. If the song and album share a name, the song comes first. You can also use **Play album** or **Add album** on the player.

| Command | Example |
| --- | --- |
| `/play` | Ninajirachi iPod Touch |
| `/album` | underscores Wallsocket |
| `/artist` | Kraftwerk |
| `/playlist` | A public Spotify, Apple Music, YouTube or SoundCloud link |

To hear Aphex Twin’s *Xtal* right after Jane Remover’s [*Census Designated*](https://music.apple.com/us/album/census-designated/1703895203?i=1703895346), choose **Play next**. Open **Queue** to move or remove tracks, or **History** to replay one.

Paste a YouTube Music link into `/play` to see its title. If the link includes a video and a playlist, `/play` selects the video and `/playlist` selects the list. K7 also recognizes public track and playlist links from [YouTube Music Free for Music Assistant](https://github.com/sproft/ytmusic-free-provider). This uses the provider’s link format and public YouTube metadata. Playback still uses K7’s own player.

Album and artist searches check Apple Music and Deezer in parallel. Use an artist, a partial title or initials, in either order. Try `/album jane remover revenge` or `/album daft punk ram`. Add `deluxe`, `live`, `EP` or `single` to narrow the results. K7 keeps the displayed song metadata for one minute. If a selected album is unavailable or incomplete, K7 checks the other catalog for the same edition. It keeps the original list if the known tracks don’t match in order.

Apple Music and Deezer links supply track lists and metadata. Albums keep disc and track order. Artist links import up to ten distinct songs, keeping alternate single and album IDs for the same recording.

K7 resolves each recording separately. It matches whole albums on YouTube Music first, then tries other verified uploads, the artist’s Bandcamp page and SoundCloud. Every copy must have the same artist, title, version and length. DRM-protected streams are skipped.

Once a recording has played in full, K7 remembers its page and skips the search next time. If YouTube refuses searches, K7 pauses them and asks the other sources first.

If a track fails, K7 keeps it at the end of the queue and continues with the next track. Up to 200 held tracks can wait without using any of the 200 slots for new requests. The player shows the next automatic retry and any available listening links. These links open the service outside Discord.

When the active queue finishes and someone is listening, K7 retries temporary failures once after at least 45 seconds. Choose **Retry** to try a group again, or open **Queue**, select a track and choose **Retry track**. K7 pauses during a voice interruption and gives Discord up to 20 seconds to reconnect.

When the last listener leaves, K7 pauses for up to two minutes before disconnecting. Come back in time and playback resumes where it stopped. A manual pause stays in effect. **Clear** and **Stop** also cancel pending requests in that server.

## Local recordings

K7 checks your own files first. Set `MUSIC_LIBRARY` to a dedicated folder, or use the `music` folder in K7’s Home Assistant app configuration. Albums can keep their `Artist/Album/06 Title.flac` layout. K7 verifies the artist, album, title and duration. A subscription entry alone supplies no local audio.

You can also put files named by track ID at the root, such as `apple-1703895346.flac`, `spotify-<track-id>.mp3` or `deezer-<track-id>.m4a`. K7 accepts WAV and Ogg too. It checks the duration and ignores symbolic links.

## Run locally

Install Node.js 22.12+, FFmpeg, curl and [yt-dlp](https://github.com/yt-dlp/yt-dlp). Create a bot in the [Discord Developer Portal](https://discord.com/developers/applications).

```sh
npm ci
cp .env.example .env
```

Set `DISCORD_TOKEN` in `.env`, then run `npm start`. Set `K7_MEMORY` to a file path to keep remembered recordings after a restart. On first launch, K7 prints an invite link that requests Administrator access. Review the permissions before inviting it.

Run `npm test` to check playback and commands offline. The optional `npm run test:soak` runs four simultaneous 200-track queues for about three minutes. It uses synthetic WAV tones, FFmpeg, Opus and simulated Discord connections. It checks track order, frame counts and recovery from 160 injected failures without contacting music services.

## Home Assistant OS

On amd64, copy a clean checkout into [`/local_apps/k7`](https://contributors.home-assistant.io/apps/first-app/), refresh the app store and install K7. Set `discord_token` in the app configuration, then start the app.

K7 checks PyPI daily for a newer yt-dlp and switches after it starts correctly. Turn off `update_extractor` to keep the bundled version.

[Twemoji](https://github.com/jdecked/twemoji) by Twitter and contributors · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) · resized for the preview.

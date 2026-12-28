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
| `/playlist` | A playlist name or a public Spotify, Apple Music, YouTube or SoundCloud link |

To hear Aphex Twin’s *Xtal* right after Jane Remover’s [*Census Designated*](https://music.apple.com/us/album/census-designated/1703895203?i=1703895346), choose **Play next**. Open **Queue** to move or remove tracks, or **History** to replay one.

Paste a YouTube Music link into `/play` to see its title. If the link includes a video and a playlist, `/play` selects the video and `/playlist` selects the list. K7 also opens public `ytmusic_free://` track and playlist links. Append `@0:15-1:30` to a video link to play a cut. Use `@90-` to skip the intro or `@-2m` to stop after two minutes. History keeps the cut.

Album and artist searches check Apple Music and Deezer in parallel. Use an artist, a partial title or initials, in either order. Try `/album jane remover revenge` or `/album daft punk ram`. Add `deluxe`, `live`, `EP` or `single` to narrow the results. K7 keeps the displayed song metadata for one minute. If a selected album is unavailable or incomplete, K7 checks the other catalog for the same edition. It keeps the original list if the known tracks don’t match in order.

Apple Music and Deezer links supply track lists and metadata. Albums keep disc and track order. Artist links import up to ten distinct songs, keeping alternate single and album IDs for the same recording.

K7 chooses a source for each recording. One album or playlist can use local files, YouTube Music, other matching uploads, Bandcamp and SoundCloud. K7 checks the artist, title, edition and running time. A greyed-out public entry with enough metadata can still be found elsewhere. Private items, podcast episodes and timed cuts keep their original source.

During playback K7 checks and buffers the next two tracks. Moving, clearing or skipping entries updates the buffers. If the first response cannot be decoded, K7 tries another copy. If all sources fail, the remaining tracks keep playing.

Once a recording has played in full, K7 remembers its page and skips the search next time. If YouTube refuses searches, K7 pauses them and asks the other sources first.

If a track fails, K7 keeps it at the end of the queue and continues with the next track. Up to 200 held tracks can wait without using any of the 200 slots for new requests. The player shows the next automatic retry and any available listening links. These links open the service outside Discord.

When the active queue finishes and someone is listening, K7 retries temporary failures once after at least 45 seconds. Choose **Retry** to try a group again, or open **Queue**, select a track and choose **Retry track**. K7 pauses during a voice interruption and gives Discord up to 20 seconds to reconnect.

When the last listener leaves, K7 pauses for up to two minutes before disconnecting. Come back in time and playback resumes where it stopped. A manual pause stays in effect. **Clear** and **Stop** also cancel pending requests in that server.

## YouTube Music

Use `/play`, `/album`, `/artist` or `/playlist` as usual. Source selection is automatic. For radio, podcasts, a discography or your library, choose the optional **type** on `/play` and select a result in **query**. **Item** lets you pick a track from a collection, an artist’s release, a radio suggestion, a podcast episode or a recommendation. With no item selected, K7 queues the album, playlist, radio or artist’s top ten. For a podcast, discography or recommendation shelf it opens the first result. **Position** works like `/play`. The usual 200-track limit applies.

K7 runs [YouTube Music Free 1.7.1](https://github.com/sproft/ytmusic-free-provider/tree/4eda74e389523801e3f621aa2c691eda912a64c6) inside the app. Its Python code and [MIT license](provider/ytmusic_free/LICENSE) are in `provider/ytmusic_free`. K7 supplies the host interface, in-memory cache, Discord queue and FFmpeg decoder. No Music Assistant server or watcher is required. The provider uses unofficial APIs and its maintainers warn about account restrictions and breakage.

### Optional profiles

Public requests run anonymously. To enable personal features, place a private `ytmusic.json` in the K7 app configuration folder (inside the container, `/config/ytmusic.json`) or set `K7_YTM_CONFIG` to its path. Restart K7 after changes. Keep this file out of Git and Discord. A cookie grants access to the account. Use only a profile you control.

```json
{
  "settings": {"language":"fr", "location":"FR", "prefer_official_audio":true},
  "accounts": {
    "YOUR_DISCORD_USER_ID": {
      "default": {"cookie_header":"YOUR_PRIVATE_COOKIE_HEADER", "sync_uploads":false, "report_history":false}
    }
  }
}
```

Profiles are scoped to a Discord user ID. Add named profiles alongside `default` and choose **profile** before searching. Library, uploads, recommendations and library actions use `default` when omitted. Other searches use the anonymous provider unless you specify a profile. Suggestions and library edits are private. Anything you queue is shared with the voice channel and appears on the player.

Library searches refresh on demand, with a one-minute cache. Choose an **action** on `/play` before searching to add or remove a suggestion, or like or dislike a song. Enter `current` to act on the current YouTube Music selection. Saved cuts are stored per profile in Home Assistant or at `K7_YTM_TRIMS` locally. YouTube itself saves the full song.

Settings use the upstream keys, including `prefer_audio_quality`, `filter_ai_music`, `ai_blocklist` and `ai_blocklist_url`. Profile options include `auth_user`, `brand_account`, `sync_uploads`, `report_history` and `cookie_playback_fallback`. Uploads and cookie playback require the primary personal account. See [upstream configuration](https://github.com/sproft/ytmusic-free-provider#authentication-optional).

## Local recordings

K7 checks your own files first. Set `MUSIC_LIBRARY` to a dedicated folder, or use the `music` folder in K7’s Home Assistant app configuration. Albums can keep their `Artist/Album/06 Title.flac` layout. K7 verifies the artist, album, title and duration. A subscription entry alone supplies no local audio.

You can also put files named by track ID at the root, such as `apple-1703895346.flac`, `spotify-<track-id>.mp3`, `deezer-<track-id>.m4a` or `youtube-<video-id>.flac`. K7 accepts WAV and Ogg too. It checks the duration and ignores symbolic links.

## Run locally

Install Node.js 22.12+, FFmpeg, curl and Python 3.14. Create a bot in the [Discord Developer Portal](https://discord.com/developers/applications).

```sh
python3.14 -m venv .venv
source .venv/bin/activate
pip install -r provider/requirements.txt
npm ci
cp .env.example .env
```

Set `DISCORD_TOKEN` in `.env`, then run `npm start`. Set `K7_MEMORY` to a file path to keep remembered recordings after a restart. On first launch, K7 prints an invite link that requests Administrator access. Review the permissions before inviting it.

Run `npm test` to check playback and commands offline. After building, `node --test test/ytm.integration.mjs` checks the Python stream and trimming with local synthetic audio. `python test/provider-library.py` tests library edits with a mock account. The optional `npm run test:soak` runs four simultaneous 200-track queues for about three minutes. It uses synthetic WAV tones, FFmpeg, Opus and simulated Discord connections. It checks track order, frame counts and recovery from 160 injected failures without contacting music services.

## Home Assistant OS

On amd64, copy a clean checkout into [`/local_apps/k7`](https://contributors.home-assistant.io/apps/first-app/), refresh the app store and install K7. Set `discord_token` in the app configuration, then start the app.

K7 checks PyPI daily for a newer yt-dlp and switches after it starts correctly. Turn off `update_extractor` to keep the bundled version.

[Twemoji](https://github.com/jdecked/twemoji) by Twitter and contributors · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) · resized for the preview.

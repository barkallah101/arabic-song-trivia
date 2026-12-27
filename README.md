# Arabic Song Trivia

A multiplayer "name that song" party game that runs in the phone's browser. One
person creates a room and shares the link, friends join from anywhere, everyone
hears the same few seconds and picks one of four titles. Faster right answers
score more. English, French and Arabic (right to left).

Nothing to install for players. Works with any recent Android or iPhone browser.

## Put it online (once)

You need one of these so friends can reach the game.

### Option A: Render (free, always the same link)

1. Create a free account on [github.com](https://github.com) and make a new
   **private** repository.
2. Upload the contents of this folder to it ("uploading an existing file", then
   drag everything in; `package.json` must be at the top level).
3. Create a free account on [render.com](https://render.com) with your GitHub login.
4. **New → Blueprint**, pick the repository, and confirm. `render.yaml` sets the
   rest. (Or **New → Web Service**: build command `npm ci --omit=dev`, start
   command `npm start`, instance type Free.)
5. Open the `https://….onrender.com` address Render gives you. That is your game.

Free plan limits to know about: the server sleeps after 15 minutes without use,
so the first visit can take about a minute, and monthly bandwidth is limited
(enough for many evenings among friends). Check Render's current terms.

### Option B: your own computer (no accounts)

Install [Node.js](https://nodejs.org) 20 or newer and
[cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/),
then in this folder:

```bash
npm install
npm start
```

In a second terminal:

```bash
cloudflared tunnel --url http://localhost:3000
```

Send friends the `https://….trycloudflare.com` address it prints. The address
changes every time, and the computer must stay on while you play.

## Play

1. **Create a game**, pick a nickname, then **Invite friends**.
2. The host taps **Category**, **Rounds** and **Difficulty** to change them.
3. **Start game**.

| Difficulty | Music | Time to answer |
|---|---|---|
| Easy | 18 s | 25 s |
| Normal | 10 s | 18 s |
| Hard | 5 s | 14 s |
| Expert | 2.5 s | 12 s |

A right answer is worth 500 to 1000 points depending on speed:
`500 + 500 × (1 − response time / answer time)`. Wrong or no answer is 0.

A category needs at least **4 songs with different titles**. The game comes with
12 short synthesized tunes under "Demo tunes" so you can try it at once. The
other categories are empty until you add songs.

## Add songs

Only use audio you are allowed to use this way. Commercial songs are protected by
copyright; this project ships none, and buying a file does not by itself give the
right to share it.

### From the host's phone (easiest)

**My songs → Choose audio files.** Name files `Artist - Title.mp3` and both
fields fill in by themselves. Choose the categories, move the slider to the part
people will recognise, and save. You can also create new categories there.

The songs are stored in that phone's browser only. During a game, just the clips
being played are sent to the server and kept in memory until the room closes.

On iPhone, Safari can erase a website's storage after a while without visits. Use
**Share → Add to Home Screen** first, then add your songs from that icon.

### Built into the server

Put MP3 or WAV files in `songs/<category-id>/` and redeploy:

```
songs/tounsi/Artist name - Song title.mp3
```

Category ids are in `server/categories.json`. A new folder name makes a new
category. Two optional files can sit in the folder:

```json
// category.json
{ "emoji": "🎉", "names": { "en": "Weddings", "fr": "Mariages", "ar": "أعراس" } }
```

```json
// songs.json: keys are file names
{ "Artist name - Song title.mp3": { "start": 42, "title": "Other title", "also": ["classics"] } }
```

`start` is where the clip begins, in seconds. `also` lists extra categories.
(Leave the `//` comment lines out of the real files.) Keep the repository private
if it holds anyone else's music.

## Configuration

There are no API keys, database or paid services. The only setting is the `PORT`
environment variable (default 3000). Round timings are in `server/scoring.js`.

## How fair play works

- The server picks songs, holds the right answers, keeps time and computes scores.
- Phones receive the right answer only after the round ends.
- Phones receive only the seconds of audio the round allows, with file names and tags removed.
- One answer per player per round.
- A response time measured by a phone is accepted only if it is within 1.5 s of
  the server's own measurement.

This stops casual cheating, not someone who holds another device up to a song
recognition app.

## Good to know

- Anyone with the room code or link can join. A removed player could come back
  under a new name, so share the code privately.
- Rooms live in memory: if the server restarts, running games end.
- If the host disconnects, another player takes over. The creator gets the room
  back if they return between games. Songs saved on the old host's phone leave
  with them.

## Code

```
server/   room.js (game rules and rooms), scoring.js, audio.js (clip cutting),
          library.js (songs folder), index.js (web server and WebSocket)
public/   the phone app: js/app.js (screens), audio.js, net.js, mylibrary.js,
          i18n.js (all text), css/style.css
songs/    built-in songs
scripts/  make_demo_tunes.py (regenerates the demo tunes)
test/     game.test.js (npm test), e2e.mjs (optional browser playthrough)
```

The Cairo font in `public/fonts` is under the SIL Open Font License.

// Cuts a WAV or MP3 buffer down to [start, start + seconds).
// The server only ever sends this cut, so players never receive more of a song
// than the round allows, and file names / ID3 tags never leave the server.

export function parseWav(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let pos = 12;
  let fmt = null;
  let data = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = buf.subarray(pos + 8, Math.min(pos + 8 + size, buf.length));
    if (id === 'fmt ') fmt = body;
    if (id === 'data') data = body;
    pos += 8 + size + (size % 2);
  }
  if (!fmt || fmt.length < 16 || !data || !data.length) return null;
  const byteRate = fmt.readUInt32LE(8);
  const blockAlign = fmt.readUInt16LE(12);
  if (!byteRate || !blockAlign) return null;
  return { fmt, data, byteRate, blockAlign, duration: data.length / byteRate };
}

function sliceWav(buf, start, seconds) {
  const wav = parseWav(buf);
  if (!wav) throw new Error('not a readable WAV file');
  const align = (n) => n - (n % wav.blockAlign);
  let from = align(Math.floor(start * wav.byteRate));
  if (from >= wav.data.length) from = 0;
  const body = wav.data.subarray(from, from + align(Math.floor(seconds * wav.byteRate)));
  const head = Buffer.alloc(20);
  head.write('RIFF', 0);
  head.writeUInt32LE(4 + 8 + wav.fmt.length + 8 + body.length, 4);
  head.write('WAVE', 8);
  head.write('fmt ', 12);
  head.writeUInt32LE(wav.fmt.length, 16);
  const dataHead = Buffer.alloc(8);
  dataHead.write('data', 0);
  dataHead.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, wav.fmt, dataHead, body]);
}

const BITRATES_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const BITRATES_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

function mp3Frame(buf, pos) {
  if (pos + 4 > buf.length || buf[pos] !== 0xff || (buf[pos + 1] & 0xe0) !== 0xe0) return null;
  const version = (buf[pos + 1] >> 3) & 3;
  const layer = (buf[pos + 1] >> 1) & 3;
  if (version === 1 || layer !== 1) return null; // Layer III only
  const bitrate = (version === 3 ? BITRATES_V1 : BITRATES_V2)[buf[pos + 2] >> 4] * 1000;
  const rate = RATES[version][(buf[pos + 2] >> 2) & 3];
  if (!bitrate || !rate) return null;
  const padding = (buf[pos + 2] >> 1) & 1;
  const length = Math.floor(((version === 3 ? 144 : 72) * bitrate) / rate) + padding;
  return { length, seconds: (version === 3 ? 1152 : 576) / rate };
}

function sliceMp3(buf, start, seconds) {
  let pos = 0;
  if (buf.toString('ascii', 0, 3) === 'ID3') {
    pos = 10 + ((buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9]);
  }
  const frames = [];
  let time = 0;
  let first = true;
  while (pos + 4 <= buf.length) {
    const frame = mp3Frame(buf, pos);
    if (!frame) { pos += 1; continue; }
    const bytes = buf.subarray(pos, pos + frame.length);
    pos += frame.length;
    // The first frame of many encoders is a silent info frame that carries metadata.
    if (first) {
      first = false;
      const headText = bytes.subarray(0, 64).toString('latin1');
      if (headText.includes('Xing') || headText.includes('Info')) continue;
    }
    frames.push({ at: time, bytes });
    time += frame.seconds;
  }
  if (!frames.length) throw new Error('not a readable MP3 file');
  const from = start < time ? start : 0;
  return Buffer.concat(frames.filter((f) => f.at >= from && f.at < from + seconds).map((f) => f.bytes));
}

export function sliceClip(buf, ext, start, seconds) {
  if (ext === '.wav') return { body: sliceWav(buf, start, seconds), mime: 'audio/wav' };
  if (ext === '.mp3') return { body: sliceMp3(buf, start, seconds), mime: 'audio/mpeg' };
  throw new Error(`unsupported audio type ${ext}`);
}

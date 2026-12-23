'use strict';
// Media type helpers shared by the extractor, the relay and the cast planner.

const EXT_MIME = {
  m3u8: 'application/vnd.apple.mpegurl',
  m3u: 'application/vnd.apple.mpegurl',
  mpd: 'application/dash+xml',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  flv: 'video/x-flv',
  avi: 'video/x-msvideo',
  ts: 'video/mp2t',
  m2ts: 'video/mp2t',
  m4s: 'video/mp4',
  cmfv: 'video/mp4',
  cmfa: 'audio/mp4',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  mp3: 'audio/mpeg',
  vtt: 'text/vtt',
  webvtt: 'text/vtt',
};

const MEDIA_EXTS = new Set(['m3u8', 'm3u', 'mpd', 'mp4', 'm4v', 'mov', 'webm', 'mkv', 'flv', 'avi']);
const SEGMENT_EXTS = new Set(['ts', 'm2ts', 'm4s', 'mp4', 'm4v', 'cmfv', 'cmfa', 'm4a', 'aac', 'mp3', 'vtt', 'webvtt', 'fmp4']);

// Well-known DRM system ids. Content protected by these cannot be cast by a
// third-party sender: the licence is bound to the browser's CDM.
const DRM_SYSTEMS = [
  { name: 'Widevine', re: /edef8ba9-79d6-4ace-a3c8-27dcd51d21ed|com\.widevine/i },
  { name: 'PlayReady', re: /9a04f079-9840-4286-ab92-e65be0885f95|com\.microsoft\.playready/i },
  { name: 'FairPlay', re: /94ce86fb-07ff-4f43-adb8-93d2fa968ca2|com\.apple\.(?:fps|streamingkeydelivery)|skd:\/\//i },
];

function extOf(url) {
  try {
    const p = new URL(url).pathname;
    const m = /\.([a-z0-9]{1,6})$/i.exec(p);
    return m ? m[1].toLowerCase() : '';
  } catch {
    const m = /\.([a-z0-9]{1,6})(?:[?#]|$)/i.exec(String(url));
    return m ? m[1].toLowerCase() : '';
  }
}

function mimeFromExt(url) {
  return EXT_MIME[extOf(url)] || null;
}

/** Classify a media URL / content-type into hls | dash | progressive | null. */
function detectKind(url, contentType) {
  const ct = String(contentType || '').toLowerCase();
  if (/mpegurl/.test(ct)) return 'hls';
  if (/dash\+xml/.test(ct)) return 'dash';
  const ext = extOf(url);
  if (ext === 'm3u8' || ext === 'm3u') return 'hls';
  if (ext === 'mpd') return 'dash';
  if (/^(video|audio)\//.test(ct)) return 'progressive';
  if (MEDIA_EXTS.has(ext)) return 'progressive';
  if (/[?&](?:type|format|ext)=m3u8\b/i.test(url)) return 'hls';
  return null;
}

/** MPEG-TS: a sync byte every 188 bytes. One alone proves nothing ("GIF" starts with it too). */
function isTs(buf) {
  return buf.length > 188 && buf[0] === 0x47 && buf[188] === 0x47;
}

/** Could this be the start of an (unencrypted) HLS segment? */
function looksLikeSegment(buf) {
  if (isTs(buf) || sniffKind(buf) === 'progressive' || isMp4Fragment(buf)) return true;
  if (buf[0] === 0xff && (buf[1] & 0xf0) === 0xf0) return true; // ADTS audio
  return /^(?:ID3|WEBVTT)/.test(buf.toString('latin1', 0, 6));
}

/** Sniff a response body prefix. */
function sniffKind(buf) {
  if (!buf || !buf.length) return null;
  const head = buf.subarray(0, 4096).toString('latin1');
  if (head.replace(/^﻿|^\xEF\xBB\xBF/, '').trimStart().startsWith('#EXTM3U')) return 'hls';
  if (/<MPD[\s>]/.test(head)) return 'dash';
  if (head.slice(4, 8) === 'ftyp') return 'progressive';
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'progressive'; // EBML (mkv/webm)
  if (head.startsWith('FLV')) return 'progressive';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'AVI ') return 'progressive';
  if (isTs(buf)) return 'progressive';
  return null;
}

/**
 * What is inside an MP4, judged from its beginning? Sites like Bilibili serve
 * the picture and the sound as two separate files; telling them apart is what
 * lets us put them back together. Returns null when the header is not (fully)
 * within `buf`, e.g. a film with a large or trailing moov.
 * @returns {{video:string|null, audio:string|null}|null} codec four-cc per track type
 */
function mp4Tracks(buf) {
  let pos = 0;
  while (pos + 8 <= buf.length) {
    const size = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    if (size < 8) return null; // 64-bit or open-ended box: only mdat does that
    if (type === 'moov') {
      if (pos + size > buf.length) return null;
      return scanMoov(buf.subarray(pos, pos + size));
    }
    pos += size;
  }
  return null;
}

function scanMoov(moov) {
  const out = { video: null, audio: null };
  let track = null;
  for (let i = 8; i + 20 <= moov.length; i++) {
    const tag = moov.toString('latin1', i, i + 4);
    if (tag === 'hdlr') {
      const handler = moov.toString('latin1', i + 12, i + 16);
      track = handler === 'vide' ? 'video' : handler === 'soun' ? 'audio' : null;
      if (track && !out[track]) out[track] = 'unknown';
    } else if (tag === 'stsd' && track && out[track] === 'unknown') {
      out[track] = moov.toString('latin1', i + 16, i + 20).trim();
    }
  }
  return out;
}

/** A lone fMP4 segment (no header of its own) is not something a TV can play. */
function isMp4Fragment(buf) {
  return /^(?:styp|moof|sidx|msdh|emsg|prft)$/.test(buf.toString('latin1', 4, 8));
}

/** Container of a plain media file, judged from its first bytes. */
function sniffMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf.toString('latin1', 4, 8) === 'ftyp') return 'video/mp4';
  if (buf.readUInt32BE(0) === 0x1a45dfa3) return buf.subarray(0, 64).includes('webm') ? 'video/webm' : 'video/x-matroska';
  if (buf.toString('latin1', 0, 3) === 'FLV') return 'video/x-flv';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'AVI ') return 'video/x-msvideo';
  if (isTs(buf)) return 'video/mp2t';
  return null;
}

function mimeFor(kind, url, contentType, head) {
  if (kind === 'hls') return 'application/vnd.apple.mpegurl';
  if (kind === 'dash') return 'application/dash+xml';
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (/^(video|audio)\//.test(ct)) return ct;
  return sniffMime(head) || mimeFromExt(url) || 'video/mp4';
}

function detectDrm(text) {
  if (!text) return null;
  const s = String(text);
  // HLS: only key formats tied to a CDM count; plain AES-128 is not DRM.
  if (/#EXT-X-(?:SESSION-)?KEY/.test(s) || /<ContentProtection/i.test(s)) {
    for (const d of DRM_SYSTEMS) if (d.re.test(s)) return d.name;
  }
  if (/METHOD=SAMPLE-AES-CTR/.test(s) && /#EXT-X-(?:SESSION-)?KEY:/.test(s)) return 'CENC';
  return null;
}

/** Image formats some sites wrap MPEG-TS segments in to dodge hot-link filters. */
function isImageSignature(buf) {
  if (!buf || buf.length < 4) return false;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true; // PNG
  if (buf[0] === 0xff && buf[1] === 0xd8) return true; // JPEG
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return true; // GIF
  if (buf[0] === 0x42 && buf[1] === 0x4d) return true; // BMP
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return true;
  return false;
}

/** Offset of the first run of 3 MPEG-TS sync bytes (188-byte packets), or -1. */
function findTsSync(buf, maxOffset = buf.length) {
  const limit = Math.min(maxOffset, buf.length - 377);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0x47 && buf[i + 188] === 0x47 && buf[i + 376] === 0x47) return i;
  }
  return -1;
}

module.exports = {
  EXT_MIME,
  SEGMENT_EXTS,
  extOf,
  mimeFromExt,
  detectKind,
  sniffKind,
  sniffMime,
  mimeFor,
  mp4Tracks,
  isMp4Fragment,
  looksLikeSegment,
  detectDrm,
  isImageSignature,
  findTsSync,
};

// Automatic captions: OpenAI's speech-to-text (Whisper) turns a lesson video's speech into
// WebVTT subtitles. Staff check and edit the text before it is saved as a caption file.
//
// OpenAI accepts at most 25 MB per request. With ffmpeg available the audio track is taken
// out of the video first (mono, 32 kbit/s: about 1 h 40 min fits); without it only videos
// up to 25 MB can be sent as they are. ffmpeg is found at FFMPEG_PATH, from the optional
// "ffmpeg-static" package, or as "ffmpeg" on the PATH.
const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const env = require("../config/env");
const { AppError } = require("./errors");
const { tmpDir } = require("./storage");

const OPENAI_LIMIT = 25 * 1024 * 1024;
const TIMEOUT_MS = 15 * 60 * 1000;

const configured = () => Boolean(env.OPENAI_API_KEY);

function ffmpegCandidates() {
  const list = [];
  if (env.FFMPEG_PATH) list.push(env.FFMPEG_PATH);
  try {
    const bundled = require("ffmpeg-static"); // optional dependency
    if (bundled) list.push(bundled);
  } catch {
    /* not installed */
  }
  list.push("ffmpeg");
  return list;
}

function run(cmd, args) {
  return new Promise((resolve) => {
    let err = "";
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true });
    } catch {
      return resolve({ ok: false, missing: true });
    }
    child.stderr.on("data", (d) => {
      err = (err + d).slice(-2000);
    });
    child.on("error", (e) => resolve({ ok: false, missing: e.code === "ENOENT", err: e.message }));
    child.on("close", (code) => resolve({ ok: code === 0, err }));
  });
}

/** Writes the video's audio as a small MP3. Returns its path, or null when there is no ffmpeg. */
async function extractAudio(videoPath) {
  const out = path.join(tmpDir, `${crypto.randomUUID()}.mp3`);
  for (const cmd of ffmpegCandidates()) {
    const r = await run(cmd, ["-y", "-i", videoPath, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "32k", "-f", "mp3", out]);
    if (r.ok) return out;
    await fs.rm(out, { force: true });
    if (r.missing) continue;
    throw new AppError(422, "NO_AUDIO", "The audio of this video could not be read. Check that the video has sound.");
  }
  return null;
}

/**
 * Speech in a video as WebVTT.
 * @param {string} videoPath local file
 * @param {{ spoken: string, captions: string, fileName: string, mimeType: string }} opts
 *   spoken: language of the speech; captions: the subtitles' language (the same, or English)
 */
async function transcribeVideo(videoPath, { spoken, captions, fileName, mimeType }) {
  if (!configured()) {
    throw new AppError(503, "CAPTIONS_NOT_CONFIGURED", "Automatic captions are not set up. Add an OpenAI API key (OPENAI_API_KEY) to the server settings.");
  }
  const iso = (code) => String(code).slice(0, 2).toLowerCase();
  const translate = iso(captions) !== iso(spoken);
  if (translate && iso(captions) !== "en") {
    throw new AppError(400, "CAPTION_LANGUAGE", "Automatic captions can be made in the language spoken in the video, or in English.");
  }

  let audio = await extractAudio(videoPath);
  try {
    let file = audio;
    let name = "audio.mp3";
    let type = "audio/mpeg";
    if (!audio) {
      // No ffmpeg: send the video itself if it is small enough.
      const { size } = await fs.stat(videoPath);
      if (size > OPENAI_LIMIT) {
        throw new AppError(422, "VIDEO_TOO_LARGE_FOR_CAPTIONS", "This video is over 25 MB. Install ffmpeg on the server (or set FFMPEG_PATH) so the audio can be sent on its own.");
      }
      file = videoPath;
      name = fileName || "video.mp4";
      type = mimeType || "video/mp4";
    } else if ((await fs.stat(audio)).size > OPENAI_LIMIT) {
      throw new AppError(422, "VIDEO_TOO_LONG_FOR_CAPTIONS", "This video is too long for automatic captions (about 1 hour 40 minutes at most). Split it or upload a caption file.");
    }

    const form = new FormData();
    form.append("file", new Blob([await fs.readFile(file)], { type }), name);
    form.append("model", env.OPENAI_TRANSCRIBE_MODEL);
    form.append("response_format", "vtt");
    if (!translate) form.append("language", iso(spoken));
    const url = `https://api.openai.com/v1/audio/${translate ? "translations" : "transcriptions"}`;
    let res;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` },
        body: form,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new AppError(502, "CAPTIONS_FAILED", `The caption service could not be reached: ${err.message}`);
    }
    const text = await res.text();
    if (!res.ok) {
      let message = text.slice(0, 300);
      try {
        message = JSON.parse(text).error?.message ?? message;
      } catch {
        /* plain text */
      }
      console.error("OpenAI transcription failed:", res.status, message);
      const status = res.status === 401 ? "The OpenAI API key was refused." : res.status === 429 ? "The OpenAI account is over its limit or out of credit." : message;
      throw new AppError(502, "CAPTIONS_FAILED", `Automatic captions failed: ${status}`);
    }
    return text.trim().startsWith("WEBVTT") ? text.trim() + "\n" : `WEBVTT\n\n${text.trim()}\n`;
  } finally {
    if (audio) await fs.rm(audio, { force: true });
  }
}

module.exports = { transcribeVideo, captionsConfigured: configured };

/**
 * Netlify Function: /api/fetch-video
 * Lay thong tin video + phu de tieng Anh (khong tai video) bang Node.js thuan.
 *
 * Che do lay phu de:
 * 1. Neu co bien moi truong SUPADATA_API_KEY tren Netlify -> goi API chinh thuc Supadata
 *    (khong bi YouTube chan IP dam may AWS/Netlify, goi mien phi 100 luot/thang).
 * 2. Neu chua cau hinh SUPADATA_API_KEY -> thu lay truc tiep tu YouTube (hoat dong tot o local;
 *    tren cloud neu YouTube chan IP se bao ro de nguoi dung dan transcript hoac them SUPADATA_API_KEY).
 */

const ABBREVIATIONS = new Set([
  "mr.", "mrs.", "ms.", "dr.", "prof.", "sr.", "jr.", "st.",
  "vs.", "etc.", "e.g.", "i.e.", "u.s.", "u.k.", "a.m.", "p.m.",
]);

const NOISE_TAG_RE =
  /^\s*[\[\(♪♫]*(music|applause|laughter|cheering|sighs?|groans?|silence|inaudible|foreign|♪+|♫+)[\]\)\s♪♫]*$/i;

const BREAK_STARTERS = new Set([
  "and", "but", "so", "because", "when", "while", "which", "that", "however", "then",
]);

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function extractYouTubeId(raw) {
  const input = String(raw || "").trim();
  if (!input) return null;
  if (/^[A-Za-z0-9_-]{11}$/.test(input)) return input;

  let normalized = input;
  if (!/^https?:\/\//i.test(normalized)) normalized = "https://" + normalized;

  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    return null;
  }

  let host = (parsed.hostname || "").toLowerCase();
  if (host.startsWith("www.")) host = host.slice(4);
  if (host.startsWith("m.")) host = host.slice(2);

  let vid = null;
  if (host === "youtu.be") {
    vid = parsed.pathname.replace(/^\/+/, "").split("/")[0];
  } else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    vid = parsed.searchParams.get("v");
    if (!vid) {
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (parts.length >= 2 && ["embed", "shorts", "live", "v"].includes(parts[0])) {
        vid = parts[1];
      }
    }
  }

  return vid && /^[A-Za-z0-9_-]{11}$/.test(vid) ? vid : null;
}

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function cleanCaptionText(raw) {
  let text = decodeHtmlEntities(raw || "");
  text = text.replace(/[\u200b\ufeff]/g, "");
  text = text.replace(/<[^>]+>/g, "");
  text = text.replace(/\s+/g, " ").trim();
  if (!text || NOISE_TAG_RE.test(text)) return "";
  return text;
}

function endsWithSentencePunct(text) {
  const stripped = String(text || "").trim().replace(/["'”’)\]]+$/, "");
  if (!stripped) return false;
  const lastChar = stripped[stripped.length - 1];
  if (lastChar !== "." && lastChar !== "?" && lastChar !== "!") return false;
  const words = stripped.split(/\s+/);
  const lastWord = (words[words.length - 1] || "").toLowerCase();
  if (ABBREVIATIONS.has(lastWord)) return false;
  if (/\b[A-Za-z]\.$/.test(stripped)) return false;
  return true;
}

function estimateWordTimings(text, start, end) {
  const tokens = String(text || "").split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];

  const duration = Math.max(0.25, end - start);
  const weights = tokens.map((tok) => {
    const alphaLen = tok.replace(/[^A-Za-z0-9]/g, "").length;
    let w = Math.max(2.0, alphaLen + 1.2);
    if (/[,;:]$|--$/.test(tok)) w += 1.6;
    else if (/[.?!]$/.test(tok)) w += 2.0;
    return w;
  });

  const totalW = weights.reduce((a, b) => a + b, 0) || 1;
  let cur = start;
  return tokens.map((tok, i) => {
    const span = duration * (weights[i] / totalW);
    const wEnd = i === tokens.length - 1 ? end : cur + span;
    const item = {
      w: tok,
      s: Number(cur.toFixed(3)),
      e: Number(Math.max(wEnd, cur + 0.05).toFixed(3)),
    };
    cur = wEnd;
    return item;
  });
}

function splitCueIntoSentences(text, start, end) {
  const parts = [];
  let lastIdx = 0;
  const re = /([.?!]["'”’)\]]*)\s+(?=[A-Z0-9"'“‘(])/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const candidate = text.slice(lastIdx, m.index + m[1].length).trim();
    if (candidate && endsWithSentencePunct(candidate)) {
      parts.push(candidate);
      lastIdx = m.index + m[0].length;
    }
  }
  const tail = text.slice(lastIdx).trim();
  if (tail) parts.push(tail);

  if (parts.length <= 1) {
    return [{ text, start, end, words: estimateWordTimings(text, start, end) }];
  }

  const totalChars = parts.reduce((a, p) => a + p.length, 0) || 1;
  const duration = Math.max(0.4, end - start);
  let cur = start;
  return parts.map((p, idx) => {
    const share = duration * (p.length / totalChars);
    const segEnd = idx === parts.length - 1 ? end : cur + share;
    const obj = {
      text: p,
      start: cur,
      end: segEnd,
      words: estimateWordTimings(p, cur, segEnd),
    };
    cur = segEnd;
    return obj;
  });
}

function mergeCuesIntoSentences(cues) {
  const merged = [];
  let curTexts = [];
  let curWords = [];
  let curStart = null;
  let curEnd = 0;

  function flush() {
    if (!curTexts.length || curStart === null) return;
    const fullText = curTexts.join(" ").replace(/\s+/g, " ").trim();
    if (fullText) {
      const startR = Number(curStart.toFixed(2));
      const endR = Number(Math.max(curEnd, startR + 0.5).toFixed(2));
      merged.push({
        id: merged.length + 1,
        start: startR,
        end: endR,
        text: fullText,
        words: curWords.length ? curWords : estimateWordTimings(fullText, startR, endR),
      });
    }
    curTexts = [];
    curWords = [];
    curStart = null;
    curEnd = 0;
  }

  for (const cue of cues) {
    const { text, start: s, end: e } = cue;
    const wList = cue.words && cue.words.length ? cue.words : estimateWordTimings(text, s, e);

    if (curStart !== null) {
      const gap = s - curEnd;
      if (gap > 1.3 || curWords.length >= 18 || e - curStart >= 8.0) {
        flush();
      }
    }

    if (curStart === null) curStart = s;
    curTexts.push(text);
    curWords.push(...wList);
    curEnd = Math.max(curEnd, e);

    if (endsWithSentencePunct(text) || curWords.length >= 20 || curEnd - curStart >= 8.5) {
      flush();
    }
  }
  flush();
  return merged;
}

export function parseSupadataContent(content) {
  if (!Array.isArray(content)) return [];
  const rawCues = [];
  for (const item of content) {
    const text = cleanCaptionText(item?.text || "");
    if (!text) continue;
    const startMs = Number(item.offset ?? 0);
    const durMs = Number(item.duration ?? 2000);
    const startS = startMs / 1000;
    const endS = Math.max((startMs + durMs) / 1000, startS + 0.4);
    rawCues.push(...splitCueIntoSentences(text, startS, endS));
  }
  return mergeCuesIntoSentences(rawCues);
}

function parseJson3Auto(events) {
  const words = [];
  for (const ev of events) {
    if (ev.aAppend || !Array.isArray(ev.segs) || ev.tStartMs == null) continue;
    const baseMs = Number(ev.tStartMs);
    for (const seg of ev.segs) {
      const token = cleanCaptionText(seg.utf8 || "");
      if (!token) continue;
      const startMs = baseMs + Number(seg.tOffsetMs || 0);
      for (const sub of token.split(/\s+/)) {
        if (!sub || NOISE_TAG_RE.test(sub)) continue;
        words.push({ w: sub, start: startMs / 1000 });
      }
    }
  }

  if (!words.length) return [];

  for (let i = 0; i < words.length; i++) {
    if (i + 1 < words.length) {
      const nxt = words[i + 1].start;
      words[i].end = Math.min(nxt, words[i].start + 0.9);
      if (words[i].end <= words[i].start) words[i].end = words[i].start + 0.15;
    } else {
      words[i].end = words[i].start + 0.6;
    }
  }

  const chunks = [];
  let buf = [];

  for (const item of words) {
    if (buf.length) {
      const prev = buf[buf.length - 1];
      const gap = item.start - prev.start;
      const dur = item.start - buf[0].start;

      let shouldBreak = false;
      if (endsWithSentencePunct(prev.w)) shouldBreak = true;
      else if (gap >= 1.15) shouldBreak = true;
      else if (gap >= 0.72 && buf.length >= 4) shouldBreak = true;
      else if ((buf.length >= 15 || dur >= 6.5) && (gap >= 0.35 || BREAK_STARTERS.has(item.w.toLowerCase()))) {
        shouldBreak = true;
      } else if (buf.length >= 20 || dur >= 8.5) {
        shouldBreak = true;
      }

      if (shouldBreak) {
        chunks.push(buf);
        buf = [];
      }
    }
    buf.push(item);
  }
  if (buf.length) chunks.push(buf);

  const sentences = [];
  chunks.forEach((ch) => {
    const wordItems = ch.map((x, wi) => {
      let wTxt = x.w;
      if (wi === 0 && wTxt && /^[a-z]/.test(wTxt)) {
        wTxt = wTxt[0].toUpperCase() + wTxt.slice(1);
      }
      return {
        w: wTxt,
        s: Number(x.start.toFixed(3)),
        e: Number(Math.max(x.end, x.start + 0.08).toFixed(3)),
      };
    });
    const text = wordItems.map((x) => x.w).join(" ").trim();
    if (!text) return;
    const startS = Number(ch[0].start.toFixed(2));
    const endS = Number(Math.max(ch[ch.length - 1].end, startS + 0.5).toFixed(2));
    sentences.push({
      id: sentences.length + 1,
      start: startS,
      end: endS,
      text,
      words: wordItems,
    });
  });

  return sentences;
}

function parseJson3Manual(events) {
  const rawCues = [];
  for (const ev of events) {
    if (!Array.isArray(ev.segs) || ev.tStartMs == null) continue;
    const tStart = Number(ev.tStartMs);
    const dDur = Number(ev.dDurationMs || 2000);
    const rawText = ev.segs.map((s) => s.utf8 || "").join("");
    const text = cleanCaptionText(rawText);
    if (!text) continue;
    const startS = tStart / 1000;
    const endS = (tStart + dDur) / 1000;
    rawCues.push(...splitCueIntoSentences(text, startS, endS));
  }
  return mergeCuesIntoSentences(rawCues);
}

function parseXmlCaptions(xmlText) {
  const rawCues = [];
  const pRe = /<p\b[^>]*t="(\d+)"[^>]*d="(\d+)"[^>]*>([\s\S]*?)<\/p>/g;
  let m;
  while ((m = pRe.exec(xmlText)) !== null) {
    const startS = Number(m[1]) / 1000;
    const endS = (Number(m[1]) + Number(m[2])) / 1000;
    const text = cleanCaptionText(m[3]);
    if (!text) continue;
    rawCues.push(...splitCueIntoSentences(text, startS, endS));
  }
  if (rawCues.length) return mergeCuesIntoSentences(rawCues);

  const tRe = /<text\b[^>]*start="([\d.]+)"(?:[^>]*dur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/g;
  while ((m = tRe.exec(xmlText)) !== null) {
    const startS = Number(m[1]);
    const durS = Number(m[2] || 2.0);
    const text = cleanCaptionText(m[3]);
    if (!text) continue;
    rawCues.push(...splitCueIntoSentences(text, startS, startS + durS));
  }
  return mergeCuesIntoSentences(rawCues);
}

function pickEnglishTrack(tracks) {
  if (!Array.isArray(tracks) || !tracks.length) return null;
  const isEn = (code) => /^en($|[-_])/i.test(String(code || ""));

  const manualEn = tracks.filter((t) => isEn(t.languageCode) && t.kind !== "asr");
  if (manualEn.length) {
    const pref = ["en", "en-US", "en-GB"];
    for (const p of pref) {
      const hit = manualEn.find((t) => t.languageCode === p);
      if (hit) return { track: hit, isAuto: false };
    }
    return { track: manualEn[0], isAuto: false };
  }

  const autoEn = tracks.filter((t) => isEn(t.languageCode) && t.kind === "asr");
  if (autoEn.length) {
    return { track: autoEn[0], isAuto: true };
  }

  return null;
}

async function checkOembedEmbeddable(videoId) {
  try {
    const url = `https://www.youtube.com/oembed?url=${encodeURIComponent(
      `https://www.youtube.com/watch?v=${videoId}`
    )}&format=json`;
    const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (res.status === 401 || res.status === 403) return { embeddable: false, meta: null, notFound: false };
    if (res.status === 404 || res.status === 400) return { embeddable: true, meta: null, notFound: true };
    if (res.ok) return { embeddable: true, meta: await res.json(), notFound: false };
    return { embeddable: true, meta: null, notFound: false };
  } catch {
    return { embeddable: true, meta: null, notFound: false };
  }
}

async function fetchViaSupadata(videoId, apiKey, oembedMeta) {
  const cleanUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const apiUrl = `https://api.supadata.ai/v1/transcript?url=${encodeURIComponent(cleanUrl)}&lang=en&text=false`;

  const res = await fetch(apiUrl, {
    method: "GET",
    headers: {
      "x-api-key": apiKey,
      Accept: "application/json",
    },
  });

  if (res.status === 401 || res.status === 403) {
    return {
      status: 500,
      payload: {
        code: "SUPADATA_AUTH_ERROR",
        error: "SUPADATA_API_KEY trên Netlify không hợp lệ hoặc đã hết hạn. Hãy kiểm tra lại trong Environment variables.",
      },
    };
  }

  if (res.status === 429) {
    return {
      status: 429,
      payload: {
        code: "SUPADATA_QUOTA",
        error: "SUPADATA_API_KEY đã hết lượt miễn phí trong tháng. Bạn vẫn có thể bấm '📄 Nhập phụ đề' để dán bản chép lời YouTube miễn phí không giới hạn!",
      },
    };
  }

  if (res.status === 404 || res.status === 206) {
    return {
      status: 422,
      payload: {
        code: "NO_ENGLISH_SUBS",
        error: "Video này không có phụ đề tiếng Anh (hoặc video riêng tư). Hãy chọn video tiếng Anh có bật CC.",
      },
    };
  }

  if (!res.ok) {
    const txt = (await res.text()).slice(0, 180);
    return {
      status: 502,
      payload: {
        code: "SUPADATA_ERROR",
        error: `Không lấy được phụ đề qua Supadata (HTTP ${res.status}): ${txt}`,
      },
    };
  }

  const data = await res.json();
  const lang = String(data.lang || "");
  if (lang && !/^en($|[-_])/i.test(lang)) {
    return {
      status: 422,
      payload: {
        code: "NO_ENGLISH_SUBS",
        error: `Video này chỉ có phụ đề ngôn ngữ "${lang}", không có phụ đề tiếng Anh. Hãy chọn video tiếng Anh có bật CC.`,
      },
    };
  }

  const sentences = parseSupadataContent(data.content);
  if (!sentences.length) {
    return {
      status: 422,
      payload: {
        code: "EMPTY_SUBS",
        error: "Phụ đề tiếng Anh của video này bị trống (chỉ có nhạc hoặc không có lời thoại).",
      },
    };
  }

  return {
    status: 200,
    payload: {
      video: {
        videoId,
        url: cleanUrl,
        title: oembedMeta?.title || `YouTube Video (${videoId})`,
        channel: oembedMeta?.author_name || "",
        duration: 0,
        thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        subtitleLang: lang || "en",
        subtitleType: "manual",
        addedAt: Math.floor(Date.now() / 1000),
        sentences,
      },
    },
  };
}

async function fetchPlayerDataDirect(videoId) {
  const watchRes = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=en`, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9",
    },
  });
  const htmlText = await watchRes.text();
  const apiKey = (htmlText.match(/"INNERTUBE_API_KEY":"([^"]+)"/) || [])[1];

  if (apiKey) {
    const clients = [
      {
        clientName: "ANDROID",
        clientVersion: "20.10.38",
        ua: "com.google.android.youtube/20.10.38 (Linux; U; Android 14)",
      },
      {
        clientName: "IOS",
        clientVersion: "20.10.4",
        ua: "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
      },
    ];

    for (const c of clients) {
      try {
        const res = await fetch(`https://www.youtube.com/youtubei/v1/player?key=${apiKey}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "User-Agent": c.ua },
          body: JSON.stringify({
            videoId,
            context: {
              client: { clientName: c.clientName, clientVersion: c.clientVersion, hl: "en", gl: "US" },
            },
          }),
        });
        if (!res.ok) continue;
        const data = await res.json();
        const tracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
        if (data?.playabilityStatus?.status === "OK" && Array.isArray(tracks)) {
          return data;
        }
        if (data?.playabilityStatus?.status === "UNPLAYABLE" || data?.playabilityStatus?.status === "ERROR") {
          return data;
        }
      } catch {}
    }
  }

  return null;
}

export async function fetchVideoSubtitles(rawUrl, options = {}) {
  const videoId = extractYouTubeId(rawUrl);
  if (!videoId) {
    return {
      status: 400,
      payload: {
        code: "INVALID_URL",
        error: "Link không hợp lệ. Hãy dán link YouTube (ví dụ: https://www.youtube.com/watch?v=... hoặc https://youtu.be/...).",
      },
    };
  }

  const oembed = await checkOembedEmbeddable(videoId);
  if (!oembed.embeddable) {
    return {
      status: 422,
      payload: {
        code: "EMBED_DISABLED",
        error: "Video này không cho phép nhúng ngoài YouTube (chủ kênh đã tắt tính năng nhúng). Hãy chọn video khác.",
      },
    };
  }
  if (oembed.notFound) {
    return {
      status: 404,
      payload: {
        code: "UNAVAILABLE",
        error: "Video không tồn tại, đã bị xóa hoặc đang ở chế độ riêng tư.",
      },
    };
  }

  // Uu tien Supadata API neu da cau hinh bien moi truong SUPADATA_API_KEY tren Netlify
  const supadataKey = (options.supadataApiKey ?? process.env.SUPADATA_API_KEY ?? "").trim();
  if (supadataKey) {
    return fetchViaSupadata(videoId, supadataKey, oembed.meta);
  }

  // Fallback lay truc tiep tu YouTube (chay tot o may ca nhan, co the bi chan IP tren cloud)
  const playerData = await fetchPlayerDataDirect(videoId);
  if (playerData?.playabilityStatus?.playableInEmbed === false) {
    return {
      status: 422,
      payload: {
        code: "EMBED_DISABLED",
        error: "Video này không cho phép nhúng ngoài YouTube (chủ kênh đã tắt tính năng nhúng). Hãy chọn video khác.",
      },
    };
  }

  const pStatus = playerData?.playabilityStatus?.status;
  if (!playerData || pStatus === "LOGIN_REQUIRED") {
    return {
      status: 503,
      payload: {
        code: "YOUTUBE_BLOCKED_CLOUD",
        error:
          "YouTube chặn IP máy chủ đám mây (Netlify) lấy phụ đề trực tiếp. Để tự động lấy phụ đề trên Netlify, hãy thêm biến môi trường SUPADATA_API_KEY (miễn phí tại supadata.ai) — hoặc bấm nút '📄 Dán bản chép lời YouTube' ngay bên dưới!",
      },
    };
  }

  if (pStatus && pStatus !== "OK") {
    return {
      status: 404,
      payload: {
        code: "UNAVAILABLE",
        error: "Video không tồn tại, đã bị xóa hoặc đang ở chế độ riêng tư.",
      },
    };
  }

  const tracks = playerData?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
  const chosen = pickEnglishTrack(tracks);
  if (!chosen) {
    return {
      status: 422,
      payload: {
        code: "NO_ENGLISH_SUBS",
        error: "Video này không có phụ đề tiếng Anh (kể cả phụ đề tự động tiếng Anh gốc). Hãy chọn video tiếng Anh có bật CC.",
      },
    };
  }

  const subUrl = new URL(chosen.track.baseUrl);
  subUrl.searchParams.set("fmt", "json3");

  let sentences = [];
  try {
    const subRes = await fetch(subUrl.toString(), { headers: { "User-Agent": "Mozilla/5.0" } });
    const rawSub = await subRes.text();
    if (rawSub.trim().startsWith("{")) {
      const parsed = JSON.parse(rawSub);
      const events = parsed.events || [];
      const hasWordOffsets = events
        .slice(0, 30)
        .some((ev) => Array.isArray(ev.segs) && ev.segs.some((seg) => "tOffsetMs" in seg));
      sentences = chosen.isAuto || hasWordOffsets ? parseJson3Auto(events) : parseJson3Manual(events);
    } else if (rawSub.trim().startsWith("<")) {
      sentences = parseXmlCaptions(rawSub);
    }
  } catch {
    return {
      status: 502,
      payload: {
        code: "SUB_FETCH_ERROR",
        error: "Không tải được nội dung phụ đề từ YouTube. Hãy thử lại hoặc dùng nút '📄 Nhập phụ đề'.",
      },
    };
  }

  if (!sentences.length) {
    return {
      status: 422,
      payload: {
        code: "EMPTY_SUBS",
        error: "Phụ đề tiếng Anh của video này bị trống (chỉ có nhạc hoặc không có lời thoại).",
      },
    };
  }

  const details = playerData.videoDetails || {};
  return {
    status: 200,
    payload: {
      video: {
        videoId,
        url: `https://www.youtube.com/watch?v=${videoId}`,
        title: details.title || oembed.meta?.title || `YouTube Video (${videoId})`,
        channel: details.author || oembed.meta?.author_name || "",
        duration: Number(details.lengthSeconds || 0),
        thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        subtitleLang: chosen.track.languageCode || "en",
        subtitleType: chosen.isAuto ? "auto" : "manual",
        addedAt: Math.floor(Date.now() / 1000),
        sentences,
      },
    },
  };
}

export default async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }
  if (req.method !== "POST") {
    return jsonResponse(405, { error: "Chỉ hỗ trợ phương thức POST." });
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(400, { error: "Dữ liệu gửi lên không đúng định dạng JSON." });
  }

  const { status, payload } = await fetchVideoSubtitles(body?.url || "");
  return jsonResponse(status, payload);
};

/**
 * Netlify Function: /api/fetch-video
 * Lay thong tin video + phu de tieng Anh (khong tai video) bang Node.js thuan.
 *
 * Da toi uu dong bo giong & chu:
 * - Cat chong lan (clamp end <= next.start) voi phu de cuon cua YouTube.
 * - Gioi han khoang im lang / nhac dao qua dai de chu khong bi gian cham.
 * - Tach cau qua dai (> 16 tu hoac > 7.5s) theo dau phay / menh de de shadowing chuan nhip.
 */

const ABBREVIATIONS = new Set([
  "mr.", "mrs.", "ms.", "dr.", "prof.", "sr.", "jr.", "st.",
  "vs.", "etc.", "e.g.", "i.e.", "u.s.", "u.k.", "a.m.", "p.m.",
]);

const NOISE_TAG_RE =
  /^\s*[\[\(♪♫]*(music|singing|applause|laughter|cheering|sighs?|groans?|silence|inaudible|foreign|♪+|♫+)[\]\)\s♪♫]*$/i;

const INLINE_NOISE_RE =
  /[\[\(]\s*(music|singing|applause|laughter|cheering|sighs?|groans?|silence|inaudible|foreign|instrumental|beat|song)\s*[\]\)]|[♪♫]+/gi;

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
  text = text.replace(INLINE_NOISE_RE, " ");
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

function speechWeight(text) {
  const tokens = String(text || "").split(/\s+/).filter(Boolean);
  let sum = 0;
  for (const tok of tokens) {
    const alphaLen = tok.replace(/[^A-Za-z0-9]/g, "").length;
    let w = Math.max(2.0, alphaLen + 1.4);
    if (/[,;:]$|--$|—$/.test(tok)) w += 2.2;
    else if (/[.?!]$/.test(tok)) w += 2.8;
    sum += w;
  }
  return sum || 1;
}

function estimateWordTimings(text, start, end) {
  const tokens = String(text || "").split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];

  // Gioi han do dai noi tu nhien de tranh gian chu qua cham khi cue co doan nhac / im lang dai
  const maxNaturalDur = Math.max(2.8, tokens.length * 0.68 + 1.2);
  const effectiveEnd = end - start > maxNaturalDur + 2.0 ? start + maxNaturalDur : end;
  const duration = Math.max(0.25, effectiveEnd - start);

  const weights = tokens.map((tok) => {
    const alphaLen = tok.replace(/[^A-Za-z0-9]/g, "").length;
    let w = Math.max(2.0, alphaLen + 1.4);
    if (/[,;:]$|--$|—$/.test(tok)) w += 2.2;
    else if (/[.?!]$/.test(tok)) w += 2.8;
    return w;
  });

  const totalW = weights.reduce((a, b) => a + b, 0) || 1;
  let cur = start;
  return tokens.map((tok, i) => {
    const span = duration * (weights[i] / totalW);
    const wEnd = i === tokens.length - 1 ? effectiveEnd : cur + span;
    const item = {
      w: tok,
      s: Number(cur.toFixed(3)),
      e: Number(Math.max(wEnd, cur + 0.05).toFixed(3)),
    };
    cur = wEnd;
    return item;
  });
}

function splitLongTextIntoClauses(text, maxWords = 15) {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return [text];

  // Uu tien tach theo dau ngat menh de: ", ", "; ", ": ", " -- ", " — "
  const pieces = [];
  let buf = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    buf.push(w);
    const isClauseEnd = /[,;:]$/.test(w) || w === "--" || w === "—";
    const nextIsConj = i + 1 < words.length && BREAK_STARTERS.has(words[i + 1].toLowerCase());
    const remaining = words.length - (i + 1);

    if (
      (isClauseEnd && buf.length >= 6 && remaining >= 4) ||
      (nextIsConj && buf.length >= 9 && remaining >= 4) ||
      (buf.length >= maxWords + 3 && remaining >= 3)
    ) {
      pieces.push(buf.join(" "));
      buf = [];
    }
  }
  if (buf.length) pieces.push(buf.join(" "));
  return pieces;
}

function splitCueIntoSentences(text, start, end) {
  // Buoc 1: Tach tai dau ket thuc cau (. ? !)
  const sentParts = [];
  let lastIdx = 0;
  const re = /([.?!]["'”’)\]]*)\s+(?=[A-Z0-9"'“‘(])/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const candidate = text.slice(lastIdx, m.index + m[1].length).trim();
    if (candidate && endsWithSentencePunct(candidate)) {
      sentParts.push(candidate);
      lastIdx = m.index + m[0].length;
    }
  }
  const tail = text.slice(lastIdx).trim();
  if (tail) sentParts.push(tail);

  // Buoc 2: Neu van con doan qua dai (> 16 tu hoac > 7.5s), tach tiep theo menh de de khop giong & de shadowing
  const rawParts = sentParts.length ? sentParts : [text];
  const parts = [];
  for (const p of rawParts) {
    const wc = p.split(/\s+/).filter(Boolean).length;
    if (wc > 16 || (rawParts.length === 1 && end - start > 7.5 && wc >= 10)) {
      parts.push(...splitLongTextIntoClauses(p, 14));
    } else {
      parts.push(p);
    }
  }

  if (parts.length <= 1) {
    return [{ text, start, end, words: estimateWordTimings(text, start, end) }];
  }

  const weights = parts.map(speechWeight);
  const totalW = weights.reduce((a, b) => a + b, 0) || 1;
  const duration = Math.max(0.4, end - start);
  let cur = start;
  return parts.map((p, idx) => {
    const share = duration * (weights[idx] / totalW);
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

/**
 * Chuan hoa danh sach cue tho:
 * 1. Cat chong lan (cue[i].end <= cue[i+1].start) de phu de cuon YouTube khong keo le sang cau sau.
 * 2. Gioi han khoang im lang / nhac dao qua dai (vd: 1 cau 8 tu bi YouTube keo dai 48 giay).
 */
function normalizeRawCues(cues) {
  if (!cues.length) return [];
  const sorted = [...cues].sort((a, b) => a.start - b.start);
  const normalized = [];

  for (let i = 0; i < sorted.length; i++) {
    const cur = { ...sorted[i] };
    const nxt = sorted[i + 1];

    // Cat phan chong lan voi cau tiep theo
    if (nxt && cur.end > nxt.start) {
      cur.end = Math.max(cur.start + 0.25, nxt.start - 0.02);
    }

    // Cat duoi im lang / nhac dao bat thuong
    const wordCount = cur.text.split(/\s+/).filter(Boolean).length;
    const maxSpeechDur = Math.max(3.5, wordCount * 0.72 + 1.8);
    if (cur.end - cur.start > maxSpeechDur + 2.5) {
      cur.end = cur.start + maxSpeechDur;
    }

    if (cur.end <= cur.start) cur.end = cur.start + 0.4;
    normalized.push(cur);
  }
  return normalized;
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
      const endR = Number(Math.max(curEnd, startR + 0.45).toFixed(2));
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
      if (gap > 1.1 || curWords.length + wList.length > 18 || e - curStart >= 7.5) {
        flush();
      }
    }

    if (curStart === null) curStart = s;
    curTexts.push(text);
    curWords.push(...wList);
    curEnd = Math.max(curEnd, e);

    if (endsWithSentencePunct(text) || curWords.length >= 16 || curEnd - curStart >= 7.5) {
      flush();
    }
  }
  flush();
  return merged;
}

export function parseSupadataContent(content) {
  if (!Array.isArray(content)) return [];
  const baseCues = [];
  for (const item of content) {
    const text = cleanCaptionText(item?.text || "");
    if (!text) continue;
    const startMs = Number(item.offset ?? 0);
    const durMs = Number(item.duration ?? 2000);
    const startS = startMs / 1000;
    const endS = Math.max((startMs + durMs) / 1000, startS + 0.35);
    baseCues.push({ start: startS, end: endS, text });
  }

  const cleanCues = normalizeRawCues(baseCues);
  const splitCues = [];
  for (const c of cleanCues) {
    splitCues.push(...splitCueIntoSentences(c.text, c.start, c.end));
  }
  return mergeCuesIntoSentences(splitCues);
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
      words[i].end = Math.min(nxt, words[i].start + 0.85);
      if (words[i].end <= words[i].start) words[i].end = words[i].start + 0.14;
    } else {
      words[i].end = words[i].start + 0.55;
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
      else if (gap >= 1.1) shouldBreak = true;
      else if (gap >= 0.7 && buf.length >= 4) shouldBreak = true;
      else if ((buf.length >= 13 || dur >= 6.0) && (gap >= 0.35 || BREAK_STARTERS.has(item.w.toLowerCase()))) {
        shouldBreak = true;
      } else if (buf.length >= 17 || dur >= 7.5) {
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
    const endS = Number(Math.max(ch[ch.length - 1].end, startS + 0.45).toFixed(2));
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
  const baseCues = [];
  for (const ev of events) {
    if (!Array.isArray(ev.segs) || ev.tStartMs == null) continue;
    const tStart = Number(ev.tStartMs);
    const dDur = Number(ev.dDurationMs || 2000);
    const rawText = ev.segs.map((s) => s.utf8 || "").join("");
    const text = cleanCaptionText(rawText);
    if (!text) continue;
    baseCues.push({ start: tStart / 1000, end: (tStart + dDur) / 1000, text });
  }
  const cleanCues = normalizeRawCues(baseCues);
  const splitCues = [];
  for (const c of cleanCues) {
    splitCues.push(...splitCueIntoSentences(c.text, c.start, c.end));
  }
  return mergeCuesIntoSentences(splitCues);
}

function parseXmlCaptions(xmlText) {
  const baseCues = [];
  const pRe = /<p\b[^>]*t="(\d+)"[^>]*d="(\d+)"[^>]*>([\s\S]*?)<\/p>/g;
  let m;
  while ((m = pRe.exec(xmlText)) !== null) {
    const startS = Number(m[1]) / 1000;
    const endS = (Number(m[1]) + Number(m[2])) / 1000;
    const text = cleanCaptionText(m[3]);
    if (text) baseCues.push({ start: startS, end: endS, text });
  }
  if (!baseCues.length) {
    const tRe = /<text\b[^>]*start="([\d.]+)"(?:[^>]*dur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/g;
    while ((m = tRe.exec(xmlText)) !== null) {
      const startS = Number(m[1]);
      const durS = Number(m[2] || 2.0);
      const text = cleanCaptionText(m[3]);
      if (text) baseCues.push({ start: startS, end: startS + durS, text });
    }
  }
  const cleanCues = normalizeRawCues(baseCues);
  const splitCues = [];
  for (const c of cleanCues) {
    splitCues.push(...splitCueIntoSentences(c.text, c.start, c.end));
  }
  return mergeCuesIntoSentences(splitCues);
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

  const envKey =
    (typeof globalThis.Netlify?.env?.get === "function" ? globalThis.Netlify.env.get("SUPADATA_API_KEY") : "") ||
    process.env.SUPADATA_API_KEY ||
    "";
  const supadataKey = String(options.supadataApiKey ?? envKey).trim();
  if (supadataKey) {
    return fetchViaSupadata(videoId, supadataKey, oembed.meta);
  }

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

export default {
  async fetch(request) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers": "*",
      "Access-Control-Expose-Headers": "Content-Length, Content-Type, Content-Disposition",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const url = new URL(request.url);
    const action = url.searchParams.get("action");

    // 1. 解析 X (Twitter) 貼文影片直連
    if (action === "xvideo") {
      const rawInput = (url.searchParams.get("url") || "").trim();
      if (!rawInput) {
        return jsonResponse({ ok: false, error: "缺少 X / Twitter 貼文連結" }, 400, corsHeaders);
      }
      try {
        const result = await resolveXVideos(rawInput);
        return jsonResponse(result, result.ok ? 200 : 404, corsHeaders);
      } catch (err) {
        return jsonResponse({ ok: false, error: err.message || "解析失敗" }, 500, corsHeaders);
      }
    }

    // 2. 通用媒體代理（支援漫畫圖片與 X MP4 影片串流/下載）
    const targetUrl = url.searchParams.get("url");
    if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
      return new Response("Missing or invalid url", { status: 400, headers: corsHeaders });
    }

    try {
      const targetHost = new URL(targetUrl).hostname.toLowerCase();
      const upstreamHeaders = {
        "User-Agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
      };

      if (targetHost.includes("nhentai")) {
        upstreamHeaders["Referer"] = "https://nhentai.net/";
      } else if (
        targetHost.includes("twimg.com") ||
        targetHost.includes("twitter.com") ||
        targetHost.includes("x.com")
      ) {
        upstreamHeaders["Referer"] = "https://x.com/";
      }

      const rangeHeader = request.headers.get("Range");
      if (rangeHeader) {
        upstreamHeaders["Range"] = rangeHeader;
      }

      const response = await fetch(targetUrl, { headers: upstreamHeaders });
      const newHeaders = new Headers(response.headers);
      Object.entries(corsHeaders).forEach(([k, v]) => newHeaders.set(k, v));

      if (url.searchParams.get("download") === "1") {
        const safeName = (url.searchParams.get("filename") || "video.mp4").replace(/["\r\n]/g, "_");
        newHeaders.set("Content-Disposition", `attachment; filename="${safeName}"`);
      }

      return new Response(response.body, {
        status: response.status,
        headers: newHeaders,
      });
    } catch (err) {
      return new Response(err.message, { status: 500, headers: corsHeaders });
    }
  },
};

function jsonResponse(obj, status, corsHeaders) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders,
    },
  });
}

async function extractTweetId(rawInput) {
  let text = rawInput.trim();

  // 若輸入包含整段分享文字，先抽出網址
  const urlMatch = text.match(/https?:\/\/[^\s]+/i);
  if (urlMatch) {
    text = urlMatch[0];
  }

  // 處理 t.co 短網址重新導向
  if (/^https?:\/\/t\.co\//i.test(text)) {
    try {
      const res = await fetch(text, { redirect: "follow" });
      if (res.url) text = res.url;
    } catch (_) {}
  }

  const statusMatch = text.match(/(?:status|statuses)\/(\d{5,25})/i);
  if (statusMatch) return statusMatch[1];

  const idOnly = text.match(/^(\d{10,25})$/);
  if (idOnly) return idOnly[1];

  return null;
}

function pickBestMp4(variants) {
  if (!Array.isArray(variants) || !variants.length) return null;
  const mp4s = variants
    .filter((v) => {
      if (!v || !v.url) return false;
      const ct = (v.content_type || v.type || "").toLowerCase();
      if (ct.includes("mpegurl") || v.url.includes(".m3u8")) return false;
      return ct.includes("mp4") || v.url.includes(".mp4");
    })
    .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));

  return mp4s.length ? mp4s[0].url : null;
}

function dedupeVideos(videos) {
  const seen = new Set();
  return videos.filter((v) => {
    if (!v || !v.url || seen.has(v.url)) return false;
    seen.add(v.url);
    return true;
  });
}

async function resolveXVideos(rawInput) {
  const tweetId = await extractTweetId(rawInput);
  if (!tweetId) {
    return { ok: false, error: "搵唔到有效嘅 X / Twitter 貼文 ID，請貼上包含 /status/ 嘅完整連結" };
  }

  const errors = [];

  // 層級 1：FxTwitter API（最穩定、支援多影片與最高畫質 variants）
  try {
    const res = await fetch(`https://api.fxtwitter.com/status/${tweetId}`, {
      headers: { "User-Agent": "pdf-reader-xvideo/1.0", Accept: "application/json" },
    });
    if (res.ok) {
      const data = await res.json();
      const tweet = data && data.tweet;
      if (tweet) {
        const rawVideos =
          (tweet.media && Array.isArray(tweet.media.videos) && tweet.media.videos.length
            ? tweet.media.videos
            : tweet.quote && tweet.quote.media && Array.isArray(tweet.quote.media.videos)
              ? tweet.quote.media.videos
              : []);

        const videos = dedupeVideos(
          rawVideos.map((v) => ({
            url: pickBestMp4(v.variants) || v.url,
            thumbnail: v.thumbnail_url || "",
            width: v.width || 0,
            height: v.height || 0,
            duration: v.duration || 0,
            type: v.type || "video",
          }))
        );

        if (videos.length) {
          return {
            ok: true,
            source: "fxtwitter",
            id: tweetId,
            author: (tweet.author && tweet.author.name) || "",
            handle: (tweet.author && tweet.author.screen_name) || "",
            text: tweet.text || "",
            tweetUrl: tweet.url || `https://x.com/i/status/${tweetId}`,
            videos,
          };
        }
      }
    } else {
      errors.push(`fxtwitter:${res.status}`);
    }
  } catch (e) {
    errors.push(`fxtwitter:${e.message}`);
  }

  // 層級 2：vxTwitter API（備援）
  try {
    const res = await fetch(`https://api.vxtwitter.com/Twitter/status/${tweetId}`, {
      headers: { "User-Agent": "pdf-reader-xvideo/1.0", Accept: "application/json" },
    });
    if (res.ok) {
      const data = await res.json();
      const mediaList = Array.isArray(data.media_extended) ? data.media_extended : [];
      const videos = dedupeVideos(
        mediaList
          .filter((m) => m && (m.type === "video" || m.type === "gif") && m.url)
          .map((m) => ({
            url: m.url,
            thumbnail: m.thumbnail_url || "",
            width: (m.size && m.size.width) || 0,
            height: (m.size && m.size.height) || 0,
            duration: m.duration_millis ? m.duration_millis / 1000 : 0,
            type: m.type,
          }))
      );

      if (videos.length) {
        return {
          ok: true,
          source: "vxtwitter",
          id: tweetId,
          author: data.user_name || "",
          handle: data.user_screen_name || "",
          text: data.text || "",
          tweetUrl: data.tweetURL || `https://x.com/i/status/${tweetId}`,
          videos,
        };
      }
    } else {
      errors.push(`vxtwitter:${res.status}`);
    }
  } catch (e) {
    errors.push(`vxtwitter:${e.message}`);
  }

  // 層級 3：X 官方 Syndication API（最終備援）
  try {
    const res = await fetch(
      `https://cdn.syndication.twimg.com/tweet-result?id=${tweetId}&token=1`,
      {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
          Accept: "application/json",
        },
      }
    );
    if (res.ok) {
      const data = await res.json();
      const mediaList = Array.isArray(data.mediaDetails) ? data.mediaDetails : [];
      const videos = dedupeVideos(
        mediaList
          .filter((m) => m && (m.type === "video" || m.type === "animated_gif"))
          .map((m) => ({
            url: pickBestMp4(m.video_info && m.video_info.variants),
            thumbnail: m.media_url_https || "",
            width: (m.original_info && m.original_info.width) || 0,
            height: (m.original_info && m.original_info.height) || 0,
            duration:
              m.video_info && m.video_info.duration_millis
                ? m.video_info.duration_millis / 1000
                : 0,
            type: m.type === "animated_gif" ? "gif" : "video",
          }))
      );

      if (videos.length) {
        return {
          ok: true,
          source: "syndication",
          id: tweetId,
          author: (data.user && data.user.name) || "",
          handle: (data.user && data.user.screen_name) || "",
          text: data.text || "",
          tweetUrl: `https://x.com/i/status/${tweetId}`,
          videos,
        };
      }
    } else {
      errors.push(`syndication:${res.status}`);
    }
  } catch (e) {
    errors.push(`syndication:${e.message}`);
  }

  return {
    ok: false,
    error: `呢條貼文搵唔到可下載影片（可能係純圖文、私人帳號或貼文已刪除）${errors.length ? ` [${errors.join(", ")}]` : ""}`,
  };
}

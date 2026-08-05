import express from 'express';
import cors from 'cors';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import addonSdk from 'stremio-addon-sdk';
import { defaultShows } from './src/data/defaultChannels';

const { addonBuilder, getRouter } = addonSdk;
import { ShowSeries, StremioManifest, AddonConfig } from './src/types';
import { fetchChannelRSS, processRSSItemsToEpisodes } from './server/youtubeFetcher';
import { parseVideoTitleWithAI } from './server/geminiParser';

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
const app = express();

// In-memory data storage (preloaded with default shows)
let showsDatabase: ShowSeries[] = [...defaultShows];

// Default configuration settings
let globalConfig: AddonConfig = {
  addonName: 'غامبول العربي | Gumball Official Addon',
  addonDescription: 'إضافة رسمية لمشاهدة جميع مواسم وحلقات عالم غامبول المدهش والكرتون المدبلج من YouTube مباشرة على Stremio.',
  selectedShowIds: showsDatabase.map((s) => s.id),
  cacheTtlMinutes: 60,
  enableAiCategorization: true,
};

// Enable CORS for all routes (CRITICAL for Stremio Web and Stremio Desktop client)
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Range'],
}));

app.use(express.json());

// Helper function to resolve current App Base URL
function getAppUrl(req: express.Request): string {
  const host = req.get('host') || `localhost:${PORT}`;
  const protocol = req.protocol === 'https' || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
  return process.env.APP_URL || `${protocol}://${host}`;
}

// Helper to generate Stremio Manifest JSON
function buildManifest(baseUrl: string, customConfig?: AddonConfig): StremioManifest {
  const config = customConfig || globalConfig;
  const logo = config.logoUrl || 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?q=80&w=500&auto=format&fit=crop';
  return {
    id: 'org.gumball.arabic.official.stremio',
    version: '1.2.0',
    name: config.addonName,
    description: config.addonDescription,
    resources: ['catalog', 'meta', 'stream'],
    types: ['series'],
    idPrefixes: ['gumball', 'adventure', 'we_bare', 'teen_titans', 'yt_', 'gumball:', 'advtime:', 'bears:', 'titans:'],
    catalogs: [
      {
        type: 'series',
        id: 'gumball_catalog',
        name: 'غامبول والكرتون المدبلج (Official)',
        extra: [
          { name: 'search', isRequired: false },
          { name: 'genre', isRequired: false, options: ['مدبلج', 'كرتون نتورك', 'كوميديا', 'عائلي', 'مغامرات'] },
        ],
      },
    ],
    logo: logo,
    background: config.backgroundUrl || 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?q=80&w=1600&auto=format&fit=crop',
    behaviorHints: {
      configurable: true,
      configurationRequired: false,
    },
    config: [
      {
        key: 'addonName',
        type: 'text',
        title: 'اسم الإضافة',
        default: config.addonName,
        required: false,
      },
    ],
  };
}

// -------------------------------------------------------------
// STREMIO ADDON SDK INTEGRATION
// -------------------------------------------------------------

const builder = new addonBuilder(buildManifest(''));

builder.defineCatalogHandler((args: any) => {
  const { type, id, extra } = args || {};
  if (type && type !== 'series') {
    return Promise.resolve({ metas: [] });
  }

  let filteredShows = [...showsDatabase];
  let searchQuery = '';
  let genreQuery = '';

  if (extra) {
    if (extra.search) searchQuery = String(extra.search).toLowerCase();
    if (extra.genre) genreQuery = String(extra.genre).toLowerCase();
  }

  if (searchQuery) {
    filteredShows = filteredShows.filter(
      (s) =>
        s.name.toLowerCase().includes(searchQuery) ||
        (s.originalName && s.originalName.toLowerCase().includes(searchQuery)) ||
        s.description.toLowerCase().includes(searchQuery) ||
        s.episodes.some((e) => e.title.toLowerCase().includes(searchQuery))
    );
  }

  if (genreQuery) {
    filteredShows = filteredShows.filter((s) => s.genres.some((g) => g.toLowerCase().includes(genreQuery)));
  }

  const metas = filteredShows.map((show) => ({
    id: show.id,
    type: show.type,
    name: show.name,
    poster: show.poster,
    posterShape: 'poster',
    banner: show.background,
    background: show.background,
    description: show.description,
    genres: show.genres,
    releaseInfo: show.releaseInfo || '2024',
  }));

  return Promise.resolve({ metas });
});

builder.defineMetaHandler((args: any) => {
  const { type, id } = args || {};
  const show = showsDatabase.find((s) => s.id === id);
  if (!show) {
    return Promise.resolve({ meta: null });
  }

  const meta = {
    id: show.id,
    type: show.type,
    name: show.name,
    genres: show.genres,
    poster: show.poster,
    background: show.background,
    banner: show.background,
    description: show.description,
    releaseInfo: show.releaseInfo || '2024',
    videos: show.episodes.map((ep) => ({
      id: ep.id,
      title: ep.title,
      released: ep.released ? `${ep.released}T00:00:00.000Z` : new Date().toISOString(),
      season: ep.season,
      episode: ep.episode,
      thumbnail: ep.thumbnail || `https://img.youtube.com/vi/${ep.youtubeId}/hqdefault.jpg`,
      overview: ep.overview || 'حلقة من القناة الرسمية على YouTube.',
    })),
  };

  return Promise.resolve({ meta });
});

builder.defineStreamHandler((args: any) => {
  const { type, id } = args || {};
  let youtubeId = '';

  for (const show of showsDatabase) {
    const ep = show.episodes.find((e) => e.id === id);
    if (ep) {
      youtubeId = ep.youtubeId;
      break;
    }
  }

  if (!youtubeId && id) {
    const parts = id.split(':');
    if (parts.length >= 3) {
      youtubeId = parts[parts.length - 1];
    } else {
      youtubeId = id;
    }
  }

  if (!youtubeId) {
    return Promise.resolve({ streams: [] });
  }

  const streams = [
    {
      name: 'Stremio HD',
      title: '🎬 مشغل Stremio الرسمي المباشر (1080p Full HD)',
      ytId: youtubeId,
      behaviorHints: {
        bingeGroup: `gumball-${youtubeId}`,
        notSupportedOptions: [],
      },
    },
    {
      name: 'YouTube Web',
      title: '🌐 مشغل YouTube المباشر',
      url: `https://www.youtube.com/watch?v=${youtubeId}`,
    },
  ];

  return Promise.resolve({ streams });
});

const addonInterface = builder.getInterface();
const sdkRouter = getRouter(addonInterface);

// Middleware to strip custom config prefix from Stremio protocol requests
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');

  const parts = req.url.split('/');
  if (parts.length > 2 && ['manifest.json', 'catalog', 'meta', 'stream'].includes(parts[2])) {
    const rawConfig = parts[1];
    try {
      const decoded = Buffer.from(decodeURIComponent(rawConfig), 'base64url').toString('utf-8');
      const parsed = JSON.parse(decoded);
      if (parsed) {
        (req as any).customConfig = {
          ...globalConfig,
          addonName: parsed.n || parsed.addonName || globalConfig.addonName,
          addonDescription: parsed.d || parsed.addonDescription || globalConfig.addonDescription,
          cacheTtlMinutes: parsed.ttl || parsed.cacheTtlMinutes || globalConfig.cacheTtlMinutes,
        };
      }
    } catch (e) {
      // ignore parse error
    }
    req.url = '/' + parts.slice(2).join('/');
  }
  next();
});

// Serve manifest with dynamic base URL and optional custom config
app.get('/manifest.json', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const manifest = buildManifest(getAppUrl(req), (req as any).customConfig);
  res.json(manifest);
});

// Configure route endpoint for Stremio app
app.get('/configure', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.headers.accept && req.headers.accept.includes('application/json')) {
    return res.json(buildManifest(getAppUrl(req)));
  }
  next();
});

// Mount SDK router for catalog, meta, stream handlers
app.use(sdkRouter);

// -------------------------------------------------------------
// REST API ENDPOINTS FOR DASHBOARD & MANAGEMENT
// -------------------------------------------------------------

// Get All Shows
app.get('/api/shows', (req, res) => {
  res.json({ shows: showsDatabase });
});

// Add or Update Show
app.post('/api/shows', (req, res) => {
  const newShow: ShowSeries = req.body;
  if (!newShow.id || !newShow.name) {
    return res.status(400).json({ error: 'الاسم والمعرف مطلوبان' });
  }

  const existingIdx = showsDatabase.findIndex((s) => s.id === newShow.id);
  if (existingIdx >= 0) {
    showsDatabase[existingIdx] = { ...showsDatabase[existingIdx], ...newShow };
  } else {
    showsDatabase.push({
      ...newShow,
      addedAt: new Date().toISOString(),
      episodes: newShow.episodes || [],
    });
  }

  res.json({ success: true, shows: showsDatabase });
});

// Delete Show
app.delete('/api/shows/:id', (req, res) => {
  const { id } = req.params;
  showsDatabase = showsDatabase.filter((s) => s.id !== id);
  res.json({ success: true, shows: showsDatabase });
});

// Sync Channel / Playlist via YouTube RSS & Gemini AI
app.post('/api/sync-channel', async (req, res) => {
  const { channelOrPlaylistId, seriesName, seriesId, useAi } = req.body;

  if (!channelOrPlaylistId) {
    return res.status(400).json({ error: 'يرجى تقديم معرف القناة أو قائمة التشغيل' });
  }

  try {
    const rssItems = await fetchChannelRSS(channelOrPlaylistId);
    if (!rssItems || rssItems.length === 0) {
      return res.status(404).json({ error: 'لم يتم العثور على أي فيديوهات في هذه القناة أو القائمة' });
    }

    const targetSeriesId = seriesId || `yt_series_${Date.now()}`;
    const targetSeriesName = seriesName || 'مسلسل جديد من يوتيوب';

    const episodes = await processRSSItemsToEpisodes(rssItems, targetSeriesId, targetSeriesName, useAi ?? true);

    let existingShow = showsDatabase.find((s) => s.id === targetSeriesId);

    if (existingShow) {
      // Merge episodes avoiding duplicates by youtubeId
      const existingYtIds = new Set(existingShow.episodes.map((e) => e.youtubeId));
      const newEpList = episodes.filter((e) => !existingYtIds.has(e.youtubeId));
      existingShow.episodes = [...newEpList, ...existingShow.episodes];
    } else {
      existingShow = {
        id: targetSeriesId,
        name: targetSeriesName,
        type: 'series',
        poster: rssItems[0]?.thumbnail || 'https://images.unsplash.com/photo-1534447677768-be436bb09401?q=80&w=800&auto=format&fit=crop',
        background: 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?q=80&w=1600&auto=format&fit=crop',
        description: `مسلسل تم جلب حلقاته تلقائياً من YouTube (${rssItems.length} حلقة).`,
        genres: ['مدبلج', 'يوتيوب', 'رسوم متحركة'],
        channelName: 'قناة YouTube الرسمية',
        channelId: channelOrPlaylistId,
        seasonsCount: Math.max(...episodes.map((e) => e.season), 1),
        addedAt: new Date().toISOString(),
        episodes,
      };
      showsDatabase.push(existingShow);
    }

    res.json({ success: true, show: existingShow, count: episodes.length });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'حدث خطأ أثناء مزامنة القناة' });
  }
});

// Test Gemini AI Title Parser
app.post('/api/parse-title-ai', async (req, res) => {
  const { title, defaultSeriesName } = req.body;
  if (!title) {
    return res.status(400).json({ error: 'يرجى إدخال عنوان الفيديو' });
  }

  try {
    const result = await parseVideoTitleWithAI(title, defaultSeriesName);
    res.json({ success: true, result });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'فشل في تحليل العنوان' });
  }
});

// Get Addon URLs & Status Info
app.get('/api/addon-info', (req, res) => {
  const baseUrl = getAppUrl(req);
  const manifestUrl = `${baseUrl}/manifest.json`;
  const stremioProtocolUrl = manifestUrl.replace(/^https?:\/\//, 'stremio://');

  // Generate concise minified config URL
  const minConfig = {
    n: globalConfig.addonName,
  };
  const configJson = JSON.stringify(minConfig);
  const encodedConfig = Buffer.from(configJson, 'utf-8').toString('base64url');
  const customManifestUrl = `${baseUrl}/${encodedConfig}/manifest.json`;
  const customStremioUrl = customManifestUrl.replace(/^https?:\/\//, 'stremio://');

  res.json({
    baseUrl,
    manifestUrl,
    stremioProtocolUrl,
    customManifestUrl,
    customStremioUrl,
    config: globalConfig,
    showsCount: showsDatabase.length,
    totalEpisodesCount: showsDatabase.reduce((acc, s) => acc + s.episodes.length, 0),
  });
});

// Save Config
app.post('/api/config', (req, res) => {
  globalConfig = { ...globalConfig, ...req.body };
  res.json({ success: true, config: globalConfig });
});

// -------------------------------------------------------------
// VITE DEV & PRODUCTION MIDDLEWARE SETUP
// -------------------------------------------------------------

async function autoSyncDefaultPlaylist() {
  try {
    const playlistId = 'PL9nYznmkgQ1BhYILmTysyFfMlJruMX8On';
    const rssItems = await fetchChannelRSS(playlistId);
    if (rssItems && rssItems.length > 0) {
      const episodes = await processRSSItemsToEpisodes(rssItems, 'gumball_official_playlist', 'حلقات غامبول الكاملة (الرسمية)', true);
      const existingIdx = showsDatabase.findIndex((s) => s.id === 'gumball_official_playlist');
      const showData: ShowSeries = {
        id: 'gumball_official_playlist',
        name: 'حلقات غامبول المدهش الكاملة (قائمة YouTube الرسمية)',
        originalName: 'The Amazing World of Gumball Official Playlist',
        type: 'series',
        poster: rssItems[0]?.thumbnail || 'https://images.unsplash.com/photo-1534447677768-be436bb09401?q=80&w=800&auto=format&fit=crop',
        background: 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?q=80&w=1600&auto=format&fit=crop',
        description: 'قائمة تشغيل YouTube الرسمية لمسلسل عالم غامبول المدهش تحتوي على جميع الحلقات المرفوعة رسمياً من قناة كرتون نتورك.',
        genres: ['مدبلج', 'كرتون نتورك', 'كوميديا', 'عائلي'],
        channelName: 'عالم غامبول المدهش - Gumball',
        channelId: playlistId,
        releaseInfo: '2024-2026',
        seasonsCount: Math.max(...episodes.map((e) => e.season), 1),
        addedAt: new Date().toISOString(),
        episodes,
      };

      if (existingIdx >= 0) {
        showsDatabase[existingIdx] = showData;
      } else {
        showsDatabase.unshift(showData);
      }
      console.log(`✅ Auto-synced official Gumball playlist (${episodes.length} episodes loaded).`);
    }
  } catch (err) {
    console.warn('Auto sync default playlist error:', err);
  }
}

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  if (!process.env.VERCEL) {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`🚀 Stremio YouTube Addon Server running on http://0.0.0.0:${PORT}`);
      // Sync default playlist in background asynchronously after port is open
      autoSyncDefaultPlaylist().catch((err) => console.warn('Background sync error:', err));
    });
  } else {
    autoSyncDefaultPlaylist().catch((err) => console.warn('Background sync error:', err));
  }
}

startServer();

export default app;

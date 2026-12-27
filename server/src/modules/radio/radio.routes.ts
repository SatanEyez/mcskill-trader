import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, createWriteStream, existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { Router, type Request, type Response } from 'express';
import { isProduction } from '../../config/env.js';
import { logger } from '../../utils/logger.js';

/**
 * Радио-мост AAC → MP3 для мода Dragon's Radio Mod.
 *
 * Официальные потоки «Радио Рекорд» идут в HE-AAC (`.aacp`) или HLS, а мод
 * умеет декодировать только MP3 (JLayer 1.0.1). Здесь один процесс ffmpeg на
 * поток перекодирует AAC в MP3-кадры и раздаёт их сразу всем слушателям.
 *
 * Адрес намеренно неочевидный: `/r/<RADIO_KEY>/stream.mp3?u=<aacp>&b=<битрейт>`.
 * Наружу он не светится: на сайте mcskilltrader.xo.je в админке есть конвертер,
 * который выдаёт короткую ссылку `/radio/<token>.css` с редиректом сюда.
 *
 * Важная деталь: статический ffmpeg (сборка John Van Sickle) слинкован со
 * статической glibc, а у неё не работает DNS — на имени хоста процесс падает
 * с SIGSEGV (проверено на Render). Поэтому ffmpeg ходит в сеть через крошечный
 * локальный CONNECT-прокси на Node: имена резолвит Node, а TLS остаётся
 * сквозным между ffmpeg и радиостанцией.
 */

const RADIO_KEY = 'tQfPDOZwa1aXMZotEI0X';

/** Статический ffmpeg для Linux (Render): скачивается один раз в /tmp. */
const FFMPEG_VERSION = 'b6.1.1';
const FFMPEG_URL = `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_VERSION}/ffmpeg-linux-x64.gz`;

/** Источники, которые разрешено перекодировать (чтобы эндпоинт не стал открытым прокси). */
const ALLOWED_HOSTS = [
  'hostingradio.ru',
  'radiorecord.ru',
  // CDN SoundCloud: подписанные HLS-потоки треков из каталога музыки.
  'sndcdn.com',
  'soundcloud.cloud',
] as const;
const BITRATES = ['64', '96', '128', '160', '192'] as const;
const DEFAULT_BITRATE = '128';

const IDLE_STOP_MS = 15_000;
const RESTART_DELAY_MS = 1_500;
const MAX_START_FAILURES = 3;
const SLOW_CLIENT_LIMIT = 1_500_000;
const START_TIMEOUT_MS = 20_000;

/** Манифест плейлиста отдаёт PHP-сайт по пути .css (без JS-челленджа InfinityFree). */
const PLAYLIST_MANIFEST_BASE = 'https://mcskilltrader.xo.je/radio/';
const MANIFEST_TTL_MS = 15_000;
const MANIFEST_TIMEOUT_MS = 12_000;
const TRACK_CONNECT_TIMEOUT_MS = 20_000;
const TRACK_FAIL_DELAY_MS = 400;
const TRACK_UA = 'Mozilla/5.0 (McSkillTrader Radio Bridge)';

interface Station {
  key: string;
  upstream: string;
  bitrate: string;
  /** Слушатели, которым уже отдан заголовок 200 и которые получают кадры. */
  clients: Set<Response>;
  /** Слушатели, которые ждут первый кадр от ffmpeg. */
  waiting: Set<Response>;
  proc: ChildProcess | null;
  started: boolean;
  frames: number;
  failures: number;
  /** Последняя причина сбоя — видна в /status, чтобы не лезть в логи Render. */
  lastError: string;
  launchedAt: number;
  stopTimer: NodeJS.Timeout | null;
  restartTimer: NodeJS.Timeout | null;
  startTimer: NodeJS.Timeout | null;
  removed: boolean;
  /** Режим плейлист-станции: треки идут по очереди и по кругу (null — обычный AAC-поток). */
  playlist: PlaylistState | null;
  /** Отмена подкачки HLS-сегментов SoundCloud (для станций в режиме hls→pipe). */
  feeder?: AbortController | null;
}

interface PlaylistTrack {
  id?: string;
  title?: string;
  source?: string;
  url?: string;
}

interface PlaylistState {
  token: string;
  /** id плейлиста — по нему приходит команда «переключить трек» с сайта. */
  playlistId: string | null;
  tracks: PlaylistTrack[];
  index: number;
  fetchedAt: number;
  running: boolean;
  /** Последний применённый номер переключения (live.seq из манифеста). */
  liveSeq: number;
  /** Трек, на который нужно прыгнуть прямо сейчас (ручное переключение). */
  jump: { trackId: string; seq: number } | null;
  /** Название трека, который играет сейчас (для /status). */
  currentTitle: string | null;
  /** Abort текущего запроса трека — чтобы оборвать его при переключении. */
  trackAbort: AbortController | null;
  /** Текущий трек оборван переключением — не считать это ошибкой. */
  interrupted: boolean;
}

const stations = new Map<string, Station>();
let ffmpegPromise: Promise<string> | null = null;

/**
 * Render засыпает после 15 минут без входящих запросов, а холодный старт дольше
 * таймаута мода. Основной будильник — GitHub Actions (radio-keepalive.yml), но
 * его cron может задерживаться, поэтому в продакшене сервис ещё и сам раз в
 * 10 минут дёргает свой /api/health.
 */
const SELF_PING_INTERVAL_MS = 10 * 60_000;
const SELF_PING_URL = 'https://mcskill-trader.onrender.com/api/health';

if (isProduction) {
  const selfPing = setInterval(() => {
    void fetch(SELF_PING_URL)
      .then((response) => response.arrayBuffer())
      .catch(() => {
        // сеть недоступна — следующий пинг через 10 минут
      });
  }, SELF_PING_INTERVAL_MS);
  selfPing.unref?.();
}

function queryString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Проверяет ссылку на поток и возвращает нормализованный URL или null. */
function parseUpstream(raw: string | undefined): string | null {
  if (!raw) return null;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== '80' && url.port !== '443') return null;

  const host = url.hostname.toLowerCase();
  const allowed = ALLOWED_HOSTS.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  if (!allowed) return null;

  url.hash = '';
  return url.toString();
}

function parseBitrate(value: string | undefined): string {
  return value && (BITRATES as readonly string[]).includes(value) ? value : DEFAULT_BITRATE;
}

/** Разрешён ли хост для прокси-туннеля (тот же список, что и у потока). */
function isAllowedHost(host: string): boolean {
  const lower = host.toLowerCase();
  return ALLOWED_HOSTS.some((suffix) => lower === suffix || lower.endsWith(`.${suffix}`));
}

interface HlsPlaylist {
  initUrl: string | null;
  segments: string[];
  /** fMP4 (init.mp4 + .m4s) — тогда ffmpeg нужен -f mp4; иначе (mp3/adts) — автоопределение. */
  isFmp4: boolean;
}

/**
 * SoundCloud-треки приходят как HLS. ffmpeg с HLS-демультиплексором стартует
 * несколько секунд, поэтому m3u8 и сегменты качаем сами (Node умеет DNS и
 * keep-alive) и подаём ffmpeg на stdin — первые MP3-кадры идут почти сразу.
 */
async function loadHlsPlaylist(hlsUrl: string, signal: AbortSignal): Promise<HlsPlaylist> {
  const res = await fetch(hlsUrl, { headers: { 'User-Agent': TRACK_UA }, signal });
  if (!res.ok) {
    const error = new Error(`hls m3u8 HTTP ${res.status}`) as Error & { status?: number };
    error.status = res.status;
    throw error;
  }
  const text = await res.text();

  let initUrl: string | null = null;
  const segments: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') continue;
    if (line.startsWith('#EXT-X-MAP:')) {
      const match = /URI="([^"]+)"/.exec(line);
      if (match?.[1]) initUrl = new URL(match[1], hlsUrl).toString();
      continue;
    }
    if (line.startsWith('#')) continue;
    segments.push(new URL(line, hlsUrl).toString());
  }
  if (segments.length === 0) throw new Error('hls: в плейлисте нет сегментов');

  return { initUrl, segments, isFmp4: initUrl !== null };
}

/** Пишет init-сегмент и сегменты в stdin ffmpeg по мере чтения. */
async function pipeHlsPlaylist(playlist: HlsPlaylist, stdin: NodeJS.WritableStream, signal: AbortSignal): Promise<void> {
  const writeUrl = async (url: string): Promise<void> => {
    const res = await fetch(url, { headers: { 'User-Agent': TRACK_UA }, signal });
    if (!res.ok || !res.body) throw new Error(`hls сегмент HTTP ${res.status}`);
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (signal.aborted) {
        await reader.cancel().catch(() => {});
        return;
      }
      if (!stdin.write(value)) {
        await new Promise<void>((resolve) => stdin.once('drain', () => resolve()));
      }
    }
  };

  try {
    if (playlist.initUrl !== null) await writeUrl(playlist.initUrl);
    for (const segment of playlist.segments) {
      if (signal.aborted) break;
      await writeUrl(segment);
    }
  } finally {
    try {
      stdin.end();
    } catch {
      // stdin уже закрыт
    }
  }
}

/** Ссылка-резолвер SoundCloud (?format=json) → {url, hls}; fresh — мимо кеша сайта. */
async function fetchSoundCloudMeta(url: string, fresh: boolean): Promise<{ url: string; hls: boolean }> {
  const target = fresh ? `${url}${url.includes('?') ? '&' : '?'}fresh=1` : url;
  const res = await fetch(target, {
    headers: { 'User-Agent': TRACK_UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(TRACK_CONNECT_TIMEOUT_MS),
  });
  if (!res.ok) {
    const error = new Error(`ссылка SoundCloud HTTP ${res.status}`) as Error & { status?: number };
    error.status = res.status;
    throw error;
  }
  const meta = (await res.json()) as { url?: string; hls?: boolean };
  if (typeof meta.url !== 'string' || meta.url === '') throw new Error('SoundCloud не дал ссылку на поток');
  return { url: meta.url, hls: meta.hls === true };
}

/** Это SoundCloud-HLS поток (fMP4), который качаем сами и подаём ffmpeg на stdin. */
function isSoundCloudHls(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return host.endsWith('soundcloud.cloud') || host.endsWith('sndcdn.com');
  } catch {
    return false;
  }
}

let tunnelServer: Server | null = null;
let tunnelPort = 0;

/**
 * Локальный HTTP-прокси для ffmpeg: принимает CONNECT host:port (https) и
 * absolute-form GET (http), а соединение открывает сам Node — он умеет DNS.
 * Слушает только 127.0.0.1 на случайном порту.
 */
function ensureTunnel(): Promise<number> {
  if (tunnelServer && tunnelPort > 0) return Promise.resolve(tunnelPort);

  return new Promise((resolve, reject) => {
    const server = createServer((client: Socket) => {
      client.on('error', () => {
        // ffmpeg закрыл соединение — это нормально
      });

      client.once('data', (chunk: Buffer) => {
        const text = chunk.toString('latin1');
        const lineEnd = text.indexOf('\r\n');
        const firstLine = lineEnd >= 0 ? text.slice(0, lineEnd) : text;

        const connectMatch = /^CONNECT\s+(\S+):(\d+)\s+HTTP\/1\.[01]$/i.exec(firstLine);
        if (connectMatch) {
          const host = connectMatch[1] ?? '';
          const port = Number(connectMatch[2]);
          if (!isAllowedHost(host)) {
            client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
            return;
          }

          const upstream = connect({ host, port }, () => {
            client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            client.pipe(upstream);
            upstream.pipe(client);
          });
          upstream.on('error', () => {
            try {
              client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
            } catch {
              // соединение уже закрыто
            }
          });
          return;
        }

        // Обычный http://-поток: ffmpeg шлёт "GET http://host/path HTTP/1.1".
        const absoluteMatch = /^(GET|HEAD)\s+http:\/\/([^/\s]+)(\/\S*)?\s+HTTP\/1\.[01]$/i.exec(firstLine);
        if (absoluteMatch) {
          const method = absoluteMatch[1] ?? 'GET';
          const hostPort = absoluteMatch[2] ?? '';
          const pathPart = absoluteMatch[3] ?? '/';
          const colon = hostPort.lastIndexOf(':');
          const host = colon >= 0 ? hostPort.slice(0, colon) : hostPort;
          const port = colon >= 0 ? Number(hostPort.slice(colon + 1)) : 80;
          if (!isAllowedHost(host)) {
            client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
            return;
          }

          const upstream = connect({ host, port }, () => {
            const rest = chunk.subarray(Buffer.byteLength(firstLine, 'latin1') + 2);
            upstream.write(`${method} ${pathPart} HTTP/1.1\r\n`);
            upstream.write(rest);
            client.pipe(upstream);
            upstream.pipe(client);
          });
          upstream.on('error', () => {
            try {
              client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
            } catch {
              // соединение уже закрыто
            }
          });
          return;
        }

        client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      });
    });

    server.on('error', (error) => {
      tunnelServer = null;
      tunnelPort = 0;
      reject(error);
    });

    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('не удалось определить порт прокси'));
        return;
      }
      tunnelServer = server;
      tunnelPort = address.port;
      server.unref();
      logger.info(`[radio] локальный прокси для ffmpeg: 127.0.0.1:${tunnelPort}`);
      resolve(tunnelPort);
    });
  });
}

async function downloadFfmpeg(): Promise<string> {
  const target = join(tmpdir(), `rr-ffmpeg-${FFMPEG_VERSION}`);
  try {
    if (existsSync(target) && statSync(target).size > 5_000_000) return target;
  } catch {
    // файл не дочитан с прошлой попытки — скачаем заново
  }

  const part = `${target}.part`;

  try {
    const response = await fetch(FFMPEG_URL, { redirect: 'follow' });
    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${response.status}`);
    }

    const body = Readable.fromWeb(
      response.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>,
    );
    await pipeline(body, createGunzip(), createWriteStream(part));
    chmodSync(part, 0o755);
    renameSync(part, target);
    logger.info(`[radio] ffmpeg ${FFMPEG_VERSION} скачан (${Math.round(statSync(target).size / 1e6)} МБ)`);
    return target;
  } catch (error) {
    rmSync(part, { force: true });
    throw error;
  }
}

/** Путь к ffmpeg: FFMPEG_PATH (локальная отладка) или скачанный бинарник. */
async function resolveFfmpeg(): Promise<string> {
  const fromEnv = process.env.FFMPEG_PATH;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;

  if (!ffmpegPromise) {
    ffmpegPromise = downloadFfmpeg().catch((error) => {
      ffmpegPromise = null;
      throw error;
    });
  }

  return ffmpegPromise;
}

function sendText(res: Response, status: number, text: string): void {
  if (res.headersSent || res.destroyed) return;
  res.status(status).type('text/plain; charset=utf-8').send(text);
}

/**
 * Отдаёт MP3-кадры из stdout ffmpeg в темпе реального времени.
 *
 * ffmpeg кодирует в десятки раз быстрее реального времени. Без паузы плееры
 * (браузер, мод) мгновенно забирают весь трек в свой буфер и потом играют его
 * минутами — из-за этого переключение трека в эфире слышно только после того,
 * как буфер доиграет. Здесь поток притормаживается под битрейт станции:
 * слушатель получает ровно столько, сколько проигрывает, поэтому смена трека
 * слышна почти сразу. Небольшой стартовый запас (1.5 с) даёт плееру сразу
 * начать воспроизведение без заиканий.
 */
async function paceStdout(
  stream: Readable,
  bitrate: string,
  isStopped: () => boolean,
  onChunk: (chunk: Buffer) => void,
): Promise<void> {
  const bytesPerSec = (Number(bitrate) * 1000) / 8;
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    for await (const raw of stream) {
      if (isStopped()) break;
      onChunk(raw as Buffer);
    }
    return;
  }

  const burstMs = 1500;
  let sent = 0;
  let startedAt = 0;
  for await (const raw of stream) {
    if (isStopped()) break;
    const chunk = raw as Buffer;
    if (startedAt === 0) startedAt = Date.now();
    sent += chunk.length;
    const dueAt = startedAt + (sent / bytesPerSec) * 1000 - burstMs;
    const wait = dueAt - Date.now();
    if (wait > 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, wait));
      if (isStopped()) break;
    }
    onChunk(chunk);
  }
}

function writeStreamHead(res: Response, bitrate: string): void {
  if (res.headersSent || res.destroyed) return;

  res.status(200);
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('icy-name', 'Record Radio MP3 relay');
  res.setHeader('icy-br', bitrate);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  res.socket?.setNoDelay(true);
  res.socket?.setTimeout(0);
}

function dropStation(station: Station): void {
  if (station.removed) return;
  station.removed = true;

  if (station.stopTimer) {
    clearTimeout(station.stopTimer);
    station.stopTimer = null;
  }
  if (station.restartTimer) {
    clearTimeout(station.restartTimer);
    station.restartTimer = null;
  }
  if (station.startTimer) {
    clearTimeout(station.startTimer);
    station.startTimer = null;
  }

  const proc = station.proc;
  station.proc = null;
  if (proc) {
    try {
      proc.kill('SIGKILL');
    } catch {
      // процесс уже завершился
    }
  }

  if (stations.get(station.key) === station) {
    stations.delete(station.key);
  }
}

function scheduleStop(station: Station): void {
  if (station.clients.size > 0 || station.waiting.size > 0) return;
  if (station.stopTimer) return;

  station.stopTimer = setTimeout(() => {
    station.stopTimer = null;
    if (station.clients.size === 0 && station.waiting.size === 0) {
      dropStation(station);
    }
  }, IDLE_STOP_MS);
  station.stopTimer.unref?.();
}

function failWaiting(station: Station, reason: unknown): void {
  const text = reason instanceof Error ? reason.message : String(reason);
  station.lastError = text;
  logger.error('[radio] поток недоступен:', text);

  // Следующий слушатель начинает попытки с чистого листа, а не падает сразу.
  station.failures = 0;

  for (const waiting of station.waiting) {
    sendText(waiting, 502, 'Radio stream is not available');
  }
  station.waiting.clear();

  for (const client of station.clients) {
    try {
      client.destroy();
    } catch {
      // соединение уже закрыто
    }
  }
  station.clients.clear();

  scheduleStop(station);
}

function detachClient(station: Station, res: Response): void {
  const wasWaiting = station.waiting.delete(res);
  const wasClient = station.clients.delete(res);
  if (!wasWaiting && !wasClient) return;

  if (!res.writableEnded && !res.destroyed) {
    try {
      res.end();
    } catch {
      // соединение уже закрыто
    }
  }

  if (station.clients.size === 0 && station.waiting.size === 0) {
    scheduleStop(station);
  }
}

async function launchFfmpeg(station: Station, binary: string, proxyPort: number): Promise<void> {
  if (station.removed || station.proc) return;

  const hlsPipe = isSoundCloudHls(station.upstream);
  let hlsPlaylist: HlsPlaylist | null = null;
  let feeder: AbortController | null = null;
  if (hlsPipe) {
    feeder = new AbortController();
    station.feeder?.abort();
    station.feeder = feeder;
    try {
      hlsPlaylist = await loadHlsPlaylist(station.upstream, feeder.signal);
    } catch (error) {
      if (station.removed) return;
      const text = error instanceof Error ? error.message : String(error);
      station.failures += 1;
      station.lastError = `hls: ${text}`;
      logger.warn(`[radio] hls-поток: ${text}`);
      const hasListeners = station.clients.size > 0 || station.waiting.size > 0;
      if (!hasListeners) {
        scheduleStop(station);
        return;
      }
      if (station.failures >= MAX_START_FAILURES) {
        failWaiting(station, 'ffmpeg не смог запуститься');
        return;
      }
      if (!station.restartTimer) {
        station.restartTimer = setTimeout(() => {
          station.restartTimer = null;
          if (station.removed) return;
          if (station.clients.size > 0 || station.waiting.size > 0) ensureRunning(station);
          else scheduleStop(station);
        }, RESTART_DELAY_MS);
      }
      return;
    }
    if (station.removed || station.proc) return;
  }

  const outputArgs = [
    '-vn',
    '-ac',
    '2',
    '-ar',
    '44100',
    '-c:a',
    'libmp3lame',
    '-b:a',
    `${station.bitrate}k`,
    // Без ID3v2 и Xing: на входе у мода чистый поток MP3-кадров (JLayer).
    '-id3v2_version',
    '0',
    '-write_xing',
    '0',
    '-flush_packets',
    '1',
    '-f',
    'mp3',
    'pipe:1',
  ];
  // Короткие пробы: первые кадры идут почти сразу.
  const probeArgs = ['-probesize', '32768', '-analyzeduration', '100000'];
  const args = hlsPipe
    ? [
        '-hide_banner',
        '-loglevel',
        'error',
        ...probeArgs,
        ...(hlsPlaylist?.isFmp4 ? ['-f', 'mp4'] : []),
        '-i',
        'pipe:0',
        ...outputArgs,
      ]
    : [
        '-hide_banner',
        '-loglevel',
        'error',
        // Имена хостов резолвит Node (см. ensureTunnel): у статического ffmpeg DNS не работает.
        '-http_proxy',
        `http://127.0.0.1:${proxyPort}`,
        '-reconnect',
        '1',
        '-reconnect_streamed',
        '1',
        '-reconnect_delay_max',
        '5',
        ...probeArgs,
        '-i',
        station.upstream,
        ...outputArgs,
      ];

  logger.info(`[radio] запуск ffmpeg ${station.bitrate}k ← ${station.upstream}${hlsPipe ? ' (hls→pipe)' : ''}`);

  const proc = spawn(binary, args, { stdio: [hlsPipe ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  station.proc = proc;
  station.started = false;
  station.launchedAt = Date.now();

  if (hlsPipe && hlsPlaylist !== null && feeder !== null) {
    const playlist = hlsPlaylist;
    const abort = feeder;
    proc.on('exit', () => abort.abort());
    proc.stdin?.on('error', () => {
      // ffmpeg закрыл вход — не страшно
    });
    void pipeHlsPlaylist(playlist, proc.stdin as NodeJS.WritableStream, abort.signal).catch((error: unknown) => {
      if (abort.signal.aborted) return;
      const text = error instanceof Error ? error.message : String(error);
      station.lastError = text;
      logger.warn(`[radio] hls-поток: ${text}`);
      try {
        proc.stdin?.end();
      } catch {
        // вход уже закрыт
      }
    });
  }

  let stderrTail = '';
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-600);
  });

  station.startTimer = setTimeout(() => {
    station.startTimer = null;
    if (!station.started && station.proc === proc) {
      stderrTail = `${stderrTail} [нет данных за ${START_TIMEOUT_MS} мс]`;
      proc.kill('SIGKILL');
    }
  }, START_TIMEOUT_MS);
  station.startTimer.unref?.();

  let stationStopped = false;
  proc.on('exit', () => {
    stationStopped = true;
  });
  const onStdoutChunk = (chunk: Buffer): void => {
    if (chunk.length === 0 || station.removed) return;

    if (station.startTimer) {
      clearTimeout(station.startTimer);
      station.startTimer = null;
    }

    if (!station.started) {
      station.started = true;
      station.failures = 0;
      station.lastError = '';

      for (const waiting of station.waiting) {
        station.clients.add(waiting);
        writeStreamHead(waiting, station.bitrate);
      }
      station.waiting.clear();

      logger.info(`[radio] поток пошёл: ${station.bitrate}k ← ${station.upstream}`);
    }

    station.frames += 1;

    for (const client of station.clients) {
      if (client.destroyed || client.writableEnded) {
        station.clients.delete(client);
        continue;
      }

      // Медленный клиент не должен копить мегабайты в памяти процесса.
      if (client.writableLength > SLOW_CLIENT_LIMIT) {
        station.clients.delete(client);
        client.destroy();
        continue;
      }

      client.write(chunk);
    }

    if (station.clients.size === 0 && station.waiting.size === 0) {
      scheduleStop(station);
    }
  };

  if (proc.stdout) {
    void paceStdout(
      proc.stdout,
      station.bitrate,
      () => stationStopped || station.removed || station.proc !== proc,
      onStdoutChunk,
    ).catch(() => {
      // поток закрылся — штатное завершение ffmpeg
    });
  }

  proc.on('error', (error) => {
    stderrTail = `${stderrTail} ${error.message}`;
    station.lastError = error.message;
  });

  proc.on('exit', (code, signal) => {
    if (station.startTimer) {
      clearTimeout(station.startTimer);
      station.startTimer = null;
    }
    if (station.proc === proc) station.proc = null;
    const wasStarted = station.started;
    station.started = false;

    const tail = stderrTail.trim();
    if (!wasStarted) {
      station.failures += 1;
      station.lastError = `ffmpeg exit ${String(code)}/${String(signal)}${tail ? `: ${tail}` : ''}`;
      logger.warn(
        `[radio] ffmpeg завершился до старта (код ${String(code)}, сигнал ${String(signal)})${tail ? `: ${tail}` : ''}`,
      );
    } else if (tail) {
      station.lastError = tail;
      logger.warn(`[radio] ffmpeg: ${tail}`);
    }

    if (station.removed) return;

    const hasListeners = station.clients.size > 0 || station.waiting.size > 0;
    if (!hasListeners) {
      scheduleStop(station);
      return;
    }

    if (!wasStarted && station.failures >= MAX_START_FAILURES) {
      failWaiting(station, 'ffmpeg не смог запуститься');
      return;
    }

    if (!station.restartTimer) {
      station.restartTimer = setTimeout(() => {
        station.restartTimer = null;
        if (station.removed) return;
        if (station.clients.size > 0 || station.waiting.size > 0) {
          ensureRunning(station);
        } else {
          scheduleStop(station);
        }
      }, RESTART_DELAY_MS);
      station.restartTimer.unref?.();
    }
  });
}

function ensureRunning(station: Station): void {
  if (station.removed || station.proc) return;

  if (station.restartTimer) {
    clearTimeout(station.restartTimer);
    station.restartTimer = null;
  }
  if (station.stopTimer) {
    clearTimeout(station.stopTimer);
    station.stopTimer = null;
  }

  Promise.all([resolveFfmpeg(), ensureTunnel()])
    .then(([binary, proxyPort]) => {
      if (station.removed) return;
      if (station.clients.size === 0 && station.waiting.size === 0) {
        scheduleStop(station);
        return;
      }
      void launchFfmpeg(station, binary, proxyPort);
    })
    .catch((error: unknown) => {
      if (!station.removed) failWaiting(station, error);
    });
}

function getStation(
  key: string,
  upstream: string,
  bitrate: string,
  playlist: PlaylistState | null = null,
): Station {
  const existing = stations.get(key);
  if (existing) return existing;

  const station: Station = {
    key,
    upstream,
    bitrate,
    clients: new Set(),
    waiting: new Set(),
    proc: null,
    started: false,
    frames: 0,
    failures: 0,
    lastError: '',
    launchedAt: 0,
    stopTimer: null,
    restartTimer: null,
    startTimer: null,
    removed: false,
    playlist,
  };

  stations.set(key, station);
  return station;
}

function handleStream(req: Request, res: Response): void {
  const key = String(req.params.key ?? '');
  if (key !== RADIO_KEY) {
    sendText(res, 404, 'Not found');
    return;
  }

  const upstream = parseUpstream(queryString(req.query.u));
  if (upstream === null) {
    sendText(res, 400, 'Unsupported upstream');
    return;
  }

  const bitrate = parseBitrate(queryString(req.query.b));

  if (req.method === 'HEAD') {
    writeStreamHead(res, bitrate);
    res.end();
    return;
  }

  const stationKey = `${bitrate}|${upstream}`;
  const station = getStation(stationKey, upstream, bitrate);

  if (station.stopTimer) {
    clearTimeout(station.stopTimer);
    station.stopTimer = null;
  }

  res.on('close', () => detachClient(station, res));
  res.on('error', () => detachClient(station, res));

  if (station.started) {
    station.clients.add(res);
    writeStreamHead(res, bitrate);
  } else {
    station.waiting.add(res);
  }

  ensureRunning(station);
}

// ── Плейлист-станции: треки по очереди и по кругу одним MP3-потоком ──────
//
// В отличие от AAC-потока станции, плейлист — это последовательность файлов.
// Мост сам скачивает каждый трек (Node умеет DNS и ходит по редиректам),
// отдаёт байты на stdin ffmpeg, а готовые MP3-кадры льёт слушателям. Когда
// трек закончился, запускается следующий; после последнего — снова первый.
// Все треки перекодируются в 44.1 кГц / стерео / один битрейт, поэтому кадры
// стыкуются без разрывов, а мод (JLayer) слышит непрерывный эфир.

interface PlaylistManifest {
  tracks: PlaylistTrack[];
  live: { seq: number; track: string | null } | null;
}

async function fetchPlaylistManifest(token: string): Promise<PlaylistManifest> {
  const url = `${PLAYLIST_MANIFEST_BASE}${encodeURIComponent(token)}.css?format=json`;
  const response = await fetch(url, {
    headers: { 'User-Agent': TRACK_UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`манифест плейлиста: HTTP ${response.status}`);
  }

  const data = (await response.json()) as {
    tracks?: PlaylistTrack[];
    live?: { seq?: number; track?: string | null };
  };
  const tracks = Array.isArray(data.tracks)
    ? data.tracks.filter(
        (track) =>
          track !== null &&
          typeof track === 'object' &&
          typeof track.url === 'string' && track.url !== '',
      )
    : [];

  if (tracks.length === 0) {
    throw new Error('в плейлисте нет полных треков');
  }

  const live = data.live
    ? {
        seq: Number(data.live.seq) || 0,
        track: typeof data.live.track === 'string' && data.live.track !== '' ? data.live.track : null,
      }
    : null;

  return { tracks, live };
}

async function resolvePlaylistTrackUrl(track: PlaylistTrack): Promise<string | null> {
  return typeof track.url === 'string' && track.url !== '' ? track.url : null;
}

function broadcastPlaylistChunk(station: Station, chunk: Buffer): void {
  if (chunk.length === 0 || station.removed) return;

  if (station.startTimer) {
    clearTimeout(station.startTimer);
    station.startTimer = null;
  }

  if (!station.started) {
    station.started = true;
    station.lastError = '';
    for (const waiting of station.waiting) {
      station.clients.add(waiting);
      writeStreamHead(waiting, station.bitrate);
    }
    station.waiting.clear();
    logger.info(`[radio] плейлист-поток пошёл: ${station.bitrate}k (${station.upstream})`);
  }

  station.frames += 1;

  for (const client of station.clients) {
    if (client.destroyed || client.writableEnded) {
      station.clients.delete(client);
      continue;
    }
    if (client.writableLength > SLOW_CLIENT_LIMIT) {
      station.clients.delete(client);
      client.destroy();
      continue;
    }
    client.write(chunk);
  }
}

/** Проигрывает один трек плейлиста через ffmpeg (выход — MP3-кадры). */
async function playPlaylistTrack(station: Station, binary: string, track: PlaylistTrack): Promise<boolean> {
  const state = station.playlist;
  const label = track.title ?? '?';
  if (state) {
    state.interrupted = false;
    state.currentTitle = label;
  }
  const url = await resolvePlaylistTrackUrl(track).catch(() => null);
  if (url === null) {
    station.lastError = `трек «${label}»: не удалось получить ссылку`;
    logger.warn(`[radio] ${station.lastError}`);
    return false;
  }

  const controller = new AbortController();
  if (state) state.trackAbort = controller;

  // SoundCloud-треки отдают JSON {url, hls}: HLS-плейлист и сегменты качаем сами
  // и подаём ffmpeg на stdin — без второго моста и без задержек на старт.
  let hlsUrl: string | null = null;
  let hlsPlaylist: HlsPlaylist | null = null;
  let fetchUrl = url;
  if (track.source === 'soundcloud') {
    try {
      const meta = await fetchSoundCloudMeta(url, false);
      if (meta.hls) {
        hlsUrl = meta.url;
        try {
          hlsPlaylist = await loadHlsPlaylist(hlsUrl, controller.signal);
        } catch (error) {
          const status = (error as { status?: number }).status;
          if (status !== 403 && status !== 401 && status !== 410) throw error;
          // Подпись m3u8 успела протухнуть (~3 мин) — берём свежую.
          const fresh = await fetchSoundCloudMeta(url, true);
          if (!fresh.hls) throw error;
          hlsUrl = fresh.url;
          hlsPlaylist = await loadHlsPlaylist(hlsUrl, controller.signal);
        }
      } else {
        fetchUrl = meta.url;
      }
    } catch (error) {
      if (state && state.trackAbort === controller) state.trackAbort = null;
      if (state && state.interrupted) {
        state.interrupted = false;
        return true;
      }
      station.lastError = `трек «${label}»: ${error instanceof Error ? error.message : String(error)}`;
      logger.warn(`[radio] ${station.lastError}`);
      return false;
    }
  }

  const connectTimer = setTimeout(() => controller.abort(), TRACK_CONNECT_TIMEOUT_MS);

  let response: Awaited<ReturnType<typeof fetch>> | null = null;
  if (hlsUrl === null) {
    try {
      response = await fetch(fetchUrl, {
        redirect: 'follow',
        headers: { 'User-Agent': TRACK_UA },
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(connectTimer);
      if (state && state.trackAbort === controller) state.trackAbort = null;
      if (state && state.interrupted) {
        state.interrupted = false;
        return true;
      }
      station.lastError = `трек «${label}»: ${error instanceof Error ? error.message : String(error)}`;
      logger.warn(`[radio] ${station.lastError}`);
      return false;
    }
    clearTimeout(connectTimer);

    if (!response.ok || !response.body) {
      controller.abort();
      if (state && state.trackAbort === controller) state.trackAbort = null;
      if (state && state.interrupted) {
        state.interrupted = false;
        return true;
      }
      station.lastError = `трек «${label}»: HTTP ${response.status}`;
      logger.warn(`[radio] ${station.lastError}`);
      return false;
    }
  } else {
    clearTimeout(connectTimer);
  }

  // Короткие пробы: без них ffmpeg «слушает» поток секундами, прежде чем отдать первые кадры.
  const probeArgs = ['-probesize', '32768', '-analyzeduration', '100000'];
  const tailArgs = [
    '-vn',
    '-ac',
    '2',
    '-ar',
    '44100',
    '-c:a',
    'libmp3lame',
    '-b:a',
    `${station.bitrate}k`,
    '-id3v2_version',
    '0',
    '-write_xing',
    '0',
    '-flush_packets',
    '1',
    '-f',
    'mp3',
    'pipe:1',
  ];

  // HLS SoundCloud качаем сами и подаём на stdin: fMP4 нужен -f mp4, mp3/adts — автоопределение.
  const args = hlsUrl !== null
    ? [
        '-hide_banner',
        '-loglevel',
        'error',
        ...probeArgs,
        ...(hlsPlaylist?.isFmp4 ? ['-f', 'mp4'] : []),
        '-i',
        'pipe:0',
        ...tailArgs,
      ]
    : ['-hide_banner', '-loglevel', 'error', ...probeArgs, '-i', 'pipe:0', ...tailArgs];

  logger.info(`[radio] плейлист: трек «${label}» (${track.source ?? '?'}${hlsUrl !== null ? ', hls→pipe' : ''})`);

  const proc = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  station.proc = proc;
  station.launchedAt = Date.now();

  let stderrTail = '';
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-400);
  });
  proc.stdin?.on('error', () => {
    // ffmpeg закрыл вход раньше конца трека — не страшно
  });

  let produced = false;
  let trackStopped = false;
  proc.on('exit', () => {
    trackStopped = true;
  });
  if (proc.stdout) {
    void paceStdout(
      proc.stdout,
      station.bitrate,
      () => trackStopped || station.removed,
      (chunk: Buffer) => {
        produced = true;
        broadcastPlaylistChunk(station, chunk);
      },
    ).catch(() => {
      // поток закрылся — штатное завершение трека
    });
  }

  const startTimer = setTimeout(() => {
    if (!produced) proc.kill('SIGKILL');
  }, START_TIMEOUT_MS);
  startTimer.unref?.();

  let source: Readable | null = null;
  if (hlsPlaylist !== null) {
    const playlist = hlsPlaylist;
    void pipeHlsPlaylist(playlist, proc.stdin as NodeJS.WritableStream, controller.signal).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      const text = error instanceof Error ? error.message : String(error);
      station.lastError = `трек «${label}»: ${text}`;
      logger.warn(`[radio] ${station.lastError}`);
      try {
        proc.stdin?.end();
      } catch {
        // вход уже закрыт
      }
    });
  } else if (response?.body) {
    source = Readable.fromWeb(
      response.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>,
    );
    source.on('error', () => {
      try {
        proc.stdin?.end();
      } catch {
        // вход уже закрыт
      }
    });
    source.pipe(proc.stdin as NodeJS.WritableStream);
  }

  await new Promise<void>((resolve) => {
    proc.on('error', () => resolve());
    proc.on('exit', () => {
      clearTimeout(startTimer);
      if (station.proc === proc) station.proc = null;
      if (state && state.trackAbort === controller) state.trackAbort = null;
      controller.abort();
      try {
        source?.destroy();
      } catch {
        // поток уже закрыт
      }
      const tail = stderrTail.trim();
      if (tail && !(state && state.interrupted)) {
        station.lastError = tail;
        logger.warn(`[radio] плейлист, трек «${label}»: ${tail}`);
      }
      resolve();
    });
  });

  // Трек оборван переключением — для цикла станции это не ошибка.
  if (state && state.interrupted) {
    state.interrupted = false;
    return true;
  }

  return produced;
}

/** Заранее прогревает PHP-кеш резолва следующего трека — переключение станет мгновенным. */
function prefetchNextTrack(state: PlaylistState): void {
  const next = state.tracks[state.index % state.tracks.length];
  if (!next || next.source !== 'soundcloud' || typeof next.url !== 'string' || next.url === '') return;
  const url = next.url;
  setTimeout(() => {
    void fetch(url, {
      headers: { 'User-Agent': TRACK_UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    })
      .then((res) => res.arrayBuffer())
      .catch(() => {
        // прогрев не критичен
      });
  }, 1200).unref?.();
}

async function runPlaylistStation(station: Station): Promise<void> {
  const state = station.playlist;
  if (!state || state.running || station.removed) return;
  state.running = true;

  try {
    const binary = await resolveFfmpeg();

    while (!station.removed) {
      if (station.clients.size === 0 && station.waiting.size === 0) break;

      // Манифест перечитываем, только когда устарел: при переключении трек уже
      // есть в загруженном списке, лишний запрос к сайту только добавляет задержки.
      const needRefresh = state.tracks.length === 0 || Date.now() - state.fetchedAt > MANIFEST_TTL_MS;
      if (needRefresh) {
        try {
          const manifest = await fetchPlaylistManifest(state.token);
          state.tracks = manifest.tracks;
          state.fetchedAt = Date.now();
          // Резервный путь, если толчок с сайта не дошёл: live.seq в манифесте новее.
          if (manifest.live && manifest.live.seq > state.liveSeq) {
            state.liveSeq = manifest.live.seq;
            state.jump = manifest.live.track ? { trackId: manifest.live.track, seq: manifest.live.seq } : null;
          }
          if (state.index >= state.tracks.length) state.index = 0;
        } catch (error) {
          if (state.tracks.length === 0) throw error;
          // Манифест временно недоступен — доигрываем тем, что уже загрузили.
          state.fetchedAt = Date.now();
        }
      }

      let track: PlaylistTrack | undefined;
      if (state.jump) {
        const target = state.jump.trackId;
        state.jump = null;
        let found = state.tracks.findIndex((item) => item.id === target);
        if (found < 0) {
          // Трек только что добавили в плейлист — перечитываем манифест.
          try {
            const manifest = await fetchPlaylistManifest(state.token);
            state.tracks = manifest.tracks;
            state.fetchedAt = Date.now();
            found = state.tracks.findIndex((item) => item.id === target);
          } catch {
            // не получилось — пойдём по очереди
          }
        }
        if (found >= 0) {
          track = state.tracks[found];
          state.index = (found + 1) % state.tracks.length;
        }
      }
      if (!track) {
        track = state.tracks[state.index % state.tracks.length];
        state.index = (state.index + 1) % state.tracks.length;
      }
      if (!track) continue;

      prefetchNextTrack(state);
      const played = await playPlaylistTrack(station, binary, track);
      if (station.removed) break;
      // Пока играл трек, админ нажал «в эфир» — сразу переходим к выбранному.
      if (state.jump) continue;
      if (station.clients.size === 0 && station.waiting.size === 0) break;
      if (!played) await new Promise((resolve) => setTimeout(resolve, TRACK_FAIL_DELAY_MS));
    }
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    station.lastError = text;
    logger.error('[radio] плейлист-станция недоступна:', text);
    if (!station.removed && station.waiting.size > 0) {
      failWaiting(station, error);
    }
  } finally {
    state.running = false;
    if (!station.removed && station.clients.size === 0 && station.waiting.size === 0) {
      scheduleStop(station);
    }
  }
}

/** Прямой эфир: команда с сайта «переключить трек» — применяется мгновенно. */
function handlePlaylistControl(req: Request, res: Response): void {
  if (String(req.params.key ?? '') !== RADIO_KEY) {
    sendText(res, 404, 'Not found');
    return;
  }

  const playlistId = (queryString(req.query.p) ?? '').trim();
  if (!/^[0-9a-fA-F-]{36}$/.test(playlistId)) {
    res.status(400).json({ error: 'Bad playlist' });
    return;
  }

  const track = (queryString(req.query.track) ?? '').trim();
  const seq = Number(queryString(req.query.seq) ?? 0) || 0;

  let matched = 0;
  for (const station of stations.values()) {
    const state = station.playlist;
    if (!state || state.playlistId !== playlistId) continue;
    matched++;
    state.liveSeq = seq;
    if (track !== '') {
      state.jump = { trackId: track, seq };
      // Обрываем текущий трек: цикл станции сразу возьмёт выбранный из манифеста.
      state.interrupted = true;
      state.trackAbort?.abort();
      station.proc?.kill('SIGKILL');
    } else {
      // Авто-режим: доигрываем текущий, дальше — по кругу.
      state.jump = null;
    }
  }

  res.json({ ok: true, matched, seq });
}

function handlePlaylistStream(req: Request, res: Response): void {
  const key = String(req.params.key ?? '');
  if (key !== RADIO_KEY) {
    sendText(res, 404, 'Not found');
    return;
  }

  const token = queryString(req.query.t) ?? '';
  if (!/^[A-Za-z0-9_.\-]{20,300}$/.test(token)) {
    sendText(res, 400, 'Unsupported playlist');
    return;
  }

  const bitrate = parseBitrate(queryString(req.query.b));

  if (req.method === 'HEAD') {
    writeStreamHead(res, bitrate);
    res.end();
    return;
  }

  const playlistId = (queryString(req.query.p) ?? '').trim().slice(0, 64) || null;
  const stationKey = `playlist|${bitrate}|${playlistId ?? token}`;
  const station = getStation(stationKey, `playlist:${(playlistId ?? token).slice(0, 16)}…`, bitrate, {
    token,
    playlistId,
    tracks: [],
    index: 0,
    fetchedAt: 0,
    running: false,
    liveSeq: 0,
    jump: null,
    currentTitle: null,
    trackAbort: null,
    interrupted: false,
  });

  if (station.stopTimer) {
    clearTimeout(station.stopTimer);
    station.stopTimer = null;
  }

  res.on('close', () => detachClient(station, res));
  res.on('error', () => detachClient(station, res));

  if (station.started) {
    station.clients.add(res);
    writeStreamHead(res, bitrate);
  } else {
    station.waiting.add(res);
  }

  void runPlaylistStation(station);
}

export const radioRouter = Router();

radioRouter.get('/:key/stream.mp3', handleStream);
radioRouter.head('/:key/stream.mp3', handleStream);
radioRouter.get('/:key/playlist.mp3', handlePlaylistStream);
radioRouter.head('/:key/playlist.mp3', handlePlaylistStream);
radioRouter.get('/:key/playlist-control', handlePlaylistControl);
radioRouter.post('/:key/playlist-control', handlePlaylistControl);

/** Диагностика для отладки: сколько станций и слушателей сейчас активно. */
radioRouter.get('/:key/status', (req, res) => {
  if (String(req.params.key ?? '') !== RADIO_KEY) {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  const base = {
    ok: true,
    stations: [...stations.values()].map((station) => ({
      bitrate: station.bitrate,
      upstream: station.upstream,
      clients: station.clients.size,
      waiting: station.waiting.size,
      started: station.started,
      frames: station.frames,
      lastError: station.lastError || null,
      uptimeMs: station.launchedAt > 0 ? Date.now() - station.launchedAt : 0,
      playlist: station.playlist
        ? {
            tracks: station.playlist.tracks.length,
            index: station.playlist.index,
            running: station.playlist.running,
            playlistId: station.playlist.playlistId,
            liveSeq: station.playlist.liveSeq,
            current: station.playlist.currentTitle,
            jump: station.playlist.jump?.trackId ?? null,
          }
        : null,
    })),
  };

  // ?probe=version — проверить, что скачанный ffmpeg вообще запускается.
  if (queryString(req.query.probe) === 'version') {
    void resolveFfmpeg()
      .then(
        (binary) =>
          new Promise<{ code: number | null; signal: string | null; out: string }>((resolveProbe) => {
            const proc = spawn(binary, ['-version'], { stdio: ['ignore', 'pipe', 'pipe'] });
            let out = '';
            proc.stdout?.on('data', (chunk: Buffer) => {
              out = `${out}${chunk.toString('utf8')}`.slice(0, 400);
            });
            proc.stderr?.on('data', (chunk: Buffer) => {
              out = `${out}${chunk.toString('utf8')}`.slice(0, 400);
            });
            const timer = setTimeout(() => proc.kill('SIGKILL'), 10_000);
            proc.on('error', (error) => {
              clearTimeout(timer);
              resolveProbe({ code: -1, signal: null, out: error.message });
            });
            proc.on('exit', (code, signal) => {
              clearTimeout(timer);
              resolveProbe({ code, signal, out });
            });
          }),
      )
      .then((probe) => res.json({ ...base, probe }))
      .catch((error: unknown) =>
        res.json({ ...base, probe: { error: error instanceof Error ? error.message : String(error) } }),
      );
    return;
  }

  res.json(base);
});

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
/** LIVE-слоты (/live, /warp) держим тёплыми дольше: ссылка должна играть мгновенно. */
const SLOT_IDLE_STOP_MS = 5 * 60_000;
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
  /** Известная длительность, сек (для плавного затухания в конце трека). */
  duration?: number;
}

/** Джингл-семпл станции: играет после каждых `every` песен и по кнопке «Sample». */
interface JingleConfig {
  every: number;
  url: string;
  duration: number;
}

interface PlaylistState {
  token: string;
  /** id плейлиста — по нему приходит команда «переключить трек» с сайта. */
  playlistId: string | null;
  /** Слот LIVE-станции (1 — /live, 2 — /warp); 0 — обычная плейлист-станция. */
  slot: number;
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
  /** Настройки джингла из манифеста (null — джингла нет). */
  jingle: JingleConfig | null;
  /** Сколько песен сыграно с последнего джингла. */
  sinceJingle: number;
  /** Кнопка «внезапный sample»: сыграть джингл прямо сейчас. */
  forceJingle: boolean;
  /** Настройки рекламного семпла из манифеста (null — рекламы нет). */
  ad: JingleConfig | null;
  /** Сколько песен сыграно с последней рекламы. */
  sinceAd: number;
  /** Кнопка «реклама»: сыграть рекламный семпл прямо сейчас. */
  forceAd: boolean;
  /** Срочный переход (переключение трека или sample): кроссфейд сразу, не дожидаясь конца трека. */
  urgent: boolean;
  /** Текущий играющий трек (декодер PCM). */
  current: PcmDecoder | null;
  /** Подготовленный следующий трек. */
  next: PcmDecoder | null;
  /** Идёт подготовка следующего трека. */
  preparing: boolean;
  /** Режим «Микс» (1 — случайный порядок и случайное переключение, 0 — по порядку). */
  mixSeconds: number;
  /** Мешок перемешивания: id треков, ещё не сыгранных в текущем круге микса. */
  shuffleBag: string[];
  /** Последний сыгранный трек (чтобы микс не повторял его сразу). */
  lastTrackId: string | null;
  /** Активный кроссфейд между текущим и следующим треком. */
  xfade: { next: PcmDecoder; totalBytes: number; doneBytes: number } | null;
  /** Короткое нарастание громкости в начале трека. */
  fadeIn: { totalBytes: number; doneBytes: number } | null;
  /** Пауза эфира: звук не отдаётся слушателям. */
  paused: boolean;
  /** Громкость эфира: 0..1. */
  volume: number;
  /** Пресет эквалайзера ('flat', 'club', … или 'custom'). */
  eqPreset: string;
  /** Усиление полос эквалайзера, дБ (-12..+12), 5 полос. */
  eqGains: number[];
  /** Эквалайзер (biquad-фильтры по каналам); null — выключен (flat). */
  eq: EqProcessor | null;
  /** Сколько PCM-байт текущего трека уже отдано (позиция воспроизведения). */
  trackPlayedBytes: number;
  /** Длительность текущего трека, сек (0 — неизвестна). */
  currentDuration: number;
  /** Запрос перемотки текущего трека, сек; null — нет. */
  seekRequest: number | null;
  /** Постоянный энкодер станции: PCM → MP3. */
  encoder: ChildProcess | null;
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
  /** Суммарная длительность по EXTINF, сек (0 — неизвестна). */
  duration: number;
  /** Длительность каждого сегмента по EXTINF, сек (для перемотки). */
  durations: number[];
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
  const durations: number[] = [];
  let duration = 0;
  let pendingDuration = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') continue;
    if (line.startsWith('#EXTINF:')) {
      pendingDuration = parseFloat(line.slice(8)) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-MAP:')) {
      const match = /URI="([^"]+)"/.exec(line);
      if (match?.[1]) initUrl = new URL(match[1], hlsUrl).toString();
      continue;
    }
    if (line.startsWith('#')) continue;
    segments.push(new URL(line, hlsUrl).toString());
    durations.push(pendingDuration);
    duration += pendingDuration;
    pendingDuration = 0;
  }
  if (segments.length === 0) throw new Error('hls: в плейлисте нет сегментов');

  return { initUrl, segments, isFmp4: initUrl !== null, duration, durations };
}

/** Пишет init-сегмент и сегменты в stdin ffmpeg по мере чтения. */
async function pipeHlsPlaylist(
  playlist: HlsPlaylist,
  stdin: NodeJS.WritableStream,
  signal: AbortSignal,
  startIndex = 0,
): Promise<void> {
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
    for (let index = startIndex; index < playlist.segments.length; index += 1) {
      if (signal.aborted) break;
      const segment = playlist.segments[index];
      if (segment) await writeUrl(segment);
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

  const idleDelay = station.playlist && station.playlist.slot > 0 ? SLOT_IDLE_STOP_MS : IDLE_STOP_MS;
  station.stopTimer = setTimeout(() => {
    station.stopTimer = null;
    if (station.clients.size === 0 && station.waiting.size === 0) {
      dropStation(station);
    }
  }, idleDelay);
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
  jingle: JingleConfig | null;
  ad: JingleConfig | null;
  mixSeconds: number;
  /** id плейлиста из манифеста (для слот-станций /live и /warp — чтобы заметить смену плейлиста). */
  playlistId: string | null;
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
    jingle?: { every?: number; url?: string; duration?: number };
    ad?: { every?: number; url?: string; duration?: number };
    mix_seconds?: number;
    playlist_id?: string | null;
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

  const clipConfig = (raw: { every?: number; url?: string; duration?: number } | undefined): JingleConfig | null =>
    raw && typeof raw.url === 'string' && raw.url !== ''
      ? {
          every: Number(raw.every) || 0,
          url: raw.url,
          duration: Number(raw.duration) || 0,
        }
      : null;

  return {
    tracks,
    live,
    jingle: clipConfig(data.jingle),
    ad: clipConfig(data.ad),
    mixSeconds: Number(data.mix_seconds) > 0 ? 1 : 0,
    playlistId: typeof data.playlist_id === 'string' && data.playlist_id !== '' ? data.playlist_id : null,
  };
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

// ── Эквалайзер эфира (как на DJ-пульте) ────────────────────────
//
// 5 полос: низкие (shelf 80 Гц), 250 Гц, 1 кГц, 3.5 кГц, высокие (shelf 10 кГц).
// Фильтры biquad (RBJ cookbook) крутятся прямо в PCM-микшере — эквалайзер
// слышен у всех слушателей сразу и не требует перезапуска потока.

/** Пресеты эквалайзера: усиление 5 полос в дБ. */
const EQ_PRESETS: Record<string, number[]> = {
  flat: [0, 0, 0, 0, 0],
  bass: [6, 3, 0, 0, 1],
  club: [4, 2, 0, 2, 3],
  pop: [-1, 2, 4, 2, -1],
  rock: [4, 1, -2, 2, 4],
  electronic: [5, 2, 0, 3, 4],
  vocal: [-2, 0, 5, 3, 0],
  lofi: [3, 1, -2, -4, -6],
  radio: [-4, 3, 4, 2, -2],
};

const EQ_BANDS: { type: 'lowshelf' | 'peaking' | 'highshelf'; freq: number; q: number }[] = [
  { type: 'lowshelf', freq: 80, q: 0.707 },
  { type: 'peaking', freq: 250, q: 1.0 },
  { type: 'peaking', freq: 1000, q: 1.0 },
  { type: 'peaking', freq: 3500, q: 1.0 },
  { type: 'highshelf', freq: 10000, q: 0.707 },
];

interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

function eqCoeffs(type: 'lowshelf' | 'peaking' | 'highshelf', sampleRate: number, freq: number, gainDb: number, q: number): BiquadCoeffs {
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * freq) / sampleRate;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);

  if (type === 'peaking') {
    const alpha = sin / (2 * q);
    const a0 = 1 + alpha / A;
    return {
      b0: (1 + alpha * A) / a0,
      b1: (-2 * cos) / a0,
      b2: (1 - alpha * A) / a0,
      a1: (-2 * cos) / a0,
      a2: (1 - alpha / A) / a0,
    };
  }

  const alpha = (sin / 2) * Math.sqrt(2);
  const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
  if (type === 'lowshelf') {
    const a0 = A + 1 + (A - 1) * cos + twoSqrtAAlpha;
    return {
      b0: (A * (A + 1 - (A - 1) * cos + twoSqrtAAlpha)) / a0,
      b1: (2 * A * (A - 1 - (A + 1) * cos)) / a0,
      b2: (A * (A + 1 - (A - 1) * cos - twoSqrtAAlpha)) / a0,
      a1: (-2 * (A - 1 + (A + 1) * cos)) / a0,
      a2: (A + 1 + (A - 1) * cos - twoSqrtAAlpha) / a0,
    };
  }
  const a0 = A + 1 - (A - 1) * cos + twoSqrtAAlpha;
  return {
    b0: (A * (A + 1 + (A - 1) * cos + twoSqrtAAlpha)) / a0,
    b1: (-2 * A * (A - 1 + (A + 1) * cos)) / a0,
    b2: (A * (A + 1 + (A - 1) * cos - twoSqrtAAlpha)) / a0,
    a1: (2 * (A - 1 - (A + 1) * cos)) / a0,
    a2: (A + 1 - (A - 1) * cos - twoSqrtAAlpha) / a0,
  };
}

class EqProcessor {
  private filters: { c: BiquadCoeffs; x1: number; x2: number; y1: number; y2: number }[][] = [];

  setGains(gains: number[]): void {
    this.filters = EQ_BANDS.map((band, index) => {
      const gainDb = Math.max(-12, Math.min(12, Number(gains[index]) || 0));
      const coeffs = eqCoeffs(band.type, PCM_RATE, band.freq, gainDb, band.q);
      return [
        { c: coeffs, x1: 0, x2: 0, y1: 0, y2: 0 },
        { c: coeffs, x1: 0, x2: 0, y1: 0, y2: 0 },
      ];
    });
  }

  /** Обрабатывает PCM-чанк (s16le stereo) по всем полосам. */
  process(buf: Buffer): Buffer {
    if (this.filters.length === 0) return buf;
    const out = Buffer.allocUnsafe(buf.length);
    for (let off = 0; off + 3 < buf.length; off += 4) {
      for (let ch = 0; ch < 2; ch += 1) {
        let x = buf.readInt16LE(off + ch * 2);
        for (const bandFilters of this.filters) {
          const f = bandFilters[ch];
          if (!f) continue;
          const y = f.c.b0 * x + f.c.b1 * f.x1 + f.c.b2 * f.x2 - f.c.a1 * f.y1 - f.c.a2 * f.y2;
          f.x2 = f.x1;
          f.x1 = x;
          f.y2 = f.y1;
          f.y1 = y;
          x = y;
        }
        // Мягкий лимитер: подъём полос не должен превращаться в жёсткий клиппинг.
        const KNEE = 26000;
        let v = x;
        const abs = Math.abs(v);
        if (abs > KNEE) {
          v = Math.sign(v) * (KNEE + (32767 - KNEE) * Math.tanh((abs - KNEE) / (32767 - KNEE)));
        }
        const sample = Math.round(v);
        out.writeInt16LE(sample > 32767 ? 32767 : sample < -32768 ? -32768 : sample, off + ch * 2);
      }
    }
    return out;
  }
}

// ── Плейлист-станция: PCM-микшер ──────────────────────────────
//
// Каждый трек декодируется своим ffmpeg в PCM (s16le, 44.1 кГц, стерео),
// микшер в Node отдаёт PCM в темпе реального времени в один постоянный
// энкодер (PCM → MP3), а кадры энкодера уходят слушателям. Такой тракт даёт:
//   • плавные переходы (кроссфейд) между треками и джинглом без пауз;
//   • громкость и паузу в реальном времени;
//   • мгновенное переключение трека в эфире с затуханием.

const PCM_RATE = 44100;
const PCM_CHANNELS = 2;
const PCM_FRAME_BYTES = PCM_RATE * PCM_CHANNELS * 2; // байт PCM в секунду
const PCM_CHUNK_BYTES = 4096; // ~23 мс
const PCM_MAX_QUEUE_BYTES = Math.round(PCM_FRAME_BYTES * 8);
const XFADE_BYTES = Math.round(PCM_FRAME_BYTES * 2.5); // кроссфейд между песнями, 2.5 с
const URGENT_XFADE_BYTES = Math.round(PCM_FRAME_BYTES * 1.2); // ручное переключение / sample, 1.2 с
// Джингл короткий (~10 с), поэтому в него/из него переходим быстро — 0.8 с,
// чтобы не «съедать» начало и конец семпла.
const JINGLE_XFADE_BYTES = Math.round(PCM_FRAME_BYTES * 0.8);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Очередь PCM-байт (s16le stereo: 4 байта на кадр). */
class PcmQueue {
  private chunks: Buffer[] = [];
  private offset = 0;
  /** Хвост чанка, не кратный кадру (4 байта) — переносится в следующий push. */
  private carry: Buffer = Buffer.alloc(0);
  available = 0;

  push(chunk: Buffer): void {
    let data = chunk;
    if (this.carry.length > 0) {
      data = Buffer.concat([this.carry, chunk]);
      this.carry = Buffer.alloc(0);
    }
    const aligned = data.length - (data.length % 4);
    if (aligned < data.length) {
      this.carry = Buffer.from(data.subarray(aligned));
    }
    if (aligned <= 0) return;
    const buf = aligned === data.length ? data : data.subarray(0, aligned);
    this.chunks.push(buf);
    this.available += buf.length;
  }

  /** Забирает до n байт (кратно 4); null — если пусто. */
  take(n: number): Buffer | null {
    const wantMax = n - (n % 4);
    if (this.available === 0 || wantMax <= 0) return null;
    const want = Math.min(wantMax, this.available);
    const first = this.chunks[0];
    if (!first) return null;
    if (first.length - this.offset >= want) {
      const out = first.subarray(this.offset, this.offset + want);
      this.offset += want;
      this.available -= want;
      if (this.offset >= first.length) {
        this.chunks.shift();
        this.offset = 0;
      }
      return out;
    }
    const out = Buffer.allocUnsafe(want);
    let written = 0;
    while (written < want) {
      const cur = this.chunks[0];
      if (!cur) break;
      const avail = cur.length - this.offset;
      const part = Math.min(avail, want - written);
      cur.copy(out, written, this.offset, this.offset + part);
      written += part;
      this.offset += part;
      this.available -= part;
      if (this.offset >= cur.length) {
        this.chunks.shift();
        this.offset = 0;
      }
    }
    return written === want ? out : out.subarray(0, written);
  }

  clear(): void {
    this.chunks = [];
    this.offset = 0;
    this.available = 0;
  }
}

/** Откуда брать звук трека: HLS-плейлист SoundCloud или прямая ссылка (файл/поток). */
type DecoderSource =
  | { kind: 'hls'; hlsUrl: string; playlist: HlsPlaylist }
  | { kind: 'url'; url: string };

interface PcmDecoder {
  track: PlaylistTrack;
  proc: ChildProcess;
  queue: PcmQueue;
  ended: boolean;
  stopped: boolean;
  abort: AbortController;
  /** Длительность трека, сек (0 — неизвестна). */
  duration: number;
  /** Источник звука — чтобы перемотать трек без повторного резолва. */
  source: DecoderSource;
  /** Сколько PCM-байт в начале нужно отбросить (перемотка). */
  skipBytes: number;
}

/** Дополняет PCM-чанк тишиной до размера PCM_CHUNK_BYTES. */
function padPcm(buf: Buffer | null): Buffer {
  if (buf === null) return Buffer.alloc(PCM_CHUNK_BYTES);
  if (buf.length === PCM_CHUNK_BYTES) return buf;
  if (buf.length > PCM_CHUNK_BYTES) return buf.subarray(0, PCM_CHUNK_BYTES);
  const out = Buffer.alloc(PCM_CHUNK_BYTES);
  buf.copy(out, 0, 0, buf.length);
  return out;
}

/** Множитель громкости к PCM-чанку (16-битные сэмплы). */
function scalePcm(buf: Buffer, gain: number): Buffer {
  if (gain >= 0.999) return buf;
  const out = Buffer.allocUnsafe(buf.length);
  for (let off = 0; off + 1 < buf.length; off += 2) {
    let v = Math.round(buf.readInt16LE(off) * gain);
    if (v > 32767) v = 32767;
    else if (v < -32768) v = -32768;
    out.writeInt16LE(v, off);
  }
  return out;
}

/** Кроссфейд: equal-power смешивание текущего трека с началом следующего. */
function mixCrossfade(
  cur: PcmDecoder,
  xf: { next: PcmDecoder; totalBytes: number; doneBytes: number },
): Buffer {
  const curBuf = padPcm(cur.queue.take(PCM_CHUNK_BYTES));
  const nextBuf = padPcm(xf.next.queue.take(PCM_CHUNK_BYTES));
  const out = Buffer.allocUnsafe(PCM_CHUNK_BYTES);
  const total = xf.totalBytes;
  for (let off = 0; off + 3 < PCM_CHUNK_BYTES; off += 4) {
    const pos = Math.min(1, (xf.doneBytes + off) / total);
    const gainCur = Math.cos((pos * Math.PI) / 2);
    const gainNext = Math.sin((pos * Math.PI) / 2);
    for (const delta of [0, 2]) {
      let v = Math.round(curBuf.readInt16LE(off + delta) * gainCur + nextBuf.readInt16LE(off + delta) * gainNext);
      if (v > 32767) v = 32767;
      else if (v < -32768) v = -32768;
      out.writeInt16LE(v, off + delta);
    }
  }
  xf.doneBytes += PCM_CHUNK_BYTES;
  return out;
}

function stopDecoder(decoder: PcmDecoder): void {
  if (decoder.stopped) return;
  decoder.stopped = true;
  decoder.abort.abort();
  try {
    decoder.proc.kill('SIGKILL');
  } catch {
    // уже остановлен
  }
  decoder.queue.clear();
}

/** Выбирает следующий трек: «внезапный sample», ручное переключение, джингл или очередь. */
function pickNextTrack(state: PlaylistState): PlaylistTrack | null {
  const jingle = state.jingle;
  const ad = state.ad;
  const makeClip = (kind: 'jingle' | 'ad'): PlaylistTrack => {
    const config = kind === 'jingle' ? jingle : ad;
    return {
      id: kind,
      title: kind === 'jingle' ? 'Джингл WARP S Radio' : 'Реклама WARP S Radio',
      source: kind,
      url: config?.url ?? '',
      duration: config?.duration ?? 0,
    };
  };

  // Ручные кнопки «Sample» / «Реклама» — играют семпл сразу.
  if (state.forceJingle && jingle !== null) {
    state.forceJingle = false;
    state.sinceJingle = 0;
    return makeClip('jingle');
  }
  if (state.forceAd && ad !== null) {
    state.forceAd = false;
    state.sinceAd = 0;
    return makeClip('ad');
  }

  if (state.jump) {
    const target = state.jump.trackId;
    state.jump = null;
    const found = state.tracks.findIndex((item) => item.id === target);
    if (found >= 0) {
      state.index = (found + 1) % state.tracks.length;
      // Ручное переключение через пульт: ни джингл, ни реклама на этом стыке
      // не играют. Счётчики начинаются заново с этого трека — клипы появятся
      // только после того, как треки доиграют до конца сами (авто-смена).
      state.sinceJingle = 1;
      state.sinceAd = 1;
      const chosen = state.tracks[found] ?? null;
      if (chosen?.id) {
        // В миксе убираем выбранный трек из мешка — он не выпадет повторно,
        // пока не будут сыграны остальные.
        state.lastTrackId = chosen.id;
        state.shuffleBag = state.shuffleBag.filter((id) => id !== chosen.id);
      }
      return chosen;
    }
  }

  // Авто-переход по окончании трека: джингл раз в 4 трека, реклама раз в 7.
  // Одновременно они не играют: если оба «созрели» к одному стыку, сначала
  // идёт джингл, а реклама сдвигается на следующий стык (через один трек).
  const jingleDue = jingle !== null && jingle.every > 0 && state.sinceJingle >= jingle.every;
  const adDue = ad !== null && ad.every > 0 && state.sinceAd >= ad.every;
  if (jingleDue && adDue) {
    state.sinceJingle = 0;
    state.sinceAd = Math.max(0, (ad?.every ?? 0) - 1);
    return makeClip('jingle');
  }
  if (jingleDue) {
    state.sinceJingle = 0;
    return makeClip('jingle');
  }
  if (adDue) {
    state.sinceAd = 0;
    return makeClip('ad');
  }

  if (state.tracks.length === 0) return null;

  let track: PlaylistTrack | null = null;
  if (state.mixSeconds > 0) {
    // Режим «Микс»: треки идут в случайном порядке. Мешок перемешивания:
    // пока не сыграны все треки, повторов нет; затем мешок тасуется заново,
    // а последний сыгранный трек не ставится первым в новом круге.
    state.shuffleBag = state.shuffleBag.filter((id) => state.tracks.some((item) => item.id === id));
    if (state.shuffleBag.length === 0) {
      const ids = state.tracks.map((item) => item.id ?? '').filter((id) => id !== '');
      for (let i = ids.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = ids[i] as string;
        ids[i] = ids[j] as string;
        ids[j] = tmp;
      }
      if (ids.length > 1 && ids[ids.length - 1] === state.lastTrackId) {
        const first = ids[0] as string;
        ids[0] = ids[ids.length - 1] as string;
        ids[ids.length - 1] = first;
      }
      state.shuffleBag = ids;
    }
    const pickId = state.shuffleBag.pop();
    track = pickId ? state.tracks.find((item) => item.id === pickId) ?? null : null;
    if (track === null) {
      track = state.tracks[state.index % state.tracks.length] ?? null;
      state.index = (state.index + 1) % state.tracks.length;
    }
    if (track?.id) state.lastTrackId = track.id;
  } else {
    track = state.tracks[state.index % state.tracks.length] ?? null;
    state.index = (state.index + 1) % state.tracks.length;
    if (track?.id) state.lastTrackId = track.id;
  }

  state.sinceJingle += 1;
  state.sinceAd += 1;
  return track;
}

/** Запускает декодер трека: вход — HLS/MP3 (как раньше), выход — PCM s16le 44.1 кГц стерео. */
interface DecoderOptions {
  /** С какой секунды начинать трек (перемотка). */
  offsetSeconds?: number;
  /** Готовый источник (при перемотке не резолвим ссылку заново). */
  source?: DecoderSource;
}

async function startDecoder(
  station: Station,
  binary: string,
  track: PlaylistTrack,
  options: DecoderOptions = {},
): Promise<PcmDecoder> {
  const label = track.title ?? '?';
  const abort = new AbortController();
  const offset = Math.max(0, options.offsetSeconds ?? 0);

  let source: DecoderSource | null = options.source ?? null;
  if (source === null) {
    const url = await resolvePlaylistTrackUrl(track);
    if (url === null) throw new Error(`трек «${label}»: нет ссылки`);

    if (track.source === 'soundcloud') {
      const meta = await fetchSoundCloudMeta(url, false);
      if (meta.hls) {
        try {
          source = { kind: 'hls', hlsUrl: meta.url, playlist: await loadHlsPlaylist(meta.url, abort.signal) };
        } catch (error) {
          const status = (error as { status?: number }).status;
          if (status !== 403 && status !== 401 && status !== 410) throw error;
          // Подпись m3u8 успела протухнуть (~3 мин) — берём свежую.
          const fresh = await fetchSoundCloudMeta(url, true);
          if (!fresh.hls) throw error;
          source = { kind: 'hls', hlsUrl: fresh.url, playlist: await loadHlsPlaylist(fresh.url, abort.signal) };
        }
      } else {
        source = { kind: 'url', url: meta.url };
      }
    } else {
      source = { kind: 'url', url };
    }
  }

  // Перемотка: для HLS пропускаем сегменты до нужной секунды, а остаток
  // (и всё для файла/потока) отбрасываем уже по PCM — так не зависим от
  // того, как ffmpeg трактует -ss на не-перематываемом входе из pipe.
  let startIndex = 0;
  let skipSeconds = offset;
  let hlsPlaylist: HlsPlaylist | null = null;
  if (source.kind === 'hls') {
    hlsPlaylist = source.playlist;
    if (offset > 0.05) {
      let passed = 0;
      const durations = hlsPlaylist.durations;
      for (let index = 0; index < hlsPlaylist.segments.length; index += 1) {
        const segDuration = durations[index] ?? 0;
        if (passed + segDuration <= offset) {
          passed += segDuration;
          startIndex = index + 1;
        } else {
          break;
        }
      }
      skipSeconds = Math.max(0, offset - passed);
    }
  }

  const probeArgs = ['-probesize', '32768', '-analyzeduration', '100000'];
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    ...probeArgs,
    ...(hlsPlaylist?.isFmp4 ? ['-f', 'mp4'] : []),
    '-i',
    'pipe:0',
    '-vn',
    '-ac',
    '2',
    '-ar',
    '44100',
    '-f',
    's16le',
    'pipe:1',
  ];

  const proc = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const duration =
    hlsPlaylist !== null && hlsPlaylist.duration > 0
      ? hlsPlaylist.duration
      : track.duration && track.duration > 0
        ? track.duration
        : 0;
  const decoder: PcmDecoder = {
    track,
    proc,
    queue: new PcmQueue(),
    ended: false,
    stopped: false,
    abort,
    duration,
    source,
    skipBytes: Math.round(skipSeconds * PCM_FRAME_BYTES),
  };

  proc.stdin?.on('error', () => {
    // декодер закрыл вход — не страшно
  });
  proc.stderr?.on('data', (chunk: Buffer) => {
    if (decoder.stopped) return;
    const text = chunk.toString('utf8').trim();
    if (text) logger.warn(`[radio] плейлист, «${label}»: ${text.slice(-200)}`);
  });
  proc.stdout?.on('data', (rawChunk: Buffer) => {
    let chunk = rawChunk;
    // Отбрасываем начало PCM при перемотке (кратно кадру 4 байта).
    if (decoder.skipBytes > 0) {
      if (chunk.length <= decoder.skipBytes) {
        decoder.skipBytes -= chunk.length;
        return;
      }
      chunk = chunk.subarray(decoder.skipBytes);
      decoder.skipBytes = 0;
    }
    decoder.queue.push(chunk);
    if (decoder.queue.available > PCM_MAX_QUEUE_BYTES) proc.stdout?.pause();
  });
  proc.stdout?.on('end', () => {
    decoder.ended = true;
  });
  proc.on('exit', () => {
    decoder.ended = true;
  });

  if (source.kind === 'hls') {
    const playlist = source.playlist;
    void pipeHlsPlaylist(playlist, proc.stdin as NodeJS.WritableStream, abort.signal, startIndex).catch(() => {
      // поток оборван — декодер завершится сам
    });
  } else {
    const fetchUrl = source.url;
    void (async () => {
      try {
        const res = await fetch(fetchUrl, {
          redirect: 'follow',
          headers: { 'User-Agent': TRACK_UA },
          signal: abort.signal,
        });
        if (!res.ok || !res.body) {
          try {
            proc.stdin?.end();
          } catch {
            // вход уже закрыт
          }
          return;
        }
        const source = Readable.fromWeb(
          res.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>,
        );
        source.on('error', () => {
          try {
            proc.stdin?.end();
          } catch {
            // вход уже закрыт
          }
        });
        source.pipe(proc.stdin as NodeJS.WritableStream);
      } catch {
        try {
          proc.stdin?.end();
        } catch {
          // вход уже закрыт
        }
      }
    })();
  }

  return decoder;
}

/** Готовит следующий трек заранее, чтобы переход (кроссфейд) был без паузы. */
async function prepareNextTrack(station: Station, binary: string): Promise<void> {
  const state = station.playlist;
  if (!state || station.removed) return;

  // Переключение на трек, которого ещё нет в загруженном списке (только что
  // добавили в плейлист) — принудительно перечитываем манифест, иначе прыжок
  // потеряется и заиграет следующий трек по очереди.
  if (state.jump && !state.tracks.some((item) => item.id === state.jump?.trackId)) {
    state.fetchedAt = 0;
  }

  if (state.tracks.length === 0 || Date.now() - state.fetchedAt > MANIFEST_TTL_MS) {
    try {
      const manifest = await fetchPlaylistManifest(state.token);
      const manifestPlaylistId = manifest.playlistId ?? state.playlistId;
      if (state.slot > 0 && manifestPlaylistId !== state.playlistId) {
        // LIVE-слот сменил плейлист: переключаем уже идущий поток на новый
        // плейлист без разрыва — слушатели по ссылке слышат новый трек.
        state.playlistId = manifestPlaylistId;
        state.tracks = manifest.tracks;
        state.index = 0;
        state.shuffleBag = [];
        state.lastTrackId = null;
        state.sinceJingle = 0;
        state.sinceAd = 0;
        state.liveSeq = manifest.live?.seq ?? 0;
        state.jump = manifest.live?.track
          ? { trackId: manifest.live.track, seq: state.liveSeq }
          : state.tracks[0]?.id
            ? { trackId: state.tracks[0].id, seq: state.liveSeq }
            : null;
        state.urgent = true;
        if (state.next) {
          stopDecoder(state.next);
          state.next = null;
        }
      } else {
        state.playlistId = manifestPlaylistId;
        state.tracks = manifest.tracks;
        // Резервный путь, если толчок с сайта не дошёл: live.seq в манифесте новее.
        const manifestSeq = manifest.live?.seq ?? 0;
        if (manifest.live && manifestSeq > state.liveSeq) {
          state.liveSeq = manifestSeq;
          if (manifest.live.track) state.jump = { trackId: manifest.live.track, seq: manifestSeq };
        }
      }
      state.jingle = manifest.jingle;
      state.ad = manifest.ad;
      state.mixSeconds = manifest.mixSeconds;
      state.fetchedAt = Date.now();
      if (state.index >= state.tracks.length) state.index = 0;
    } catch (error) {
      if (state.tracks.length === 0) {
        station.lastError = error instanceof Error ? error.message : String(error);
        await sleep(TRACK_FAIL_DELAY_MS);
        return;
      }
      state.fetchedAt = Date.now();
    }
  }

  // Переключение на трек, которого нет в манифесте (удалён или недоступен):
  // не подменяем его следующим по очереди, а сообщаем и оставляем текущий трек.
  if (state.jump && !state.tracks.some((item) => item.id === state.jump?.trackId)) {
    state.jump = null;
    state.urgent = false;
    station.lastError = 'Трек недоступен для воспроизведения (удалён или SoundCloud не отдаёт его поток)';
    logger.warn(`[radio] плейлист: ${station.lastError}`);
    return;
  }

  // Запоминаем, было ли это ручное переключение: если такой трек не запустится
  // (DRM/запрет SoundCloud), не подменяем его следующим по очереди, а сообщаем
  // об ошибке и оставляем эфир на текущем треке.
  const manualJump = state.jump !== null || state.forceJingle || state.forceAd;
  const indexBefore = state.index;
  const sinceBefore = state.sinceJingle;
  const sinceAdBefore = state.sinceAd;

  const track = pickNextTrack(state);
  if (!track) return;

  try {
    const decoder = await startDecoder(station, binary, track);
    if (station.removed || state.jump || state.forceJingle || state.forceAd || state.next) {
      stopDecoder(decoder);
      return;
    }
    state.next = decoder;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (manualJump) {
      // Откатываем очередь и снимаем срочность — текущий трек продолжает играть.
      state.index = indexBefore;
      state.sinceJingle = sinceBefore;
      state.sinceAd = sinceAdBefore;
      state.urgent = false;
      station.lastError = `Трек «${track.title ?? '?'}» не воспроизвести: ${message}`;
      logger.warn(`[radio] плейлист: ${station.lastError}`);
    } else {
      station.lastError = message;
      logger.warn(`[radio] плейлист: ${station.lastError}`);
      await sleep(TRACK_FAIL_DELAY_MS);
    }
  }
}

/** Один постоянный энкодер станции: PCM → MP3-кадры слушателям. */
function ensureEncoder(station: Station, binary: string): void {
  const state = station.playlist;
  if (!state) return;
  const existing = state.encoder;
  if (existing && existing.exitCode === null && !existing.killed) return;

  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    's16le',
    '-ar',
    '44100',
    '-ac',
    '2',
    '-i',
    'pipe:0',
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
  const proc = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  state.encoder = proc;
  station.proc = proc;
  station.launchedAt = Date.now();

  let stderrTail = '';
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-400);
  });
  proc.stdin?.on('error', () => {
    // энкодер закрыл вход
  });
  proc.stdout?.on('data', (chunk: Buffer) => {
    broadcastPlaylistChunk(station, chunk);
  });
  proc.on('exit', () => {
    if (state.encoder === proc) state.encoder = null;
    if (station.proc === proc) station.proc = null;
    const tail = stderrTail.trim();
    if (tail && !station.removed) {
      station.lastError = tail;
      logger.warn(`[radio] плейлист, энкодер: ${tail}`);
    }
  });
}

async function writePcm(state: PlaylistState, buf: Buffer): Promise<void> {
  const enc = state.encoder;
  const stdin = enc?.stdin;
  if (!enc || !stdin || stdin.destroyed) return;
  if (!stdin.write(buf)) {
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        resolve();
      };
      stdin.once('drain', finish);
      enc.once('exit', finish);
      setTimeout(finish, 500).unref?.();
    });
  }
}

function promoteNext(state: PlaylistState): void {
  const next = state.next;
  if (!next) return;
  state.next = null;
  state.urgent = false;
  state.current = next;
  state.currentTitle = next.track.title ?? null;
  state.trackPlayedBytes = 0;
  state.currentDuration = next.duration;
  // Короткое нарастание в начале трека (после паузы/переключения).
  state.fadeIn = { totalBytes: Math.round(PCM_FRAME_BYTES * 0.35), doneBytes: 0 };
  logger.info(`[radio] плейлист: играет «${state.currentTitle ?? '?'}» (${next.track.source ?? '?'})`);
}

/** Главный цикл станции: готовит треки и отдаёт PCM в энкодер в темпе реального времени. */
async function pumpPlaylist(station: Station, binary: string): Promise<void> {
  const state = station.playlist;
  if (!state) return;

  let credit = PCM_FRAME_BYTES * 0.8; // стартовый запас ~0.8 с, чтобы плеер сразу начал играть
  let lastTick = Date.now();

  // LIVE-слоты (/live, /warp) продолжают играть в фоне без слушателей, пока
  // станция «тёплая» (stopTimer): так ссылка зазвучит мгновенно при подключении,
  // а пульт диджея видит реальную позицию эфира.
  const keepWarm = state.slot > 0;
  while (!station.removed) {
    if (!keepWarm && station.clients.size === 0 && station.waiting.size === 0) break;
    if (keepWarm && station.clients.size === 0 && station.waiting.size === 0 && !station.stopTimer) {
      scheduleStop(station);
    }

    // Перемотка текущего трека: перезапускаем его декодер с нужной секунды.
    if (state.seekRequest !== null) {
      const target = state.seekRequest;
      state.seekRequest = null;
      const cur = state.current;
      if (cur) {
        const track = cur.track;
        const source = cur.source;
        stopDecoder(cur);
        state.current = null;
        state.xfade = null;
        try {
          const decoder = await startDecoder(station, binary, track, { offsetSeconds: target, source });
          if (!station.removed && !state.current) {
            state.current = decoder;
            state.currentTitle = track.title ?? null;
            state.currentDuration = decoder.duration;
            state.trackPlayedBytes = Math.round(target * PCM_FRAME_BYTES);
            state.fadeIn = { totalBytes: Math.round(PCM_FRAME_BYTES * 0.25), doneBytes: 0 };
            logger.info(`[radio] плейлист: перемотка «${track.title ?? '?'}» на ${target.toFixed(1)} с`);
          } else {
            stopDecoder(decoder);
          }
        } catch (error) {
          station.lastError = error instanceof Error ? error.message : String(error);
          logger.warn(`[radio] плейлист: перемотка не удалась: ${station.lastError}`);
        }
      }
      continue;
    }

    const now = Date.now();
    if (state.paused) {
      credit = 0;
      lastTick = now;
      await sleep(40);
      continue;
    }

    // Держим энкодер живым (если упал — поднимаем заново).
    if (!state.encoder) ensureEncoder(station, binary);

    // Админ переключил трек / нажал «sample» / «реклама»: выбрасываем заготовку и готовим новое.
    if ((state.jump || state.forceJingle || state.forceAd) && state.next) {
      stopDecoder(state.next);
      state.next = null;
    }

    // Следующий трек готовим заранее — переход будет плавным и без паузы.
    if (!state.next && !state.preparing) {
      state.preparing = true;
      void prepareNextTrack(station, binary).finally(() => {
        state.preparing = false;
      });
    }

    // Возобновляем декодеры, когда буфер опустел до ~5.5 с — держим запас
    // (хватает и на длинный DJ-микс, и на сетевые заминки).
    for (const decoder of [state.current, state.next]) {
      if (decoder && decoder.proc.stdout?.isPaused() && decoder.queue.available < PCM_FRAME_BYTES * 5.5) {
        decoder.proc.stdout.resume();
      }
    }

    credit += ((now - lastTick) / 1000) * PCM_FRAME_BYTES;
    lastTick = now;
    if (credit > PCM_FRAME_BYTES * 0.35) credit = PCM_FRAME_BYTES * 0.35;

    if (!state.current) {
      if (state.next && state.next.queue.available >= PCM_FRAME_BYTES * 0.5) {
        promoteNext(state);
        // Успешный старт трека — старая ошибка эфира больше не актуальна.
        station.lastError = '';
        continue;
      }
      await sleep(10);
      continue;
    }

    if (credit < PCM_CHUNK_BYTES) {
      // Спим ровно до следующего кадра, а не фиксированные 10 мс — поток ровнее.
      const needMs = Math.ceil(((PCM_CHUNK_BYTES - credit) / PCM_FRAME_BYTES) * 1000);
      await sleep(Math.max(2, Math.min(12, needMs)));
      continue;
    }

    const cur = state.current;
    const urgent = state.urgent || state.jump !== null || state.forceJingle || state.forceAd;

    // Пора начинать кроссфейд? Обычный — только когда декодер текущего трека
    // уже дочитал его до конца (осталось ≤ 2.5 с в буфере); срочный (переключение
    // или sample) — сразу, как только готов следующий трек.
    if (!state.xfade && state.next) {
      const next = state.next;
      const nextReady = next.queue.available >= PCM_FRAME_BYTES * 0.5;
      const isClip = (source?: string): boolean => source === 'jingle' || source === 'ad';
      const touchesJingle = isClip(cur.track.source) || isClip(next.track.source);
      const normalXfade = touchesJingle ? JINGLE_XFADE_BYTES : XFADE_BYTES;
      const nearEnd = cur.ended && cur.queue.available <= normalXfade;
      if (nextReady && (urgent || nearEnd)) {
        const wanted = urgent ? URGENT_XFADE_BYTES : normalXfade;
        const totalBytes = Math.max(
          Math.round(PCM_FRAME_BYTES * 0.4),
          Math.min(wanted, Math.max(cur.queue.available, Math.round(PCM_FRAME_BYTES * 0.3))),
        );
        state.xfade = { next, totalBytes, doneBytes: 0 };
        state.fadeIn = null;
        state.urgent = false;
      }
    }

    let out: Buffer;
    if (state.xfade) {
      const xfade = state.xfade;
      out = mixCrossfade(cur, xfade);
      state.trackPlayedBytes += PCM_CHUNK_BYTES;
      if (xfade.doneBytes >= xfade.totalBytes) {
        const finished = xfade.next;
        state.xfade = null;
        stopDecoder(cur);
        state.current = finished;
        state.next = null;
        state.currentTitle = finished.track.title ?? null;
        state.trackPlayedBytes = xfade.doneBytes;
        state.currentDuration = finished.duration;
        station.lastError = '';
        logger.info(`[radio] плейлист: кроссфейд → «${state.currentTitle ?? '?'}» (${finished.track.source ?? '?'})`);
      }
    } else {
      // Не отдаём недонабранный кусок: если декодер ещё не успел насыпать
      // полный чанк — ждём (тишину в середину трека не вставляем).
      if (!cur.ended && cur.queue.available < PCM_CHUNK_BYTES) {
        await sleep(5);
        continue;
      }
      const chunk = cur.queue.take(PCM_CHUNK_BYTES);
      if (chunk === null) {
        if (cur.ended) {
          stopDecoder(cur);
          state.current = null;
          credit = Math.min(credit, PCM_CHUNK_BYTES);
          continue;
        }
        await sleep(5);
        continue;
      }
      out = padPcm(chunk);
    }

    // Короткое нарастание после старта/переключения.
    if (state.fadeIn) {
      const fade = state.fadeIn;
      out = applyRampIn(out, fade);
      if (fade.doneBytes >= fade.totalBytes) state.fadeIn = null;
    }

    if (state.volume < 0.999) out = scalePcm(out, state.volume);

    // Эквалайзер (DJ-пресеты и ручные полосы).
    if (state.eq && state.eqGains.some((gain) => Math.abs(gain) > 0.05)) {
      out = state.eq.process(out);
    }

    if (!state.xfade) state.trackPlayedBytes += PCM_CHUNK_BYTES;
    credit -= PCM_CHUNK_BYTES;
    await writePcm(state, out);
  }
}

/** Нарастание громкости от 0 до 1 на отрезке fade.totalBytes. */
function applyRampIn(buf: Buffer, fade: { totalBytes: number; doneBytes: number }): Buffer {
  const out = Buffer.allocUnsafe(buf.length);
  for (let off = 0; off + 3 < buf.length; off += 4) {
    const pos = Math.min(1, (fade.doneBytes + off) / Math.max(1, fade.totalBytes));
    const gain = pos;
    for (const delta of [0, 2]) {
      let v = Math.round(buf.readInt16LE(off + delta) * gain);
      if (v > 32767) v = 32767;
      else if (v < -32768) v = -32768;
      out.writeInt16LE(v, off + delta);
    }
  }
  fade.doneBytes += buf.length;
  return out;
}

async function runPlaylistStation(station: Station): Promise<void> {
  const state = station.playlist;
  if (!state || state.running || station.removed) return;
  state.running = true;

  try {
    const binary = await resolveFfmpeg();
    ensureEncoder(station, binary);
    await pumpPlaylist(station, binary);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    station.lastError = text;
    logger.error('[radio] плейлист-станция недоступна:', text);
    if (!station.removed && station.waiting.size > 0) {
      failWaiting(station, error);
    }
  } finally {
    // Останавливаем всё, что осталось от этого запуска, до снятия флага running.
    if (state.current) {
      stopDecoder(state.current);
      state.current = null;
    }
    if (state.next) {
      stopDecoder(state.next);
      state.next = null;
    }
    state.xfade = null;
    state.fadeIn = null;
    if (state.encoder) {
      const enc = state.encoder;
      state.encoder = null;
      if (station.proc === enc) station.proc = null;
      try {
        enc.kill('SIGKILL');
      } catch {
        // уже остановлен
      }
    }
    state.running = false;
    if (!station.removed && station.clients.size === 0 && station.waiting.size === 0) {
      scheduleStop(station);
    }
  }
}

/** Прямой эфир: команды с сайта — переключение трека, sample, пауза, громкость. */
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
  const sample = queryString(req.query.sample) === '1';
  const adParam = queryString(req.query.ad) === '1';
  const pauseParam = queryString(req.query.pause);
  const volumeParam = queryString(req.query.volume);
  const eqParam = queryString(req.query.eq);
  const gainsParam = queryString(req.query.g);
  const seekParam = queryString(req.query.seek);
  const clipsParam = queryString(req.query.clips);
  const mixParam = queryString(req.query.mix);
  const slotParam = Number(queryString(req.query.slot) ?? 0) || 0;

  // Команда для LIVE-слота: если станция слота ещё не запущена (нет слушателей),
  // поднимаем её сразу — эфир идёт в фоне, и ссылка зазвучит мгновенно при подключении.
  if (slotParam > 0) {
    const slotStation = ensureSlotStation(slotParam);
    if (!slotStation.started && !slotStation.playlist?.running) {
      void runPlaylistStation(slotStation);
      scheduleStop(slotStation);
    }
  }

  let matched = 0;
  for (const station of stations.values()) {
    const state = station.playlist;
    if (!state) continue;
    // Команда слота бьёт ТОЛЬКО в станцию своего слота — эфиры /live и /warp независимы.
    const bySlot = slotParam > 0 && state.slot === slotParam;
    const byPlaylist = slotParam === 0 && state.slot === 0 && state.playlistId === playlistId;
    if (!bySlot && !byPlaylist) continue;
    if (bySlot) {
      // Даже если станция ещё не перечитала манифест — запоминаем новый плейлист слота.
      state.playlistId = playlistId;
    }
    matched++;

    if (pauseParam !== undefined) {
      state.paused = pauseParam === '1';
    }
    if (volumeParam !== undefined) {
      const value = Number(volumeParam);
      if (Number.isFinite(value)) state.volume = Math.max(0, Math.min(1, value / 100));
    }
    if (eqParam !== undefined) {
      const preset = eqParam.trim().toLowerCase();
      let gains = EQ_PRESETS[preset] ?? null;
      if (preset === 'custom' && typeof gainsParam === 'string' && gainsParam !== '') {
        const parsed = gainsParam
          .split(',')
          .map((value) => Number(value))
          .filter((value) => Number.isFinite(value));
        if (parsed.length === 5) gains = parsed.map((value) => Math.max(-12, Math.min(12, value)));
      }
      if (gains !== null) {
        state.eqPreset = EQ_PRESETS[preset] ? preset : 'custom';
        state.eqGains = gains.slice();
        if (!state.eq) state.eq = new EqProcessor();
        state.eq.setGains(state.eqGains);
      }
    }

    if (seekParam !== undefined) {
      const value = Number(seekParam);
      if (Number.isFinite(value) && value >= 0) {
        const limit = state.currentDuration > 0 ? Math.max(0, state.currentDuration - 0.3) : value;
        state.seekRequest = Math.max(0, Math.min(limit, value));
      }
      continue;
    }

    if (mixParam !== undefined) {
      // Режим «Микс»: 1 — случайный порядок и случайное переключение, 0 — по порядку.
      const value = Number(mixParam);
      if (Number.isFinite(value)) {
        state.mixSeconds = value > 0 ? 1 : 0;
        state.shuffleBag = [];
      }
    }

    if (clipsParam !== undefined) {
      // Частота авто-клипов: «сэмпл,реклама» — каждые N и M треков (0 — выключено).
      const parts = clipsParam.split(',').map((value) => Number(value));
      if (parts.length === 2 && parts.every((value) => Number.isFinite(value))) {
        const jingleEvery = Math.max(0, Math.min(50, Math.round(parts[0] ?? 0)));
        const adEvery = Math.max(0, Math.min(50, Math.round(parts[1] ?? 0)));
        if (state.jingle) state.jingle = { ...state.jingle, every: jingleEvery };
        if (state.ad) state.ad = { ...state.ad, every: adEvery };
      }
    }

    if (sample) {
      // Внезапный sample: джингл играет сразу, после него — следующий трек.
      state.forceJingle = true;
      state.urgent = true;
      continue;
    }
    if (adParam) {
      // Внезапная реклама: рекламный семпл играет сразу, после него — следующий трек.
      state.forceAd = true;
      state.urgent = true;
      continue;
    }
    if (
      pauseParam !== undefined
      || volumeParam !== undefined
      || eqParam !== undefined
      || clipsParam !== undefined
      || mixParam !== undefined
    ) {
      continue;
    }

    state.liveSeq = seq;
    if (track !== '') {
      state.jump = { trackId: track, seq };
      state.urgent = true;
    } else {
      // Авто-режим: доигрываем текущий, дальше — по кругу.
      state.jump = null;
      state.urgent = false;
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
    slot: 0,
    tracks: [],
    index: 0,
    fetchedAt: 0,
    running: false,
    liveSeq: 0,
    jump: null,
    currentTitle: null,
    trackAbort: null,
    interrupted: false,
    jingle: null,
    sinceJingle: 0,
    forceJingle: false,
    ad: null,
    sinceAd: 0,
    forceAd: false,
    urgent: false,
    current: null,
    next: null,
    preparing: false,
    mixSeconds: 0,
    shuffleBag: [],
    lastTrackId: null,
    xfade: null,
    fadeIn: null,
    paused: false,
    volume: 1,
    eqPreset: 'flat',
    eqGains: [0, 0, 0, 0, 0],
    eq: null,
    trackPlayedBytes: 0,
    currentDuration: 0,
    seekRequest: null,
    encoder: null,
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

/** Создаёт (или находит) станцию LIVE-слота: один поток на слот /live или /warp. */
function ensureSlotStation(slot: number, bitrate = '128'): Station {
  const safeSlot = slot === 2 ? 2 : 1;
  const token = safeSlot === 2 ? 'warp' : 'live';
  const stationKey = `slot|${bitrate}|${safeSlot}`;
  return getStation(stationKey, `slot:${safeSlot}`, bitrate, {
    token,
    playlistId: null,
    slot: safeSlot,
    tracks: [],
    index: 0,
    fetchedAt: 0,
    running: false,
    liveSeq: 0,
    jump: null,
    currentTitle: null,
    trackAbort: null,
    interrupted: false,
    jingle: null,
    sinceJingle: 0,
    forceJingle: false,
    ad: null,
    sinceAd: 0,
    forceAd: false,
    urgent: false,
    current: null,
    next: null,
    preparing: false,
    mixSeconds: 0,
    shuffleBag: [],
    lastTrackId: null,
    xfade: null,
    fadeIn: null,
    paused: false,
    volume: 1,
    eqPreset: 'flat',
    eqGains: [0, 0, 0, 0, 0],
    eq: null,
    trackPlayedBytes: 0,
    currentDuration: 0,
    seekRequest: null,
    encoder: null,
  });
}

/** LIVE-слот (/live, /warp): один поток, который сам следует за выбранным плейлистом. */
function handleSlotStream(req: Request, res: Response): void {
  if (String(req.params.key ?? '') !== RADIO_KEY) {
    sendText(res, 404, 'Not found');
    return;
  }

  const bitrate = parseBitrate(queryString(req.query.b));
  const slot = Number(queryString(req.query.slot) ?? 1) === 2 ? 2 : 1;

  if (req.method === 'HEAD') {
    writeStreamHead(res, bitrate);
    res.end();
    return;
  }

  const station = ensureSlotStation(slot, bitrate);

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
radioRouter.get('/:key/live.mp3', handleSlotStream);
radioRouter.head('/:key/live.mp3', handleSlotStream);
radioRouter.get('/:key/playlist-control', handlePlaylistControl);
radioRouter.post('/:key/playlist-control', handlePlaylistControl);

/** Диагностика для отладки: сколько станций и слушателей сейчас активно. */
radioRouter.get('/:key/status', (req, res) => {
  if (String(req.params.key ?? '') !== RADIO_KEY) {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  // ?p=<playlistId> — отдаём только станцию этого плейлиста: пульт диджея
  // опрашивает статус каждые 1.5 с, лишние станции в ответе ему не нужны.
  const filterPlaylist = (queryString(req.query.p) ?? '').trim();
  const filterSlot = Number(queryString(req.query.slot) ?? 0) || 0;

  const base = {
    ok: true,
    stations: [...stations.values()]
      .filter((station) => {
        if (filterSlot > 0) return station.playlist?.slot === filterSlot;
        return filterPlaylist === '' || station.playlist?.playlistId === filterPlaylist;
      })
      .map((station) => ({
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
            slot: station.playlist.slot,
            liveSeq: station.playlist.liveSeq,
            current: station.playlist.currentTitle,
            currentId: station.playlist.current?.track.id ?? null,
            jump: station.playlist.jump?.trackId ?? null,
            paused: station.playlist.paused,
            volume: station.playlist.volume,
            eq: { preset: station.playlist.eqPreset, gains: station.playlist.eqGains },
            position: Math.round((station.playlist.trackPlayedBytes / PCM_FRAME_BYTES) * 10) / 10,
            duration: station.playlist.currentDuration,
            sinceJingle: station.playlist.sinceJingle,
            sinceAd: station.playlist.sinceAd,
            jingleEvery: station.playlist.jingle?.every ?? null,
            adEvery: station.playlist.ad?.every ?? null,
            mixSeconds: station.playlist.mixSeconds,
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

import type { Socket } from 'socket.io-client';

/**
 * InfinityFree не умеет WebSocket, поэтому живого соединения нет.
 *
 * Интерфейс оставлен прежним, чтобы не переписывать вызывающий код:
 * useChat сам опрашивает сообщения раз в несколько секунд, а сокет-события
 * просто никогда не приходят. Возвращаем null — тогда клиент socket.io
 * не пытается подключаться и не долбит сервер запросами к /socket.io.
 */
export function getChatSocket(): Socket | null {
  return null;
}

export function disconnectChatSocket(): void {
  // Закрывать нечего: соединение не поднимается.
}

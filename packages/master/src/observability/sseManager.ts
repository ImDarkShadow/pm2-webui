import { EventEmitter } from 'node:events';

export type SSEEvent =
  | 'connected'
  | 'ping'
  | 'metrics:tick'
  | 'process:crash'
  | 'error:trace'
  | 'node:status'
  | 'deployment:log';

export interface SSEBroadcastManager {
  readonly subscribe: (listener: (event: SSEEvent, data: any) => void) => () => void;
  readonly broadcast: (event: SSEEvent, data: any) => void;
  readonly clientCount: () => number;
}

export const createSSEBroadcastManager = (): SSEBroadcastManager => {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(500);

  let subscriberCount = 0;

  const subscribe = (listener: (event: SSEEvent, data: any) => void): (() => void) => {
    subscriberCount++;
    const handler = (event: SSEEvent, data: any) => {
      try {
        listener(event, data);
      } catch {
        // Isolate failing subscriber from other SSE listeners
      }
    };
    emitter.on('sse', handler);
    return () => {
      subscriberCount = Math.max(0, subscriberCount - 1);
      emitter.off('sse', handler);
    };
  };

  const broadcast = (event: SSEEvent, data: any): void => {
    if (subscriberCount > 0) {
      emitter.emit('sse', event, data);
    }
  };

  return {
    subscribe,
    broadcast,
    clientCount: () => subscriberCount,
  };
};

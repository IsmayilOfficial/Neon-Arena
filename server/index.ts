import type { Server as HttpServer } from 'http';
import { WebSocketServer } from 'ws';
import { RoomManager } from './roomManager.ts';

export function attachGameWebSocketServer(httpServer: HttpServer): RoomManager {
  const manager = new RoomManager();
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

  wss.on('connection', (ws) => {
    manager.handleConnection(ws);
  });

  return manager;
}

import type { Server as HttpServer } from 'http';
import { WebSocketServer } from 'ws';
import { RoomManager } from './roomManager.ts';

export function attachGameWebSocketServer(httpServer: HttpServer): RoomManager {
  const manager = new RoomManager();
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (req, socket, head) => {
    const pathname = (req.url || '').split('?')[0];
    if (pathname !== '/ws') return;

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    manager.handleConnection(ws);
  });

  return manager;
}

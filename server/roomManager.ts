import crypto from 'crypto';
import type { WebSocket } from 'ws';
import {
  MAX_PLAYERS_PER_ROOM,
  MIN_PLAYERS_PER_ROOM,
  TICK_RATE,
} from '../shared/types.ts';
import type {
  ClientMessage,
  RoomConfig,
  RoomSummary,
  ServerMessage,
} from '../shared/types.ts';
import { MAP_ORDER } from '../shared/maps.ts';
import { GameRoom } from './gameRoom.ts';

interface ClientSession {
  ws: WebSocket | null;
  playerId: string;
  token: string;
  roomCode: string | null;
  playerName: string;
  lastSeen: number;
  disconnectTimer: ReturnType<typeof setTimeout> | null;
  msgCount: number;
  msgWindowStart: number;
  pingMs: number;
}

const RECONNECT_GRACE_MS = 15_000;
const MAX_ROOMS = 50;

export class RoomManager {
  private rooms = new Map<string, { game: GameRoom; interval: ReturnType<typeof setInterval> }>();
  private sessions = new Map<string, ClientSession>(); // token -> session
  private wsToToken = new Map<WebSocket, string>();
  private wsRate = new WeakMap<WebSocket, { count: number; windowStart: number }>();

  handleConnection(ws: WebSocket): void {
    ws.on('message', (raw) => {
      const now = Date.now();
      const rate = this.wsRate.get(ws) ?? { count: 0, windowStart: now };
      if (now - rate.windowStart > 1000) {
        rate.windowStart = now;
        rate.count = 0;
      }
      rate.count += 1;
      this.wsRate.set(ws, rate);
      if (rate.count > 90) return;

      let msg: ClientMessage;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      this.handleMessage(ws, msg);
    });

    ws.on('close', () => {
      const token = this.wsToToken.get(ws);
      this.wsToToken.delete(ws);
      if (!token) return;
      const session = this.sessions.get(token);
      if (!session) return;

      session.ws = null;
      if (session.roomCode) {
        const entry = this.rooms.get(session.roomCode);
        const player = entry?.game.players.get(session.playerId);
        if (player) player.connected = false;
      }

      // Grace window for auto-reconnect before removing player
      session.disconnectTimer = setTimeout(() => {
        this.evictSession(token);
      }, RECONNECT_GRACE_MS);
    });

    this.send(ws, { type: 'rooms_list', rooms: this.getPublicSummaries() });
  }

  private handleMessage(ws: WebSocket, msg: ClientMessage): void {
    // Simple per-socket rate limit (max 90 msgs / sec)
    const token = this.wsToToken.get(ws);
    if (token) {
      const sess = this.sessions.get(token);
      if (sess) {
        const now = Date.now();
        if (now - sess.msgWindowStart > 1000) {
          sess.msgWindowStart = now;
          sess.msgCount = 0;
        }
        sess.msgCount += 1;
        if (sess.msgCount > 90) return;
      }
    }

    switch (msg.type) {
      case 'ping': {
        this.send(ws, { type: 'pong', clientTime: msg.clientTime, serverTime: Date.now() });
        const tok = this.wsToToken.get(ws);
        if (tok) {
          const s = this.sessions.get(tok);
          if (s && s.roomCode) {
            const room = this.rooms.get(s.roomCode)?.game;
            const p = room?.players.get(s.playerId);
            if (p && Number.isFinite(msg.clientTime)) {
              const rtt = Math.max(0, Math.min(999, Date.now() - msg.clientTime));
              s.pingMs = s.pingMs === 0 ? rtt : Math.round(s.pingMs * 0.7 + rtt * 0.3);
              p.ping = s.pingMs;
            }
          }
        }
        break;
      }

      case 'list_rooms': {
        this.send(ws, { type: 'rooms_list', rooms: this.getPublicSummaries() });
        break;
      }

      case 'create_room': {
        if (this.rooms.size >= MAX_ROOMS) {
          this.send(ws, { type: 'room_error', message: 'Server room capacity reached.' });
          return;
        }
        const cleanCfg = this.sanitizeConfig(msg.config);
        const code = this.generateCode();
        const game = new GameRoom(code, cleanCfg);
        const interval = setInterval(() => this.tickRoom(code), 1000 / TICK_RATE);
        this.rooms.set(code, { game, interval });
        this.joinRoomInternal(ws, code, msg.playerName);
        break;
      }

      case 'join_room': {
        const code = String(msg.code || '').trim().toUpperCase();
        this.joinRoomInternal(ws, code, msg.playerName, msg.token);
        break;
      }

      case 'leave_room': {
        const tok = this.wsToToken.get(ws);
        if (tok) this.leaveCurrentRoom(tok);
        this.send(ws, { type: 'rooms_list', rooms: this.getPublicSummaries() });
        break;
      }

      case 'start_match': {
        const tok = this.wsToToken.get(ws);
        if (!tok) return;
        const sess = this.sessions.get(tok);
        if (!sess?.roomCode) return;
        const entry = this.rooms.get(sess.roomCode);
        if (!entry || entry.game.phase !== 'lobby') return;
        entry.game.startMatch();
        break;
      }

      case 'restart_match': {
        const tok = this.wsToToken.get(ws);
        if (!tok) return;
        const sess = this.sessions.get(tok);
        if (!sess?.roomCode) return;
        const entry = this.rooms.get(sess.roomCode);
        if (!entry || entry.game.phase !== 'ended') return;
        entry.game.startMatch();
        break;
      }

      case 'switch_team': {
        const tok = this.wsToToken.get(ws);
        if (!tok) return;
        const sess = this.sessions.get(tok);
        if (!sess?.roomCode) return;
        const entry = this.rooms.get(sess.roomCode);
        entry?.game.switchTeam(sess.playerId, msg.team);
        break;
      }

      case 'pick_upgrade': {
        const tok = this.wsToToken.get(ws);
        if (!tok) return;
        const sess = this.sessions.get(tok);
        if (!sess?.roomCode) return;
        const entry = this.rooms.get(sess.roomCode);
        if (entry && typeof msg.upgradeId === 'string') {
          entry.game.pickUpgrade(sess.playerId, msg.upgradeId);
        }
        break;
      }

      case 'input': {
        const tok = this.wsToToken.get(ws);
        if (!tok) return;
        const sess = this.sessions.get(tok);
        if (!sess?.roomCode) return;
        const entry = this.rooms.get(sess.roomCode);
        if (!entry) return;
        entry.game.queueInput(sess.playerId, msg.input);
        break;
      }
    }
  }

  private joinRoomInternal(
    ws: WebSocket,
    code: string,
    rawName: string,
    reconnectToken?: string
  ): void {
    const entry = this.rooms.get(code);
    if (!entry) {
      this.send(ws, { type: 'room_error', message: `Room ${code || '?'} not found.` });
      return;
    }

    const cleanName = String(rawName || 'MERC').trim().slice(0, 16) || 'MERC';

    // Handle seamless reconnect via token
    if (reconnectToken) {
      const existing = this.sessions.get(reconnectToken);
      if (existing && existing.roomCode === code && entry.game.players.has(existing.playerId)) {
        if (existing.disconnectTimer) {
          clearTimeout(existing.disconnectTimer);
          existing.disconnectTimer = null;
        }
        existing.ws = ws;
        this.wsToToken.set(ws, reconnectToken);
        const p = entry.game.players.get(existing.playerId)!;
        p.connected = true;
        this.send(ws, {
          type: 'joined_room',
          code,
          playerId: existing.playerId,
          token: reconnectToken,
          config: entry.game.config,
        });
        return;
      }
    }

    // Leave any previous room this socket was in
    const prevToken = this.wsToToken.get(ws);
    if (prevToken) {
      this.leaveCurrentRoom(prevToken);
    }

    const humanCount = Array.from(entry.game.players.values()).filter((p) => !p.isBot).length;
    if (humanCount >= entry.game.config.maxPlayers) {
      this.send(ws, { type: 'room_error', message: 'Room is full.' });
      return;
    }

    const playerId = `p_${crypto.randomBytes(4).toString('hex')}`;
    const token = crypto.randomBytes(16).toString('hex');

    const session: ClientSession = {
      ws,
      playerId,
      token,
      roomCode: code,
      playerName: cleanName,
      lastSeen: Date.now(),
      disconnectTimer: null,
      msgCount: 0,
      msgWindowStart: Date.now(),
      pingMs: 0,
    };

    this.sessions.set(token, session);
    this.wsToToken.set(ws, token);

    entry.game.addHumanPlayer(playerId, cleanName);
    this.send(ws, {
      type: 'joined_room',
      code,
      playerId,
      token,
      config: entry.game.config,
    });
  }

  private leaveCurrentRoom(token: string): void {
    const sess = this.sessions.get(token);
    if (!sess || !sess.roomCode) return;
    const code = sess.roomCode;
    sess.roomCode = null;
    const entry = this.rooms.get(code);
    if (entry) {
      entry.game.removePlayer(sess.playerId);
      const humansLeft = Array.from(entry.game.players.values()).filter((p) => !p.isBot).length;
      if (humansLeft === 0) {
        clearInterval(entry.interval);
        this.rooms.delete(code);
      }
    }
  }

  private evictSession(token: string): void {
    this.leaveCurrentRoom(token);
    this.sessions.delete(token);
  }

  private tickRoom(code: string): void {
    const entry = this.rooms.get(code);
    if (!entry) return;
    const snapshot = entry.game.stepTick();
    const payload = JSON.stringify({ type: 'snapshot', snapshot } satisfies ServerMessage);

    for (const sess of this.sessions.values()) {
      if (sess.roomCode === code && sess.ws && sess.ws.readyState === 1) {
        sess.ws.send(payload);
      }
    }
  }

  private getPublicSummaries(): RoomSummary[] {
    const list: RoomSummary[] = [];
    for (const { game } of this.rooms.values()) {
      if (!game.config.isPublic) continue;
      const players = Array.from(game.players.values());
      const humans = players.filter((p) => !p.isBot).length;
      const bots = players.filter((p) => p.isBot).length;
      list.push({
        code: game.code,
        name: game.config.name,
        mode: game.config.mode,
        mapId: game.config.mapId,
        playerCount: humans,
        botCount: bots,
        maxPlayers: game.config.maxPlayers,
        phase: game.phase,
      });
    }
    return list;
  }

  private sanitizeConfig(raw: RoomConfig): RoomConfig {
    const onlineModes: readonly string[] = ['ffa', 'tdm', 'ctf', 'survival'];
    const mode = raw?.mode && onlineModes.includes(raw.mode) ? raw.mode : 'ffa';
    const mapId = raw?.mapId && MAP_ORDER.includes(raw.mapId) ? raw.mapId : 'gridline_relay';
    const maxPlayers = Math.max(
      MIN_PLAYERS_PER_ROOM,
      Math.min(MAX_PLAYERS_PER_ROOM, Math.floor(Number(raw?.maxPlayers) || 8))
    );
    const targetBots = Math.max(0, Math.min(maxPlayers, Math.floor(Number(raw?.targetBots) || 4)));
    return {
      name: String(raw?.name || 'NEON LOBBY').trim().slice(0, 24) || 'NEON LOBBY',
      mode,
      mapId,
      maxPlayers,
      targetBots,
      isPublic: raw?.isPublic !== false,
    };
  }

  private generateCode(): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    do {
      code = Array.from({ length: 5 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
    } while (this.rooms.has(code));
    return code;
  }

  private send(ws: WebSocket, msg: ServerMessage): void {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify(msg));
    }
  }
}

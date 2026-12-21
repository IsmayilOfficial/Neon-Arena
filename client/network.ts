import type {
  ClientMessage,
  InputFrame,
  RoomConfig,
  RoomSummary,
  ServerMessage,
  TeamId,
  UpgradeId,
  WorldSnapshot,
} from '../shared/types.ts';

export interface TransportCallbacks {
  onRoomsList: (rooms: RoomSummary[]) => void;
  onJoinedRoom: (code: string, playerId: string, config: RoomConfig) => void;
  onRoomError: (message: string) => void;
  onSnapshot: (snapshot: WorldSnapshot) => void;
  onPingUpdate: (pingMs: number) => void;
  onConnectionChange: (state: 'connecting' | 'connected' | 'reconnecting' | 'offline') => void;
}

export interface GameTransport {
  connect(): void;
  disconnect(): void;
  listRooms(): void;
  createRoom(playerName: string, config: RoomConfig): void;
  joinRoom(code: string, playerName: string): void;
  leaveRoom(): void;
  startMatch(): void;
  restartMatch(): void;
  switchTeam(team: TeamId): void;
  pickUpgrade(upgradeId: UpgradeId): void;
  sendInput(input: InputFrame): void;
}

/**
 * Isolated WebSocket network client with automatic reconnect, token restoration,
 * and smoothed RTT ping measurement.
 */
export class WsNetworkClient implements GameTransport {
  private ws: WebSocket | null = null;
  private callbacks: TransportCallbacks;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private destroyed = false;

  private lastRoomCode: string | null = null;
  private lastPlayerName = 'MERC';
  private reconnectToken: string | undefined = undefined;
  private pingMs = 0;

  constructor(callbacks: TransportCallbacks) {
    this.callbacks = callbacks;
  }

  connect(): void {
    this.destroyed = false;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws`;
    this.callbacks.onConnectionChange(this.reconnectToken ? 'reconnecting' : 'connecting');

    const socket = new WebSocket(url);
    this.ws = socket;

    socket.onopen = () => {
      this.callbacks.onConnectionChange('connected');
      if (this.lastRoomCode && this.reconnectToken) {
        this.send({
          type: 'join_room',
          code: this.lastRoomCode,
          playerName: this.lastPlayerName,
          token: this.reconnectToken,
        });
      } else {
        this.listRooms();
      }
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        this.send({ type: 'ping', clientTime: Date.now() });
      }, 2000);
    };

    socket.onmessage = (evt) => {
      let msg: ServerMessage;
      try {
        msg = JSON.parse(String(evt.data));
      } catch {
        return;
      }

      switch (msg.type) {
        case 'rooms_list':
          this.callbacks.onRoomsList(msg.rooms);
          break;
        case 'joined_room':
          this.lastRoomCode = msg.code;
          this.reconnectToken = msg.token;
          this.callbacks.onJoinedRoom(msg.code, msg.playerId, msg.config);
          break;
        case 'room_error':
          this.lastRoomCode = null;
          this.reconnectToken = undefined;
          this.callbacks.onRoomError(msg.message);
          break;
        case 'snapshot':
          this.callbacks.onSnapshot(msg.snapshot);
          break;
        case 'pong': {
          const rtt = Math.max(0, Math.min(999, Date.now() - msg.clientTime));
          this.pingMs = this.pingMs === 0 ? rtt : Math.round(this.pingMs * 0.7 + rtt * 0.3);
          this.callbacks.onPingUpdate(this.pingMs);
          break;
        }
      }
    };

    socket.onclose = () => {
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (this.destroyed) {
        this.callbacks.onConnectionChange('offline');
        return;
      }
      this.callbacks.onConnectionChange('reconnecting');
      this.reconnectTimer = setTimeout(() => this.connect(), 1500);
    };
  }

  disconnect(): void {
    this.destroyed = true;
    this.lastRoomCode = null;
    this.reconnectToken = undefined;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  listRooms(): void {
    this.send({ type: 'list_rooms' });
  }

  createRoom(playerName: string, config: RoomConfig): void {
    this.lastPlayerName = playerName;
    this.send({ type: 'create_room', playerName, config });
  }

  joinRoom(code: string, playerName: string): void {
    this.lastPlayerName = playerName;
    this.reconnectToken = undefined;
    this.send({ type: 'join_room', code, playerName });
  }

  leaveRoom(): void {
    this.lastRoomCode = null;
    this.reconnectToken = undefined;
    this.send({ type: 'leave_room' });
  }

  startMatch(): void {
    this.send({ type: 'start_match' });
  }

  restartMatch(): void {
    this.send({ type: 'restart_match' });
  }

  switchTeam(team: TeamId): void {
    this.send({ type: 'switch_team', team });
  }

  pickUpgrade(upgradeId: UpgradeId): void {
    this.send({ type: 'pick_upgrade', upgradeId });
  }

  sendInput(input: InputFrame): void {
    this.send({ type: 'input', input });
  }

  private send(msg: ClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }
}

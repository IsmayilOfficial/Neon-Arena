import { GameRoom } from '../server/gameRoom.ts';
import { TICK_RATE } from '../shared/types.ts';
import type { InputFrame, RoomConfig, TeamId, UpgradeId, WeaponId } from '../shared/types.ts';
import type { GameTransport, TransportCallbacks } from './network.ts';

/**
 * Offline bot arena host running the exact same authoritative GameRoom + BotAI
 * inside the browser at 30 TPS so players can play immediately with zero server dependency.
 */
export class LocalHostClient implements GameTransport {
  private callbacks: TransportCallbacks;
  private room: GameRoom | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private playerId = 'local_player';

  constructor(callbacks: TransportCallbacks) {
    this.callbacks = callbacks;
  }

  connect(): void {
    this.callbacks.onConnectionChange('offline');
  }

  disconnect(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    this.room = null;
  }

  listRooms(): void {
    this.callbacks.onRoomsList([]);
  }

  createRoom(playerName: string, config: RoomConfig): void {
    this.disconnect();
    const room = new GameRoom('LOCAL', config);
    room.addHumanPlayer(this.playerId, playerName);
    room.startMatch();
    this.room = room;

    this.callbacks.onJoinedRoom('LOCAL', this.playerId, config);
    this.callbacks.onPingUpdate(0);
    this.callbacks.onSnapshot(room.buildSnapshot());

    this.interval = setInterval(() => {
      if (!this.room) return;
      const snap = this.room.stepTick();
      this.callbacks.onSnapshot(snap);
    }, 1000 / TICK_RATE);
  }

  joinRoom(_code: string, _playerName: string): void {}

  leaveRoom(): void {
    this.disconnect();
  }

  startMatch(): void {
    this.room?.startMatch();
  }

  restartMatch(): void {
    this.room?.startMatch();
  }

  switchTeam(team: TeamId): void {
    this.room?.switchTeam(this.playerId, team);
  }

  pickUpgrade(upgradeId: UpgradeId): void {
    this.room?.pickUpgrade(this.playerId, upgradeId);
  }

  selectPracticeWeapon(weaponId: WeaponId): void {
    this.room?.selectPracticeWeapon(this.playerId, weaponId);
  }

  resetPracticeStats(): void {
    this.room?.resetPracticeStats(this.playerId);
  }

  sendInput(input: InputFrame): void {
    this.room?.queueInput(this.playerId, input);
  }
}

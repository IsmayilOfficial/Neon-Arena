import type { Rect } from './types.ts';

/**
 * Fixed-cell spatial hash grid for fast wall AABB lookups and line-of-sight queries.
 * Avoids scanning every map wall per projectile/player tick.
 */
export class SpatialGrid {
  readonly cellSize: number;
  readonly cols: number;
  readonly rows: number;
  readonly walls: Rect[];
  private buckets: number[][];

  constructor(width: number, height: number, walls: Rect[], cellSize = 64) {
    this.cellSize = cellSize;
    this.cols = Math.ceil(width / cellSize);
    this.rows = Math.ceil(height / cellSize);
    this.walls = walls;
    this.buckets = Array.from({ length: this.cols * this.rows }, () => []);

    for (let i = 0; i < walls.length; i++) {
      const w = walls[i];
      const minC = Math.max(0, Math.floor(w.x / cellSize));
      const maxC = Math.min(this.cols - 1, Math.floor((w.x + w.w) / cellSize));
      const minR = Math.max(0, Math.floor(w.y / cellSize));
      const maxR = Math.min(this.rows - 1, Math.floor((w.y + w.h) / cellSize));
      for (let r = minR; r <= maxR; r++) {
        for (let c = minC; c <= maxC; c++) {
          this.buckets[r * this.cols + c].push(i);
        }
      }
    }
  }

  /** Returns deduplicated wall rects intersecting the circle's bounding box. */
  queryCircleWalls(x: number, y: number, radius: number, out: Rect[] = []): Rect[] {
    out.length = 0;
    const seen = new Set<number>();
    const minC = Math.max(0, Math.floor((x - radius) / this.cellSize));
    const maxC = Math.min(this.cols - 1, Math.floor((x + radius) / this.cellSize));
    const minR = Math.max(0, Math.floor((y - radius) / this.cellSize));
    const maxR = Math.min(this.rows - 1, Math.floor((y + radius) / this.cellSize));

    for (let r = minR; r <= maxR; r++) {
      for (let c = minC; c <= maxC; c++) {
        const list = this.buckets[r * this.cols + c];
        for (let i = 0; i < list.length; i++) {
          const idx = list[i];
          if (!seen.has(idx)) {
            seen.add(idx);
            out.push(this.walls[idx]);
          }
        }
      }
    }
    return out;
  }

  /** Segment vs all candidate walls along the segment AABB. */
  segmentHitsWall(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    pad = 0
  ): { hit: boolean; t: number; x: number; y: number; nx: number; ny: number } {
    const minX = Math.min(x1, x2) - pad;
    const maxX = Math.max(x1, x2) + pad;
    const minY = Math.min(y1, y2) - pad;
    const maxY = Math.max(y1, y2) + pad;

    const minC = Math.max(0, Math.floor(minX / this.cellSize));
    const maxC = Math.min(this.cols - 1, Math.floor(maxX / this.cellSize));
    const minR = Math.max(0, Math.floor(minY / this.cellSize));
    const maxR = Math.min(this.rows - 1, Math.floor(maxY / this.cellSize));

    let bestT = 1.0001;
    let bestNx = 0;
    let bestNy = 0;
    let hit = false;
    const seen = new Set<number>();

    for (let r = minR; r <= maxR; r++) {
      for (let c = minC; c <= maxC; c++) {
        const list = this.buckets[r * this.cols + c];
        for (let i = 0; i < list.length; i++) {
          const idx = list[i];
          if (seen.has(idx)) continue;
          seen.add(idx);
          const w = this.walls[idx];
          const res = segmentIntersectsAABB(
            x1,
            y1,
            x2,
            y2,
            w.x - pad,
            w.y - pad,
            w.w + pad * 2,
            w.h + pad * 2
          );
          if (res && res.t < bestT) {
            bestT = res.t;
            bestNx = res.nx;
            bestNy = res.ny;
            hit = true;
          }
        }
      }
    }

    return {
      hit,
      t: bestT,
      x: x1 + (x2 - x1) * bestT,
      y: y1 + (y2 - y1) * bestT,
      nx: bestNx,
      ny: bestNy,
    };
  }

  hasLineOfSight(x1: number, y1: number, x2: number, y2: number): boolean {
    return !this.segmentHitsWall(x1, y1, x2, y2, 0).hit;
  }
}

export function segmentIntersectsAABB(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  rx: number,
  ry: number,
  rw: number,
  rh: number
): { t: number; nx: number; ny: number } | null {
  const dx = x2 - x1;
  const dy = y2 - y1;

  // Point inside AABB check
  if (x1 >= rx && x1 <= rx + rw && y1 >= ry && y1 <= ry + rh) {
    // Push out along shallowest axis for normal
    const left = x1 - rx;
    const right = rx + rw - x1;
    const top = y1 - ry;
    const bottom = ry + rh - y1;
    const m = Math.min(left, right, top, bottom);
    if (m === left) return { t: 0, nx: -1, ny: 0 };
    if (m === right) return { t: 0, nx: 1, ny: 0 };
    if (m === top) return { t: 0, nx: 0, ny: -1 };
    return { t: 0, nx: 0, ny: 1 };
  }

  let tmin = 0;
  let tmax = 1;
  let nx = 0;
  let ny = 0;

  if (Math.abs(dx) < 1e-8) {
    if (x1 < rx || x1 > rx + rw) return null;
  } else {
    const inv = 1 / dx;
    let t1 = (rx - x1) * inv;
    let t2 = (rx + rw - x1) * inv;
    let sign = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      sign = 1;
    }
    if (t1 > tmin) {
      tmin = t1;
      nx = sign;
      ny = 0;
    }
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  }

  if (Math.abs(dy) < 1e-8) {
    if (y1 < ry || y1 > ry + rh) return null;
  } else {
    const inv = 1 / dy;
    let t1 = (ry - y1) * inv;
    let t2 = (ry + rh - y1) * inv;
    let sign = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      sign = 1;
    }
    if (t1 > tmin) {
      tmin = t1;
      nx = 0;
      ny = sign;
    }
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  }

  if (tmin < 0 || tmin > 1) return null;
  return { t: tmin, nx, ny };
}

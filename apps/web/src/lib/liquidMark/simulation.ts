/**
 * Motion of the liquid logo: nine drops that gather into one, relay two loose drops around the
 * ring, then run together into a ring of water that beads back into the logo. Units are the
 * logo's own 48-unit box, centred on 0,0 with y down.
 */

/** Tuned by eye. Every value but `speed` and `pause` shapes the liquid, so change them together. */
const SETTINGS = {
  speed: 1.59,
  viscosity: 0.3,
  tension: 0.44,
  round: 0.16,
  wobble: 0.25,
  force: 0.29,
  pause: 0.3,
  stagger: 0.55,
  travellingDrops: 2,
  spin: 2,
};

/** Centres of the eight outer dots, clockwise from the top. */
const HOME: ReadonlyArray<readonly [number, number]> = [
  [0, -14],
  [10, -10],
  [14, 0],
  [10, 10],
  [0, 14],
  [-10, 10],
  [-14, 0],
  [-10, -10],
];
// The app icon and menu bar mark have the same proportions.
const RING_DOT = 3.3;
const CENTRE_DOT = 4.8;
const RING = 14.07;
const TAU = Math.PI * 2;
const STEP = 1 / 120;

/** The logo at rest, for when it cannot move. */
export const STILL_DOTS = [
  { x: 0, y: 0, radius: CENTRE_DOT },
  ...HOME.map(([x, y]) => ({ x, y, radius: RING_DOT })),
];

/** How far apart two surfaces can be and still reach for each other. */
export const SURFACE_REACH = 0.3 + 2 * SETTINGS.tension;

const { viscosity, tension, round, force } = SETTINGS;
const DAMPING = 0.14 + 1.35 * viscosity;

const clamp = (x: number, min = 0, max = 1) => Math.min(max, Math.max(min, x));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (from: number, to: number, x: number) => {
  const t = clamp((x - from) / (to - from));
  return t * t * (3 - 2 * t);
};
const homeAngle = (dot: number) => (dot * Math.PI) / 4 - Math.PI / 2;
const homeRadius = (dot: number) => (dot % 2 ? 14.142 : 14);

export const MAX_SHAPES = 132;

/** What the shader draws: three RGBA texels per shape, laid out as three texture rows. */
export class Shapes {
  readonly data = new Float32Array(MAX_SHAPES * 12);
  count = 0;

  /** A drop with its trailing tail. `weight` fades its pull on its neighbours. */
  drop(drop: Drop, r: number, weight = 1) {
    if (this.count >= MAX_SHAPES || r < 0.05) return;
    const keep = 1 - 0.75 * round;
    const dx = (drop.tailX - drop.x) * keep;
    const dy = (drop.tailY - drop.y) * keep;
    const head = r / Math.sqrt(1 + (0.22 * Math.hypot(dx, dy)) / r);
    const wobble = SETTINGS.wobble * 1.5 * (1 - 0.65 * round) * Math.min(1, 3.1 / r);
    this.write(
      [drop.x, drop.y, head, 0],
      [drop.x + dx, drop.y + dy, head * lerp(0.42, 0.96, round), 0],
      [drop.wobbleX * wobble, drop.wobbleY * wobble, weight, 0],
    );
  }

  /**
   * One tapered link of a strand. Strands of neighbouring dots have different kinds (1 and 2), so
   * the shader can let their loose ends flow together. 3 is a neck between two strands.
   */
  link(
    a: readonly [number, number, number],
    b: readonly [number, number, number],
    kind: number,
    loose: number,
  ) {
    if (this.count >= MAX_SHAPES) return;
    const [thick, thin] = b[2] > a[2] ? [b, a] : [a, b];
    this.write(
      [thick[0], thick[1], thick[2], kind],
      [thin[0], thin[1], thin[2], loose],
      [0, 0, 1, 0],
    );
  }

  private write(...rows: ReadonlyArray<ReadonlyArray<number>>) {
    rows.forEach((row, index) => this.data.set(row, (index * MAX_SHAPES + this.count) * 4));
    this.count++;
  }
}

/** A sprung head, a tail that lags behind it, and a surface that rings when it is hit. */
class Drop {
  vx = 0;
  vy = 0;
  tailX: number;
  tailY: number;
  wobbleX = 0;
  wobbleY = 0;
  private wobbleVx = 0;
  private wobbleVy = 0;
  /** Seconds until the resting surface stirs by itself. */
  idle = Math.random() * 9;

  constructor(
    public x: number,
    public y: number,
    readonly radius: number,
  ) {
    this.tailX = x;
    this.tailY = y;
  }

  spring(toX: number, toY: number, rate: number, dt: number, forceX = 0, forceY = 0) {
    const drag = 2 * DAMPING * rate;
    this.vx += ((toX - this.x) * rate * rate - drag * this.vx + forceX) * dt;
    this.vy += ((toY - this.y) * rate * rate - drag * this.vy + forceY) * dt;
    this.x += this.vx * dt;
    this.y += this.vy * dt;
    this.settle(dt);
  }

  settle(dt: number) {
    const follow = 1 - Math.exp(-dt / (0.025 + 0.17 * viscosity));
    this.tailX += (this.x - this.tailX) * follow;
    this.tailY += (this.y - this.tailY) * follow;
    const dx = this.tailX - this.x;
    const dy = this.tailY - this.y;
    const length = Math.hypot(dx, dy);
    const longest = this.radius * 3.2;
    if (length > longest) {
      this.tailX = this.x + (dx / length) * longest;
      this.tailY = this.y + (dy / length) * longest;
    }

    const rate = (9 + 13 * tension) * Math.sqrt(RING_DOT / Math.max(1, this.radius));
    const drag = 2 * (0.05 + 0.75 * viscosity) * rate;
    this.wobbleVx += (-rate * rate * this.wobbleX - drag * this.wobbleVx) * dt;
    this.wobbleVy += (-rate * rate * this.wobbleY - drag * this.wobbleVy) * dt;
    this.wobbleX += this.wobbleVx * dt;
    this.wobbleY += this.wobbleVy * dt;
    const amount = Math.hypot(this.wobbleX, this.wobbleY);
    if (amount > 0.34) {
      this.wobbleX *= 0.34 / amount;
      this.wobbleY *= 0.34 / amount;
    }
    this.idle -= dt;
    if (this.idle < 0) {
      this.idle = 1.5 + Math.random() * 3;
      this.kick(Math.random() * TAU, 0.9);
    }
  }

  kick(angle: number, strength: number) {
    this.wobbleVx += Math.cos(2 * angle) * strength;
    this.wobbleVy += Math.sin(2 * angle) * strength;
  }
}

/** The nine drops, handed from one part to the next while still moving. */
interface Drops {
  readonly ring: ReadonlyArray<Drop>;
  readonly centre: Drop;
}

interface Part {
  /** Seconds until this part hands over. */
  readonly remaining: number;
  step(dt: number): void;
  draw(shapes: Shapes): void;
  /** The drops as they are now, for the next part. */
  release(): Drops;
}

/** The ring pours into the centre one dot at a time and is thrown back out. */
class Gather implements Part {
  private static readonly gap = SETTINGS.stagger * 0.34;
  private time = 0.8;
  private readonly merged = HOME.map(() => 0);

  constructor(private readonly drops: Drops) {}

  get remaining() {
    return 3.65 + 15 * Gather.gap - this.time;
  }

  step(dt: number) {
    this.time += dt;
    const { ring, centre } = this.drops;
    let forceX = 0;
    let forceY = 0;
    ring.forEach((drop, i) => {
      const [homeX, homeY] = HOME[i]!;
      const angle = Math.atan2(homeY, homeX);
      const leaves = 1 + i * Gather.gap;
      const returns = leaves + 1.35 + 8 * Gather.gap;
      const inside = this.time > leaves && this.time < returns;
      drop.spring(inside ? centre.x : homeX, inside ? centre.y : homeY, lerp(3.6, 8.5, force), dt);
      const merged = 1 - smooth(1, 8.5, Math.hypot(drop.x - centre.x, drop.y - centre.y));
      const rate = Math.abs(merged - this.merged[i]!) / dt;
      this.merged[i] = merged;
      forceX += drop.vx * rate * 0.16;
      forceY += drop.vy * rate * 0.16;
      if (rate > 1) centre.kick(angle, rate * dt * 7);
      if (this.time > returns && this.time < returns + dt * 1.5) drop.kick(angle, 4);
    });
    centre.spring(0, 0, 7, dt, forceX, forceY);
  }

  draw(shapes: Shapes) {
    const total = this.merged.reduce((sum, merged) => sum + merged, 0);
    shapes.drop(this.drops.centre, Math.hypot(CENTRE_DOT, Math.sqrt(total) * RING_DOT));
    this.drops.ring.forEach((drop, i) =>
      shapes.drop(drop, RING_DOT * Math.sqrt(1 - lerp(0.72, 0.25, round) * this.merged[i]!)),
    );
  }

  release() {
    return this.drops;
  }
}

/** Loose drops leave the centre, pass through every dot of the ring and melt back in. */
class Relay implements Part {
  private static readonly pace = 1.55;
  private static readonly radius = 2.4;
  private time = 0;
  private readonly swell = Array.from({ length: 9 }, () => 0);
  private readonly loose = Array.from({ length: SETTINGS.travellingDrops }, () => ({
    drop: new Drop(0, 0, Relay.radius),
    /** 0 while the drop is still part of the centre. */
    presence: 0,
  }));

  constructor(private readonly drops: Drops) {}

  get remaining() {
    const count = this.loose.length;
    return (9 + (9 * (count - 1)) / count) / Relay.pace + 0.8 - this.time;
  }

  /** Stop 0 is the centre, 1 to 8 are the ring, 9 is the centre again. */
  private position(stop: number): readonly [number, number] {
    const from = Math.min(8, Math.floor(stop));
    const t = stop - from;
    const eased = t - (Math.sin(TAU * t) / TAU) * 0.8;
    if (from > 0 && from < 8) {
      const angle = homeAngle(from - 1 + eased);
      return [Math.cos(angle) * RING, Math.sin(angle) * RING];
    }
    const [x, y] = from === 0 ? HOME[0]! : HOME[7]!;
    const out = from === 0 ? eased : 1 - eased;
    return [x * out, y * out];
  }

  step(dt: number) {
    this.time += dt;
    this.loose.forEach((loose, i) => {
      const travelled = this.time * Relay.pace - (i * 9) / this.loose.length;
      const [x, y] = this.position(clamp(travelled, 0, 9));
      loose.presence = smooth(0, 0.55, travelled) * (1 - smooth(9, 9.55, travelled));
      loose.drop.x = x;
      loose.drop.y = y;
      loose.drop.settle(dt);
    });
    const pull = lerp(15, 190, force);
    [...this.drops.ring, this.drops.centre].forEach((drop, i) => {
      const [homeX, homeY] = HOME[i] ?? [0, 0];
      let forceX = 0;
      let forceY = 0;
      let swell = 0;
      for (const loose of this.loose) {
        const dx = loose.drop.x - drop.x;
        const dy = loose.drop.y - drop.y;
        const distance = Math.hypot(dx, dy) + 0.001;
        const strength =
          Math.exp((-distance * distance) / 34) * pull * Math.min(1, distance / 2) * loose.presence;
        forceX += (dx / distance) * strength;
        forceY += (dy / distance) * strength;
        const overlap = 1 - smooth(0, drop.radius + Relay.radius, distance);
        swell = Math.max(swell, overlap * loose.presence);
      }
      if (swell > 0.5 && this.swell[i]! <= 0.5) drop.kick(Math.atan2(forceY, forceX), 6);
      this.swell[i] = swell;
      drop.spring(homeX, homeY, i < 8 ? 8 : 10, dt, forceX, forceY);
    });
  }

  draw(shapes: Shapes) {
    [...this.drops.ring, this.drops.centre].forEach((drop, i) =>
      shapes.drop(drop, Math.sqrt(drop.radius ** 2 + Relay.radius ** 2 * this.swell[i]!)),
    );
    for (const { drop, presence } of this.loose) {
      shapes.drop(drop, Relay.radius * Math.sqrt(presence), presence);
    }
  }

  release() {
    return this.drops;
  }
}

/** Parcels of liquid per dot, around the whole ring, and their spacing when spread evenly. */
const PER_DOT = 6;
const PARCELS = PER_DOT * 8;
const SPACING = (TAU * RING) / PARCELS;
/** Distance between the last parcel of one dot and the first of the next, before any movement. */
const DOT_ARC = PER_DOT * SPACING;

const next = (parcel: number) => (parcel + 1) % PARCELS;
const previous = (parcel: number) => (parcel + PARCELS - 1) % PARCELS;
const dotOf = (parcel: number) => Math.floor(parcel / PER_DOT);
const isLast = (parcel: number) => parcel % PER_DOT === PER_DOT - 1;

/**
 * The dots spread into strands, fuse into a ring that sags and sloshes, and pinch off again. Each
 * dot is a chain of parcels that conserve their volume, so the strand thins where it stretches.
 */
class Bead implements Part {
  private time = 0.5;
  private turn = 0;
  private turnRate = 0;
  /** Share of the ring that is joined up, and how far the dots have spread, both eased. */
  private joined = 0;
  private spread = 0;
  private readonly along = new Float32Array(PARCELS);
  private readonly alongRate = new Float32Array(PARCELS);
  private readonly out = new Float32Array(PARCELS);
  private readonly outRate = new Float32Array(PARCELS);
  private readonly alongForce = new Float32Array(PARCELS);
  private readonly outForce = new Float32Array(PARCELS);
  private readonly thickness = new Float32Array(PARCELS).fill(RING_DOT);
  /** The joint after each dot: whether it holds, and how thick its neck has grown. */
  private readonly tied = HOME.map(() => false);
  private readonly neck = HOME.map(() => 0);
  private readonly opening = HOME.map(() => 0);
  private readonly opensAt = HOME.map(() => 0.6 + Math.random() * 0.5);
  private readonly closesAt = HOME.map(() => 3.7 + Math.random() * 0.6);
  private readonly tilt = Math.random() * TAU;
  private readonly centre: Drop;

  constructor(drops: Drops) {
    this.centre = drops.centre;
    drops.ring.forEach((drop, dot) => {
      const angle = homeAngle(dot);
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const off = Math.atan2(drop.y, drop.x) - angle;
      for (let parcel = dot * PER_DOT; parcel < (dot + 1) * PER_DOT; parcel++) {
        this.along[parcel] = Math.atan2(Math.sin(off), Math.cos(off)) * RING;
        this.out[parcel] = Math.hypot(drop.x, drop.y) - homeRadius(dot);
        this.alongRate[parcel] = drop.vy * cos - drop.vx * sin;
        this.outRate[parcel] = drop.vx * cos + drop.vy * sin;
      }
    });
  }

  get remaining() {
    return 6 - this.time;
  }

  private isOpen(dot: number) {
    return this.time > this.opensAt[dot]! && this.time < this.closesAt[dot]!;
  }

  /** How far the thread after a dot has drained, once both of its dots are pulling back. */
  private drained(dot: number) {
    const closed = Math.max(this.closesAt[dot]!, this.closesAt[(dot + 1) % 8]!);
    return smooth(0, 0.75 + 0.5 * viscosity, this.time - closed);
  }

  private gapAfter(parcel: number) {
    const gap = this.along[next(parcel)]! - this.along[parcel]!;
    return isLast(parcel) ? gap + DOT_ARC : gap;
  }

  /** A neighbour across a joint only counts as far as the neck between them has grown. */
  private linkAfter(parcel: number) {
    return isLast(parcel) ? this.neck[dotOf(parcel)]! : 1;
  }

  step(dt: number) {
    const before = this.time;
    this.time += dt;
    const spinning = clamp((this.time - 0.7) / 3.9);
    const aim = (SETTINGS.spin * smooth(0, 1, spinning) * Math.PI) / 4;
    const turnForce = (aim - this.turn) * 26 - this.turnRate * 8.2;
    this.turnRate += turnForce * dt;
    this.turn += this.turnRate * dt;

    HOME.forEach((_, dot) => {
      const opens = this.opensAt[dot]!;
      this.opening[dot] =
        this.time < this.closesAt[dot]!
          ? smooth(opens, opens + lerp(1.5, 0.8, force), this.time)
          : 0;
    });
    const opening = this.opening.reduce((sum, value) => sum + value, 0) / 8;
    this.spread += (opening - this.spread) * (1 - Math.exp(-dt * 5));

    this.pushParcels(turnForce);
    this.pullNeighbours();
    for (let parcel = 0; parcel < PARCELS; parcel++) {
      this.alongRate[parcel]! += this.alongForce[parcel]! * dt;
      this.outRate[parcel]! += this.outForce[parcel]! * dt;
      this.along[parcel]! += this.alongRate[parcel]! * dt;
      this.out[parcel] = clamp(this.out[parcel]! + this.outRate[parcel]! * dt, -5, 5);
    }
    this.conserveVolume(dt);
    this.updateJoints(dt);

    let leanX = 0;
    let leanY = 0;
    for (let parcel = 0; parcel < PARCELS; parcel += 3) {
      const angle = homeAngle(dotOf(parcel)) + this.turn;
      leanX += this.out[parcel]! * Math.cos(angle);
      leanY += this.out[parcel]! * Math.sin(angle);
    }
    const sag = lerp(8, 46, force) * this.joined * 0.25;
    this.centre.spring(0, 0, 6, dt, leanX * 2.2, leanY * 2.2 + sag);
    if (before < this.opensAt[0]! && this.time >= this.opensAt[0]!) this.centre.kick(this.turn, 5);
  }

  /** What acts on each parcel by itself: its place in the strand, gravity, spin and slosh. */
  private pushParcels(turnForce: number) {
    const drag = lerp(0.7, 5, viscosity);
    const gravity = lerp(8, 46, force) * this.joined;
    const slosh = SETTINGS.wobble * this.joined;
    const { time: t, tilt } = this;
    for (let parcel = 0; parcel < PARCELS; parcel++) {
      const dot = dotOf(parcel);
      const open = this.isOpen(dot);
      const spread = open ? this.opening[dot]! * (1 - 0.2 * smooth(3, this.closesAt[dot]!, t)) : 0;
      const place = ((parcel % PER_DOT) - (PER_DOT - 1) / 2) * SPACING * spread;
      const angle = homeAngle(dot) + this.turn + this.along[parcel]! / RING;
      this.alongForce[parcel] =
        (place - this.along[parcel]!) * (open ? 3 : 15) -
        this.alongRate[parcel]! * (drag + (open ? 0 : 3.4)) +
        gravity * Math.cos(angle) -
        turnForce * RING * 0.03 * this.joined +
        slosh * (46 * Math.sin(2 * angle - t * 2.2 + tilt) + 60 * Math.sin(3 * angle + t * 2.9));
      this.outForce[parcel] =
        -this.out[parcel]! * (open ? 9 : 42) -
        this.outRate[parcel]! * (drag * 0.9 + (open ? 0 : 3)) +
        gravity * 0.55 * Math.sin(angle) +
        this.turnRate ** 2 * lerp(0.8, 5, force) +
        slosh *
          (22 * Math.sin(2 * angle + t * 1.9 + tilt) +
            13 * Math.sin(3 * angle - t * 2.6) * Math.sin(t * 1.3 + tilt) +
            9 * Math.sin(5 * angle + t * 3.1));
    }
  }

  /** Pressure and surface tension between neighbouring parcels, across joints that hold. */
  private pullNeighbours() {
    const stiffness = lerp(70, 330, force);
    const friction = lerp(2.5, 34, viscosity);
    const surface = lerp(60, 190, tension);
    for (let parcel = 0; parcel < PARCELS; parcel++) {
      const dot = dotOf(parcel);
      const after = next(parcel);
      const last = isLast(parcel);
      const outForce =
        (this.out[after]! - this.out[parcel]!) * surface +
        (this.outRate[after]! - this.outRate[parcel]!) * friction;
      let weight = 1;
      if (last && !this.tied[dot]) {
        // Ends line up with each other before they touch.
        weight = 0.8 * Math.min(this.opening[dot]!, this.opening[(dot + 1) % 8]!);
      } else {
        if (last) weight = 0.45 * (1 - this.drained(dot));
        const open = this.isOpen(dot);
        let stretch = this.gapAfter(parcel);
        stretch -= last ? SPACING : open ? SPACING * this.opening[dot]! : 0;
        if (open && stretch < -0.35 * SPACING) stretch += (stretch + 0.35 * SPACING) * 2.5;
        const alongForce =
          (stretch * stiffness + (this.alongRate[after]! - this.alongRate[parcel]!) * friction) *
          weight;
        this.alongForce[parcel]! += alongForce;
        this.alongForce[after]! -= alongForce;
      }
      this.outForce[parcel]! += outForce * weight;
      this.outForce[after]! -= outForce * weight;
    }
  }

  private conserveVolume(dt: number) {
    for (let parcel = 0; parcel < PARCELS; parcel++) {
      const before = this.linkAfter(previous(parcel));
      const after = this.linkAfter(parcel);
      const gap =
        (before * Math.abs(this.gapAfter(previous(parcel))) +
          after * Math.abs(this.gapAfter(parcel))) /
        (before + after);
      // Radius of a strand this long that still holds one dot's area.
      const length = 2 * PER_DOT * gap;
      const radius = (Math.sqrt(length ** 2 + (TAU * RING_DOT) ** 2) - length) / TAU;
      this.thickness[parcel]! += (radius - this.thickness[parcel]!) * (1 - Math.exp(-dt * 22));
    }
  }

  private updateJoints(dt: number) {
    let count = 0;
    HOME.forEach((_, dot) => {
      const end = dot * PER_DOT + PER_DOT - 1;
      const start = next(end);
      const gap = this.gapAfter(end);
      if (!this.tied[dot]) {
        this.neck[dot] = 0;
        const touching = gap - this.thickness[end]! - this.thickness[start]! < 0.35;
        if (touching && this.isOpen(dot)) this.tied[dot] = true;
        return;
      }
      const relaxed = SPACING * 1.7;
      const longest = relaxed + (1.6 + 4.5 * viscosity) * (1 - this.drained(dot)) + 0.01;
      const target = clamp(1 - (gap - relaxed) / (longest - relaxed));
      const neck = this.neck[dot]!;
      this.neck[dot] = neck + (target - neck) * (1 - Math.exp(-dt * (target < neck ? 30 : 8)));
      if (gap <= longest) {
        count++;
        return;
      }
      this.tied[dot] = false;
      this.alongRate[end]! -= 9;
      this.alongRate[start]! += 9;
      this.centre.kick(this.turn + (dot * Math.PI) / 4, 1.2);
    });
    this.joined += (count / 8 - this.joined) * (1 - Math.exp(-dt * 3.5));
  }

  private smoothedThickness() {
    const breaking = smooth(3, 3.5, this.time);
    let thickness = this.thickness;
    for (let pass = 0; pass < 5; pass++) {
      const from = thickness;
      thickness = from.map(
        (value, parcel) =>
          value +
          (this.linkAfter(previous(parcel)) * (from[previous(parcel)]! - value) +
            this.linkAfter(parcel) * (from[next(parcel)]! - value)) /
            4,
      );
    }
    // The shoulders of a breaking neck drain into it.
    return thickness.map((value, parcel) => {
      const place = parcel % PER_DOT;
      const joint = place < PER_DOT / 2 ? (dotOf(parcel) + 7) % 8 : dotOf(parcel);
      const fromJoint = Math.min(place, PER_DOT - 1 - place);
      const share = this.tied[joint] ? ([1, 0.4][fromJoint] ?? 0) : 0;
      return value * (1 - 0.45 * share * (1 - this.neck[joint]!) * breaking);
    });
  }

  draw(shapes: Shapes) {
    // The centre lends the ring some of its water.
    shapes.drop(this.centre, CENTRE_DOT * (1 - 0.13 * this.spread));

    const thickness = this.smoothedThickness();
    const fill = 1 + 0.3 * this.spread;
    const breaking = smooth(3, 3.5, this.time);
    // While the dots are still apart they swell each other exactly as drops do.
    const apart = 0.4 * (1 - smooth(0, 0.6, this.spread));
    const x = new Float32Array(PARCELS);
    const y = new Float32Array(PARCELS);
    for (let parcel = 0; parcel < PARCELS; parcel++) {
      const dot = dotOf(parcel);
      const radius = lerp(homeRadius(dot), RING, this.spread) + this.out[parcel]!;
      const angle = homeAngle(dot) + this.turn + this.along[parcel]! / RING;
      x[parcel] = Math.cos(angle) * radius;
      y[parcel] = Math.sin(angle) * radius;
    }

    for (let parcel = 0; parcel < PARCELS; parcel++) {
      const dot = dotOf(parcel);
      const joint = isLast(parcel);
      if (joint && !this.tied[dot]) continue;
      const neck = this.neck[dot]!;
      const pinch = lerp((1 - neck) ** 3, 1 - neck, breaking);
      const point = (t: number): readonly [number, number, number] => {
        const narrowing = joint ? 1 - pinch * (4 * t * (1 - t)) ** 0.6 : 1;
        return [
          this.curve(x, parcel, t, false),
          this.curve(y, parcel, t, false),
          this.curve(thickness, parcel, t, true) * fill * narrowing,
        ];
      };
      const nearJoint = parcel % PER_DOT < PER_DOT / 2 - 1 ? (dot + 7) % 8 : dot;
      const loose = 1 - this.neck[nearJoint]! ** 1.3;
      const pieces = joint ? 6 : 2;
      let from = point(0);
      for (let piece = 1; piece <= pieces; piece++) {
        const to = point(piece / pieces);
        shapes.link(from, to, joint ? 3 : 1 + (dot % 2) + apart, loose);
        from = to;
      }
    }
  }

  /** Cubic B-spline from a parcel to the next. Past a loose end it mirrors, so the tip stays put. */
  private curve(values: Float32Array, parcel: number, t: number, flat: boolean) {
    const after = next(parcel);
    const b = values[parcel]!;
    const c = values[after]!;
    const a = lerp(
      flat ? b : 2 * b - c,
      values[previous(parcel)]!,
      this.linkAfter(previous(parcel)),
    );
    const d = lerp(flat ? c : 2 * c - b, values[next(after)]!, this.linkAfter(after));
    const s = 1 - t;
    return (
      (s ** 3 * a +
        (3 * t ** 3 - 6 * t ** 2 + 4) * b +
        (3 * s ** 3 - 6 * s ** 2 + 4) * c +
        t ** 3 * d) /
      6
    );
  }

  release(): Drops {
    const eighths = Math.round(this.turn / (Math.PI / 4));
    const mean = (values: Float32Array, dot: number) =>
      values.subarray(dot * PER_DOT, (dot + 1) * PER_DOT).reduce((sum, value) => sum + value, 0) /
      PER_DOT;
    const ring = HOME.map((_, home) => {
      const dot = (((home - eighths) % 8) + 8) % 8;
      const angle = homeAngle(dot) + this.turn + mean(this.along, dot) / RING;
      const radius = lerp(homeRadius(dot), RING, this.spread) + mean(this.out, dot);
      const alongRate = mean(this.alongRate, dot) + this.turnRate * RING;
      const outRate = mean(this.outRate, dot);
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const drop = new Drop(cos * radius, sin * radius, RING_DOT);
      drop.vx = cos * outRate - sin * alongRate;
      drop.vy = sin * outRate + cos * alongRate;
      return drop;
    });
    return { ring, centre: this.centre };
  }
}

const PARTS = [Gather, Relay, Bead];

export class LiquidMarkSimulation {
  private drops: Drops = {
    ring: HOME.map(([x, y]) => new Drop(x, y, RING_DOT)),
    centre: new Drop(0, 0, CENTRE_DOT),
  };
  private index = 0;
  private part: Part | null = new Gather(this.drops);
  private rested = 0;
  private unspent = 0;

  advance(seconds: number) {
    this.unspent += seconds * SETTINGS.speed;
    while (this.unspent >= STEP) {
      this.unspent -= STEP;
      this.step(STEP);
    }
  }

  private step(dt: number) {
    const { ring, centre } = this.drops;
    // Surfaces go quiet before a handover, so the next part starts from the plain logo.
    if (!this.part || this.part.remaining < 1.2) {
      for (const drop of [...ring, centre]) drop.idle = 1;
    }
    if (this.part) {
      this.part.step(dt);
      if (this.part.remaining > 0) return;
      this.drops = this.part.release();
      this.part = null;
      this.rested = 0;
      return;
    }
    ring.forEach((drop, i) => drop.spring(HOME[i]![0], HOME[i]![1], 7, dt));
    centre.spring(0, 0, 7, dt);
    this.rested += dt;
    if (this.rested < SETTINGS.pause * SETTINGS.speed) return;
    this.index = (this.index + 1) % PARTS.length;
    this.part = new PARTS[this.index]!(this.drops);
  }

  draw(shapes: Shapes) {
    shapes.count = 0;
    if (this.part) return this.part.draw(shapes);
    shapes.drop(this.drops.centre, CENTRE_DOT);
    for (const drop of this.drops.ring) shapes.drop(drop, RING_DOT);
  }
}

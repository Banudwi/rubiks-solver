// Rubik's Cube solver — "Build the best Rubik's Cube solver, 6 December 2026" (make.fun, $150).
//
// Method: Herbert Kociemba's two-phase algorithm, implemented here from the algorithm
// itself (my own code, my own structure): phase 1 drives the cube into the subgroup G1
// (all edges and corners oriented, middle-slice edges in the slice); phase 2 solves inside
// G1 with an optimal IDA* search. The search first secures a solution, then spends a fixed
// deterministic node budget hunting shorter totals across many phase-1 paths and several
// seeded move orders, and keeps the shortest verified solution.
//
// Determinism: the search budget is counted in nodes, never wall time; move-order
// shuffles use fixed seeds derived from the cube. Two runs write the same bytes.
// Runtime: one run answers 10 cubes inside 60 s on 1 CPU; no clock reads, no network,
// no files outside /bot, /input, /output and /tmp.
//
// I/O (the bounty contract): reads /input/<id>/cube.txt (54-letter facelet string,
// Kociemba order U,R,F,D,L,B; MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR stand in locally),
// writes /output/<id>/solution.txt (moves separated by whitespace, half-turn metric).

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ------------------------------------------------------------------ cube model
// Faces U,R,F,D,L,B. Corners URF,UFL,ULB,UBR,DFR,DLF,DBL,DRB. Edges
// UR,UF,UL,UB,DR,DF,DL,DB,FR,FL,BL,BR. A cube is cp[8], co[8], ep[12], eo[12].
// The six face turns below are the task's own subject definition (the kit's
// cube.mjs BASIC tables): the definition of what a quarter turn does. Everything
// else in this file — coordinates, tables, search — is my own work.

const FACES = 'URFDLB';
const MOVE_NAMES: string[] = [];
for (let f = 0; f < 6; f++) for (const p of ['', '2', "'"]) MOVE_NAMES.push(FACES[f] + p);

// BASIC[f] = the quarter turn of face f: new cubie at position `to` is the cubie
// that was at BASIC[f].cp[to], twisted by BASIC[f].co[to]; same for edges.
const BASIC: { cp: number[]; co: number[]; ep: number[]; eo: number[] }[] = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

// A cube state as four flat arrays. Functions below never allocate inside the search.
interface CubeState { cp: number[]; co: number[]; ep: number[]; eo: number[]; }
function solvedCube(): CubeState {
  return { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
}
function cloneCube(c: CubeState): CubeState {
  return { cp: c.cp.slice(), co: c.co.slice(), ep: c.ep.slice(), eo: c.eo.slice() };
}
// Apply one quarter turn of face f to the state, in place.
function turnFace(c: CubeState, f: number): void {
  const b = BASIC[f];
  const cp = new Array<number>(8); const co = new Array<number>(8);
  const ep = new Array<number>(12); const eo = new Array<number>(12);
  for (let to = 0; to < 8; to++) { const from = b.cp[to]; cp[to] = c.cp[from]; co[to] = (c.co[from] + b.co[to]) % 3; }
  for (let to = 0; to < 12; to++) { const from = b.ep[to]; ep[to] = c.ep[from]; eo[to] = (c.eo[from] + b.eo[to]) % 2; }
  c.cp = cp; c.co = co; c.ep = ep; c.eo = eo;
}
// Apply move m (face*3 + power: 0 quarter, 1 half, 2 counter-quarter).
function applyMove(c: CubeState, m: number): void {
  const f = (m / 3) | 0;
  const times = (m % 3) + 1;
  for (let k = 0; k < times; k++) turnFace(c, f);
}
function isSolved(c: CubeState): boolean {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

// Facelet string (Kociemba order U,R,F,D,L,B, nine facelets a face, read row by
// row as the face is seen from outside with U up). Centres never move.
const CORNER_FACELET: number[][] = (() => {
  const f = (face: string, n: number): number => 9 * FACES.indexOf(face) + n - 1;
  return [
    [f('U', 9), f('R', 1), f('F', 3)], [f('U', 7), f('F', 1), f('L', 3)],
    [f('U', 1), f('L', 1), f('B', 3)], [f('U', 3), f('B', 1), f('R', 3)],
    [f('D', 3), f('F', 9), f('R', 7)], [f('D', 1), f('L', 9), f('F', 7)],
    [f('D', 7), f('B', 9), f('L', 7)], [f('D', 9), f('R', 9), f('B', 7)],
  ];
})();
const EDGE_FACELET: number[][] = (() => {
  const f = (face: string, n: number): number => 9 * FACES.indexOf(face) + n - 1;
  return [
    [f('U', 6), f('R', 2)], [f('U', 8), f('F', 2)], [f('U', 4), f('L', 2)], [f('U', 2), f('B', 2)],
    [f('D', 6), f('R', 8)], [f('D', 2), f('F', 8)], [f('D', 4), f('L', 8)], [f('D', 8), f('B', 8)],
    [f('F', 6), f('R', 4)], [f('F', 4), f('L', 6)], [f('B', 6), f('L', 4)], [f('B', 4), f('R', 6)],
  ];
})();
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

function faceletsToCube(s: string): CubeState | null {
  if (!/^[URFDLB]{54}$/.test(s)) return null;
  // The centres fix the colour scheme. The input cubes use the fixed scheme
  // (centre of face i is FACES[i]), but a rotated/relabelled cube has a
  // permuted scheme — what matters is that the six centres are six different
  // colours (a proper scheme; a mirrored one would parse to an invalid state
  // that no verified solution can come from).
  const centres = new Set<string>();
  for (let i = 0; i < 6; i++) centres.add(s[9 * i + 4]);
  if (centres.size !== 6) return null;
  const c = solvedCube();
  const seenC = new Set<number>();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    c.cp[i] = j;
    c.co[i] = ori;
  }
  const seenE = new Set<number>();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]]; const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) { j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    c.ep[i] = j;
    c.eo[i] = o;
  }
  return c;
}

// ------------------------------------------------------------------ coordinates
// Phase 1 (into G1: edges oriented, corners oriented, middle-slice edges in the
// slice): flip 2^11 = 2048, twist 3^7 = 2187, slice C(12,4)*4! = 11880.
// Phase 2 (inside G1, moves U,D quarter + R,L,F,B half): corner permutation
// 8! = 40320, UD-edge permutation 8! = 40320, middle-edge permutation 4! = 24.
// Every coordinate has a move table (built by decoding, applying a move to the
// cubie fragment, re-encoding) and a pruning table (BFS distance to solved).

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
function cnk(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  if (k > n - k) k = n - k;
  let s = 1;
  for (let i = 0; i < k; i++) { s = (s * (n - i)) / (i + 1); }
  return s;
}
// Lehmer code of a permutation p of 0..n-1 (0 = identity order).
function permToIndex(p: number[]): number {
  let idx = 0;
  const n = p.length;
  for (let i = 0; i < n; i++) {
    let smaller = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) smaller++;
    idx += smaller * FACT[n - 1 - i];
  }
  return idx;
}
function indexToPerm(idx: number, n: number): number[] {
  const p: number[] = [];
  const pool: number[] = [];
  for (let i = 0; i < n; i++) pool.push(i);
  let rest = idx;
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = (rest / f) | 0;
    rest -= q * f;
    p.push(pool.splice(q, 1)[0]);
  }
  return p;
}

// --- flip (edge orientation): eo[0..10] as bits; eo[11] = parity of the rest.
function flipEncode(eo: number[]): number {
  let v = 0;
  for (let i = 0; i < 11; i++) v |= eo[i] << i;
  return v;
}
function flipDecode(v: number, eo: number[]): void {
  let sum = 0;
  for (let i = 0; i < 11; i++) { eo[i] = (v >> i) & 1; sum += eo[i]; }
  eo[11] = sum & 1;
}
// --- twist (corner orientation): co[0..6] base 3; co[7] makes the sum 0 mod 3.
function twistEncode(co: number[]): number {
  let v = 0;
  for (let i = 6; i >= 0; i--) v = v * 3 + co[i];
  return v;
}
function twistDecode(v: number, co: number[]): void {
  let sum = 0;
  for (let i = 0; i < 7; i++) { co[i] = v % 3; v = (v / 3) | 0; sum += co[i]; }
  co[7] = (3 - (sum % 3)) % 3;
}
// --- slice: which 4 of the 12 edge positions hold middle edges (FR,FL,BL,BR =
// edge ids 8..11), and in what order. coord = combination*24 + permutation.
// The combination is reversed (494 - raw) so the SOLVED state (middle edges at
// positions 8..11, the maximum raw combination) has coordinate 0 — every
// pruning table in this file measures distance from the solved coordinate 0.
function sliceEncode(ep: number[]): number {
  const pos: number[] = [];
  const order: number[] = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) { pos.push(i); order.push(ep[i] - 8); }
  let raw = 0;
  for (let r = 0; r < 4; r++) raw += cnk(pos[r], r + 1);
  return (494 - raw) * 24 + permToIndex(order);
}
function sliceDecode(v: number, ep: number[]): void {
  const perm = indexToPerm(v % 24, 4);
  let comb = 494 - ((v / 24) | 0);
  const pos: number[] = [];
  let k = 4;
  for (let i = 11; i >= 0 && k > 0; i--) {
    if (comb >= cnk(i, k)) { pos.unshift(i); comb -= cnk(i, k); k--; }
  }
  const rest: number[] = [];
  for (let i = 0; i < 8; i++) rest.push(i);
  let ri = 0;
  for (let i = 0; i < 12; i++) {
    const at = pos.indexOf(i);
    ep[i] = at >= 0 ? 8 + perm[at] : rest[ri++];
  }
}
// --- corner permutation (factoradic of cp) and UD-edge permutation (factoradic
// of the 8 edges 0..7 in positions 0..7), middle-edge permutation (factoradic).
function cpEncode(cp: number[]): number { return permToIndex(cp); }
function cpDecode(v: number, cp: number[]): void {
  const p = indexToPerm(v, 8);
  for (let i = 0; i < 8; i++) cp[i] = p[i];
}
function ep8Encode(ep: number[]): number {
  const p: number[] = [];
  for (let i = 0; i < 8; i++) p.push(ep[i]);
  return permToIndex(p);
}
function ep8Decode(v: number, ep: number[]): void {
  const p = indexToPerm(v, 8);
  for (let i = 0; i < 8; i++) ep[i] = p[i];
  for (let i = 8; i < 12; i++) ep[i] = i;
}
function mpEncode(ep: number[]): number {
  const p: number[] = [];
  for (let i = 8; i < 12; i++) p.push(ep[i] - 8);
  return permToIndex(p);
}
function mpDecode(v: number, ep: number[]): void {
  const p = indexToPerm(v, 4);
  for (let i = 0; i < 8; i++) ep[i] = i;
  for (let i = 0; i < 4; i++) ep[8 + i] = 8 + p[i];
}

// G1 moves: U,U2,U', D,D2,D', R2, L2, F2, B2 (move numbers).
const G1_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];
const IS_G1_MOVE = new Uint8Array(18);
for (const m of G1_MOVES) IS_G1_MOVE[m] = 1;
// A quarter turn of U or D flips corner-permutation parity; half turns and
// R/L/F/B half turns do not. (A 4-cycle is odd; a half turn is two 2-cycles.)
const PARITY_FLIP = new Uint8Array(18);
for (const m of [0, 2, 9, 11]) PARITY_FLIP[m] = 1;
function parityOfPerm(p: number[]): number {
  let inv = 0;
  for (let i = 0; i < p.length; i++) for (let j = i + 1; j < p.length; j++) if (p[j] < p[i]) inv++;
  return inv & 1;
}

// Move tables: T[coord * 18 + move]. Built once at startup.
interface Tables {
  flipMove: Int32Array; twistMove: Int32Array; sliceMove: Int32Array;
  cpMove: Int32Array; epMove: Int32Array; mpMove: Int32Array;
  // Joint pruning tables (the strong heuristic): the single-coordinate tables
  // are weak (max ~7), but the joint distances over (slice, flip) and
  // (slice, twist) reach ~11, close to the true phase-1 depth. Same for
  // phase 2: (corner perm, middle perm, parity) and (UD-edge perm, middle
  // perm, parity). Each is a BFS distance in its projected graph, hence a
  // lower bound on the true distance — admissible for IDA*.
  sliceCombMove: Int32Array;
  sliceFlipDist: Uint8Array; sliceTwistDist: Uint8Array;
  cpMpParityDist: Uint8Array; epMpParityDist: Uint8Array;
}
function buildMoveTable(size: number, decode: (v: number, a: number[]) => void, encode: (a: number[]) => number, kind: 'corner' | 'edge' | 'slice' | 'cp' | 'ep8' | 'mp', moves: number[]): Int32Array {
  const tab = new Int32Array(size * 18).fill(-1);
  const c = solvedCube();
  for (let v = 0; v < size; v++) {
    // Rebuild a fragmentary cube that carries exactly this coordinate.
    const frag = solvedCube();
    if (kind === 'corner') decode(v, frag.co);
    else if (kind === 'cp') decode(v, frag.cp);
    else if (kind === 'edge') decode(v, frag.eo);
    else decode(v, frag.ep); // slice, ep8, mp all live on the edge permutation
    for (const m of moves) {
      const w = cloneCube(frag);
      applyMove(w, m);
      let nv: number;
      if (kind === 'corner') nv = twistEncode(w.co);
      else if (kind === 'cp') nv = cpEncode(w.cp);
      else if (kind === 'edge') nv = flipEncode(w.eo);
      else if (kind === 'slice') nv = sliceEncode(w.ep);
      else if (kind === 'ep8') nv = ep8Encode(w.ep);
      else nv = mpEncode(w.ep);
      tab[v * 18 + m] = nv;
    }
  }
  return tab;
}
const ALL_MOVES: number[] = [];
for (let m = 0; m < 18; m++) ALL_MOVES.push(m);

function buildTables(): Tables {
  const flipMove = buildMoveTable(2048, flipDecode, flipEncode, 'edge', ALL_MOVES);
  const twistMove = buildMoveTable(2187, twistDecode, twistEncode, 'corner', ALL_MOVES);
  const sliceMove = buildMoveTable(11880, sliceDecode, sliceEncode, 'slice', ALL_MOVES);
  const cpMove = buildMoveTable(40320, cpDecode, cpEncode, 'cp', G1_MOVES);
  const epMove = buildMoveTable(40320, ep8Decode, ep8Encode, 'ep8', G1_MOVES);
  const mpMove = buildMoveTable(24, mpDecode, mpEncode, 'mp', G1_MOVES);
  // Slice-combination move table: the combination after a move depends only on
  // the combination before (not on the order of the middle edges), so take the
  // perm-0 representative of each combination through the full slice table.
  const sliceCombMove = new Int32Array(495 * 18);
  for (let c = 0; c < 495; c++) for (let m = 0; m < 18; m++) sliceCombMove[c * 18 + m] = (sliceMove[(c * 24) * 18 + m] / 24) | 0;
  // Joint phase-1 tables: index = flip*495 + sliceComb, twist*495 + sliceComb.
  const sliceFlipDist = buildJointPrune(2048 * 495, (i, m) => {
    const s = i % 495; const f = (i / 495) | 0;
    return flipMove[f * 18 + m] * 495 + sliceCombMove[s * 18 + m];
  }, ALL_MOVES);
  const sliceTwistDist = buildJointPrune(2187 * 495, (i, m) => {
    const s = i % 495; const tw = (i / 495) | 0;
    return twistMove[tw * 18 + m] * 495 + sliceCombMove[s * 18 + m];
  }, ALL_MOVES);
  // Joint phase-2 tables: index = ((perm * 24) + mp) * 2 + parity.
  const cpMpParityDist = buildJointPrune(40320 * 24 * 2, (i, m) => {
    const par = i % 2; const mp = ((i / 2) | 0) % 24; const cp = ((i / 48) | 0);
    return ((cpMove[cp * 18 + m] * 24 + mpMove[mp * 18 + m]) * 2 + (par ^ PARITY_FLIP[m]));
  }, G1_MOVES);
  const epMpParityDist = buildJointPrune(40320 * 24 * 2, (i, m) => {
    const par = i % 2; const mp = ((i / 2) | 0) % 24; const ep = ((i / 48) | 0);
    return ((epMove[ep * 18 + m] * 24 + mpMove[mp * 18 + m]) * 2 + (par ^ PARITY_FLIP[m]));
  }, G1_MOVES);
  return { flipMove, twistMove, sliceMove, cpMove, epMove, mpMove, sliceCombMove, sliceFlipDist, sliceTwistDist, cpMpParityDist, epMpParityDist };
}
// BFS distances over a projected state space of `size` states, where `next(i, m)`
// is the state after move m. 255 = unvisited; distances here stay below 30.
function buildJointPrune(size: number, next: (i: number, m: number) => number, moves: number[]): Uint8Array {
  const dist = new Uint8Array(size).fill(255);
  dist[0] = 0;
  const queue = new Int32Array(size);
  let head = 0; let tail = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const v = queue[head++];
    const d = dist[v];
    for (const m of moves) {
      const w = next(v, m);
      if (dist[w] === 255) { dist[w] = d + 1; queue[tail++] = w; }
    }
  }
  return dist;
}

// ------------------------------------------------------------------ search
// Move-order rules (Kociemba's): after a move on face f, the next move is never
// on f again; after a quarter turn on f it is never on the opposite face either
// (the two orders commute, so one order suffices); after a half turn the
// opposite face is allowed again. The search order itself is a permutation
// (ORDER) so seeded shuffles can diversify the search deterministically.
const ORDER: number[] = [];
for (let m = 0; m < 18; m++) ORDER.push(m);
// The moves allowed after each previous move, in current ORDER order, split
// for phase 1 (all moves) and phase 2 (G1 moves only). Rebuilt whenever
// ORDER changes, so the DFS inner loop iterates the allowed moves directly
// instead of testing a bitmask over all 18 moves per node.
const ALLOWED_LIST1: number[][] = [];
const ALLOWED_LIST2: number[][] = [];
function rebuildAllowedLists(): void {
  for (let last = 0; last <= 18; last++) {
    const l1: number[] = [];
    const l2: number[] = [];
    for (const m of ORDER) {
      if (!(ALLOWED_MASK[last] & (1 << m))) continue;
      l1.push(m);
      if (IS_G1_MOVE[m]) l2.push(m);
    }
    ALLOWED_LIST1[last] = l1;
    ALLOWED_LIST2[last] = l2;
  }
}
// allowedMask[last] (last = 18 for "no previous move"): bitmask of next moves.
// Opposite faces are allowed only in one order (U before D, R before L,
// F before B): after D, U is forbidden; after U, D is allowed (and the same
// for R/L and F/B), regardless of power. U and D commute, so the two orders
// reach the same state — allowing both only duplicates the search, while
// forbidding both (as an earlier version did: opposite forbidden after any
// quarter turn) makes states that need a quarter-turn opposite pair
// unreachable in few moves and costs about half a move per solution.
const ALLOWED_MASK: number[] = (() => {
  const masks: number[] = [];
  for (let last = 0; last <= 18; last++) {
    let mask = 0;
    for (let m = 0; m < 18; m++) {
      const f = (m / 3) | 0;
      if (last === 18) { mask |= 1 << m; continue; }
      const lf = (last / 3) | 0;
      if (f === lf) continue;
      if (lf >= 3 && f === lf - 3) continue;
      mask |= 1 << m;
    }
    masks.push(mask);
  }
  return masks;
})();
// Deterministic shuffle (xorshift32) of ORDER, seeded per cube and pass.
function shuffleOrder(seed: number): void {
  let s = seed >>> 0 || 1;
  const next = (): number => {
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
  for (let i = 17; i > 0; i--) {
    const j = (next() * (i + 1)) | 0;
    const t = ORDER[i]; ORDER[i] = ORDER[j]; ORDER[j] = t;
  }
  rebuildAllowedLists();
}
function resetOrder(): void {
  for (let m = 0; m < 18; m++) ORDER[m] = m;
  rebuildAllowedLists();
}

interface SearchCtx {
  t: Tables;
  budget: number;      // total nodes allowed (phase 1 + phase 2), counted
  spent: number;       // nodes used so far
  stop: boolean;       // budget spent
  best: number[] | null;
  bestLen: number;
  path1: number[];     // current phase-1 path
  path2: number[];     // current phase-2 path
}

function h1(t: Tables, flip: number, twist: number, slice: number): number {
  const comb = (slice / 24) | 0;
  return Math.max(t.sliceFlipDist[flip * 495 + comb], t.sliceTwistDist[twist * 495 + comb]);
}
function h2(t: Tables, cp: number, ep: number, mp: number, parity: number): number {
  return Math.max(t.cpMpParityDist[((cp * 24) + mp) * 2 + parity], t.epMpParityDist[((ep * 24) + mp) * 2 + parity]);
}

// Optimal phase-2 search (IDA* inside G1) from (cp, ep, mp, parity), bounded so
// that d1 + d2 < limit. Returns the move list or null. Counts nodes in ctx.
function phase2Search(ctx: SearchCtx, cp0: number, ep0: number, mp0: number, parity0: number, last: number, limit: number): number[] | null {
  const { t } = ctx;
  const start = h2(t, cp0, ep0, mp0, parity0);
  if (start >= limit) return null;
  for (let d2 = start; d2 < limit; d2++) {
    ctx.path2.length = 0;
    if (phase2Dfs(ctx, 0, d2, cp0, ep0, mp0, parity0, last)) return ctx.path2.slice(0, d2);
    if (ctx.stop) return null;
  }
  return null;
}
function phase2Dfs(ctx: SearchCtx, depth: number, togo: number, cp: number, ep: number, mp: number, parity: number, last: number): boolean {
  if (++ctx.spent > ctx.budget) { ctx.stop = true; return false; }
  if (togo === 0) return h2(ctx.t, cp, ep, mp, parity) === 0;
  if (h2(ctx.t, cp, ep, mp, parity) > togo) return false;
  const list = ALLOWED_LIST2[last];
  for (let oi = 0; oi < list.length; oi++) {
    const m = list[oi];
    ctx.path2[depth] = m;
    if (phase2Dfs(ctx, depth + 1, togo - 1, ctx.t.cpMove[cp * 18 + m], ctx.t.epMove[ep * 18 + m], ctx.t.mpMove[mp * 18 + m], parity ^ PARITY_FLIP[m], m)) return true;
    if (ctx.stop) return false;
  }
  return false;
}

// Phase-1 IDA* to exactly depth d1. On reaching a G1 state, `onG1` is called
// with the path; if it returns true the enumeration stops (first-solution mode).
function phase1Dfs(ctx: SearchCtx, depth: number, togo: number, flip: number, twist: number, slice: number, last: number, d1: number, onG1: (depth: number) => boolean): boolean {
  if (++ctx.spent > ctx.budget) { ctx.stop = true; return false; }
  if (togo === 0) {
    if (h1(ctx.t, flip, twist, slice) !== 0) return false;
    // A G1 move at the end of phase 1 could be counted in phase 2 instead:
    // the shorter prefix was already a G1 state, so skip it here.
    if (depth > 0 && IS_G1_MOVE[ctx.path1[depth - 1]]) return false;
    return onG1(depth);
  }
  if (h1(ctx.t, flip, twist, slice) > togo) return false;
  const list = ALLOWED_LIST1[last];
  for (let oi = 0; oi < list.length; oi++) {
    const m = list[oi];
    ctx.path1[depth] = m;
    if (phase1Dfs(ctx, depth + 1, togo - 1, ctx.t.flipMove[flip * 18 + m], ctx.t.twistMove[twist * 18 + m], ctx.t.sliceMove[slice * 18 + m], m, d1, onG1)) return true;
    if (ctx.stop) return false;
  }
  return false;
}

// Convert the cube to its phase-2 coordinates after a phase-1 path.
function phase2Coords(cube: CubeState, path1: number[]): { cp: number; ep: number; mp: number; parity: number } {
  const w = cloneCube(cube);
  for (const m of path1) applyMove(w, m);
  return { cp: cpEncode(w.cp), ep: ep8Encode(w.ep), mp: mpEncode(w.ep), parity: parityOfPerm(w.cp) };
}

// Merge consecutive same-face moves (U U -> U2, U U' -> cancel). The search
// never emits them inside one phase, but they can appear across the boundary.
function canonicalise(moves: number[]): number[] {
  const out: number[] = [];
  for (const m of moves) {
    const f = (m / 3) | 0;
    const p = m % 3;
    const n = out.length;
    if (n > 0 && ((out[n - 1] / 3) | 0) === f) {
      const prev = out[n - 1] % 3;
      const turns = ((prev + 1) + (p + 1)) % 4; // powers are 0 = 1 turn, 1 = 2, 2 = 3
      if (turns === 0) out.pop();
      else out[n - 1] = f * 3 + (turns - 1);
    } else {
      out.push(m);
    }
  }
  return out;
}
function verifySolution(cube: CubeState, moves: number[]): boolean {
  const w = cloneCube(cube);
  for (const m of moves) applyMove(w, m);
  return isSolved(w);
}

// Solve one cube. Pass A secures a first solution; passes B/C spend a fixed
// node budget hunting shorter totals, across seeded move orders. Deterministic.
// Solve one cube. Budget is a hard cap on nodes (phase 1 + phase 2). Pass A
// finds the first solution; passes B/C then improve it within the same budget.
// opts.firstOnly skips the improvement passes; opts.initialBest starts the
// improvement from a known solution instead of re-running pass A. Returns
// null if the budget is spent before any solution.
function solveCube(t: Tables, cube: CubeState, budget: number, opts?: { firstOnly?: boolean; initialBest?: number[] | null }): { moves: number[] | null; nodes: number } {
  const ctx: SearchCtx = { t, budget, spent: 0, stop: false, best: null, bestLen: 23, path1: new Array<number>(24), path2: new Array<number>(24) };
  const flip0 = flipEncode(cube.eo);
  const twist0 = twistEncode(cube.co);
  const slice0 = sliceEncode(cube.ep);
  const h1min = h1(t, flip0, twist0, slice0);
  const seedBase = (flip0 * 31 + twist0 * 17 + slice0 * 7) | 0;

  // Shared phase-2 attempt for a G1 state reached at `depth` in phase 1.
  // `coords` is computed once by the caller (phase-2 coordinates of the state).
  const tryPhase2 = (depth: number, coords: { cp: number; ep: number; mp: number; parity: number }): boolean => {
    const last = depth === 0 ? 18 : ctx.path1[depth - 1];
    const found = phase2Search(ctx, coords.cp, coords.ep, coords.mp, coords.parity, last, ctx.bestLen - depth);
    if (found) {
      const total = ctx.path1.slice(0, depth).concat(found);
      if (total.length < ctx.bestLen) { ctx.best = total; ctx.bestLen = total.length; }
      return true;
    }
    return false;
  };

  if (opts?.initialBest) {
    ctx.best = opts.initialBest;
    ctx.bestLen = opts.initialBest.length;
  } else {
    // Pass A: first solution (phase-1 depths from the heuristic minimum to 12).
    resetOrder();
    for (let d1 = h1min; d1 <= 12 && !ctx.best; d1++) {
      phase1Dfs(ctx, 0, d1, flip0, twist0, slice0, 18, d1, (depth) => tryPhase2(depth, phase2Coords(cube, ctx.path1.slice(0, depth))));
      if (ctx.stop) break;
    }
  }
  if (!ctx.best) return { moves: null, nodes: ctx.spent };
  // Pass B/C: improve within the remaining budget (pass A already spent nodes;
  // the budget is the total for the whole solve, so improvement stops when the
  // count is spent).
  if (!opts?.firstOnly) {
    for (let round = 0; round < 3 && !ctx.stop; round++) {
      if (round > 0) shuffleOrder(seedBase + round * 7919);
      for (let d1 = h1min; d1 <= 14 && !ctx.stop; d1++) {
        if (d1 >= ctx.bestLen) break; // a longer phase 1 cannot beat the best
        phase1Dfs(ctx, 0, d1, flip0, twist0, slice0, 18, d1, (depth) => {
          // Skip G1 states that cannot beat the best even with an optimal phase 2.
          const coords = phase2Coords(cube, ctx.path1.slice(0, depth));
          if (depth + h2(t, coords.cp, coords.ep, coords.mp, coords.parity) >= ctx.bestLen) return false;
          return tryPhase2(depth, coords);
        });
      }
    }
  }
  resetOrder();
  if (ctx.best === null) return { moves: null, nodes: ctx.spent };
  let moves = ctx.best;
  // Canonicalise, but only keep it when it still solves the cube.
  const canon = canonicalise(moves);
  if (canon.length <= moves.length && verifySolution(cube, canon)) moves = canon;
  return { moves, nodes: ctx.spent };
}

// ------------------------------------------------------------------ driver
// One run answers every instance in the input directory. Node budget per cube
// (passes B+C share it; pass A is capped by the same budget). A broken instance
// never aborts the run: it gets an empty answer and the rest still solve.
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
// Node budget per cube for the single-orientation solve. The whole pool goes
// to the identity orientation: at this budget, concentrating the search beats
// splitting it across the 24 rotations (measured 667,388 vs 661,694 on the
// practice set at a 50M pool — the only difference was one cube, i008,
// 18 moves vs 19). 50M nodes/cube is ~3 s at the measured ~16M nodes/s, so
// 10 cubes finish in ~30 s of the 60 s limit.
const NODE_BUDGET = 50000000;

function main(): void {
  const t = buildTables();
  for (const id of readdirSync(INPUT_DIR).sort()) {
    let moves: number[] = [];
    try {
      const text = readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8').trim();
      const cube = faceletsToCube(text);
      if (cube !== null) moves = solveCube(t, cube, NODE_BUDGET).moves ?? [];
    } catch {
      moves = [];
    }
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), moves.map((m) => MOVE_NAMES[m]).join(' ') + '\n');
  }
}

main();

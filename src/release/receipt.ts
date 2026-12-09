import { decisionId, type Desk, type Decision, type Evidence } from '../stage/desk.js';
import { measure, type Signal } from '../stage/meter.js';
import { readRequest, type ClipRequest } from '../stage/program.js';
import {
  canonical, contains, DeskError, fields, hex, integer, json, key, list, MAX_CLIP, record, sha, span,
} from '../value.js';
import { fromWave, MAX_WAVE_BYTES, toWave } from './wave.js';

export const MAX_RECEIPT_BYTES = 1024 * 1024;

/**
 * A relay claim turns an ordinary excerpt receipt into one link of a resumed
 * delivery. The origin request stays frozen inside every link, the ordinal
 * fixes the link's position in the handoff and `prior` pins the previous
 * link's receipt digest, so a claimed prefix can never be swapped afterwards.
 */
export interface RelayClaim {
  id: string;
  ordinal: number;
  prior: string | null;
  origin: ClipRequest;
}

export interface Receipt {
  version: 1;
  uid: string;
  program: string;
  rights: string;
  request: ClipRequest;
  verdict: string;
  take: {id: string; device: string; revision: number; capture: string};
  evidence: Evidence[];
  output: Signal;
  permissions: string[];
  waveform: {bytes: number; hash: string};
}

export interface ReceiptV2 extends Omit<Receipt, 'version'> {
  version: 2;
  relay: RelayClaim;
}

export type AnyReceipt = Receipt | ReceiptV2;

export interface Package {
  receipt: AnyReceipt;
  wav: Buffer;
}

function signal(raw: unknown): Signal {
  const value = record(raw, 'signal');
  fields(value, ['frames','peak','peakAt','rms','clipped','lastClipped','leadingQuiet','trailingQuiet'], 'signal');
  const frames = integer(value.frames, 'signal frames', 1, MAX_CLIP);
  const peak = integer(value.peak, 'peak', 0, 32768);
  const clipped = integer(value.clipped, 'clipped frames', 0, frames);
  const lastClipped = value.lastClipped === null ? null : integer(value.lastClipped, 'last clipped', 0, 959999);
  if ((lastClipped === null) !== (clipped === 0)) throw new DeskError('receipt', 'inconsistent clipping summary');
  return {
    frames,
    peak,
    peakAt: integer(value.peakAt, 'peak frame', 0, 959999),
    rms: integer(value.rms, 'rms', 0, peak),
    clipped,
    lastClipped,
    leadingQuiet: integer(value.leadingQuiet, 'leading quiet frames', 0, frames),
    trailingQuiet: integer(value.trailingQuiet, 'trailing quiet frames', 0, frames),
  };
}

function evidence(raw: unknown): Evidence {
  const value = record(raw, 'track evidence');
  fields(value, ['track', 'signal', 'proofs'], 'track evidence');
  if (value.track !== 'mic' && value.track !== 'bed') throw new DeskError('receipt', 'unknown evidence track');
  return {
    track: value.track,
    signal: signal(value.signal),
    proofs: list(value.proofs, 'block proofs', 1, 4096).map(rawProof => {
      const p = record(rawProof, 'block proof');
      fields(p, ['start', 'end', 'capture', 'block', 'ordinal'], 'block proof');
      return {
        ...span({start:p.start, end:p.end}, 'proof interval'),
        capture: hex(p.capture, 'proof capture'),
        block: hex(p.block, 'sample block'),
        ordinal: integer(p.ordinal, 'block ordinal', 0, 4095),
      };
    }),
  };
}

type ReceiptBody = Omit<Receipt, 'uid'> | Omit<ReceiptV2, 'uid'>;

function payload(decision: Decision, wav: Buffer): Omit<Receipt, 'uid' | 'version'> {
  if (!decision.accepted || !decision.capture || !decision.output) {
    throw new DeskError('receipt', 'a clip may only be delivered with an accepted decision');
  }
  return {
    program: decision.program,
    rights: decision.rights,
    request: decision.request,
    verdict: decisionId(decision),
    take: {id: decision.take, device: decision.device, revision: decision.revision, capture: decision.capture},
    evidence: decision.evidence,
    output: decision.output,
    permissions: decision.use.allowances,
    waveform: {bytes: wav.length, hash: sha(wav)},
  };
}

function relayClaim(raw: unknown): RelayClaim {
  const value = record(raw, 'relay claim');
  fields(value, ['id', 'ordinal', 'prior', 'origin'], 'relay claim');
  return {
    id: key(value.id, 'relay id'),
    ordinal: integer(value.ordinal, 'relay ordinal', 0, 4095),
    prior: value.prior === null ? null : hex(value.prior, 'prior receipt digest'),
    origin: readRequest(value.origin),
  };
}

function buildPackage(body: ReceiptBody): AnyReceipt {
  const receipt = {...body, uid: sha(canonical(body))} as AnyReceipt;
  if (Buffer.byteLength(canonical(receipt)) > MAX_RECEIPT_BYTES) {
    throw new DeskError('budget', 'proof record exceeds the receipt byte limit');
  }
  return receipt;
}

export function issue(desk: Desk, request: unknown): Package | {denied: Decision} {
  const {decision, samples} = desk.assess(request);
  if (!samples) return {denied: decision};
  const wav = toWave(samples);
  const receipt = buildPackage({version: 1, ...payload(decision, wav)});
  return {receipt, wav};
}

/**
 * Issue a single relay link. The segment window is always a sub-interval of
 * the frozen origin request; it must assess cleanly on its own (which rejects
 * any window touching a held span), and the claim pins its handoff position.
 */
export function issueRelay(
  desk: Desk,
  segment: unknown,
  claim: RelayClaim,
): Package | {denied: Decision} {
  const window = readRequest(segment);
  const origin = claim.origin;
  if (window.id !== claim.id ||
      window.cue !== origin.cue || window.sound !== origin.sound || window.outlet !== origin.outlet ||
      !contains(origin, window)) {
    throw new DeskError('input', 'relay segment must stay inside the frozen origin request');
  }
  const {decision, samples} = desk.assess(window);
  if (!samples) return {denied: decision};
  const wav = toWave(samples);
  const receipt = buildPackage({version: 2, relay: {...claim}, ...payload(decision, wav)});
  return {receipt, wav};
}

export function parseReceipt(bytes: Uint8Array): AnyReceipt {
  const raw = record(json(bytes, MAX_RECEIPT_BYTES, 'receipt'), 'receipt');
  if (raw.version !== 1 && raw.version !== 2) throw new DeskError('receipt', 'unsupported receipt version');
  fields(
    raw,
    raw.version === 2
      ? ['version','uid','program','rights','request','verdict','take','evidence','output','permissions','waveform','relay']
      : ['version','uid','program','rights','request','verdict','take','evidence','output','permissions','waveform'],
    'receipt',
  );
  const take = record(raw.take, 'receipt take');
  fields(take, ['id','device','revision','capture'], 'receipt take');
  const waveform = record(raw.waveform, 'waveform');
  fields(waveform, ['bytes','hash'], 'waveform');
  const uid = hex(raw.uid, 'receipt ID');
  const body: Omit<AnyReceipt, 'uid'> = {
    version: raw.version,
    program: hex(raw.program, 'program digest'),
    rights: hex(raw.rights, 'rights digest'),
    request: readRequest(raw.request),
    verdict: hex(raw.verdict, 'decision digest'),
    take: {
      id: key(take.id, 'take id'), device: key(take.device, 'device'),
      revision: integer(take.revision, 'revision', 1, 65535),
      capture: hex(take.capture, 'capture digest'),
    },
    evidence: list(raw.evidence, 'track evidence', 1, 2).map(evidence),
    output: signal(raw.output),
    permissions: list(raw.permissions, 'permissions', 1, 512).map(id => key(id, 'permission')),
    waveform: {
      bytes: integer(waveform.bytes, 'waveform size', 46, MAX_WAVE_BYTES),
      hash: hex(waveform.hash, 'waveform digest'),
    },
    ...(raw.version === 2 ? {relay: relayClaim(raw.relay)} : {}),
  } as Omit<AnyReceipt, 'uid'>;
  if (uid !== sha(canonical(body))) throw new DeskError('receipt', 'receipt digest mismatch');
  return {...body, uid} as AnyReceipt;
}

function verifyTrack(item: Evidence, receipt: AnyReceipt): void {
  const {request, take} = receipt;
  if (item.signal.frames !== request.end - request.start ||
      item.signal.peakAt < request.start || item.signal.peakAt >= request.end ||
      (item.signal.lastClipped !== null &&
        (item.signal.lastClipped < request.start || item.signal.lastClipped >= request.end))) {
    throw new DeskError('receipt', 'track summary does not match the requested interval');
  }
  let cursor = request.start;
  for (const piece of item.proofs) {
    if (piece.capture !== take.capture || piece.start !== cursor || piece.end > request.end) {
      throw new DeskError('receipt', 'track proofs do not describe consecutive samples of the declared take');
    }
    cursor = piece.end;
  }
  if (cursor !== request.end) throw new DeskError('receipt', 'track proofs leave an uncovered suffix');
}

export function inspectPackage(receiptBytes: Uint8Array, wav: Buffer): AnyReceipt {
  const receipt = parseReceipt(receiptBytes);
  if (wav.length !== receipt.waveform.bytes || sha(wav) !== receipt.waveform.hash) {
    throw new DeskError('receipt', 'waveform does not match the receipt');
  }
  const samples = fromWave(wav);
  if (receipt.request.end - receipt.request.start !== samples.length ||
      canonical(measure(samples, receipt.request.start)) !== canonical(receipt.output)) {
    throw new DeskError('receipt', 'waveform and declared output measurement disagree');
  }
  if (receipt.evidence[0]?.track !== 'mic' ||
      (receipt.evidence.length > 1 && receipt.evidence[1]?.track !== 'bed') ||
      (receipt.request.sound !== 'mic' && receipt.evidence.length !== 2)) {
    throw new DeskError('receipt', 'receipt does not cover the declared tracks');
  }
  for (const slice of receipt.evidence) verifyTrack(slice, receipt);
  if (receipt.version === 2) {
    const {origin, id} = receipt.relay;
    if (id !== origin.id || !contains(origin, receipt.request) ||
        receipt.request.cue !== origin.cue || receipt.request.sound !== origin.sound ||
        receipt.request.outlet !== origin.outlet) {
      throw new DeskError('receipt', 'relay link falls outside its frozen origin request');
    }
  }
  return receipt;
}

/**
 * Reproduce a package straight from the frozen sources. A version 1 receipt
 * must replay the identical full request. A version 2 relay link replays its
 * own segment against the current documents while the origin stays frozen in
 * the claim; an exact byte-for-byte match proves the old credential still
 * verifies and the claimed frames were never replaced.
 */
export function replayPackage(desk: Desk, original: AnyReceipt): Package {
  if (original.version === 1) {
    const replay = issue(desk, original.request);
    if ('denied' in replay) {
      throw new DeskError('receipt', 'frozen source evidence cannot reproduce the receipt');
    }
    return replay;
  }
  const replay = issueRelay(desk, original.request, original.relay);
  if ('denied' in replay) {
    throw new DeskError('receipt', 'frozen source evidence cannot reproduce the relay link');
  }
  return replay;
}

export function confirmSource(desk: Desk, receiptBytes: Uint8Array, wav: Buffer): AnyReceipt {
  const original = inspectPackage(receiptBytes, wav);
  if (original.version === 1 &&
      (original.program !== desk.programFingerprint || original.rights !== desk.rightsFingerprint)) {
    throw new DeskError('receipt', 'source documents do not match the receipt');
  }
  if (original.version === 2 && original.program !== desk.programFingerprint) {
    throw new DeskError('receipt', 'source documents do not match the receipt');
  }
  const replay = replayPackage(desk, original);
  if (original.version === 1 && replay.receipt.uid !== original.uid) {
    throw new DeskError('receipt', 'frozen source evidence cannot reproduce the receipt');
  }
  // A relay link stays verifiable even when the rights rulings have moved on:
  // its credential pins the frames, so reproduction must match sample for
  // sample, while the current receipt may carry a different rights digest.
  if (!replay.wav.equals(wav)) {
    throw new DeskError('receipt', 'frozen source evidence cannot reproduce the receipt');
  }
  return original;
}

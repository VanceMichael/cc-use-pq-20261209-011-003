import { takeSlice } from '../capture/inventory.js';
import type { Desk, Decision } from '../stage/desk.js';
import { locate, readRequest, tracksFor, type ClipRequest } from '../stage/program.js';
import { ruleOn } from '../stage/rights.js';
import {
  canonical, contains, DeskError, order, overlap, type Span,
} from '../value.js';
import { issueRelay, type AnyReceipt, type Package, type RelayClaim } from './receipt.js';

/**
 * A frame window that cannot currently leave the building, together with the
 * ruling or coverage reasons that closed it. Blockers describe the whole
 * origin request; planning clips them to whatever has not been delivered.
 */
export interface Blocker {
  start: number;
  end: number;
  reasons: string[];
}

interface Note {
  span: Span;
  reason: string;
}

function blockerSet(desk: Desk, request: ClipRequest): Blocker[] {
  const cue = locate(desk.program, request);
  const entry = desk.inventory.get(cue.take, cue.device, cue.revision);
  const notes: Note[] = [];
  const use = ruleOn(desk.rights, cue, request);
  for (const window of use.held) notes.push({span: window, reason: 'use-held'});
  for (const window of use.missing) notes.push({span: window, reason: 'use-uncovered'});
  for (const track of tracksFor(cue, request.sound)) {
    if (!entry) {
      notes.push({span: {start: request.start, end: request.end}, reason: track + '-gap'});
      continue;
    }
    const result = takeSlice(entry, track, request);
    if (!result.ok) {
      for (const window of result.gaps) notes.push({span: window, reason: track + '-gap'});
      for (const window of result.conflicts) notes.push({span: window, reason: track + '-overlap'});
    }
  }
  notes.sort((a, b) => order(a.span, b.span) || a.reason.localeCompare(b.reason));
  const merged: Blocker[] = [];
  for (const note of notes) {
    const last = merged.at(-1);
    if (last && note.span.start < last.end) {
      last.end = Math.max(last.end, note.span.end);
      if (!last.reasons.includes(note.reason)) last.reasons.push(note.reason);
    } else {
      merged.push({start: note.span.start, end: note.span.end, reasons: [note.reason]});
    }
  }
  return merged;
}

export interface RelayPlan {
  relay: string;
  origin: ClipRequest;
  /** First frame not yet covered by a delivered link. */
  cursor: number;
  /** Contiguous frames already handed over, always starting at the origin. */
  delivered: Span;
  links: number;
  /** The clean contiguous prefix that can be issued next, if any. */
  window: Span | null;
  /** Closed windows at or after the cursor, clipped to the remainder. */
  blockers: Blocker[];
  /** Verdict reasons for the next prefix (empty when it is releasable). */
  reasons: string[];
  status: 'ready' | 'blocked' | 'complete';
}

/**
 * Work out what a resumed delivery may take next. The cursor comes from the
 * verified chain of old credentials, never from caller input, so the editor
 * can always see where the previous handoff stopped.
 */
export function planRelay(desk: Desk, originRaw: unknown, chain: readonly AnyReceipt[] = []): RelayPlan {
  const origin = readRequest(originRaw);
  const verified = chain.length ? validateRelay(chain, origin) : null;
  const cursor = verified ? verified.cursor : origin.start;
  const delivered: Span = {start: origin.start, end: cursor};
  const remainder: Span = {start: cursor, end: origin.end};
  const blockers: Blocker[] = blockerSet(desk, origin)
    .filter(item => item.end > cursor)
    .flatMap(item => {
      const window = overlap(remainder, item);
      return window ? [{start: window.start, end: window.end, reasons: [...item.reasons]}] : [];
    });

  if (cursor >= origin.end) {
    return {
      relay: origin.id, origin, cursor, delivered,
      links: verified?.links.length ?? 0,
      window: null, blockers: [], reasons: [], status: 'complete',
    };
  }

  const boundary = blockers[0];
  const end = boundary ? Math.min(boundary.start, origin.end) : origin.end;
  if (end <= cursor) {
    return {
      relay: origin.id, origin, cursor, delivered,
      links: verified?.links.length ?? 0,
      window: null, blockers, reasons: boundary!.reasons, status: 'blocked',
    };
  }

  const window: Span = {start: cursor, end};
  const reasons = desk.assess({...origin, ...window}).decision.reasons;
  return {
    relay: origin.id, origin, cursor, delivered,
    links: verified?.links.length ?? 0,
    window, blockers, reasons,
    status: reasons.length ? 'blocked' : 'ready',
  };
}

export type RelayIssue = Package | {denied: Decision; plan: RelayPlan};

/**
 * Issue the next relay link. The planner first isolates the longest clean
 * prefix: any held, uncovered or unrecorded frame at or past the cursor closes
 * the window there, so a remainder that contains a suspension — including one
 * that merely straddles the boundary — is never granted as a whole. A blocked
 * plan comes back as the whole-interval assessment denial instead of a link.
 */
export function nextRelay(desk: Desk, originRaw: unknown, chain: readonly AnyReceipt[]): RelayIssue {
  const plan = planRelay(desk, originRaw, chain);
  if (plan.status === 'complete') {
    throw new DeskError('input', 'relay has already delivered the full request');
  }
  if (plan.status !== 'ready' || !plan.window) {
    const denied = desk.assess({...plan.origin, start: plan.cursor, end: plan.origin.end}).decision;
    return {denied, plan};
  }
  const previous = chain.at(-1);
  const ordinal = previous ? (previous.version === 2 ? previous.relay.ordinal + 1 : 1) : 0;
  const claim: RelayClaim = {
    id: plan.origin.id,
    ordinal,
    prior: previous ? previous.uid : null,
    origin: plan.origin,
  };
  const item = issueRelay(desk, {...plan.origin, ...plan.window}, claim);
  if ('denied' in item) {
    return {denied: item.denied, plan};
  }
  return item;
}

export interface RelayLink {
  ordinal: number;
  start: number;
  end: number;
  uid: string;
  version: 1 | 2;
  rights: string;
}

export interface RelayChain {
  relay: string;
  origin: ClipRequest;
  links: RelayLink[];
  /** Frame at which the next handoff must resume. */
  cursor: number;
  /** Contiguous frames covered by the whole chain. */
  delivered: Span;
  complete: boolean;
}

/**
 * Verify a chain of delivery credentials. Links must be frame-adjacent (no
 * repeated or missing frame), come from one frozen take, and each version 2
 * link must pin the digest of the link before it. An ordinary version 1
 * receipt is accepted only as the single head of a chain.
 */
export function validateRelay(chain: readonly AnyReceipt[], originRaw?: unknown): RelayChain {
  if (!chain.length) throw new DeskError('input', 'a relay needs at least one delivered link');
  if (chain.length > 4096) throw new DeskError('budget', 'relay chain exceeds the link limit');
  const head = chain[0]!;
  const resolvedOrigin = head.version === 2 ? head.relay.origin : head.request;
  const origin = originRaw === undefined ? undefined : readRequest(originRaw);
  if (origin) {
    if (head.version === 1) {
      // A legacy receipt has no frozen origin of its own. It may head a relay
      // for a wider request only when it is the same request identity, starts
      // at the same frame and lies wholly inside the requested interval.
      const headRequest = head.request;
      const sameIdentity = headRequest.id === origin.id && headRequest.cue === origin.cue &&
        headRequest.sound === origin.sound && headRequest.outlet === origin.outlet;
      if (!sameIdentity || headRequest.start !== origin.start || !contains(origin, headRequest)) {
        throw new DeskError('conflict', 'relay credentials do not belong to this request');
      }
    } else if (canonical(origin) !== canonical(resolvedOrigin)) {
      throw new DeskError('conflict', 'relay credentials do not belong to this request');
    }
  }
  const target = origin ?? resolvedOrigin;
  const firstTake = head.take;
  const links: RelayLink[] = [];
  let expectedStart = target.start;
  let expectedOrdinal = 0;
  let previous: AnyReceipt | null = null;

  for (const receipt of chain) {
    if (receipt.version === 1) {
      if (previous) {
        throw new DeskError('conflict', 'a version 1 receipt can only be the first relay link');
      }
      if (receipt.request.id !== target.id) {
        throw new DeskError('conflict', 'relay head does not carry the origin request id');
      }
    } else {
      const claim = receipt.relay;
      if (claim.id !== target.id || canonical(claim.origin) !== canonical(target)) {
        throw new DeskError('conflict', 'relay link does not carry the frozen origin request');
      }
      if (claim.ordinal !== expectedOrdinal) {
        throw new DeskError('conflict', 'relay ordinal is out of sequence');
      }
      const wantedPrior = previous ? previous.uid : null;
      if (claim.prior !== wantedPrior) {
        throw new DeskError('conflict', 'relay prior digest does not pin the previous link');
      }
    }
    const request = receipt.request;
    if (request.cue !== target.cue || request.sound !== target.sound ||
        request.outlet !== target.outlet) {
      throw new DeskError('conflict', 'relay link changes the cue, sound or outlet');
    }
    if (request.start !== expectedStart) {
      throw new DeskError('conflict', 'relay links must be adjacent without a gap or repeated frame');
    }
    if (request.end <= request.start || request.end > target.end) {
      throw new DeskError('coverage', 'relay link falls outside the origin interval');
    }
    const take = receipt.take;
    if (receipt.program !== head.program ||
        take.id !== firstTake.id || take.device !== firstTake.device ||
        take.revision !== firstTake.revision || take.capture !== firstTake.capture) {
      throw new DeskError('conflict', 'relay links must come from the same frozen program and take');
    }
    links.push({
      ordinal: expectedOrdinal,
      start: request.start,
      end: request.end,
      uid: receipt.uid,
      version: receipt.version,
      rights: receipt.rights,
    });
    expectedStart = request.end;
    expectedOrdinal++;
    previous = receipt;
  }

  return {
    relay: target.id,
    origin: target,
    links,
    cursor: expectedStart,
    delivered: {start: target.start, end: expectedStart},
    complete: expectedStart === target.end,
  };
}

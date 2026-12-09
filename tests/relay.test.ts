import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { authority, block, capture, request, rights, solo, stage } from '../examples/sample.js';
import { command } from '../src/main.js';
import {
  confirmSource, inspectPackage, issue, issueRelay, parseReceipt, type AnyReceipt,
} from '../src/release/receipt.js';
import { nextRelay, planRelay, validateRelay } from '../src/release/relay.js';
import { retain, readPackage } from '../src/release/store.js';
import { Desk } from '../src/stage/desk.js';
import { canonical, sha } from '../src/value.js';

const HOLD_START = 1150;
const HOLD_END = 1250;

function heldDesk(): Desk {
  return new Desk(stage, rights([
    ...rights().rulings,
    authority({id: 'duet-hold', ruling: 'hold', start: HOLD_START, end: HOLD_END}),
  ]), [capture(), solo()]);
}

function cleanDesk(): Desk {
  return new Desk(stage, rights(), [capture(), solo()]);
}

async function scratch(t: {after(fn: () => Promise<void>): void}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'audio-relay-test-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return dir;
}

/** Strip the uid and re-seal, mirroring how a receipt body is hashed. */
function reseal(receipt: AnyReceipt): Buffer {
  const {uid, ...body} = receipt;
  void uid;
  return Buffer.from(canonical({...body, uid: sha(canonical(body))}));
}

test('plan exposes only the licensed prefix before a suspension and remembers the cursor', () => {
  const desk = heldDesk();
  const before = planRelay(desk, request(), []);
  assert.equal(before.status, 'ready');
  assert.deepEqual(before.delivered, {start: 800, end: 800});
  assert.equal(before.cursor, 800);
  assert.deepEqual(before.window, {start: 800, end: HOLD_START});
  assert.equal(before.links, 0);
  assert.equal(before.blockers.length, 1);
  assert.deepEqual(before.blockers[0], {start: HOLD_START, end: HOLD_END, reasons: ['use-held']});
});

test('a full request that straddles the hold boundary stays denied while the planner isolates the clean prefix', () => {
  const desk = heldDesk();
  // The ordinary all-or-nothing assessment refuses any interval touching the hold.
  const full = desk.assess(request()).decision;
  assert.equal(full.accepted, false);
  assert.deepEqual(full.reasons, ['use-held']);
  // The relay planner never grants the straddling remainder; it only releases
  // the clean prefix and blocks everything at or past the boundary.
  const attempt = nextRelay(desk, request(), []);
  assert.ok('receipt' in attempt);
  if (!('receipt' in attempt)) return;
  assert.deepEqual(attempt.receipt.request, {...request(), end: HOLD_START});
  assert.equal(attempt.receipt.version, 2);
  const blocked = planRelay(desk, request(), [attempt.receipt]);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.window, null);
});

test('requests ending exactly on, or one frame past, the hold edge never cross it', () => {
  const desk = heldDesk();
  // A request ending exactly at the hold start is clean and releasable in full.
  const touching = desk.assess(request({end: HOLD_START})).decision;
  assert.equal(touching.accepted, true);
  // One frame further straddles the boundary and is refused wholesale.
  const oneOver = desk.assess(request({end: HOLD_START + 1})).decision;
  assert.equal(oneOver.accepted, false);
  assert.deepEqual(oneOver.reasons, ['use-held']);
  // The planner's clean prefix always stops at, never inside, the held span.
  const plan = planRelay(desk, request({end: HOLD_START + 1}), []);
  assert.deepEqual(plan.window, {start: 800, end: HOLD_START});
  assert.deepEqual(plan.blockers[0]?.start, HOLD_START);
});

test('the first relay link delivers frames strictly before the suspension point', () => {
  const desk = heldDesk();
  const link = nextRelay(desk, request(), []);
  assert.ok('receipt' in link);
  if (!('receipt' in link)) return;
  assert.equal(link.receipt.version, 2);
  if (link.receipt.version !== 2) return;
  assert.equal(link.receipt.relay.ordinal, 0);
  assert.equal(link.receipt.relay.prior, null);
  assert.equal(link.receipt.relay.id, request().id);
  assert.deepEqual(link.receipt.request, {...request(), end: HOLD_START});
  assert.deepEqual(link.receipt.relay.origin, request());
  assert.equal(parseReceipt(reseal(link.receipt)).uid, link.receipt.uid);
  assert.equal(link.wav.length, 44 + (HOLD_START - 800) * 2);
});

test('after the first link the cursor advances and no remainder touching the hold is issued', () => {
  const desk = heldDesk();
  const first = nextRelay(desk, request(), []);
  assert.ok('receipt' in first);
  if (!('receipt' in first)) return;
  const plan = planRelay(desk, request(), [first.receipt]);
  assert.equal(plan.cursor, HOLD_START);
  assert.deepEqual(plan.delivered, {start: 800, end: HOLD_START});
  assert.equal(plan.links, 1);
  assert.equal(plan.status, 'blocked');
  assert.equal(plan.window, null);
  assert.deepEqual(plan.blockers[0]?.start, HOLD_START);
  const again = nextRelay(desk, request(), [first.receipt]);
  assert.ok('denied' in again);
});

test('old credentials still verify after the suspension, including a frozen source replay', () => {
  const held = heldDesk();
  const clean = cleanDesk();
  const first = nextRelay(held, request(), []);
  assert.ok('receipt' in first);
  if (!('receipt' in first)) return;
  const encoded = Buffer.from(canonical(first.receipt));
  assert.equal(inspectPackage(encoded, first.wav).uid, first.receipt.uid);
  // Even with the new hold ruling in force, the old link re-verifies byte for byte.
  assert.equal(confirmSource(held, encoded, first.wav).uid, first.receipt.uid);
  // And against the clean documents as well.
  assert.equal(confirmSource(clean, encoded, first.wav).uid, first.receipt.uid);
});

test('a forged relay link cannot claim different frames under the old receipt identity', () => {
  const desk = heldDesk();
  const first = nextRelay(desk, request(), []);
  assert.ok('receipt' in first);
  if (!('receipt' in first)) return;

  // A forged uid with the body left untouched breaks the receipt digest.
  const forged = canonical(first.receipt).replace(/"uid":"[0-9a-f]{64}"/,
    '"uid":"0000000000000000000000000000000000000000000000000000000000000000"');
  assert.notEqual(forged, canonical(first.receipt));
  assert.throws(() => parseReceipt(Buffer.from(forged)), /receipt digest/);

  // Re-sealing a moved frame window cannot make the time claim consistent: the
  // stored wav still measures the old interval, so inspection rejects it.
  const shifted = structuredClone(first.receipt);
  if (shifted.version !== 2) return;
  shifted.request.start += 1;
  shifted.relay.ordinal = 9;
  assert.throws(() => inspectPackage(reseal(shifted), first.wav), /measurement disagree/);

  // A structurally valid digest but a frozen origin shorter than the claimed
  // link is caught on inspection, so a link cannot be re-homed onto another request.
  const bad = structuredClone(first.receipt);
  if (bad.version !== 2) return;
  bad.relay.origin = {...request(), end: first.receipt.request.end - 1};
  assert.throws(() => inspectPackage(reseal(bad), first.wav), /frozen origin/);

  // Re-pointing the link at a different request id is likewise rejected.
  const foreign = structuredClone(first.receipt);
  if (foreign.version !== 2) return;
  foreign.relay.id = 'other-cut';
  foreign.request.id = 'other-cut';
  assert.throws(() => inspectPackage(reseal(foreign), first.wav), /frozen origin/);
});

test('after the hold is lifted, resumed links abut the previous ones with no repeated or missing frame', () => {
  // Every link freezes the same full origin request; only its own window moves.
  // This lets three fixed links demonstrate frame-exact handoff across a
  // suspension, including the middle window that was held at first release.
  const restored = cleanDesk();
  const origin = request();
  const claim0 = {id: origin.id, ordinal: 0, prior: null, origin};
  const head = issueRelay(restored, {...origin, end: HOLD_START}, claim0);
  assert.ok('receipt' in head);
  if (!('receipt' in head)) return;
  assert.deepEqual(head.receipt.request, {...origin, end: HOLD_START});

  const claim1 = {id: origin.id, ordinal: 1, prior: head.receipt.uid, origin};
  const middle = issueRelay(restored, {...origin, start: HOLD_START, end: HOLD_END}, claim1);
  assert.ok('receipt' in middle);
  if (!('receipt' in middle)) return;
  if (middle.receipt.version !== 2) return;
  assert.equal(middle.receipt.relay.prior, head.receipt.uid);
  assert.deepEqual(middle.receipt.request, {...origin, start: HOLD_START, end: HOLD_END});

  const claim2 = {id: origin.id, ordinal: 2, prior: middle.receipt.uid, origin};
  const tail = issueRelay(restored, {...origin, start: HOLD_END}, claim2);
  assert.ok('receipt' in tail);
  if (!('receipt' in tail)) return;
  if (tail.receipt.version !== 2) return;
  assert.deepEqual(tail.receipt.request, {...origin, start: HOLD_END, end: 1600});

  const chain = validateRelay([head.receipt, middle.receipt, tail.receipt], origin);
  assert.equal(chain.complete, true);
  assert.equal(chain.cursor, 1600);
  assert.deepEqual(chain.links.map(link => [link.start, link.end]),
    [[800, HOLD_START], [HOLD_START, HOLD_END], [HOLD_END, 1600]]);
  assert.deepEqual(chain.delivered, {start: 800, end: 1600});

  // The adjoining waveforms concatenate to exactly the full releasable interval.
  const joined = Buffer.concat([
    head.wav.subarray(44), middle.wav.subarray(44), tail.wav.subarray(44),
  ]);
  const whole = issue(restored, origin);
  assert.ok('receipt' in whole);
  if ('receipt' in whole) assert.deepEqual(joined, whole.wav.subarray(44));
});

test('plan reports complete and further issuance is refused once every frame is delivered', () => {
  const desk = cleanDesk();
  // Three fixed links so completion is reached through an actual handoff chain.
  const origin = request();
  const head = issueRelay(desk, {...origin, end: HOLD_START},
    {id: origin.id, ordinal: 0, prior: null, origin});
  assert.ok('receipt' in head);
  if (!('receipt' in head)) return;
  const middle = issueRelay(desk, {...origin, start: HOLD_START, end: HOLD_END},
    {id: origin.id, ordinal: 1, prior: head.receipt.uid, origin});
  assert.ok('receipt' in middle);
  if (!('receipt' in middle)) return;

  const partial = planRelay(desk, origin, [head.receipt, middle.receipt]);
  assert.equal(partial.cursor, HOLD_END);
  assert.equal(partial.status, 'ready');

  const last = nextRelay(desk, origin, [head.receipt, middle.receipt]);
  assert.ok('receipt' in last);
  if (!('receipt' in last)) return;
  const done = planRelay(desk, origin, [head.receipt, middle.receipt, last.receipt]);
  assert.equal(done.status, 'complete');
  assert.equal(done.window, null);
  assert.throws(
    () => nextRelay(desk, origin, [head.receipt, middle.receipt, last.receipt]),
    /already delivered/,
  );
});

test('chain validation rejects gaps, overlaps, broken prior digests and foreign requests', () => {
  const desk = cleanDesk();
  const origin = request();
  const head = issueRelay(desk, {...origin, end: 1200},
    {id: origin.id, ordinal: 0, prior: null, origin});
  assert.ok('receipt' in head);
  if (!('receipt' in head)) return;
  const last = nextRelay(desk, origin, [head.receipt]);
  assert.ok('receipt' in last);
  if (!('receipt' in last)) return;

  // Foreign origin request id.
  assert.throws(() => validateRelay([head.receipt], request({id: 'other-cut'})), /do not belong/);

  // Replay the same link twice: the second ordinal cannot follow itself.
  assert.throws(() => validateRelay([head.receipt, head.receipt], origin), /ordinal/);

  // A relabeled tail that drops the prior pin.
  const relabeled = structuredClone(last.receipt);
  if (relabeled.version !== 2) return;
  relabeled.relay.prior = sha('forged');
  const forged = parseReceipt(reseal(relabeled));
  assert.throws(() => validateRelay([head.receipt, forged], origin), /prior digest/);

  // Empty chains and a version 1 receipt placed after the head are rejected.
  assert.throws(() => validateRelay([], origin), /at least one/);
  const legacy = issue(desk, {...origin, start: 1200});
  assert.ok('receipt' in legacy);
  if ('receipt' in legacy) {
    assert.throws(() => validateRelay([head.receipt, legacy.receipt], origin), /first relay link/);
  }
});

test('an ordinary version 1 receipt is accepted as the single head of a relay', () => {
  const desk = cleanDesk();
  // The frozen origin runs to 1200; the legacy receipt only covers a prefix,
  // leaving a real remainder to resume.
  const origin = request({end: 1200});
  const head = issue(desk, {...origin, end: 1000});
  assert.ok('receipt' in head);
  if (!('receipt' in head)) return;
  const summary = validateRelay([head.receipt], origin);
  assert.deepEqual(summary.links.map(link => [link.version, link.start, link.end]), [[1, 800, 1000]]);
  assert.equal(summary.cursor, 1000);
  assert.equal(summary.complete, false);

  // Resuming the same frozen origin produces a version 2 link pinned to the head.
  const next = nextRelay(desk, origin, [head.receipt]);
  assert.ok('receipt' in next);
  if (!('receipt' in next)) return;
  assert.equal(next.receipt.version, 2);
  if (next.receipt.version === 2) {
    assert.equal(next.receipt.relay.ordinal, 1);
    assert.equal(next.receipt.relay.prior, head.receipt.uid);
    assert.deepEqual(next.receipt.request, {...origin, start: 1000, end: 1200});
  }
});

test('a segment that leaves its frozen origin window cannot be issued as a relay link', () => {
  const desk = cleanDesk();
  const origin = request();
  const claim = {id: origin.id, ordinal: 0, prior: null, origin};
  // Stretching the segment beyond the origin end is refused before assessment.
  assert.throws(
    () => issueRelay(desk, {...origin, end: origin.end + 1}, claim),
    /frozen origin request/,
  );
  // A window that escapes the cue itself likewise cannot be bound to this origin.
  assert.throws(
    () => issueRelay(desk, {...origin, start: 1500, end: 2400}, claim),
    /frozen origin request/,
  );
  // A different request id breaks the frozen origin binding before assessment.
  assert.throws(
    () => issueRelay(desk, {...origin, id: 'other'}, claim),
    /frozen origin request/,
  );
});

test('CLI plan, relay and chain commands drive a full suspend-and-resume workflow', async t => {
  const root = await scratch(t);
  const caseFile = join(root, 'case.json');
  const heldCase = join(root, 'held-case.json');
  const requestFile = join(root, 'request.json');
  const store = join(root, 'store');
  await writeFile(join(root, 'take.pul'), capture());
  await writeFile(join(root, 'solo.pul'), solo());
  await writeFile(caseFile, JSON.stringify({
    program: stage, rights: rights(), captures: ['take.pul', 'solo.pul'],
  }));
  await writeFile(heldCase, JSON.stringify({
    program: stage,
    rights: rights([
      ...rights().rulings,
      authority({id: 'duet-hold', ruling: 'hold', start: HOLD_START, end: HOLD_END}),
    ]),
    captures: ['take.pul', 'solo.pul'],
  }));
  await writeFile(requestFile, JSON.stringify(request()));

  const planning = await command('plan', [heldCase, requestFile]);
  // A clean prefix is releasable, so the plan itself is not a denial; it
  // records the held window as a blocker past the cursor.
  assert.equal(planning.denied, false);
  assert.deepEqual((planning.data as {window: unknown}).window, {start: 800, end: HOLD_START});
  assert.equal((planning.data as {status: string}).status, 'ready');
  assert.equal((planning.data as {blockers: unknown[]}).blockers.length, 1);

  // The all-or-nothing deliver command still cannot issue a clip crossing the hold.
  const refused = await command('deliver', [heldCase, requestFile, store]);
  assert.equal(refused.denied, true);
  assert.deepEqual(await readdir(store).catch(() => []), []);

  const first = await command('relay', [heldCase, requestFile, store]);
  assert.equal(first.denied, undefined);
  const firstDir = (first.data as {directory: string}).directory;

  const blocked = await command('plan', [heldCase, requestFile, firstDir]);
  assert.equal(blocked.denied, true);
  assert.equal((blocked.data as {cursor: number}).cursor, HOLD_START);

  // While the hold stands, another relay returns the whole-interval denial and writes nothing.
  const mid = await command('relay', [heldCase, requestFile, store, firstDir]);
  assert.equal(mid.denied, true);
  assert.equal((mid.data as {plan: {status: string}}).plan.status, 'blocked');

  const second = await command('relay', [caseFile, requestFile, store, firstDir]);
  assert.equal(second.denied, undefined);
  const secondDir = (second.data as {directory: string}).directory;

  // With the suspension lifted, the second link already covers the whole remainder.
  const finished = await command('plan', [caseFile, requestFile, firstDir, secondDir]);
  assert.equal((finished.data as {status: string}).status, 'complete');
  await assert.rejects(
    command('relay', [caseFile, requestFile, store, firstDir, secondDir]),
    /already delivered/,
  );

  const chain = await command('chain', [requestFile, firstDir, secondDir]);
  const data = chain.data as {complete: boolean; cursor: number; links: {uid: string; start: number; end: number}[]};
  assert.equal(data.complete, true);
  assert.equal(data.cursor, 1600);
  assert.equal(new Set(data.links.map(link => link.uid)).size, 2);
  assert.deepEqual(data.links.map(link => [link.start, link.end]), [[800, HOLD_START], [HOLD_START, 1600]]);

  // Every stored link passes the standalone verifier.
  for (const dir of [firstDir, secondDir]) {
    const verified = await command('verify', [dir]);
    assert.equal((verified.data as {sourceConfirmed: boolean}).sourceConfirmed, false);
    const receipt = await readPackage(dir);
    assert.equal(receipt.uid, (data.links.find(link => dir.endsWith(link.uid)))?.uid);
  }
  assert.deepEqual((await readdir(store)).sort(), data.links.map(link => link.uid).sort());
});

test('coverage gaps and missing allowances are surfaced as blockers beyond the cursor', () => {
  const sparse = new Desk(stage, rights(), [
    capture([block('mic', 800, 800, 2000), block('bed', 800, 400, 700)]),
    solo(),
  ]);
  const plan = planRelay(sparse, request(), []);
  assert.equal(plan.status, 'ready');
  assert.deepEqual(plan.window, {start: 800, end: 1200});
  assert.ok(plan.blockers.some(item => item.reasons.includes('bed-gap')));

  const noAllowance = new Desk(stage, rights([
    authority({id: 'mic-only', sound: 'mic'}),
  ]), [capture()]);
  const uncovered = planRelay(noAllowance, request(), []);
  assert.equal(uncovered.status, 'blocked');
  assert.equal(uncovered.window, null);
  assert.deepEqual(uncovered.reasons, ['use-uncovered']);
});

test('retaining a relay link is idempotent and auditable inside the ordinary store', async t => {
  const root = await scratch(t);
  const desk = cleanDesk();
  const origin = request({end: 1200});
  const item = nextRelay(desk, origin, []);
  assert.ok('receipt' in item);
  if (!('receipt' in item)) return;
  const a = await retain(root, item);
  assert.equal(a.status, 'written');
  assert.equal((await retain(root, item)).status, 'retained');
  const stored = await readPackage(a.directory, desk);
  assert.equal(stored.uid, item.receipt.uid);
  const audit = await command('audit', [root]);
  assert.equal(audit.denied, false);
  assert.deepEqual((audit.data as {verified: string[]}).verified, [item.receipt.uid]);
});

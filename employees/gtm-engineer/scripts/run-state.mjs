#!/usr/bin/env node
// Atomic run ownership and bounded resumption. No network or external actions.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inside } from './work-cycle.mjs';

function leasePath(root, id) {
  if (!/^[a-z][a-z0-9-]+$/.test(id)) throw new Error('Invalid routine id');
  return inside(root, `state/run-leases/${id}.json`);
}
export function readLease(root, id) {
  const p = leasePath(root, id);
  if (!fs.existsSync(p)) return null;
  const lease = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (lease.schema !== 1 || lease.routine !== id || typeof lease.period !== 'string' || typeof lease.token !== 'string' || !['in-progress', 'completed', 'partial'].includes(lease.status) || ![lease.started, lease.deadline, lease.spent_ms, lease.budget_ms].every(Number.isFinite) || lease.spent_ms < 0 || lease.budget_ms <= 0 || lease.deadline < lease.started) throw new Error('Invalid run claim; preserve it and investigate');
  return lease;
}
export function inspectLease(root, id, period, budgetMinutes, now = Date.now()) {
  const lease = readLease(root, id), budget = budgetMinutes * 60000;
  if (!Number.isFinite(budget) || budget <= 0) throw new Error('Invalid schedule budget');
  if (!lease) return { allowed: true, resume: false, remaining_ms: budget };
  if (lease.status === 'in-progress' && now < lease.deadline) return { allowed: false, reason: 'another claim is active', lease };
  if (lease.period !== period) return { allowed: true, resume: false, remaining_ms: budget, previous_incomplete: lease.status !== 'completed' };
  if (lease.status === 'completed') return { allowed: false, reason: 'period completed', lease };
  const spent = lease.status === 'in-progress' ? budget : lease.spent_ms;
  const remaining = Math.max(0, budget - spent);
  return remaining > 0 ? { allowed: true, resume: true, remaining_ms: remaining } : { allowed: false, reason: 'period budget exhausted; refresh unfinished work next eligible period', lease };
}
function acquireClaimLock(lock, now = Date.now(), staleMs = 60000) {
  try { return fs.openSync(lock, 'wx'); }
  catch (e) {
    if (e.code !== 'EEXIST') throw e;
    try {
      const st = fs.statSync(lock);
      if (now - st.mtimeMs > staleMs) { fs.unlinkSync(lock); return fs.openSync(lock, 'wx'); }
    } catch {}
    return null;
  }
}
export function claimRun(root, id, period, budgetMinutes, now = Date.now()) {
  const p = leasePath(root, id);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const lock = p + '.claim';
  const fd = acquireClaimLock(lock, now);
  if (fd === null) return { allowed: false, reason: 'claim transaction busy; inspect an orphaned claim before removing it' };
  try {
    const check = inspectLease(root, id, period, budgetMinutes, now);
    if (!check.allowed) return check;
    const lease = { schema: 1, routine: id, period, token: crypto.randomUUID(), status: 'in-progress', started: now, deadline: now + check.remaining_ms, spent_ms: budgetMinutes * 60000 - check.remaining_ms, budget_ms: budgetMinutes * 60000 };
    const tmp = p + '.' + lease.token;
    fs.writeFileSync(tmp, JSON.stringify(lease) + '\n', { flag: 'wx' }); fs.renameSync(tmp, p);
    return { ...check, token: lease.token, deadline: lease.deadline };
  } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
}
export function finishRun(root, id, token, status, now = Date.now()) {
  if (!['completed', 'partial'].includes(status)) throw new Error('Finish status must be completed or partial');
  const p = leasePath(root, id), lock = p + '.claim';
  const fd = acquireClaimLock(lock, now);
  if (fd === null) throw new Error('claim transaction busy');
  try {
    const lease = readLease(root, id);
    if (!lease || lease.token !== token || lease.status !== 'in-progress') throw new Error('Only the current claim owner may finish');
    lease.spent_ms = Math.min(lease.budget_ms, lease.spent_ms + Math.max(0, now - lease.started));
    lease.status = status; lease.finished = now;
    const tmp = p + '.' + token;
    fs.writeFileSync(tmp, JSON.stringify(lease) + '\n', { flag: 'wx' }); fs.renameSync(tmp, p);
    return lease;
  } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
}
function selftest() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'run-state-'));
  try {
    const first = claimRun(root, 'test-run', 'p1', 10, 1000);
    assert.equal(first.allowed, true);
    assert.equal(claimRun(root, 'test-run', 'p1', 10, 1001).allowed, false);
    assert.throws(() => finishRun(root, 'test-run', 'wrong', 'completed', 2000));
    finishRun(root, 'test-run', first.token, 'partial', 61000);
    const resumed = claimRun(root, 'test-run', 'p1', 10, 62000);
    assert.equal(resumed.resume, true); assert.equal(resumed.remaining_ms, 540000);
    finishRun(root, 'test-run', resumed.token, 'completed', 63000);
    assert.equal(claimRun(root, 'test-run', 'p1', 10, 64000).allowed, false);
    const next = claimRun(root, 'test-run', 'p2', 10, 65000);
    assert.equal(next.allowed, true);
    assert.equal(claimRun(root, 'test-run', 'p2', 10, next.deadline + 1).allowed, false);
    assert.equal(claimRun(root, 'test-run', 'p3', 10, next.deadline + 2).allowed, true);
    assert.throws(() => readLease(root, '../outside'));
    const staleLock = path.join(root, 'state/run-leases/test-run.json.claim');
    fs.writeFileSync(staleLock, '');
    const past = new Date(Date.now() - 120000);
    fs.utimesSync(staleLock, past, past);
    assert.equal(claimRun(root, 'test-run', 'p4', 10, Date.now()).allowed, true);
    console.log('run-state: selftest PASS');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2), value = k => args[args.indexOf(k) + 1];
    if (args.includes('--selftest')) selftest();
    else {
      if (args[0] !== 'finish') throw new Error('Usage: run-state.mjs finish --routine id --token token --status completed|partial [--root folder]');
      const root = path.resolve(args.includes('--root') ? value('--root') : path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
      console.log(JSON.stringify(finishRun(root, value('--routine'), value('--token'), value('--status'))));
    }
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}

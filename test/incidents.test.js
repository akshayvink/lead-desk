import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestServer, addUser } from './helpers.js';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'migrations');

async function listen(app, { userId } = {}) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    request: (path, { method = 'GET', body } = {}) =>
      fetch(base + path, {
        method,
        headers: { 'content-type': 'application/json', ...(userId ? { 'x-user-id': String(userId) } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      }).then(async (res) => ({ status: res.status, body: await res.json().catch(() => null) })),
    close: () => new Promise((r) => server.close(r)),
  };
}

function addLead(db, { name, team = 'sales', createdAt = '2026-05-09T10:00:00.000Z', ownerId = null }) {
  const { lastInsertRowid } = db
    .prepare('INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(name, `${name.toLowerCase().replace(/\s+/g, '.')}@mail.example`, 'Hello', team, ownerId, createdAt);
  return Number(lastInsertRowid);
}

test('digest includes leads from the first half of the IST day on a UTC server', async () => {
  const previousTZ = process.env.TZ;
  process.env.TZ = 'UTC';
  let t;
  try {
    t = await startTestServer({ clock: () => new Date('2026-05-10T03:30:00.000Z') });
    addLead(t.db, { name: 'After Midnight', createdAt: '2026-05-08T20:00:00.000Z' });
    addLead(t.db, { name: 'Before Midnight', createdAt: '2026-05-09T18:00:00.000Z' });
    addLead(t.db, { name: 'Today', createdAt: '2026-05-09T19:00:00.000Z' });

    const res = await t.request('/api/internal/digest', { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.body.date, '2026-05-09');
    assert.equal(res.body.count, 2);
    assert.deepEqual(res.body.leads.map((l) => l.name), ['After Midnight', 'Before Midnight']);
  } finally {
    await t?.close();
    if (previousTZ === undefined) delete process.env.TZ;
    else process.env.TZ = previousTZ;
  }
});

test('leads today counter is consistent across API instances and resets at IST midnight', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = createMailer(db, { delayMs: 0 });
  let now = new Date('2026-05-10T03:30:00.000Z');
  const clock = () => now;
  const writer = await listen(createApp({ db, mailer, clock }));
  const reader = await listen(createApp({ db, mailer, clock }));
  try {
    const created = await writer.request('/api/leads', {
      method: 'POST',
      body: { name: 'Morning Lead', email: 'morning@mail.example', message: 'Hello' },
    });
    assert.equal(created.status, 201);
    const stats = await reader.request('/api/stats');
    assert.deepEqual(stats.body, { leadsToday: 1 });

    now = new Date('2026-05-10T18:30:00.000Z');
    const nextDay = await reader.request('/api/stats');
    assert.deepEqual(nextDay.body, { leadsToday: 0 });
  } finally {
    await writer.close();
    await reader.close();
  }
});

test('GET /api/leads uses a constant number of database queries', async () => {
  const t = await startTestServer();
  let server;
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    const insertNote = t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)');
    for (let i = 0; i < 60; i++) {
      const id = addLead(t.db, { name: `Lead ${i}`, ownerId: 1 });
      insertNote.run(id, 1, `Note ${i}`, `Note ${i}`);
    }

    let queries = 0;
    const countingDb = { prepare: (sql) => { queries++; return t.db.prepare(sql); } };
    server = await listen(createApp({ db: countingDb, mailer: createMailer(t.db, { delayMs: 0 }) }), { userId: 1 });
    queries = 0;
    const res = await server.request('/api/leads');
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 60);
    assert.ok(res.body.every((l) => l.owner_name === 'User 1' && l.notes_count === 1));
    assert.ok(queries <= 2, `expected at most 2 queries, got ${queries}`);
  } finally {
    await server?.close();
    await t.close();
  }
});

test('sales manager only sees sales leads', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'manager', team: 'sales' });
    addUser(t.db, { id: 2, role: 'manager', team: 'accounts' });
    const salesId = addLead(t.db, { name: 'Sales Lead', team: 'sales' });
    const accountsId = addLead(t.db, { name: 'Accounts Lead', team: 'accounts' });

    const salesView = await t.request('/api/leads', { userId: 1 });
    assert.equal(salesView.status, 200);
    assert.deepEqual(salesView.body.map((l) => l.id), [salesId]);

    const accountsView = await t.request('/api/leads', { userId: 2 });
    assert.deepEqual(accountsView.body.map((l) => l.id), [accountsId]);

    const detail = await t.request(`/api/leads/${accountsId}`, { userId: 1 });
    assert.equal(detail.status, 404);
  } finally {
    await t.close();
  }
});

test('new migration backfills notes.content from body for existing notes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-mig-'));
  let server;
  try {
    for (const f of ['001_init.sql', '002_notes.sql', '003_notes_content.sql']) {
      copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    }
    const db = openDb(':memory:');
    migrate(db, dir);
    db.prepare('INSERT INTO users (id, name, email, role, team) VALUES (?, ?, ?, ?, ?)')
      .run(1, 'Asha', 'asha@mail.example', 'admin', 'sales');
    const leadId = addLead(db, { name: 'Legacy Lead' });
    db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)')
      .run(leadId, 1, 'Follow-up from last week');
    assert.equal(db.prepare('SELECT content FROM notes').get().content, null);

    migrate(db);

    assert.equal(db.prepare('SELECT content FROM notes').get().content, 'Follow-up from last week');
    server = await listen(createApp({ db, mailer: createMailer(db, { delayMs: 0 }) }), { userId: 1 });
    const res = await server.request(`/api/leads/${leadId}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.notes[0].text, 'Follow-up from last week');
  } finally {
    await server?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('repeated enquiry submissions with the same submission_id are idempotent', async () => {
  const t = await startTestServer();
  try {
    const body = { name: 'Double Tap', email: 'double@mail.example', message: 'Hello', submission_id: 'sub-123' };
    const [first, second] = await Promise.all([
      t.request('/api/leads', { method: 'POST', body }),
      t.request('/api/leads', { method: 'POST', body }),
    ]);
    const third = await t.request('/api/leads', { method: 'POST', body });

    assert.ok(first.status >= 200 && first.status < 300);
    assert.ok(second.status >= 200 && second.status < 300);
    assert.equal(second.body.id, first.body.id);
    assert.equal(third.body.id, first.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  } finally {
    await t.close();
  }
});

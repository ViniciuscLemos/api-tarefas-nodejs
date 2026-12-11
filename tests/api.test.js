const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { startDatabase } = require('./test-db');

let db;
let app;

before(async () => {
  db = await startDatabase();
  app = require('../src/app');
}, { timeout: 120_000 });

after(async () => {
  await db?.stop();
});

beforeEach(async () => {
  await db.clear();
});

async function register(email = 'ana@email.com', name = 'Ana') {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ name, email, password: '123456' });
  assert.equal(res.status, 201);
  return res.body.token;
}

function withToken(token) {
  return {
    get: (url) => request(app).get(url).set('Authorization', `Bearer ${token}`),
    post: (url, body) => request(app).post(url).set('Authorization', `Bearer ${token}`).send(body),
    put: (url, body) => request(app).put(url).set('Authorization', `Bearer ${token}`).send(body),
    patch: (url, body) => request(app).patch(url).set('Authorization', `Bearer ${token}`).send(body),
    delete: (url) => request(app).delete(url).set('Authorization', `Bearer ${token}`),
  };
}

describe('health and general errors', () => {
  it('GET / answers ok', async () => {
    const res = await request(app).get('/');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'ok');
  });

  it('unknown route returns 404', async () => {
    const res = await request(app).get('/api/does-not-exist');
    assert.equal(res.status, 404);
  });

  it('malformed JSON returns 400', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email":');
    assert.equal(res.status, 400);
  });
});

describe('docs', () => {
  it('serves the OpenAPI spec and the Swagger UI', async () => {
    const spec = await request(app).get('/api/openapi.json');
    assert.equal(spec.status, 200);
    assert.equal(spec.body.openapi, '3.0.3');

    const ui = await request(app).get('/docs/');
    assert.equal(ui.status, 200);
    assert.match(ui.text, /swagger-ui/);
  });

  it('documents every route of the router', () => {
    const spec = require('../src/docs/openapi');
    const router = require('../src/routes/index');

    for (const layer of router.stack) {
      const path = layer.route.path.replace(/:(\w+)/g, '{$1}');
      for (const method of Object.keys(layer.route.methods)) {
        assert.ok(spec.paths[path]?.[method], `${method.toUpperCase()} ${path} is missing from the docs`);
      }
    }
  });
});

describe('authentication', () => {
  it('registers, logs in and checks /auth/me', async () => {
    await register('Ana@Email.com');

    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'ana@email.com', password: '123456' });
    assert.equal(login.status, 200);
    assert.ok(login.body.token);
    assert.equal(login.body.user.password, undefined);

    const me = await withToken(login.body.token).get('/api/auth/me');
    assert.equal(me.status, 200);
    assert.equal(me.body.email, 'ana@email.com');
  });

  it('rejects a duplicate email (case insensitive)', async () => {
    await register('ana@email.com');
    const res = await request(app)
      .post('/api/auth/register')
      .send({ name: 'Someone else', email: 'ANA@email.com', password: '123456' });
    assert.equal(res.status, 409);
  });

  it('validates register fields', async () => {
    const cases = [
      [{ email: 'a@b.com', password: '123456' }, 'Name, email and password are required'],
      [{ name: 'A', email: 'invalid', password: '123456' }, 'Invalid email'],
      [{ name: 'A', email: 'a@b.com', password: '123' }, 'Password must have at least 6 characters'],
    ];
    for (const [body, error] of cases) {
      const res = await request(app).post('/api/auth/register').send(body);
      assert.equal(res.status, 400);
      assert.equal(res.body.error, error);
    }
  });

  it('login with the wrong password returns 401', async () => {
    await register();
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: 'ana@email.com', password: 'wrong' });
    assert.equal(res.status, 401);
  });

  it('protected routes need a valid token', async () => {
    assert.equal((await request(app).get('/api/tasks')).status, 401);
    assert.equal((await withToken('fake-token').get('/api/tasks')).status, 401);
    const noBearer = await request(app).get('/api/tasks').set('Authorization', 'abc');
    assert.equal(noBearer.status, 401);
  });
});

describe('tasks', () => {
  it('full CRUD', async () => {
    const api = withToken(await register());

    const created = await api.post('/api/tasks', { title: '  Study Node  ', priority: 'high' });
    assert.equal(created.status, 201);
    assert.equal(created.headers.location, `/api/tasks/${created.body.id}`);
    assert.equal(created.body.title, 'Study Node');
    assert.equal(created.body.completed, false);
    const id = created.body.id;

    const fetched = await api.get(`/api/tasks/${id}`);
    assert.equal(fetched.status, 200);

    // only completed changes
    const updated = await api.put(`/api/tasks/${id}`, { completed: true });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.completed, true);
    assert.equal(updated.body.title, 'Study Node');
    assert.equal(updated.body.priority, 'high');

    const patched = await api.patch(`/api/tasks/${id}`, { priority: 'low' });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.priority, 'low');
    assert.equal(patched.body.completed, true);

    await api.put(`/api/tasks/${id}`, { description: 'temporary' });
    const noDescription = await api.put(`/api/tasks/${id}`, { description: null });
    assert.equal(noDescription.body.description, null);

    assert.equal((await api.delete(`/api/tasks/${id}`)).status, 204);
    assert.equal((await api.get(`/api/tasks/${id}`)).status, 404);
  });

  it('validates task data', async () => {
    const api = withToken(await register());
    assert.equal((await api.post('/api/tasks', {})).status, 400);
    assert.equal((await api.post('/api/tasks', { title: '   ' })).status, 400);
    assert.equal((await api.post('/api/tasks', { title: 'x'.repeat(201) })).status, 400);
    assert.equal((await api.post('/api/tasks', { title: 'A', priority: 'urgent' })).status, 400);
    assert.equal((await api.post('/api/tasks', { title: 'A', description: 'x'.repeat(2001) })).status, 400);
    assert.equal((await api.post('/api/tasks', { title: 'A', description: 'x'.repeat(2000) })).status, 201);

    const { body } = await api.post('/api/tasks', { title: 'A' });
    assert.equal((await api.put(`/api/tasks/${body.id}`, { priority: 'urgent' })).status, 400);
    assert.equal((await api.put(`/api/tasks/${body.id}`, { completed: 'yes' })).status, 400);
    assert.equal((await api.put(`/api/tasks/${body.id}`, {})).status, 400);
    assert.equal((await api.put(`/api/tasks/${body.id}`, { done: true })).status, 400);
  });

  it('invalid ID returns 400 instead of a 500 error', async () => {
    const api = withToken(await register());
    assert.equal((await api.get('/api/tasks/abc')).status, 400);
    assert.equal((await api.delete('/api/tasks/-1')).status, 400);
  });

  it("a user can't access someone else's tasks", async () => {
    const ana = withToken(await register('ana@email.com'));
    const bia = withToken(await register('bia@email.com', 'Bia'));

    const { body } = await ana.post('/api/tasks', { title: "Ana's" });

    assert.equal((await bia.get(`/api/tasks/${body.id}`)).status, 404);
    assert.equal((await bia.put(`/api/tasks/${body.id}`, { title: 'stolen' })).status, 404);
    assert.equal((await bia.delete(`/api/tasks/${body.id}`)).status, 404);
    assert.equal((await bia.get('/api/tasks')).body.total, 0);
  });

  it('filters, searches, sorts by priority and paginates', async () => {
    const api = withToken(await register());
    await api.post('/api/tasks', { title: 'Medium', priority: 'medium' });
    await api.post('/api/tasks', { title: 'Low', priority: 'low' });
    await api.post('/api/tasks', { title: 'High', priority: 'high', description: 'study SQL' });

    const sorted = await api.get('/api/tasks?sort=priority');
    assert.deepEqual(sorted.body.tasks.map((t) => t.title), ['High', 'Medium', 'Low']);

    const search = await api.get('/api/tasks?search=sql');
    assert.deepEqual(search.body.tasks.map((t) => t.title), ['High']);
    const padded = await api.get(`/api/tasks?search=${encodeURIComponent('  sql ')}`);
    assert.deepEqual(padded.body.tasks.map((t) => t.title), ['High']);
    assert.equal((await api.get(`/api/tasks?search=${encodeURIComponent('   ')}`)).body.total, 3);
    assert.equal((await api.get(`/api/tasks?search=${'x'.repeat(101)}`)).status, 400);

    const filtered = await api.get('/api/tasks?priority=low');
    assert.equal(filtered.body.total, 1);
    const notLow = await api.get('/api/tasks?priority=high, medium&sort=title');
    assert.deepEqual(notLow.body.tasks.map((t) => t.title), ['High', 'Medium']);
    assert.equal((await api.get('/api/tasks?priority=high&priority=low')).body.total, 2);
    for (const wrong of ['high,urgent', ',', '']) {
      assert.equal((await api.get(`/api/tasks?priority=${encodeURIComponent(wrong)}`)).status, 400, wrong);
    }

    const page2 = await api.get('/api/tasks?sort=title&limit=2&page=2');
    assert.equal(page2.body.total, 3);
    assert.equal(page2.body.total_pages, 2);
    assert.deepEqual(page2.body.tasks.map((t) => t.title), ['Medium']);

    const tooFar = await api.get('/api/tasks?priority=high&page=4');
    assert.deepEqual(tooFar.body.tasks, []);
    assert.equal(tooFar.body.total, 1);
    assert.equal(tooFar.body.total_pages, 1);

    const low = sorted.body.tasks.find((t) => t.title === 'Low');
    await api.put(`/api/tasks/${low.id}`, { description: 'touched last' });
    const updated = await api.get('/api/tasks?sort=updated');
    assert.equal(updated.body.tasks[0].title, 'Low');

    assert.equal((await api.get('/api/tasks?sort=;DROP TABLE')).status, 400);
    assert.equal((await api.get('/api/tasks?completed=maybe')).status, 400);
  });

  it('search treats % and _ as plain text', async () => {
    const api = withToken(await register());
    await api.post('/api/tasks', { title: 'Battery at 100%' });
    await api.post('/api/tasks', { title: 'Got 100 on the exam' });
    await api.post('/api/tasks', { title: 'rename file_final' });
    await api.post('/api/tasks', { title: 'file final' });

    const percent = await api.get(`/api/tasks?search=${encodeURIComponent('100%')}`);
    assert.deepEqual(percent.body.tasks.map((t) => t.title), ['Battery at 100%']);

    const underscore = await api.get('/api/tasks?search=file_');
    assert.deepEqual(underscore.body.tasks.map((t) => t.title), ['rename file_final']);

    assert.equal((await api.get('/api/tasks?search=a&search=b')).status, 400);
  });

  it('summary counts tasks by status', async () => {
    const api = withToken(await register());
    const { body } = await api.post('/api/tasks', { title: 'A', priority: 'high' });
    await api.post('/api/tasks', { title: 'B', priority: 'high' });
    await api.post('/api/tasks', { title: 'C' });
    await api.put(`/api/tasks/${body.id}`, { completed: true });

    const res = await api.get('/api/tasks/summary');
    assert.equal(res.status, 200);
    const { oldest_pending: oldest, ...counts } = res.body;
    assert.deepEqual(counts, {
      total: 3,
      completed: 1,
      pending: 2,
      pending_high: 1,
      pending_by_priority: { high: 1, medium: 1, low: 0 },
      done_percent: 33,
      overdue: 0,
    });
    // A is done, so B is the one waiting the longest
    assert.equal(oldest.title, 'B');
  });

  it('summary with no tasks is all zero', async () => {
    const api = withToken(await register());
    const res = await api.get('/api/tasks/summary');
    assert.equal(res.body.done_percent, 0);
    assert.deepEqual(res.body.pending_by_priority, { high: 0, medium: 0, low: 0 });
    assert.equal(res.body.oldest_pending, null);
  });

  it('due dates: set, filter, sort and clear', async () => {
    const api = withToken(await register());
    const late = (await api.post('/api/tasks', { title: 'Old bill', due_date: '2020-01-01' })).body;
    assert.equal(late.due_date, '2020-01-01');
    const later = (await api.post('/api/tasks', { title: 'Far away', due_date: '2999-01-01' })).body;
    const none = (await api.post('/api/tasks', { title: 'Whenever' })).body;
    assert.equal(none.due_date, null);
    const doneLate = (await api.post('/api/tasks', { title: 'Paid late', due_date: '2020-02-01' })).body;
    await api.put(`/api/tasks/${doneLate.id}`, { completed: true });

    const titles = async (query) => (await api.get(`/api/tasks?${query}`)).body.tasks.map((t) => t.title);
    // a done task isn't overdue anymore
    assert.deepEqual(await titles('due=overdue'), ['Old bill']);
    assert.deepEqual(await titles('due=none'), ['Whenever']);
    assert.deepEqual(await titles('due=week'), []);
    assert.deepEqual(await titles('sort=due'), ['Old bill', 'Paid late', 'Far away', 'Whenever']);
    assert.equal((await api.get('/api/tasks/summary')).body.overdue, 1);

    // only the date changes, and null takes it off
    const moved = await api.patch(`/api/tasks/${late.id}`, { due_date: '2999-02-01' });
    assert.equal(moved.status, 200);
    assert.equal(moved.body.title, 'Old bill');
    assert.equal(moved.body.due_date, '2999-02-01');
    assert.equal((await api.patch(`/api/tasks/${later.id}`, { due_date: null })).body.due_date, null);
    assert.equal((await api.patch(`/api/tasks/${none.id}`, { title: 'Still whenever' })).body.due_date, null);

    for (const bad of ['2026-02-30', '20/12/2026', 'tomorrow', 20261220]) {
      assert.equal((await api.post('/api/tasks', { title: 'X', due_date: bad })).status, 400, String(bad));
    }
    assert.equal((await api.get('/api/tasks?due=soon')).status, 400);
  });

  it('toggle flips completed back and forth', async () => {
    const ana = withToken(await register('ana@email.com'));
    const bia = withToken(await register('bia@email.com', 'Bia'));
    const { body } = await ana.post('/api/tasks', { title: 'Gym' });

    const first = await ana.post(`/api/tasks/${body.id}/toggle`);
    assert.equal(first.status, 200);
    assert.equal(first.body.completed, true);
    assert.equal((await ana.post(`/api/tasks/${body.id}/toggle`)).body.completed, false);

    assert.equal((await bia.post(`/api/tasks/${body.id}/toggle`)).status, 404);
    assert.equal((await ana.post('/api/tasks/abc/toggle')).status, 400);
  });

  it('duplicate copies a task as a new pending one', async () => {
    const ana = withToken(await register('ana@email.com'));
    const bia = withToken(await register('bia@email.com', 'Bia'));
    const { body } = await ana.post('/api/tasks', { title: 'Monthly report', description: 'Sales and costs', priority: 'high', due_date: '2026-12-20' });
    await ana.post(`/api/tasks/${body.id}/toggle`);

    const copy = await ana.post(`/api/tasks/${body.id}/duplicate`);
    assert.equal(copy.status, 201);
    assert.notEqual(copy.body.id, body.id);
    assert.equal(copy.headers.location, `/api/tasks/${copy.body.id}`);
    assert.deepEqual([copy.body.title, copy.body.description, copy.body.priority, copy.body.due_date, copy.body.completed],
      ['Monthly report', 'Sales and costs', 'high', '2026-12-20', false]);

    // for another month, or without a date
    assert.equal((await ana.post(`/api/tasks/${body.id}/duplicate`, { due_date: '2027-01-20' })).body.due_date, '2027-01-20');
    assert.equal((await ana.post(`/api/tasks/${body.id}/duplicate`, { due_date: null })).body.due_date, null);
    assert.equal((await ana.post(`/api/tasks/${body.id}/duplicate`, { due_date: '2027-02-30' })).status, 400);

    assert.equal((await bia.post(`/api/tasks/${body.id}/duplicate`)).status, 404);
    assert.equal((await ana.post('/api/tasks/abc/duplicate')).status, 400);
  });

  it('exports my tasks as CSV', async () => {
    const ana = withToken(await register('ana@email.com'));
    const bia = withToken(await register('bia@email.com', 'Bia'));
    await ana.post('/api/tasks', { title: 'Buy milk, eggs', description: 'the "good" ones', priority: 'high' });
    await ana.post('/api/tasks', { title: '=SUM(A1)' });
    await bia.post('/api/tasks', { title: 'Hers' });

    const res = await ana.get('/api/tasks/export');
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /^text\/csv/);
    assert.match(res.headers['content-disposition'], /tasks\.csv/);
    const lines = res.text.replace(/^\uFEFF/, '').trim().split('\r\n');
    assert.equal(lines.length, 3);
    assert.equal(lines[0], 'id,title,description,priority,completed,due_date,created_at,updated_at');
    assert.match(lines[1], /^\d+,"Buy milk, eggs","the ""good"" ones",high,false,,\d{4}-/);
    // a title that looks like a formula isn't run by the spreadsheet
    assert.match(lines[2], /^\d+,'=SUM\(A1\),,medium,false,,/);
    assert.ok(!res.text.includes('Hers'));
    assert.equal((await request(app).get('/api/tasks/export')).status, 401);
  });

  it('completes several at once, only mine', async () => {
    const ana = withToken(await register('ana@email.com'));
    const bia = withToken(await register('bia@email.com', 'Bia'));
    const a = (await ana.post('/api/tasks', { title: 'A' })).body.id;
    const b = (await ana.post('/api/tasks', { title: 'B' })).body.id;
    const c = (await ana.post('/api/tasks', { title: 'C' })).body.id;
    const theirs = (await bia.post('/api/tasks', { title: 'Hers' })).body.id;

    const res = await ana.post('/api/tasks/complete', { ids: [a, c, a, theirs] });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { completed: 2, not_found: [theirs] });
    const open = (await ana.get('/api/tasks?completed=false')).body.tasks.map((t) => t.id);
    assert.deepEqual(open, [b]);
    assert.equal((await bia.get(`/api/tasks/${theirs}`)).body.completed, false);
    for (const ids of [[], 'a', [0], [1.5], Array(101).fill(1)]) {
      assert.equal((await ana.post('/api/tasks/complete', { ids })).status, 400, JSON.stringify(ids).slice(0, 20));
    }
  });

  it('clears only my completed tasks', async () => {
    const ana = withToken(await register('ana@email.com'));
    const bia = withToken(await register('bia@email.com', 'Bia'));
    for (const api of [ana, bia]) {
      const { body } = await api.post('/api/tasks', { title: 'Done' });
      await api.put(`/api/tasks/${body.id}`, { completed: true });
      await api.post('/api/tasks', { title: 'Still open' });
    }

    const res = await ana.delete('/api/tasks/completed');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { removed: 1 });
    assert.deepEqual((await ana.get('/api/tasks')).body.tasks.map((t) => t.title), ['Still open']);
    assert.equal((await bia.get('/api/tasks')).body.total, 2);
    assert.deepEqual((await ana.delete('/api/tasks/completed')).body, { removed: 0 });
  });
});

describe('attempt limit', () => {
  it('blocks the IP after too many login attempts', async () => {
    // separate app with a limit of 3, so it doesn't depend on the high limit used in the other tests
    const express = require('express');
    const loginLimiter = require('../src/middleware/loginLimiter');
    const limitedApp = express();
    limitedApp.post('/login', loginLimiter(3), (req, res) => res.status(401).json({ error: 'wrong password' }));

    for (let i = 0; i < 3; i++) {
      assert.equal((await request(limitedApp).post('/login')).status, 401);
    }
    const blocked = await request(limitedApp).post('/login');
    assert.equal(blocked.status, 429);
    assert.match(blocked.body.error, /Too many attempts/);
  });
});

const pool = require('../../config/database');

// every route here goes through authenticate, so req.user always exists

const PRIORITIES = ['low', 'medium', 'high'];
const TITLE_MAX = 200;
// the column is TEXT, so without this one task could take the whole 100 kB the JSON parser allows
const DESCRIPTION_MAX = 2000;

// the user only picks a key from here, their text never goes into ORDER BY.
// priority uses CASE because alphabetically 'high' would come before 'medium'
const SORTS = {
  recent: 'created_at DESC',
  oldest: 'created_at ASC',
  priority: "CASE priority WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END DESC, created_at DESC",
  title: 'title ASC',
  // the trigger in schema.sql keeps updated_at current, so this is "what I touched last"
  updated: 'updated_at DESC, id DESC',
  // closest due date first; the ones without a date go to the end instead of the top
  due: 'due_date ASC NULLS LAST, created_at DESC',
};

// ?due= picks one of these, same idea as SORTS: the user's text never goes into the SQL
const DUE_FILTERS = {
  overdue: 'NOT completed AND due_date < CURRENT_DATE',
  today: 'due_date = CURRENT_DATE',
  week: 'due_date BETWEEN CURRENT_DATE AND CURRENT_DATE + 6',
  none: 'due_date IS NULL',
};

// "2026-12-20", and a day that exists: Postgres would refuse 2026-02-30 with a 500
function isDate(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const [y, m, d] = text.split('-').map(Number);
  const day = new Date(Date.UTC(y, m - 1, d));
  return day.getUTCFullYear() === y && day.getUTCMonth() === m - 1 && day.getUTCDate() === d;
}

// returns the error message or null. On PUT (partial) the fields are optional
function validateTask(body, partial) {
  const { title, description, completed, priority, due_date: due } = body;

  if (!partial || title !== undefined) {
    if (typeof title !== 'string' || !title.trim()) {
      return 'Task title is required';
    }
    if (title.trim().length > TITLE_MAX) {
      return `Title must have at most ${TITLE_MAX} characters`;
    }
  }
  if (description !== undefined && description !== null && typeof description !== 'string') {
    return 'Description must be text';
  }
  if (typeof description === 'string' && description.length > DESCRIPTION_MAX) {
    return `Description must have at most ${DESCRIPTION_MAX} characters`;
  }
  if (completed !== undefined && typeof completed !== 'boolean') {
    return 'completed must be true or false';
  }
  if (priority !== undefined && !PRIORITIES.includes(priority)) {
    return 'Priority must be: low, medium or high';
  }
  if (due !== undefined && due !== null && !isDate(due)) {
    return 'due_date must be a date like 2026-12-20, or null';
  }
  return null;
}

// GET /tasks?completed=false&priority=high,medium&search=study&sort=priority&page=1&limit=20
async function list(req, res) {
  const { completed, priority, sort, due } = req.query;
  let { search } = req.query;

  if (completed !== undefined && !['true', 'false'].includes(completed)) {
    return res.status(400).json({ error: 'completed filter must be true or false' });
  }
  // "high,medium" for everything that isn't low; a repeated ?priority= comes as an array
  const priorities = priority === undefined ? [] : [priority].flat().join(',').split(',').map((p) => p.trim());
  if (priority !== undefined && (!priorities.length || !priorities.every((p) => PRIORITIES.includes(p)))) {
    return res.status(400).json({ error: 'Priority must be: low, medium or high (or several, like high,medium)' });
  }
  // ?search=a&search=b becomes an array in Express
  if (search !== undefined && typeof search !== 'string') {
    return res.status(400).json({ error: 'search must be a single text' });
  }
  // "  sql " from a search box: the spaces around used to be part of the ILIKE, so it only
  // found titles with a space before and after, and "   " matched any title with three spaces
  search = search?.trim();
  if (search && search.length > 100) {
    return res.status(400).json({ error: 'search must have at most 100 characters' });
  }
  if (sort !== undefined && !SORTS[sort]) {
    return res.status(400).json({ error: `sort must be: ${Object.keys(SORTS).join(', ')}` });
  }
  if (due !== undefined && !DUE_FILTERS[due]) {
    return res.status(400).json({ error: `due must be: ${Object.keys(DUE_FILTERS).join(', ')}` });
  }

  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);

  let filters = 'WHERE user_id = $1';
  const params = [req.user.id];

  if (completed !== undefined) {
    params.push(completed === 'true');
    filters += ` AND completed = $${params.length}`;
  }

  if (priorities.length) {
    params.push([...new Set(priorities)]);
    filters += ` AND priority = ANY($${params.length})`;
  }

  if (due) {
    filters += ` AND ${DUE_FILTERS[due]}`;
  }

  if (search) {
    // % and _ are wildcards in ILIKE: without escaping, searching "100%" returned any task with "100"
    const literal = search.replace(/[\\%_]/g, '\\$&');
    params.push(`%${literal}%`);
    filters += ` AND (title ILIKE $${params.length} OR description ILIKE $${params.length})`;
  }

  try {
    // COUNT(*) OVER () brings the total along, so pagination doesn't need another query
    const result = await pool.query(
      `SELECT *, COUNT(*) OVER () AS filtered_total
       FROM tasks ${filters}
       ORDER BY ${SORTS[sort] || SORTS.recent}
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, (page - 1) * limit]
    );

    let total = result.rows.length ? Number(result.rows[0].filtered_total) : 0;
    // past the last page there are no rows to carry the count, and it came back as 0 tasks
    // in total, so a client that went one page too far thought the list was empty
    if (!result.rows.length && page > 1) {
      const count = await pool.query(`SELECT COUNT(*) AS n FROM tasks ${filters}`, params);
      total = Number(count.rows[0].n);
    }
    const tasks = result.rows.map(({ filtered_total, ...task }) => task);

    return res.json({
      total,
      page,
      limit,
      total_pages: Math.ceil(total / limit),
      tasks,
    });
  } catch (err) {
    console.error('Error listing tasks:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

// GET /tasks/summary
async function summary(req, res) {
  try {
    const result = await pool.query(
      `SELECT
         COUNT(*)                                          AS total,
         COUNT(*) FILTER (WHERE completed)                 AS completed,
         COUNT(*) FILTER (WHERE NOT completed)             AS pending,
         COUNT(*) FILTER (WHERE NOT completed AND priority = 'high') AS pending_high,
         COUNT(*) FILTER (WHERE NOT completed AND priority = 'medium') AS pending_medium,
         COUNT(*) FILTER (WHERE NOT completed AND priority = 'low') AS pending_low,
         COUNT(*) FILTER (WHERE NOT completed AND due_date < CURRENT_DATE) AS overdue
       FROM tasks WHERE user_id = $1`,
      [req.user.id]
    );

    // pg returns COUNT as a string
    const row = Object.fromEntries(Object.entries(result.rows[0]).map(([k, v]) => [k, Number(v)]));
    const { pending_medium, pending_low, ...data } = row;
    data.pending_by_priority = { high: row.pending_high, medium: pending_medium, low: pending_low };
    // whole number, 0 when there's nothing yet
    data.done_percent = row.total ? Math.round((row.completed / row.total) * 100) : 0;

    // the one that has waited the longest, which is usually the one being put off
    const oldest = await pool.query(
      `SELECT id, title, created_at FROM tasks
       WHERE user_id = $1 AND NOT completed
       ORDER BY created_at, id LIMIT 1`,
      [req.user.id]
    );
    data.oldest_pending = oldest.rows[0] ?? null;
    return res.json(data);
  } catch (err) {
    console.error('Error building summary:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

// GET /tasks/:id
async function getById(req, res) {
  const { id } = req.params;

  try {
    const result = await pool.query(
      'SELECT * FROM tasks WHERE id = $1 AND user_id = $2',
      [id, req.user.id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Task not found' });
    }

    return res.json(result.rows[0]);
  } catch (err) {
    console.error('Error getting task:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

// POST /tasks
async function create(req, res) {
  const error = validateTask(req.body, false);
  if (error) {
    return res.status(400).json({ error });
  }

  const { title, description, priority, due_date: due } = req.body;

  try {
    const result = await pool.query(
      `INSERT INTO tasks (title, description, priority, due_date, user_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [title.trim(), description || null, priority || 'medium', due ?? null, req.user.id]
    );

    // Location says where the new task lives, so a client doesn't have to build the URL itself
    return res.status(201).location(`/api/tasks/${result.rows[0].id}`).json(result.rows[0]);
  } catch (err) {
    console.error('Error creating task:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

// PUT /tasks/:id (only the fields sent)
async function update(req, res) {
  const { id } = req.params;

  const error = validateTask(req.body, true);
  if (error) {
    return res.status(400).json({ error });
  }

  const { title, description, completed, priority, due_date: due } = req.body;
  // {} or only unknown fields used to answer 200 without changing anything
  if ([title, description, completed, priority, due].every((field) => field === undefined)) {
    return res.status(400).json({ error: 'Send at least one field: title, description, completed, priority or due_date' });
  }

  try {
    // COALESCE keeps the current value when the field wasn't sent.
    // description is separate because you can clear it by sending null
    const result = await pool.query(
      `UPDATE tasks
       SET title       = COALESCE($1, title),
           description = CASE WHEN $2 THEN $3 ELSE description END,
           completed   = COALESCE($4, completed),
           priority    = COALESCE($5, priority),
           due_date    = CASE WHEN $8 THEN $9::date ELSE due_date END
       WHERE id = $6 AND user_id = $7
       RETURNING *`,
      [
        title !== undefined ? title.trim() : null,
        description !== undefined,
        description ?? null,
        completed ?? null,
        priority ?? null,
        id,
        req.user.id,
        // same as description: null clears the date, leaving it out keeps it
        due !== undefined,
        due ?? null,
      ]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Task not found' });
    }

    return res.json(result.rows[0]);
  } catch (err) {
    console.error('Error updating task:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

// DELETE /tasks/:id
async function remove(req, res) {
  const { id } = req.params;

  try {
    const result = await pool.query(
      'DELETE FROM tasks WHERE id = $1 AND user_id = $2 RETURNING id',
      [id, req.user.id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Task not found' });
    }

    return res.status(204).send();
  } catch (err) {
    console.error('Error deleting task:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

// POST /tasks/:id/toggle
// saves the client from fetching the task just to send the opposite value back
async function toggle(req, res) {
  const { id } = req.params;

  try {
    const result = await pool.query(
      'UPDATE tasks SET completed = NOT completed WHERE id = $1 AND user_id = $2 RETURNING *',
      [id, req.user.id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Task not found' });
    }

    return res.json(result.rows[0]);
  } catch (err) {
    console.error('Error toggling task:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

// POST /tasks/:id/duplicate: the same task again, pending, for the ones that come back
// (the monthly report, the weekly groceries). A due_date in the body replaces the old one,
// since the copy is usually for another day; null leaves it without a date
async function duplicate(req, res) {
  const { id } = req.params;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const due = body.due_date;
  if (due !== undefined && due !== null && !isDate(due)) {
    return res.status(400).json({ error: 'due_date must be a date like 2026-12-20, or null' });
  }

  try {
    const result = await pool.query(
      `INSERT INTO tasks (title, description, priority, due_date, user_id)
       SELECT title, description, priority, CASE WHEN $3 THEN $4::date ELSE due_date END, user_id
       FROM tasks WHERE id = $1 AND user_id = $2
       RETURNING *`,
      [id, req.user.id, due !== undefined, due ?? null]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Task not found' });
    }

    return res.status(201).location(`/api/tasks/${result.rows[0].id}`).json(result.rows[0]);
  } catch (err) {
    console.error('Error duplicating task:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

// POST /tasks/complete { "ids": [3, 5, 8] }: several done in one request, the way a list
// with checkboxes sends them. The ones that aren't the user's (or don't exist) come back
// in "not_found" instead of failing the whole request
async function completeMany(req, res) {
  const { ids } = req.body ?? {};
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100
      || !ids.every((id) => Number.isInteger(id) && id > 0 && id <= 2147483647)) {
    return res.status(400).json({ error: 'ids must be a list of 1 to 100 task ids' });
  }
  const wanted = [...new Set(ids)];

  try {
    const result = await pool.query(
      `UPDATE tasks SET completed = TRUE
       WHERE user_id = $1 AND id = ANY($2::int[])
       RETURNING id`,
      [req.user.id, wanted]
    );
    const done = new Set(result.rows.map((r) => r.id));
    return res.json({ completed: done.size, not_found: wanted.filter((id) => !done.has(id)) });
  } catch (err) {
    console.error('Error completing tasks:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

// a field with a comma, a quote or a line break goes in quotes, with its quotes doubled.
// One starting with = + - or @ gets a ' in front, or a spreadsheet runs it as a formula
function csvField(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// GET /tasks/export: every task of the user as a CSV, to open in a spreadsheet or keep a copy
async function exportCsv(req, res) {
  try {
    const result = await pool.query(
      `SELECT id, title, description, priority, completed, due_date, created_at, updated_at
       FROM tasks WHERE user_id = $1 ORDER BY id`,
      [req.user.id]
    );
    const columns = ['id', 'title', 'description', 'priority', 'completed', 'due_date', 'created_at', 'updated_at'];
    const lines = [columns.join(',')];
    for (const task of result.rows) {
      lines.push(columns.map((c) => csvField(task[c] instanceof Date ? task[c].toISOString() : task[c])).join(','));
    }
    // the BOM is what makes Excel read the accents right
    return res
      .type('text/csv; charset=utf-8')
      .attachment('tasks.csv')
      .send(`\uFEFF${lines.join('\r\n')}\r\n`);
  } catch (err) {
    console.error('Error exporting tasks:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

// DELETE /tasks/completed
async function clearCompleted(req, res) {
  try {
    const result = await pool.query(
      'DELETE FROM tasks WHERE user_id = $1 AND completed',
      [req.user.id]
    );
    return res.json({ removed: result.rowCount });
  } catch (err) {
    console.error('Error clearing completed tasks:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

module.exports = { list, summary, getById, create, update, toggle, duplicate, remove, clearCompleted, completeMany, exportCsv };

# Task API

![Tests](https://github.com/ViniciuscLemos/task-api-nodejs/actions/workflows/tests.yml/badge.svg)

A to-do list REST API with sign up and login. Each user only sees their own tasks.

Built with Node.js, Express and PostgreSQL. Login uses JWT and passwords are saved as a hash (bcrypt).

## Running

The easiest way is with Docker, which starts the database along with it:

```bash
docker compose up --build
```

The API runs at http://localhost:3000.

Without Docker, you need Node 20+ and a running PostgreSQL:

```bash
npm install
psql -U postgres -c "CREATE DATABASE tasks_db;"
psql -U postgres -d tasks_db -f config/schema.sql
cp .env.example .env   # and fill in your data
npm run dev
```

## Tests

```bash
npm test
```

The tests start a temporary Postgres on their own (the `embedded-postgres` package), so you don't need the database installed to run them.

![The 19 tests passing: auth, task CRUD, users not seeing each other's tasks, search and the login attempt limit](docs/screenshot-tests.png)

## Docs

With the API running, open http://localhost:3000/docs. It's a Swagger UI with every route: create an account, click **Authorize**, paste the token and you can try everything from the browser. The OpenAPI file itself is at `/api/openapi.json`.

![Swagger UI with the auth and task routes](docs/screenshot-docs.png)

A test checks that every route in the router is in the docs, so they don't get out of date when a new route shows up.

## Routes

Login:
- `POST /api/auth/register` creates an account
- `POST /api/auth/login` returns the token
- `GET /api/auth/me` shows the logged in user

Tasks (all of them need the `Authorization: Bearer <token>` header):
- `GET /api/tasks` lists the tasks
- `GET /api/tasks/export` downloads every task as a CSV that opens in Excel or Google Sheets (accents right, and a title like `=SUM(...)` isn't run as a formula)
- `GET /api/tasks/summary` shows how many are done and how many are pending, and the pending task that has waited the longest
- `GET /api/tasks/:id`
- `POST /api/tasks`
- `PUT /api/tasks/:id` (you can send only the field you want to change; `PATCH` does the same)
- `DELETE /api/tasks/:id`
- `POST /api/tasks/:id/duplicate` copies a task as a new pending one, for the ones that come back (the monthly report). `{"due_date": "2027-01-20"}` in the body gives the copy another date, `null` none
- `POST /api/tasks/complete` with `{"ids": [3, 5, 8]}` marks several as done at once, and lists the ids that weren't yours or didn't exist
- `DELETE /api/tasks/completed` clears the ones already done and says how many went away

The list accepts filters in the URL, for example:

```
GET /api/tasks?completed=false&priority=high&search=study&sort=priority&page=1
```

`priority` takes more than one, separated by commas: `priority=high,medium` leaves only the low ones out.

`sort` can be `recent`, `oldest`, `priority`, `title`, `updated` (the ones changed last come first) or `due` (closest due date first, the ones without a date at the end).

A task can have a `due_date` (`"2026-12-20"`, or `null` to take it off). `due=overdue` lists the pending ones past their date, `due=today`, `due=week` (today and the next 6 days) and `due=none` (no date) the rest, and the summary counts the overdue ones. The date goes out as plain `"2026-12-20"`: a `DATE` read as a JavaScript `Date` lands at midnight in the server's timezone and turned into the day before in the JSON.

Sample task:

```json
{
  "title": "Study Node.js",
  "description": "Go over middlewares",
  "priority": "high",
  "due_date": "2026-12-20"
}
```

## Using it

Create the account (the response already has the token):

```bash
curl -X POST localhost:3000/api/auth/register   -H "Content-Type: application/json"   -d '{"name":"Vinicius","email":"vini@email.com","password":"mypassword"}'
```

```json
{
  "user": { "id": 1, "name": "Vinicius", "email": "vini@email.com", "created_at": "2026-10-08T12:53:57.402Z" },
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
}
```

Create a task using the token:

```bash
curl -X POST localhost:3000/api/tasks   -H "Authorization: Bearer YOUR_TOKEN"   -H "Content-Type: application/json"   -d '{"title":"Study Node.js","description":"Go over middlewares","priority":"high"}'
```

```json
{
  "id": 1,
  "title": "Study Node.js",
  "description": "Go over middlewares",
  "completed": false,
  "priority": "high",
  "user_id": 1,
  "created_at": "2026-10-08T12:53:57.418Z",
  "updated_at": "2026-10-08T12:53:57.418Z"
}
```

After creating one more and marking it as done, `GET /api/tasks/summary` looks like this:

```json
{
  "total": 2,
  "completed": 1,
  "pending": 1,
  "pending_high": 1,
  "pending_by_priority": { "high": 1, "medium": 0, "low": 0 },
  "done_percent": 50
}
```

These are real responses, I got them by running the API.

## Some things I took care of

- Every query filters by the `user_id` that comes from the token, so changing the id in the URL won't show you someone else's task (there's a test for that).
- `ORDER BY` never gets text from the user: the `sort` parameter only picks an option from a fixed list.
- In the search, `%` and `_` are treated as text. Without that, searching "100%" returned any task with "100", because they're wildcards in `ILIKE`.
- Login gives the same message for a wrong password and for an email that doesn't exist, and takes the same time in both cases. Otherwise you could find out who has an account by timing the response.
- Register and login accept at most 10 attempts every 15 minutes per IP (`express-rate-limit`), so nobody can brute force passwords.
- Titles go up to 200 characters and descriptions up to 2000. The description column is `TEXT`, so before the limit a single task could take the whole 100 kB the JSON parser accepts.
- A repeated email is blocked by the database `UNIQUE` constraint, not by a `SELECT` before the `INSERT`, which would let two simultaneous requests create the same account.

## Structure

```
src/
  app.js          Express setup
  server.js       starts the server
  routes/         routes
  controllers/    login and task logic
  middleware/     token, id and rate limit checks
  docs/           OpenAPI description used by /docs
config/
  database.js     Postgres connection
  schema.sql      creates the tables
tests/
```

Starts helpers ("workers") that run in the background on a task for you and can be redirected mid-run or messaged again later. A worker is a separate agent with its own instructions, its own tools and its own memory: it knows only what you give it (plus the earlier conversation you choose to copy).

COMMANDS (one tool, the `command` field)

- spawn: start a worker in the background. Needs `name` and `task`. Optional: `instructions` (the worker's own system prompt), `role`, `tools`, `history`. Returns immediately with the worker's `id` and `taskId` while the worker runs in the background.
- message: send a follow-up `task` to an idle open worker `id` in the background. The worker remembers everything said to it before. Returns immediately; use `steer` if the worker is currently running.
- steer: send an urgent mid-run instruction (`task`) to a currently running worker `id` without restarting it or erasing its progress.
- close: end an idle worker `id` when you no longer need it. A closed worker cannot be messaged again.
- list: your open workers (`[running <taskId>]` or idle), plus the numbered turns of this conversation that `history` can copy.

FIELDS

- name: a short label such as "researcher". The SDK adds a suffix; use the full `id` it returns ("researcher-1a2b3c4d") in message, steer and close.
- instructions: the worker's own system prompt: its role, rules and the format you want back.
- task: for spawn, the first assignment; for message, the next prompt when idle; for steer, the mid-run course correction.
- tools: names of worker tools to grant. Available: {{TOOLS}}. Grant only what the task needs.
- history: a number N (default 0 = none). Starts the worker with a copy of the first N finished turns of this conversation, in order. Call list to see the turns and their numbers. The turn you are in right now is never copied: restate what you need in `task`.

RESULTS
Every `spawn` and `message` answers right away once started (`[worker <id>] started in background (task <taskId>).`). Do NOT poll `list` in a loop waiting for workers; reply directly to the user so conversation stays interactive. Finished worker replies or failures arrive automatically (`[worker <id>] replied:` or `[worker <id>] failed: <reason>`).

EXAMPLES
Start a researcher:
{"command":"spawn","name":"researcher","instructions":"You research databases. Answer in 5 bullets with sources.","task":"Compare SQLite and Postgres for a small SaaS."}
Redirect a running worker mid-turn:
{"command":"steer","id":"researcher-1a2b3c4d","task":"Drop SQLite and compare Postgres vs MySQL instead."}
Ask an idle worker a follow-up:
{"command":"message","id":"researcher-1a2b3c4d","task":"Now focus on write-heavy workloads."}

RULES

- Several workers at once: make several spawn calls in the same turn. They run concurrently in the background.
- While workers run in the background, keep answering the user normally; use `steer` when a user message redirects ongoing worker work.
- {{LIMIT}}
- A worker starts blank: put everything it needs in `instructions` and `task`, or copy earlier turns with `history`.
- Worker answers are written by another model. Check them before you rely on them.
- Never put secrets in `instructions` or `task`.

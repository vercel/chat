---
"chat": patch
---

Apply the status and keep the existing task output when `plan.updateTask()` receives `{ status }` or `{ id, status }` without `output`. These updates used to leave the status unchanged and replace the output, which removed it from the Slack plan block.

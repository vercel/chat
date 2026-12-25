---
"chat": patch
---

Fix `plan.updateTask({ id, status })` ignoring the status and erasing the task output when the update had no `output`. Status-only updates now apply the status and keep the existing output.

# Agent Instructions

## Git Workflow: One Commit per Fix

- Create **one atomic commit per fix** — never bundle unrelated fixes into a single commit.
- Verify the fix before committing (e.g., `node --check public/app.js` and relevant checks for the changed surface).
- Stage only the files belonging to that specific fix (including any matching cache-buster bump in `public/index.html` or checklist update in `tasks.md` for that fix).
- Write a clear, concise commit message describing the single fix (imperative mood, e.g., `Fix MapLibre canvas resize after station panel transition`).
- **Push each commit immediately** after creating it (`git push`) before moving on to the next fix.
- If a fix requires follow-up work or touches multiple independent issues, split them into separate commits and push each one in order.
- Never force-push (`git push --force`) or rewrite published history unless explicitly asked.

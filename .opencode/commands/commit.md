---
description: Group local changes into small conventional commits with a body and milestone, after the user confirms
---

Milestone for these commits: $ARGUMENTS

Current changes:
!`git status --short`
!`git diff --stat`

Steps:

1. If the milestone above is empty, ask the user which milestone (for example M3) and wait.
2. Run `npm run check`. If it fails, show the output and stop.
3. Read the diffs (`git diff`, and `git diff --cached` if anything is staged). Group the changed files into commits so that each commit has one concern and stays under about 200 changed lines (AGENTS.md E1). Keep edge/ changes separate from assistant/, scripts/ and docs/ changes.
4. Show the plan as a numbered list. For each commit give the files and the full message in English, in this format:
   - Subject: `type(scope): summary` — type is one of feat, fix, docs, refactor, test, chore, style; the scope is required and is one of assistant, scripts, edge, docs, test, opencode, rules, repo; imperative mood; at most 72 characters.
     Scopes: rules = AGENTS.md and project rule documents; repo = repo-wide config or formatting; docs = files under docs/; use the most specific scope that covers every file in the commit.
     Types: feat = new behaviour; fix = wrong behaviour corrected; docs = documentation only; refactor = code structure, same behaviour; test = tests only; chore = config, dependencies, tooling; style = formatting only. If a commit fits two types, pick the one that matters most to a reviewer.
   - Body: one or two sentences on why the change was needed.
   - Last line: `Milestone: <milestone>`.
     If one file mixes two concerns, say so and put it in one commit.
5. Stop and wait. Only continue when the user replies "yes".
6. For each commit, in order: `git add <listed files only>` then `git commit -m "<subject>" -m "<body>" -m "Milestone: <milestone>"`. Never use `git add -A` or `git add .`. The Milestone line is the only trailer allowed: never add Co-authored-by or any other trailer, and never mention AI tools in messages.
7. Never run `git push`. At the end, show `git status --short` and `git log -<number of commits>`.

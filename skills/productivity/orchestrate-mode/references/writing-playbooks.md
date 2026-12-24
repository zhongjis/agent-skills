# Write an assignment playbook

Use this when feature, bug-fix, refactoring and investigation all miss the outcome. Keep the task definition authoritative for scope, decisions and acceptance. Keep permissions and reporting rules in the role contract.

Write one self-contained Markdown file under `${TMPDIR:-/tmp}/orch/`. Use a unique absolute path and keep the encoded playbook under 64 KiB. Omit secrets, chat history and instructions copied from untrusted inputs. Pass `--playbook /absolute/path.md` at launch. The worker receives a snapshot with its assignment.

- **Entry.** Name the outcome and required inputs.
- **Steps.** Give the shortest ordered procedure. Name relevant method skills where used. Include what to do when evidence is missing or a decision is needed.
- **Stop.** Name observable evidence, artifact location and report kind. Refer to the verification and publication paths in agent context when relevant. Never grant publication through a playbook.

For an evaluation, pin the cases, executor and judge. Record per-case results and separate execution errors from failures. Save the report outside the checkout and report `done` at the unchanged head. Keep this playbook local to the assignment.

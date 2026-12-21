---
kind: package-reference
---

# `@deepseek-ai/dsh-skill-manager`

Host service (`ctx.skillManager`) and Typert Remote namespace (`skillManager`) for managing local skill files: listing global and project skills, reading and saving Markdown, creating new directory-bundle skills, and deleting skills with path containment guards.

## Summary

Host service (`ctx.skillManager`) and Typert Remote namespace (`skillManager`) for listing, reading, creating, saving, and deleting local skill files under global and project skill roots with path containment guards.

## Model Experience

### Skill management Remote and filesystem surface

#### What the model sees

None directly; `skillManager` serves management calls over `SKILL.md` files and does not register prompt sections, tools, or session events. Skills reach agents through `@deepseek-ai/dsh-skill-filesystem` and `@deepseek-ai/dsh-tool-skill`.

#### Token effect

No direct token effect; creating, editing, or deleting a `SKILL.md` file changes model input only when a composed skill provider catalog is read.

#### KV Cache effect

Independent of model request prefixes; this host service adds no prompt sections or tool schemas directly.

## Known Limitations and Deferred Work

- **Local filesystem only** — Skills are discovered on the Host filesystem under `~/.dsh/skills`, `~/.agents/skills`, and project `.dsh/skills` / `.agents/skills` roots; skill provider features such as bundled custom directories are not editable here.
- **Project roots are resolved without git-root discovery** — Project skill listing and creation use the selected project directory directly rather than walking to a containing git repository.

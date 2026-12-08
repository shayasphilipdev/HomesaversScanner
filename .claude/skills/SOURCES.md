# Project skill sources

Plain folder copies (no plugins, no marketplace, no `npx skills`).

- **impeccable** — skill version 4.13.1 (bundled engine pin 0.1.35). Apache 2.0.
  Source: https://github.com/pbakaus/impeccable (`.claude/skills/impeccable`).
  Installed 2026-12-08. Design hook NOT switched on. The `scripts/impeccable`
  launcher downloads its own engine binary from the repo's GitHub releases on
  first use (checksum-verified against `scripts/engine-checksums.txt`); that is
  expected.
- **ux-heuristics**, **improve-retention**, **hooked-ux** —
  github.com/wondelai/skills @ 436074a. MIT. Installed 2026-12-08.
  Markdown-only (SKILL.md + references, no scripts). Upstream LICENSE copied to
  `ux-heuristics/LICENSE.wondelai`.
- **ui-ux-pro-max** — github.com/nextlevelbuilder/ui-ux-pro-max-skill @
  e052565. MIT. Installed 2026-12-08. Only the `ui-ux-pro-max` skill was taken
  from the repo (the repo also bundles other skills, left out). SKILL.md +
  local CSV/JSON data + `references/` + `scripts/` (plain Python 3 stdlib search
  helpers over the bundled data — no network calls, nothing runs on copy; the
  only URLs in the scripts are Google-Fonts strings written into generated HTML
  previews). Upstream LICENSE copied to `ui-ux-pro-max/LICENSE.nextlevelbuilder`.

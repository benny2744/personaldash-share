# opencode meeting agents

OpenCode reads formatter definitions from its host directories. The direct-model formatter reads Markdown from the application filesystem. For a shared Docker deployment, verify that the runtime user can read `/app/lib/meetingPipeline/opencode/agents/meeting-default.md` in the image.

## Install

Copy the `.md` files into the opencode global agents directories — **both** the
singular and plural forms, because installed opencode versions read both and a
stale copy in one silently shadows updates in the other:

```sh
mkdir -p ~/.config/opencode/agent ~/.config/opencode/agents
cp lib/meetingPipeline/opencode/agents/*.md ~/.config/opencode/agent/
cp lib/meetingPipeline/opencode/agents/*.md ~/.config/opencode/agents/
```

The document parser assumes a separate `libreoffice-converter` service is
running on the opencode host at `http://localhost:8083`. See
`services/libreoffice-converter/` for the service definition and
`docker-compose.yml` for deployment.

Verify the running OpenCode v2 service with authenticated `GET /api/agent`. Its `data` array contains each formatter name and its `system` prompt. Compare the prompt with the source Markdown body after the YAML frontmatter. If a served prompt is stale, follow the host’s attended restart procedure and check the endpoint again.

## What each agent does

- `meeting-default` — the generic meeting formatter used for ALL meeting types
  unless overridden. It returns the `meeting_analysis_v1` JSON contract
  (`schema_version`, `summary_en`, `meeting`, `entities`, `decisions`,
  `action_items`, `entity_updates`, `frontmatter_extra`) — the semantic source
  of truth persisted as `meeting_jobs.analysis_json`. The Chinese summary is
  NOT produced by the agent; the pipeline translates `summary_en` on the light
  model tier. Pure text-in/JSON-out: `edit`, `bash`, and `webfetch` are denied.
- `meeting-linker` — read-only fuzzy entity resolver + link linter
  (`edit`/`bash`/`webfetch` denied; `read`/`glob`/`grep` + `/find` only). Returns
  the linker JSON contract; code applies exact matches via the write-back path.
- `meeting-document-parser` — extracts raw text from supplementary meeting
  documents (resumes, PDFs, Word/Excel/PowerPoint, markdown, HTML, etc.). Uses
  the attached file directly when possible; for office/PDF files it can call the
  separate LibreOffice converter service at `http://localhost:8083/convert`.

## Evidence and timing

Advice stays in the discussion until someone accepts it or receives an explicit assignment. Preserve a spoken deadline such as “early March” in `due_text`, with `due_precision` set to `window` and `due` set to null.

## Editing formats

Install updated definitions in both host directories and rebuild the application image for the direct-model formatter. The shared package uses the bundled default when a matching subtype file is absent.

## Agent-name resolution

`lib/meetingPipeline/formatAgent.js` resolves the agent for every meeting type
to the generic `meeting-default`, unless you provide a custom mapping via the
`OPENCODE_AGENT_BY_TYPE` env var (JSON object of
`{ "Meeting Type": "agent-name" }`). Define your own per-type agents (copy
`meeting-default.md`, tailor the `##` sections, install on the opencode host)
and map them by meeting-type name — e.g.
`OPENCODE_AGENT_BY_TYPE='{"Client":"meeting-client"}'`. The linker agent is
always `meeting-linker`; the document parser is always `meeting-document-parser`.

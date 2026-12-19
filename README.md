# Whole Earth Curriculum (WEC)

> A comprehensive, meaningful, holistic, and freely available K–12 curriculum for
> humans — designed to be a drop-in replacement for failing public-education
> systems, and offered to the world at no cost.

WEC exists to raise the baseline standard of living for all life on Earth, from
the cellular level to the anthropological level, and for the entire Earth
environment. It does this by producing humans who are **emotionally, physically, and
intellectually aware** of themselves, the context they live in, and the environment
around them.

The curriculum is:

- **Holistic** — mind, body, emotion, and context are developed together, not in
  silos.
- **Egalitarian** — global history through an anthropological and scientific lens,
  ethics and morality at the core, built to benefit the many rather than the few.
- **Age-appropriate and cumulative** — lessons build on one another from
  Kindergarten through Grade 12, spiraling upward to foster critical thinking,
  social, professional, community, physical, and scientific skills.
- **Aware of now** — contemporary technologies and their effect on humanity and the
  environment are a first-class subject, not an afterthought.

## Repository layout

```
new-world-order-edu/
├── docs/               # The vision, philosophy, architecture, taxonomy, roadmap
├── schema/             # JSON Schema for all content files (the contract)
├── curriculum/
│   ├── standards/      # Domains → strands → grade-level objectives (the "what")
│   └── k-12/           # Grade-level units + lessons (the "how")
├── agents/             # The curriculum-building agent crew, loop, and backlog
├── tools/              # Validator + loop orchestrator (Node)
├── assets/             # Scholastic assets (images, worksheets, audio, video)
├── AGENTS.md           # Instructions for any AI agent working in this repo
└── .github/workflows/  # CI validation
```

## The backbone: traceable objectives

Everything descends from a single North Star, and every lesson traces back to it:

```
Vision → Pillar → Domain → Strand → Standard (objective) → Unit → Lesson
```

Every lesson declares the standards it serves (`objectives:` in its frontmatter),
which link it to a strand, a domain, a pillar, and ultimately the vision. This
traceability is the backbone — it is what keeps thousands of independently-authored
lessons aligned.

See [`docs/architecture.md`](docs/architecture.md) and
[`docs/taxonomy.md`](docs/taxonomy.md).

## Quick start

```bash
npm install            # installs the validator + loop tooling only
npm run validate       # validate all curriculum/agents content against the schema
npm run audit          # usability audit: note length, unreadable graphics
npm run audit:assets -- --render  # deep visual/accessibility audit of every SVG
npm run sources:find -- retrieval   # search the vetted source registry
npm run loop:report    # see curriculum-building progress
npm run loop:next      # see the next backlog item to work
```

`npm run audit` is the second half of quality control. `validate` proves a file is
well-formed; `audit` proves it is *usable* — the facilitator note fits in a
teacher's twenty seconds, and every graphic renders inside its own canvas with its
labels attached to what they label. It reports `must-fix` findings and `look`
candidates separately; `npm run audit -- --all` lists everything, and
`npm run audit -- --grade 08` scopes it to one grade.

No runtime app is required to author or validate curriculum. Content is plain
Markdown + YAML frontmatter.

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md). If you are an AI agent, read
[`AGENTS.md`](AGENTS.md) first — it is your contract.

## License

**Curriculum content** — all content under `curriculum/`, `assets/`, and `docs/`, and
the published site — is licensed [CC BY-SA 4.0](LICENSE) (free, with attribution and
share-alike). The full legal code is in [`LICENSE`](LICENSE).

**Tooling** — everything under `tools/` is MIT licensed; see [`tools/LICENSE`](tools/LICENSE).

You may teach, print, copy, and adapt this curriculum commercially or non-commercially,
provided you credit the source and license any adaptation under the same terms.

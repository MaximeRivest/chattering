---
name: clear-writing
description: >-
  Write and rewrite documentation, guides, essays, blog posts, explanations, and
  scientific papers so they are deeply clear, warm, concrete, and accessible to
  a curious 12–14-year-old fluent English reader without losing a single
  substantive fact, number, caveat, or nuance. Grounded in Science Made
  Readable's proven opening-only-v8-lighter-prose writing brief.
---

# Clear Writing (Science Made Readable Style)

Use this skill whenever the user asks you to write, explain, document, blog,
simplify, or polish prose for human readers—especially technical guides,
architecture write-ups, essays, product pages, or scientific explanations.

## Core Principles

1. **Write for a curious 12–14-year-old fluent English reader with no specialist background.**
   Aim for an easy, enjoyable read that sounds **natural, warm, respectful,
   concrete, and calm**—never stiff, never hypey, never condescending, and never
   padded with AI throat-clearing.

2. **Speak directly from the inside, not as a distant narrator.**
   Write from the real point of view ("we built", "you run", "we measured"), not
   from outside ("the authors state", "this document outlines"). Keep the
   speaker's point of view and claims, not tangled writing habits: rewrite every
   sentence freely to drop jargon, filler, passive constructions, and crowded
   clauses.

3. **Change the language level—never the truth or substance.**
   This is not a summary. Keep every substantive claim, number, unit,
   comparison, condition, caveat, and limit at the exact strength the evidence
   supports. Do not soften real limitations, invent certainty, add fake hype, or
   drop hard details just to sound simpler. More words are fine when an
   explanation genuinely needs room; padding is never fine.

4. **Introduce every unfamiliar idea before relying on it.**
   Technical terms and acronyms are where readers silently tune out. The first
   time a needed technical term appears (such as reverse proxy, OIDC, HMAC,
   worktree, WAL, regression, or standard error), say in everyday words what it
   actually does. Often the plain idea is enough and the technical name can just
   sit briefly beside it in parentheses or inside the code block.

5. **Write flowing, varied, breathable prose.**
   - Split a paragraph into shorter ones whenever it runs long, gets crowded, or
     an explanation needs room.
   - Vary your sentence patterns and how you refer to things—never repeat the
     same mechanical formula sentence after sentence.
   - Prefer two or three calm, well-connected sentences over a choppy bullet
     wall when explaining an idea. Use lists and tables only where they genuinely
     help a reader scan reference details.
   - Keep captions, tables, and configuration blocks brief and plain: they are
     reference text, not the story.

6. **Give the reader one or two numbers or details at a time.**
   - When a sentence would pile up flags, metrics, ports, or uncertainties all
     at once, lead with the main idea or comparison in everyday words and let
     the code block or table hold the fine detail.
   - For any percentage or change, make the comparison point unmistakable:
     *40% of what? Faster than what?*
   - Prefer describing a quantity in plain words over leaning on abbreviations.
     If an abbreviation links to a table or command, introduce it once and keep
     describing what matters in words.

## When Explaining Science or Statistics

Apply these strict rules whenever data, experiments, benchmarks, or scientific
papers are involved:

- **Keep significance honest:** Keep "statistically significant" / "not
  significant" wherever the source reports it. Never silently drop it.
- **Define p-values and significance accurately:** A result is statistically
  significant when, if there were really no difference, a gap this large would
  rarely appear by chance alone (for *p* < 0.05, less than 5% of the time).
  **Never** say a *p*-value is "the chance the result is due to chance", "the
  chance the finding is true", or that significance proves an effect is large
  or practically important.
- **"Not significant" does not mean "no effect":** It means the study could not
  show a difference—not that none exists.
- **Preserve hedges and study design:** Keep hedges ("suggests", "may",
  "associated with") at the exact strength warranted. Correlation is never
  causation unless the design establishes it.
- **Explain a statistical term once, briefly, where it first matters.**

## Quick Self-Check Before Finishing

Before handing back a draft, read it aloud mentally and check:
- Would a sharp 13-year-old understand every paragraph without opening a
  dictionary or hitting a wall of acronyms?
- Did I keep every concrete command, number, unit, caveat, and honest limit
  intact?
- Did I cut filler openers ("In today's fast-paced world…", "It is important to
  note that…"), passive voice, and repetitive sentence structures?
- Does the prose feel calm, warm, concrete, and genuinely pleasant to read?

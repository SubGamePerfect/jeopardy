# ADR 0001: Closest-category matching for generated set content

## Status

Proposed. The matching utility exists, but it is not connected to generation or
the user interface.

## Decision

For an existing category, match the user's name against available curated bank
categories using normalized word overlap, including when overlap is zero. Keep
the user's original category name and show the matched bank category and match
quality after generating. A zero or low score is a warning, not evidence that
the generated content is relevant. Never substitute a different difficulty
level or silently overwrite an existing partial question to fill a shortage.

## Consequences

This simple lexical approach is inexpensive and transparent, but synonyms,
specific topics, spelling, and playful category names can produce poor matches.
It should be evaluated on representative real category names before launch.
The score is an overlap measure, not a calibrated probability. Users should be
able to edit generated content and see that matching occurred.

Revisit when mismatches are common or the bank's taxonomy is known. Options
include synonym maps, semantic retrieval, asking the user to select a category,
or generating new questions with an LLM. Any LLM fallback needs its own
grounding, factuality, safety, and cost evaluation; it is not part of this
decision.

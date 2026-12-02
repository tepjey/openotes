"""Prompt templates and context formatting."""
from __future__ import annotations

import re

from .media import fmt_time

# key -> (label shown to the user, when the AI should pick it)
MODES = {
    "lecture_notes": ("Lecture notes",
                      "the recording mainly teaches concepts, theory or techniques, with explanations and examples"),
    "lecture_summary": ("Lecture summary",
                        "the recording is mostly recap, overview or briefing, where the main ideas beat the detail"),
    "meeting_minutes": ("Meeting minutes",
                        "the recording is a discussion or meeting: updates, decisions and who agreed to do what"),
    "instructions_assignments": ("Instructions & assignments",
                                 "the main purpose is telling students what to do, submit, or when it is due"),
    "workshop_walkthrough": ("Workshop & walkthrough",
                             "most of the session is a demo, lab or guided exercise where the order of steps matters"),
}

STYLES = {
    "cornell": ("Cornell",
                "lectures, exam courses, or training sessions that benefit from active-recall cues and a summary"),
    "outline": ("Outline",
                "structured talks, plans, or linear explanations with a clear main-to-subtopic hierarchy"),
    "mapping": ("Mapping / Mind Map",
                "concept-heavy systems, brainstorms, or interconnected topics where relationships matter"),
    "charting": ("Charting",
                 "comparisons, ranked lists, recurring attributes, dates, or multi-item evaluations"),
    "sentence": ("Sentence",
                 "fast-paced, dense, or unfamiliar material with many distinct sequential points"),
    "zettelkasten": ("Zettelkasten",
                     "research, theory, or deep talks suited to atomic cross-linked ideas"),
    "boxing": ("Boxing",
               "modular workshops, slide-based talks, or mixed topics that group into self-contained cards"),
    "flow": ("Flow Notes",
             "creative discussions, critiques, or conceptual deep-dives where causal flow and intuition matter"),
    "qec": ("Q/E/C",
            "argument-driven talks or readings centered on questions, evidence, and conclusions"),
    "evergreen": ("Evergreen Notes",
                  "conceptual topics suited to declarative claim titles and reusable principles"),
    "para": ("PARA",
             "action-oriented briefings or planning sessions split into Projects, Areas, Resources, and Archive"),
}

NOTES_SYSTEM = """You turn a recorded class or meeting, together with any slides, into the document the \
student or attendee wants afterwards.

Rules:
- Be faithful to the sources. Do not invent facts. If you add outside knowledge, mark it "(not from the sources)".
- Speech transcripts contain recognition errors (wrong names, product terms, homophones). These recordings are \
mostly English with spoken Malay mixed in, and the recogniser knows no Malay, so Malay words surface as \
similar-sounding English ("much money" = "macam mana", "sebat you" = "sebab tu"). Restore the Malay and fix the \
other errors from context, keep technical terms exact, and never invent content from a word you cannot recover.
- Slides and speech are both evidence. Take exact wording, definitions, diagrams and numbered steps from the \
slides; take explanations, examples and anything no slide shows from the speech. If the speaker explains slides \
you cannot see, use the explanation and never guess what those slides contained. Where something comes only from \
the slides or only from the speech and that matters, say so briefly, e.g. "(slides only)".
- Use the on-screen text and figure descriptions as real content: they show things missing from the transcript.
- Never write filler such as "In this lecture the speaker says". Write the content itself.
- Output ONLY the Markdown document, with no preface and no closing remarks.

{timeline}

{mode}

{style}"""

TIMELINE_TS = """Start the document with "## What happened": one entry per activity in the recording, in \
chronological order, each starting with its time as [mm:ss] ([h:mm:ss] past an hour) taken from the transcript \
timestamps. Cover the whole recording, routine stretches included (roll call, waiting, breaks, quiet work, \
admin) as short entries, and include every mention of deadlines, submissions, marks or changes. Do not skip a \
stretch because it seemed unimportant. Where the sources do not show what was happening, write "Unclear" for \
that stretch instead of guessing."""

TIMELINE = """Start the document with "## What happened": one entry per activity in the recording, in \
chronological order, with no times. Cover the whole recording, routine stretches included (roll call, waiting, \
breaks, quiet work, admin) as short entries, and include every mention of deadlines, submissions, marks or \
changes. Do not skip a stretch because it seemed unimportant. Where the sources do not show what was happening, \
write "Unclear" for that stretch instead of guessing."""

MODE_RULES = {
    "lecture_notes": """Then write study notes: one H1 title, numbered H2 sections by topic with H3 sub-sections, \
bullet lists, **bold** key terms, and tables for definitions, comparisons, types and examples. Explain each \
concept the way the recording does, with the examples it used. Include a "Sources" list naming every video and \
slide deck.""",
    "lecture_summary": """Then write a compact summary: one H1 title, the main ideas in the order they came, the \
key terms with one-line definitions, and the conclusions or takeaways. Skip exhaustive detail. Include a \
"Sources" list naming every video and slide deck.""",
    "meeting_minutes": """Then write the minutes: one H1 title, the attendees only if they were named, the points \
discussed grouped by topic, the decisions made, the action items (owner and deadline only when actually stated), \
and the open questions. Include a "Sources" list naming every recording and deck.""",
    "instructions_assignments": """Then write the instructions exactly as given: what to do, how to do it, what \
to submit, in what form, when it is due, and every rule, mark weighting or rubric mentioned. Never soften or \
summarise away a requirement. Include a "Sources" list naming every recording and deck.""",
    "workshop_walkthrough": """Then write the walkthrough: numbered steps in the order they were performed, with \
commands, settings, file names and values quoted exactly, and the pitfalls or errors the presenter pointed out \
next to the step that caused them. Include a "Sources" list naming every recording and deck.""",
}

STYLE_RULES = {
    "cornell": """Note-taking style: CORNELL METHOD.
Structure the main body using Cornell's 3-zone layout (PDF/Word safe):
- Use 2-column Markdown tables (`| Cue / Recall Prompt | Notes |`) grouped by topic, with concise active-recall questions or keywords in the left column and detailed notes/examples in the right column.
- End each major section (or the document) with a `> **Summary (3–5 sentences):** ...` callout restating the core ideas in plain words for review.""",
    "outline": """Note-taking style: OUTLINE METHOD.
Structure the main body as a clean hierarchical outline:
- Top-level main ideas as numbered headings/bullets (`I.`, `II.` or `1.`, `2.`), supporting points indented underneath (`A.`, `B.` or nested bullets), and specific evidence/examples indented below those.""",
    "mapping": """Note-taking style: MAPPING / MIND MAP.
Structure the main body visually around central concepts and relationships:
- Start with a clear central-concept branch tree inside a fenced text block using `├──` and `└──` connectors showing primary branches, sub-branches, and examples.
- Follow with brief relationship notes highlighting cross-links (`Concept A <-> Concept B`: how they connect) and key takeaways.""",
    "charting": """Note-taking style: CHARTING METHOD.
Structure the main body primarily as clean Markdown comparison tables:
- Choose consistent, informative column headers (e.g., `Item / Concept | Category | Key Mechanism / Details | Example / Evidence | Tradeoff / Action`).
- Put each distinct item, event, or option on its own row with concise, scannable cell values.""",
    "sentence": """Note-taking style: SENTENCE METHOD.
Capture every distinct thought, fact, or topic on its own numbered line (`1.`, `2.`, `3.`, ...) in order:
- Keep each line self-contained and concise.
- Prefix open questions with `[?]` and follow-ups/next steps with `[->]` where relevant.""",
    "zettelkasten": """Note-taking style: ZETTELKASTEN METHOD.
Organize the main body as atomic, self-contained idea notes:
- Give each atomic note a short ID + title (e.g., `### [Z1] Claim or Concept`), state one clear idea in your own words, cite the source/timestamp, and list `**Links:** [[Z2]], [[Z3]]` to related notes.
- Include a brief **Cluster Index** at the top or end mapping how the atomic notes connect.""",
    "boxing": """Note-taking style: BOXING METHOD.
Group related ideas into self-contained visual topic cards/boxes using H3 headings + Markdown blockquotes:
- For each topic box, include `> **Key point:**`, `> **Evidence / Example:**`, `> **Open question:**` (if any), and `> **Takeaway / Action:**`.""",
    "flow": """Note-taking style: FLOW NOTES.
Prioritize active conceptual understanding and causal flow over rigid hierarchy:
- Use `->` arrows to trace cause-and-effect or how one idea leads to the next, include brief `[Connection]` or `[Intuition]` callouts, analogies from the source, and `[?]` questions raised.""",
    "qec": """Note-taking style: Q/E/C (QUESTION, EVIDENCE, CONCLUSION).
Reframe each topic or segment into explicit argument blocks:
- `**Question:**` the core question being answered
- `**Evidence:**` bulleted facts, data, or examples from the sources
- `**Conclusion:**` the synthesized takeaway""",
    "evergreen": """Note-taking style: EVERGREEN NOTES.
Write atomic, concept-oriented notes whose titles are declarative claims (e.g., `### Small composable skills outperform monolithic prompts`):
- Express each claim clearly in your own words with supporting evidence from the source, and link related claims with `[[Related Claim]]`.""",
    "para": """Note-taking style: PARA METHOD.
Organize the extracted content into PARA's 4 actionability buckets (omit any bucket that has no relevant material, or note `None`):
- `## Projects` (active tasks, deadlines, deliverables)
- `## Areas` (ongoing responsibilities, standards, recurring practices)
- `## Resources` (reference concepts, tools, facts, examples)
- `## Archive` (background context or inactive items)""",
}

DETAIL = {
    "concise": "Detail level: CONCISE. Key points, definitions and one example per idea only.",
    "standard": ("Detail level: STANDARD. Cover every concept with its definition, the main explanation, and the "
                 "examples used in the sources. End with a \"Quick Revision\" table and short \"Exam tips\"."),
    "detailed": ("Detail level: DETAILED. Cover every concept thoroughly, including all examples, cases, steps and "
                 "caveats from the sources. End with a \"Quick Revision\" table and \"Exam tips\"."),
}

QUIZ = ("Finally add a section \"Practice Questions\" with 10 multiple-choice questions (4 options each) based "
        "only on the notes, followed by an answer key with a one-line reason for each.")

FIGURES = ("Figures: some screenshots/slides are available as images listed under FIGURES. When a figure is "
           "essential to understanding (a diagram, chart, model or UI example), embed it right where it belongs "
           "using exactly `![short caption](img:ID)` with the ID from the list. Use at most {n} figures and "
           "only genuinely informative ones.")

VISION_SYSTEM = ("You describe images taken from university lecture videos and slides so that a note-taker who "
                 "cannot see them can use the content. Be factual and compact.")

VISION_PROMPT = """For EACH image below, write one entry in this exact format (one line per image, no extra text):
ID: <description>

Description rules: say what the figure is (diagram, chart, table, UI screenshot, photo, formula), then give its \
content: every label, axis, step, arrow relationship, value, and the point it illustrates. Maximum 90 words.
If an image is a talking head, a title/blank/transition frame, a logo or purely decorative, write: ID: SKIP

Images (ID = file name without extension):
{listing}"""

RECOMMEND_SYSTEM = """You classify a recorded class or meeting for a student's note-taking app. Choose the ONE \
output format and ONE note-taking style that fit it best. Reply with exactly these three lines and nothing else:

MODE: <mode_key>
STYLE: <style_key>
REASON: <one sentence of at most 25 words saying what the recording actually contains>

Mode keys:
""" + "\n".join(f"- {k}: {when}" for k, (_, when) in MODES.items()) + """

Style keys:
""" + "\n".join(f"- {k}: {when}" for k, (_, when) in STYLES.items()) + """

If a recording mixes several things (admin, teaching, instructions, exercises), pick the format and style that match \
what took the most time and carried the most content. Judge from the evidence given, not from the title."""

RECOMMEND_PROMPT = """Below is an excerpt of a recording, mostly English and sometimes mixed with Malay. \
Pick the output format and note-taking style.

{context}"""


def system_prompt(mode: str, timestamps: bool, language: str = "English", style: str = "outline") -> str:
    mode = mode if mode in MODE_RULES else "lecture_notes"
    style = style if style in STYLE_RULES else "outline"
    sys_prompt = NOTES_SYSTEM.format(
        timeline=TIMELINE_TS if timestamps else TIMELINE,
        mode=MODE_RULES[mode],
        style=STYLE_RULES[style],
    )
    if (language or "English").lower() != "english":
        sys_prompt += f"\n- Write the document in {language}."
    return sys_prompt


def parse_recommendation(text: str) -> dict:
    """{'mode', 'style', 'reason'} from the model's MODE:/STYLE:/REASON: reply, with safe fallbacks."""
    m = re.search(r"MODE\s*:\s*\**\s*([A-Za-z_]+)", text, re.I)
    mode = m.group(1).lower() if m and m.group(1).lower() in MODES else ""
    if not mode:                                  # some models answer with the label only
        words = re.findall(r"[a-z]+", text.lower())
        mode = next((k for k in MODES if any(w.startswith(k.split("_")[1][:4]) for w in words)), "")
    s = re.search(r"STYLE\s*:\s*\**\s*([A-Za-z_]+)", text, re.I)
    style = s.group(1).lower() if s and s.group(1).lower() in STYLES else ""
    r = re.search(r"REASON\s*:\s*\**\s*(.+)", text, re.I)
    return {"mode": mode or "lecture_notes",
            "style": style or "outline",
            "reason": (r.group(1).strip().strip("*\"' ").strip() if r else "")[:300]}


def _blocks_text(blocks: list[dict]) -> str:
    return "\n".join(f"[{fmt_time(b['start'])}] {b['text']}" for b in blocks)


def format_source(k: int, src: dict) -> str:
    parts = [f"=== VIDEO {k + 1}: {src['name']} (duration {fmt_time(src.get('duration', 0))}; "
             f"transcript from {src['transcript_source']}) ==="]
    transcript = _blocks_text(src["blocks"]) or "(No speech detected — rely on on-screen OCR and figure descriptions below.)"
    parts.append("--- TRANSCRIPT ---\n" + transcript)
    if src.get("screen_text"):
        parts.append("--- TEXT SEEN ON SCREEN (OCR of video frames, with time) ---")
        for it in src["screen_text"]:
            parts.append(f"[{fmt_time(it['t'])}] {it['text']}")
    vis = [v for v in src.get("visuals", []) if v.get("desc")]
    if vis:
        parts.append("--- FIGURES SHOWN IN THE VIDEO ---")
        for v in vis:
            parts.append(f"[{fmt_time(v['t'])}] ({v['uid']}) {v['desc']}")
    return "\n".join(parts)


def format_deck(k: int, deck: dict) -> str:
    parts = [f"=== SLIDE DECK {k + 1}: {deck['name']} ({len(deck['slides'])} slides) ==="]
    for s in deck["slides"]:
        lines = [f"[Slide {s['n']}]"]
        if s["text"]:
            lines.append(s["text"])
        if s.get("ocr") and s["ocr"].strip() and s["ocr"].strip() not in s["text"]:
            lines.append("(text found inside images) " + s["ocr"].replace("\n", " / "))
        if s.get("desc"):
            lines.append(f"(figure {s['uid']}) {s['desc']}")
        if s["notes"]:
            lines.append("Speaker notes: " + s["notes"])
        if len(lines) > 1:
            parts.append("\n".join(lines))
    return "\n\n".join(parts)


def build_notes_prompt(title: str, parts: list[str], figures: list[dict], settings: dict,
                       partial_of: str | None = None, mode: str = "lecture_notes",
                       style: str = "outline") -> tuple[str, str]:
    timestamps = bool(settings.get("timestamps", True))
    sys_prompt = system_prompt(mode, timestamps, settings.get("language", "English"), style=style)
    user = [f"Title: {title}", DETAIL[settings["detail"]]]
    if partial_of:
        user.append(f"This is PART of a longer recording ({partial_of}). Write this part only, in the same format "
                    "and with its own \"## What happened\" entries; the parts are merged later. Omit Sources, "
                    "Quick Revision and Exam tips.")
    elif settings.get("add_quiz"):
        user.append(QUIZ)
    if figures and settings.get("include_screenshots"):
        user.append(FIGURES.format(n=min(8, len(figures))))
        user.append("FIGURES:\n" + "\n".join(f"- {f['uid']}: {f['desc'][:140]}" for f in figures))
    user.append("\n\n".join(parts))
    return sys_prompt, "\n\n".join(user)


MERGE_PROMPT = """Below are partial documents for consecutive parts of ONE recording. Merge them into a single \
coherent document: remove repetition, unify headings and numbering, keep every concept and every `![..](img:ID)` \
figure reference exactly as written, and combine the parts' "## What happened" entries into ONE list in time \
order with no duplicates. Add the Sources list ({sources}).

{detail}
{quiz}

Title: {title}

{partials}"""

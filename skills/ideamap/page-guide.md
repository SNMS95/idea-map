# Writing the full page of an idea

Read this before you write or update `pages/<id>.html`. The page is for somebody who was not in the chat: the user in three months, a colleague, an advisor. It reads like a short research proposal in plain words, and takes five to ten minutes to read (about 700 to 1500 words). A small idea gets a short page: do not pad it.

## The file

- The first line is `<!-- written YYYY-MM-DDTHH:MM:SS -->` with the current local time. Change it on every update.
- After it comes only the body: `<section>` blocks, each starting with an `<h2>`. No `<html>`, `<head>`, `<body>`, `<h1>`, `<style>`, `<script>`, form or `<iframe>`; no image, font or file from the web. The app removes all of that.
- The app adds the title, the path and the status above the body, and the Work log with the dated entries below it. Do not repeat them.
- `<`, `>` and `&` in text are `&lt;`, `&gt;` and `&amp;`. Close every tag.

## Sections

Use these headings, in this order, for the idea's `kind`. If there is nothing to say under one, say that in a sentence.

**option**

| Heading | What goes under it |
| --- | --- |
| In short | Three to five sentences: what it is, why it could matter, where it stands. No symbols, no abbreviations. Then the one main point as `<p class="key">`. |
| Problem | What goes wrong today, for whom, and why the obvious fix is not enough. Still no symbols. |
| Symbols and terms | A table of every symbol, abbreviation and project word used below: what it means in plain words, and its unit or usual range. |
| How it works | The idea step by step, with the main diagram. Start with the assumptions. An equation only if it helps, followed by what it says in words. |
| What we know | A list. Each line starts with one tag (see "Honest claims") and says where it comes from. |
| For and against | Two short lists under `<h3>For</h3>` and `<h3>Against</h3>`, the strongest reason first. |
| How to test it | The smallest test that could prove it wrong: what to run, what to measure, against what, and which result would make you stop. |
| Risks and open questions | What could make the result misleading, and what nobody knows yet. |
| References | Papers, files, reports and runs used, one per line, with a link or a path. "None." if there are none. |

**question**: In short, Decision needed (the choice, and what depends on it), Symbols and terms, The options compared (a table: one row per option, one column per criterion), What we know, How to decide (the criteria, the current lean and what would change it), Risks and open questions, References.

**topic**: In short, Problem (with the constraints, and how you will know it is solved), Symbols and terms, How the ideas fit together (a diagram of the main questions and what was decided), What we know, Open questions (the most important first), References.

## Plain words

- Short sentences with one thought each. Common words. Say what a thing does before you give its name.
- No symbol or abbreviation before its row in "Symbols and terms". After that, repeat the meaning the first time it comes up in each section: "the inner problem (LL)".
- The idea file is written in shorthand. Unpack it: "card 1.3" or "P13" tells the reader nothing, so write what it says or found, and put the pointer under References.
- Compare numbers with something: "the peak stress fell by 29%, for 2% more bending", not "x0.71 at x1.02".
- No filler, no praise for the idea, no "it is worth noting".

## Honest claims

- Tag every claim under "What we know": `<span class="tag observed">observed</span>` for something measured or read in a source you opened, `<span class="tag hypothesis">hypothesis</span>` for something expected but not tested, `<span class="tag proposal">proposal</span>` for something to do. Do not mix two in one line.
- An observed line names its source (a run, a file, a paper, the date of a log entry) and its limits: "on one test case, on one mesh".
- State the assumptions. When the evidence does not settle something, write "Data insufficient to conclude" and what would settle it.
- Never invent a number, a reference or a result. If a source could not be opened, say so next to it. Report what failed as plainly as what worked.

## Diagrams

One to three, each in `<figure>` with a `<figcaption>` that says what to see in it. The first shows how the idea works: three to six boxes with arrows usually do. A curve that was not measured has "sketch, not data" in its caption.

- `<svg viewBox="0 0 640 HEIGHT" role="img" aria-label="...">`, always 640 wide and without `width` or `height`, so that all text has the same size. Keep 10 units free at the edges.
- A letter is about 8 units wide: a box needs 8 times its longest line plus 24. Text is centred on its `x`. A second line is a second `<text>`, 18 lower.
- Use the classes, not colours, so it works on light and dark screens: `box` with `accent` (the new part), `good` or `warn`; `arrow`, `line`, `axis`, each also `dashed`; `curve` and `curve second`; `dot`; on text `small` and `left` (starts at its `x`).
- Inside `<svg>` only SVG tags work: no `<sub>`, `<b>` or `<br>`. For an index write x₁ with the Unicode digit.
- Check that no label crosses a line or leaves its box.

## Equations

MathML, no TeX: `<p class="eq"><math display="block">...</math></p>` on a line of its own, `<math>...</math>` in a sentence. Put `stretchy="false"` on the brackets: `<mo stretchy="false">(</mo>`. A space at the edge of `<mtext>` is not shown: write `&#160;` there. After an equation, say it in words: "In words: ...".

## Example

A complete page for an option called "Start each solve from the last answer" (made up, and shorter than a real one):

```html
<!-- written 2026-12-16T10:00:00 -->
<section><h2>In short</h2>
<p>Our program solves almost the same set of equations hundreds of times in a row, and starts from zero each time. This idea starts each solve from the answer of the one before. The last answer is usually close to the next one, so most of the work could be skipped. It has been tried on one small case.</p>
<p class="key"><b>Main point.</b> If the problem changes little between steps, the last answer is a good first guess, and it costs nothing.</p></section>

<section><h2>Problem</h2>
<p>A design run takes four hours, and almost all of it is spent solving equations. A faster computer helps only a little, because each solve has to wait for the one before. A looser stopping rule is faster, but then the design drifts.</p></section>

<section><h2>Symbols and terms</h2>
<table><thead><tr><th>Symbol or term</th><th>Meaning</th><th>Unit or range</th></tr></thead><tbody>
<tr><td><math><msub><mi>x</mi><mi>k</mi></msub></math></td><td>The answer of the solve at design step k</td><td>a list of 80,000 numbers</td></tr>
<tr><td><math><mi>d</mi></math></td><td>How far the answer moves from one step to the next</td><td>0 means it did not move</td></tr>
<tr><td>Iteration</td><td>One round of improving a guess. All rounds cost the same.</td><td>50 to 400 per solve</td></tr>
<tr><td>Cold start, warm start</td><td>Starting a solve from zero, or from the last answer</td><td></td></tr>
</tbody></table></section>

<section><h2>How it works</h2>
<p><b>Assumption:</b> the design changes by less than about 5% in one step. Early in a run this is not true.</p>
<figure><svg viewBox="0 0 640 150" role="img" aria-label="The answer of one step is the first guess of the next">
<rect class="box" x="10" y="40" width="150" height="56" rx="8"/><text x="85" y="64">Solve step k</text><text class="small" x="85" y="82">until accurate</text>
<rect class="box accent" x="245" y="40" width="150" height="56" rx="8"/><text x="320" y="64">Keep the answer</text><text class="small" x="320" y="82">the new part</text>
<rect class="box" x="480" y="40" width="150" height="56" rx="8"/><text x="555" y="64">Solve step k + 1</text><text class="small" x="555" y="82">fewer iterations</text>
<path class="arrow" d="M160 68 H241"/><path class="arrow" d="M395 68 H476"/><text class="small" x="435" y="58">first guess</text>
<path class="arrow dashed" d="M555 96 V130 H85 V100"/><text class="small" x="320" y="122">next design step</text>
</svg><figcaption>Nothing else changes: the same solver, the same stopping rule, a better place to start.</figcaption></figure>
<p>The saving depends on how far the answer moves from one step to the next:</p>
<p class="eq"><math display="block"><mi>d</mi><mo>=</mo><mo stretchy="false">|</mo><msub><mi>x</mi><mrow><mi>k</mi><mo>+</mo><mn>1</mn></mrow></msub><mo>−</mo><msub><mi>x</mi><mi>k</mi></msub><mo stretchy="false">|</mo></math></p>
<p>In words: d is the distance between two answers in a row. The smaller it is, the fewer rounds of improving (iterations) are left to do.</p></section>

<section><h2>What we know</h2><ul>
<li><span class="tag observed">observed</span> On the small test case, a warm start needed 60 iterations instead of 210 (log entry of 14 December, one run).</li>
<li><span class="tag hypothesis">hypothesis</span> The saving is as large on the full case. Data insufficient to conclude: one full run would settle it.</li>
<li><span class="tag proposal">proposal</span> Use a cold start for the first 20 steps, where the design still moves a lot.</li></ul></section>

<section><h2>For and against</h2>
<h3>For</h3><ul><li>Two lines of code, and no new settings.</li><li>The final accuracy stays the same, because the stopping rule does.</li></ul>
<h3>Against</h3><ul><li>A small error can be carried from step to step.</li><li>Runs can no longer be split into independent parts.</li></ul></section>

<section><h2>How to test it</h2>
<p>Run the full case twice, once with cold starts and once with warm starts, and compare the total number of iterations and the final design. Stop if the saving is under 20%, or if the two designs differ by more than 1%.</p></section>

<section><h2>Risks and open questions</h2><ul>
<li>The small case may be too easy: its design hardly moves after step 10.</li>
<li>Nobody has checked what happens when a step is rejected and repeated.</li></ul></section>

<section><h2>References</h2><ul>
<li><code>solver/iterate.py</code>: the stopping rule.</li>
<li>Log entry of 14 December: the small test case.</li></ul></section>
```

## Before you are done

1. `lint <folder> <id>` prints no `page:` line.
2. Read "In short" as somebody who knows nothing about the project. If a word needs the rest of the page, replace it.
3. Every symbol and abbreviation on the page has a row in the table.
4. Every number on the page is in a source you read.

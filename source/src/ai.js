// All calls to Claude live here.
import Anthropic from "@anthropic-ai/sdk";

const FALLBACK_BETA = "server-side-fallback-2026-07-01";

function client(apiKey) {
  // The key stays on this phone; the app talks straight to Anthropic.
  return new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 2 });
}

// One structured-output request; returns the parsed JSON object.
async function askJSON({ apiKey, model, effort, system, content, schema }) {
  const stream = client(apiKey).beta.messages.stream({
    model,
    max_tokens: 64000,
    betas: [FALLBACK_BETA],
    fallbacks: "default",
    thinking: { type: "adaptive" },
    output_config: { effort, format: { type: "json_schema", schema } },
    system,
    messages: [{ role: "user", content }],
  });
  const msg = await stream.finalMessage();
  if (msg.stop_reason === "refusal") {
    throw new Error("Claude declined this request. Try rewording or another photo.");
  }
  if (msg.stop_reason === "max_tokens") {
    throw new Error("The answer was too long and got cut off. Try again.");
  }
  const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Got an unreadable reply from Claude. Try again.");
  }
}

const MATH_STYLE =
  "Write all mathematics in LaTeX: inline as $...$ and display as $$...$$. " +
  "Do not use \\( \\) or \\[ \\]. Plain text otherwise; you may use **bold** and line breaks.";

// ---------- 1. Read exercises from photos / PDFs / text ----------
export async function extractExercises({ apiKey, model, files, pastedText, subjectName }) {
  const content = [];
  for (const f of files) {
    if (f.kind === "pdf") {
      content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: f.data } });
    } else {
      content.push({ type: "image", source: { type: "base64", media_type: f.mediaType, data: f.data } });
    }
  }
  content.push({
    type: "text",
    text:
      `Subject: ${subjectName}\n\n` +
      (pastedText ? `Exercise list (pasted text):\n\n${pastedText}\n\n` : "") +
      "Extract EVERY exercise. Set starred=true only if the exercise is marked with a star or asterisk " +
      "(*, ★, ☆, ✱ or similar next to its number or title); otherwise starred=false. " +
      "If an exercise depends on shared instructions or data (e.g. 'In exercises 10-15, let f(x)=...'), " +
      "copy that context into the exercise so it stands alone. If an item has sub-parts, keep them together as one exercise. " +
      "Transcribe faithfully; do not solve anything.",
  });
  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["exercises"],
    properties: {
      exercises: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["label", "topic", "starred", "statement"],
          properties: {
            label: { type: "string", description: "Number/name as printed, e.g. '3.14*'" },
            topic: { type: "string", description: "Short topic, e.g. 'Integration by parts'" },
            starred: { type: "boolean" },
            statement: { type: "string", description: "Full self-contained statement" },
          },
        },
      },
    },
  };
  const out = await askJSON({
    apiKey, model, effort: "medium", content, schema,
    system: "You transcribe math exercises from textbook pages and worksheets with complete accuracy. " + MATH_STYLE,
  });
  return out.exercises;
}

// ---------- Check that the API key works (tiny request) ----------
export async function testKey({ apiKey, model }) {
  await client(apiKey).messages.create({
    model,
    max_tokens: 64,
    output_config: { effort: "low" },
    messages: [{ role: "user", content: "Reply with OK." }],
  });
}

// ---------- 2. Grade an attempt (never reveal the answer unless correct) ----------
export async function gradeAttempt({ apiKey, model, exercise, answerText, images, previous }) {
  const content = [];
  content.push({
    type: "text",
    text: `EXERCISE:\n${exercise.statement}\n\n` +
      (exercise.solution ? `REFERENCE SOLUTION (checked; for you only, never reveal it to a student who is wrong):\n${exercise.solution}\n\n` : "") +
      (previous.length
        ? "EARLIER WRONG ATTEMPTS AND THE HINTS ALREADY GIVEN:\n" +
          previous.map((p, i) => `Attempt ${i + 1}: ${p.answerText || "(photo only)"}\nHint given: ${p.feedback}`).join("\n\n") + "\n\n"
        : "") +
      `CURRENT ATTEMPT (attempt ${previous.length + 1} of 3)` + (images.length ? " — the student's handwritten work is in the attached photo(s)" : "") + ":\n" +
      (answerText || "(see photo)"),
  });
  for (const img of images) {
    content.push({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } });
  }
  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["correct", "feedback"],
    properties: {
      correct: { type: "boolean" },
      feedback: { type: "string" },
    },
  };
  const system =
    "You are a strict but kind math tutor grading a daily exercise. The student wants to LEARN, so you must never give away the answer when they are wrong.\n\n" +
    "Use the reference solution to judge the attempt (a different valid method is fine). Then judge the student's attempt.\n\n" +
    "Mark correct=true only if:\n" +
    "- For computational problems: the final answer is correct (equivalent forms are fine) and any shown reasoning has no real error. A lucky right answer from clearly wrong work is incorrect.\n" +
    "- For proofs: the argument is complete and rigorous. Minor notation slips are fine; a gap, unjustified key step, circular reasoning or a proof of a weaker statement is incorrect.\n" +
    "- An empty, off-topic or 'I don't know' attempt is incorrect.\n\n" +
    "If correct=false:\n" +
    "- feedback: point to WHERE the first real mistake or gap is and nudge toward fixing it, in 1-4 sentences. Do NOT state the final answer, the correct value, the key trick in full, or a corrected version of their work. Make each hint a little more specific than the earlier hints, but still never the answer.\n\n" +
    "If correct=true:\n" +
    "- feedback: a short note on what they did well, plus any small slip worth knowing.\n\n" +
    "Read handwriting generously; if a photo is unreadable, mark incorrect and say which part you couldn't read.\n" + MATH_STYLE;
  return askJSON({ apiKey, model, effort: "high", content, schema, system });
}

// ---------- Solve an exercise BEFORE it is shown (and check it is well-posed) ----------
export async function solveExercise({ apiKey, model, exercise }) {
  const schema = {
    type: "object", additionalProperties: false, required: ["wellPosed", "issue", "finalAnswer", "solution"],
    properties: {
      wellPosed: { type: "boolean" },
      issue: { type: "string" },
      finalAnswer: { type: "string" },
      solution: { type: "string" },
    },
  };
  return askJSON({
    apiKey, model, effort: "xhigh", schema,
    content: [{ type: "text", text: `EXERCISE:\n${exercise.statement}` }],
    system:
      "You write model solutions for a student's daily math exercise. Solve the exercise completely and rigorously, then re-check every step.\n" +
      "- wellPosed=false if the statement is false, ambiguous, missing data, has no definite answer, or you cannot produce a complete correct solution. " +
      "Then put the reason in issue and leave the rest empty.\n" +
      "- Otherwise wellPosed=true, issue=\"\", finalAnswer = the final result in one line (for a proof: the statement proved), and solution = a clear, " +
      "complete worked solution or proof that teaches the key idea, written for a university student.\n" + MATH_STYLE,
  });
}

// ---------- 3. Full solution (only used after the day is lost) ----------
export async function revealSolution({ apiKey, model, exercise }) {
  const schema = {
    type: "object", additionalProperties: false, required: ["solution"],
    properties: { solution: { type: "string" } },
  };
  const out = await askJSON({
    apiKey, model, effort: "high", schema,
    content: [{ type: "text", text: `Give a clear, complete worked solution to this exercise:\n\n${exercise.statement}` }],
    system: "You are a math tutor writing model solutions that teach the key idea. " + MATH_STYLE,
  });
  return out.solution;
}

// ---------- 4. Generate new exercises for a subject ----------
// level "starred": at the level of the student's starred (hardest) exercises.
// level "extra":   harder than starred.
export async function generateExercises({ apiKey, model, subjectName, starred, reference, used, count, level }) {
  const fmt = (list) => list.map((e, i) => `${i + 1}. [${e.topic}] ${e.statement}`).join("\n\n");
  let material = "";
  if (starred.length) material += `STARRED (hardest) exercises from the student's lists:\n\n${fmt(starred.slice(-25))}\n\n`;
  if (reference.length) material += `Other (unstarred) exercises from the student's lists, showing the topics covered:\n\n${fmt(reference.slice(-30))}\n\n`;
  if (used.length) material += `Exercises already given to the student (do not repeat):\n\n${fmt(used.slice(-20))}\n\n`;
  const levelText = level === "extra"
    ? "EXTRA-HARD exercises: clearly harder than the starred ones. Each should need a genuine idea or a combination of several techniques " +
      "(the kind of problem found at the end of a hard problem set or in a university competition), yet be solvable with the tools of this course"
    : starred.length
      ? "STARRED-level exercises: as hard as the student's starred exercises, the hardest ones a good textbook marks with a star"
      : "STARRED-level exercises: the student's lists have no starred exercises for this subject, so write the hardest exercises a good textbook " +
        "would mark with a star for these topics: clearly harder than the typical exercises above, needing real insight, not routine practice";
  const schema = {
    type: "object", additionalProperties: false, required: ["exercises"],
    properties: {
      exercises: {
        type: "array",
        items: {
          type: "object", additionalProperties: false, required: ["topic", "statement"],
          properties: { topic: { type: "string" }, statement: { type: "string" } },
        },
      },
    },
  };
  const out = await askJSON({
    apiKey, model, effort: "high", schema,
    content: [{
      type: "text",
      text: `Subject: ${subjectName}\n\n${material}` +
        `Write ${count} NEW ${levelText}. Stay within the topics and style of this course and spread them across its topics. ` +
        "Mix computations and proofs in roughly the same proportion as the material. Do not repeat or trivially re-number any exercise above. " +
        "Each must be self-contained, well-posed, correct and have a definite solution. Do not include solutions or hints.",
    }],
    system: "You write correct, well-posed university-level math exercises at a precise difficulty. " + MATH_STYLE,
  });
  return out.exercises;
}

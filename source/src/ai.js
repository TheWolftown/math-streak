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
    max_tokens: 32000,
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

// ---------- 1. Read starred exercises from photos / PDFs / text ----------
export async function extractStarred({ apiKey, model, files, pastedText }) {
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
      (pastedText ? `Exercise list (pasted text):\n\n${pastedText}\n\n` : "") +
      "Extract ONLY the exercises marked as hardest with a star or asterisk (*, ★, ☆, ✱, or similar mark next to the number or title). " +
      "Skip every unmarked exercise. If a starred exercise depends on shared instructions or data (e.g. 'In exercises 10-15, let f(x)=...'), " +
      "copy that context into the exercise so it stands alone. If a starred item has sub-parts, keep them together as one exercise. " +
      "Transcribe faithfully; do not solve anything. If nothing is starred, return an empty list.",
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
          required: ["label", "topic", "statement"],
          properties: {
            label: { type: "string", description: "Number/name as printed, e.g. '3.14*'" },
            topic: { type: "string", description: "Short topic, e.g. 'Integration by parts'" },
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

// ---------- 2. Grade an attempt (never reveal the answer unless correct) ----------
export async function gradeAttempt({ apiKey, model, exercise, answerText, images, previous }) {
  const content = [];
  content.push({
    type: "text",
    text: `EXERCISE:\n${exercise.statement}\n\n` +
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
    required: ["correct", "feedback", "solution"],
    properties: {
      correct: { type: "boolean" },
      feedback: { type: "string" },
      solution: { type: "string" },
    },
  };
  const system =
    "You are a strict but kind math tutor grading a daily exercise. The student wants to LEARN, so you must never give away the answer when they are wrong.\n\n" +
    "First solve the exercise yourself carefully and privately. Then judge the student's attempt.\n\n" +
    "Mark correct=true only if:\n" +
    "- For computational problems: the final answer is correct (equivalent forms are fine) and any shown reasoning has no real error. A lucky right answer from clearly wrong work is incorrect.\n" +
    "- For proofs: the argument is complete and rigorous. Minor notation slips are fine; a gap, unjustified key step, circular reasoning or a proof of a weaker statement is incorrect.\n" +
    "- An empty, off-topic or 'I don't know' attempt is incorrect.\n\n" +
    "If correct=false:\n" +
    "- feedback: point to WHERE the first real mistake or gap is and nudge toward fixing it, in 1-4 sentences. Do NOT state the final answer, the correct value, the key trick in full, or a corrected version of their work. Make each hint a little more specific than the earlier hints, but still never the answer.\n" +
    "- solution: empty string \"\".\n\n" +
    "If correct=true:\n" +
    "- feedback: a short note on what they did well, plus any small slip worth knowing.\n" +
    "- solution: a clear, complete worked solution (it may show a cleaner method).\n\n" +
    "Read handwriting generously; if a photo is unreadable, mark incorrect and say which part you couldn't read.\n" + MATH_STYLE;
  return askJSON({ apiKey, model, effort: "high", content, schema, system });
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

// ---------- 4. Generate new hard exercises once the list runs out ----------
export async function generateExercises({ apiKey, model, examples, count }) {
  const sample = examples.slice(-40).map((e, i) => `${i + 1}. [${e.topic}] ${e.statement}`).join("\n\n");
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
      text: `Here are the student's hardest (starred) exercises and the ones already used:\n\n${sample}\n\n` +
        `Write ${count} NEW exercises in the same subjects, style and level of difficulty (or slightly harder). ` +
        "Mix computations and proofs in roughly the same proportion as the examples. Do not repeat or trivially re-number any example. " +
        "Each must be self-contained, well-posed and have a definite solution. Do not include solutions or hints.",
    }],
    system: "You write challenging, correct university-style math exercises. " + MATH_STYLE,
  });
  return out.exercises;
}

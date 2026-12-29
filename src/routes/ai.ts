import { Router } from "express";
import type { AppConfig } from "../config.js";
import type { AuthenticatedRequest } from "../middleware/auth.js";

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";

const QUIZ_SCHEMA = {
  type: "OBJECT",
  properties: {
    title: { type: "STRING" },
    topic: { type: "STRING" },
    questions: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          question: { type: "STRING" },
          options: { type: "ARRAY", items: { type: "STRING" } },
          correctIndex: { type: "INTEGER" },
          explanation: { type: "STRING" },
        },
        required: ["question", "options", "correctIndex", "explanation"],
      },
    },
  },
  required: ["title", "topic", "questions"],
};

const DOUBT_SCHEMA = {
  type: "OBJECT",
  properties: {
    summary: { type: "STRING" },
    steps: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          stepNumber: { type: "INTEGER" },
          title: { type: "STRING" },
          explanation: { type: "STRING" },
          keyFormula: { type: "STRING", nullable: true },
        },
        required: ["stepNumber", "title", "explanation"],
      },
    },
    finalAnswer: { type: "STRING" },
    commonPitfalls: { type: "ARRAY", items: { type: "STRING" } },
    followUpTip: { type: "STRING" },
  },
  required: ["summary", "steps", "finalAnswer", "commonPitfalls", "followUpTip"],
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callGemini(
  config: AppConfig,
  payload: Record<string, unknown>
): Promise<{ text: string; modelUsed: string }> {
  const apiKey = config.geminiApiKey;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured on the backend.");
  }

  const models = Array.from(
    new Set([
      config.geminiModel,
      "gemini-3.8-flash",
      "gemini-2.5-flash",
      "gemini-2.0-flash",
      "gemini-3.5-flash-lite",
    ].filter(Boolean))
  );

  let lastError: Error | null = null;
  let activePayload: Record<string, unknown> = payload;

  for (const model of models) {
    const url = `${GEMINI_BASE_URL}/v1beta/models/${model}:generateContent`;
    let strippedThinking = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      let response: Response;
      try {
        response = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify(activePayload),
          signal: AbortSignal.timeout(18_000),
        });
      } catch (err) {
        lastError = new Error(`Gemini (${model}) timeout/network error: ${(err as Error).message}`);
        if (attempt === 0) {
          await sleep(200);
          continue;
        }
        break;
      }

      if (response.ok) {
        const data = (await response.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
        };
        const parts = data.candidates?.[0]?.content?.parts ?? [];
        const text = parts
          .filter((p) => !p.thought && typeof p.text === "string")
          .map((p) => p.text ?? "")
          .join("")
          .trim();
        if (!text) {
          throw new Error(`Gemini (${model}) returned empty content.`);
        }
        return { text, modelUsed: model };
      }

      const rawErr = await response.text();
      lastError = new Error(`Gemini (${model}) HTTP ${response.status}: ${rawErr.slice(0, 240)}`);

      if (
        response.status === 400 &&
        !strippedThinking &&
        (rawErr.toLowerCase().includes("thinking") || rawErr.toLowerCase().includes("thinkingconfig"))
      ) {
        strippedThinking = true;
        const genCfg = (activePayload.generationConfig ?? {}) as Record<string, unknown>;
        if ("thinkingConfig" in genCfg) {
          const { thinkingConfig: _removed, ...restCfg } = genCfg;
          activePayload = { ...activePayload, generationConfig: restCfg };
          attempt -= 1; // retry immediately without thinkingConfig
          continue;
        }
      }

      if (response.status === 404 || response.status === 400) {
        break; // try next model
      }
      if (response.status === 401 || response.status === 403) {
        throw lastError;
      }
      if (response.status === 429 || response.status >= 500) {
        if (attempt === 0) {
          await sleep(250);
          continue;
        }
        break;
      }
      throw lastError;
    }
  }

  throw lastError ?? new Error("All Gemini model calls failed.");
}

export function createAiRouter(config: AppConfig): Router {
  const router = Router();

  /**
   * Tier 3 Quiz Importer fallback: messy pasted text, missing answer keys, or photo/PDF page OCR.
   */
  router.post("/quiz/parse", async (req: AuthenticatedRequest, res) => {
    const { rawText, imageBase64, mimeType, topicHint } = req.body as {
      rawText?: string;
      imageBase64?: string;
      mimeType?: string;
      topicHint?: string;
    };

    if (!rawText?.trim() && !imageBase64?.trim()) {
      res.status(400).json({ error: "Provide rawText or imageBase64 to parse." });
      return;
    }

    const parts: Array<Record<string, unknown>> = [];
    if (imageBase64?.trim()) {
      parts.push({
        inlineData: {
          mimeType: mimeType || "image/jpeg",
          data: imageBase64.trim(),
        },
      });
    }
    parts.push({
      text: [
        "Extract every multiple-choice question cleanly into the requested JSON schema.",
        "If an answer key is missing or ambiguous, solve the question carefully to determine correctIndex (0..3) and provide a concise explanation.",
        topicHint ? `Topic hint: ${topicHint}` : "",
        rawText ? `Source text:\n${rawText.slice(0, 20_000)}` : "Read the questions from the attached image/PDF page.",
      ]
        .filter(Boolean)
        .join("\n\n"),
    });

    try {
      const result = await callGemini(config, {
        systemInstruction: {
          parts: [
            {
              text: "You are a precise academic exam parser. Preserve original question wording and options accurately, ensuring exactly 4 options where possible.",
            },
          ],
        },
        contents: [{ role: "user", parts }],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: QUIZ_SCHEMA,
          temperature: 0.1,
        },
      });
      res.json({ resultJson: result.text, modelUsed: result.modelUsed });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  router.post("/quiz/generate", async (req: AuthenticatedRequest, res) => {
    const { topic, sourceNotes, questionCount, difficulty } = req.body as {
      topic?: string;
      sourceNotes?: string;
      questionCount?: number;
      difficulty?: string;
    };

    if (!topic?.trim()) {
      res.status(400).json({ error: "topic is required." });
      return;
    }

    const count = Math.min(15, Math.max(3, Number(questionCount ?? 5)));
    try {
      const result = await callGemini(config, {
        systemInstruction: {
          parts: [
            {
              text: "Fast academic quiz author. Return concise, unambiguous MCQs with 4 distinct options and a crisp 1-sentence explanation. Zero filler.",
            },
          ],
        },
        contents: [
          {
            role: "user",
            parts: [
              {
                text: [
                  `Create ${count} MCQs. Keep explanations to 1 crisp sentence.`,
                  `Topic: ${topic.trim()}`,
                  `Difficulty: ${difficulty || "Medium"}`,
                  sourceNotes?.trim() ? `Source notes:\n${sourceNotes.trim().slice(0, 8_000)}` : "",
                ]
                  .filter(Boolean)
                  .join("\n"),
              },
            ],
          },
        ],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: QUIZ_SCHEMA,
          temperature: 0.35,
          maxOutputTokens: 4096,
          thinkingConfig: { thinkingBudget: 0 },
        },
      });
      res.json({ resultJson: result.text, modelUsed: result.modelUsed });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  router.post("/doubt/solve", async (req: AuthenticatedRequest, res) => {
    const { question, imageBase64, mimeType, subjectHint } = req.body as {
      question?: string;
      imageBase64?: string;
      mimeType?: string;
      subjectHint?: string;
    };

    if (!question?.trim() && !imageBase64?.trim()) {
      res.status(400).json({ error: "Provide question or imageBase64." });
      return;
    }

    const parts: Array<Record<string, unknown>> = [];
    if (imageBase64?.trim()) {
      parts.push({
        inlineData: {
          mimeType: mimeType || "image/jpeg",
          data: imageBase64.trim(),
        },
      });
    }
    parts.push({
      text: [
        subjectHint ? `Subject: ${subjectHint}` : "",
        `Student's doubt:\n${question?.trim() || "Solve the problem shown in the image step by step."}`,
      ]
        .filter(Boolean)
        .join("\n"),
    });

    try {
      const result = await callGemini(config, {
        systemInstruction: {
          parts: [
            {
              text: "You are a sharp, adaptive tutor. Match answer length strictly to the question: for factual, MCQ, or one-word questions, return a crisp direct finalAnswer and brief summary with an empty steps array. Only add numbered steps when calculations, derivations, or deep explanations are actually required.",
            },
          ],
        },
        contents: [{ role: "user", parts }],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: DOUBT_SCHEMA,
          temperature: 0.2,
        },
      });
      res.json({ resultJson: result.text, modelUsed: result.modelUsed });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  router.post("/doubt/followup", async (req: AuthenticatedRequest, res) => {
    const { originalQuestion, previousSummary, followUpQuestion } = req.body as {
      originalQuestion?: string;
      previousSummary?: string;
      followUpQuestion?: string;
    };

    if (!followUpQuestion?.trim()) {
      res.status(400).json({ error: "followUpQuestion is required." });
      return;
    }

    try {
      const result = await callGemini(config, {
        systemInstruction: {
          parts: [
            {
              text: "You are a concise, encouraging study tutor answering a follow-up question clearly.",
            },
          ],
        },
        contents: [
          { role: "user", parts: [{ text: originalQuestion ?? "" }] },
          { role: "model", parts: [{ text: `Summary of previous solution: ${previousSummary ?? ""}` }] },
          { role: "user", parts: [{ text: followUpQuestion.trim() }] },
        ],
        generationConfig: { temperature: 0.3 },
      });
      res.json({ text: result.text, modelUsed: result.modelUsed });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  return router;
}
